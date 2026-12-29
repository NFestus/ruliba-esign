import { BadRequestException, Controller, Get, HttpCode, Inject, Logger, Post, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { Public, Roles } from '../auth/decorators';
import { sha256Hex } from '../common/crypto.service';
import { Meta, RequestMeta } from '../common/request-meta';
import { Database, DbService } from '../db/db';
import { documentFiles, documents, recipients, signingCertificates } from '../db/schema';
import { AppConfig, CONFIG } from '../config';
import { GovcaVerifyReport, sharedGovcaSdk } from '../govca/govca-sdk';
import { SealService } from '../pdf/seal.service';
import { checkPdfSignatures, SignatureCheck } from '../pdf/signatures';

/** RISA's check calls GovCA's revocation services; the page does not wait longer than this for it. */
const RISA_VERIFY_TIMEOUT_MS = 20_000;
const VERIFY_LIMIT = { default: { limit: Number(process.env.AUTH_RATE_LIMIT ?? 10), ttl: 60_000 } };

/**
 * "Check a document": anyone (a supplier, a bank, a court) uploads a PDF and learns whether it is
 * exactly a copy that Ruliba Clays eSign sealed. The file is hashed in memory and never stored.
 * Only what the holder of the file can already read is returned: title, reference, dates, signer names.
 *
 * Every digital signature in the file is also checked on its own (RISA PKI guideline "Verification
 * after signing"): cryptographically intact, nothing but validation data added after the last one,
 * the certificate trusted (Ruliba's seal, or a GovCA certificate GovCA checked when it was registered
 * here) and valid at the signing time. See pdf/signatures.ts.
 *
 * When the file carries a GovCA signature, or one our records do not know, RISA's own check
 * (sdk.verify: GovCA chain, revocation now, timestamps) is added: its plain-English verdict is shown,
 * a GovCA signature from anyone (a supplier, a ministry) counts as trusted when RISA says so, and a
 * registered certificate RISA no longer trusts (revoked) no longer counts as trusted.
 */
@Controller()
export class VerifyController {
  private readonly log = new Logger('Verify');
  private readonly db: Database;
  constructor(
    dbs: DbService,
    private readonly audit: AuditService,
    private readonly sealer: SealService,
    @Inject(CONFIG) private readonly config: Pick<AppConfig, 'GOVCA_WORK_DIR'>,
  ) {
    this.db = dbs.db;
  }

  /** RISA's verify(), or null when the SDK is not available or does not answer in time. */
  private async risaVerify(pdf: Buffer): Promise<GovcaVerifyReport | null> {
    try {
      const sdk = await sharedGovcaSdk(this.config.GOVCA_WORK_DIR);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), RISA_VERIFY_TIMEOUT_MS)));
      const r = await Promise.race([sdk.verify(pdf), late]);
      clearTimeout(timer);
      if (!r) this.log.warn('RISA verify did not answer in time');
      return r;
    } catch (e) {
      this.log.warn(`RISA verify not available: ${(e as Error).message}`);
      return null;
    }
  }

  @Public()
  @Throttle(VERIFY_LIMIT)
  @Post('verify')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 30 * 1024 * 1024, files: 1 } }))
  async verify(@UploadedFile() file: { buffer: Buffer; originalname: string } | undefined, @Meta() meta: RequestMeta) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the PDF to check.');
    const sha = sha256Hex(file.buffer);
    const signatureCheck = await this.signatureCheck(file.buffer);
    const [match] = await this.db
      .select({ f: documentFiles, d: documents })
      .from(documentFiles)
      .innerJoin(documents, eq(documents.id, documentFiles.documentId))
      .where(and(eq(documentFiles.sha256, sha), inArray(documentFiles.kind, ['SEALED', 'SIGNED', 'CERTIFICATE', 'DOCUMENT_ONLY'])))
      .limit(1);
    await this.audit.record({ type: 'verify.checked', meta, documentId: match?.d.id ?? null, details: { sha256: sha, match: !!match, signatures: signatureCheck.signatures.length, signaturesGood: signatureCheck.allGood } });
    if (!match) return { match: false, sha256: sha, ...signatureCheck };
    const signers = await this.db
      .select({ fullName: recipients.fullName, completedAt: recipients.completedAt })
      .from(recipients)
      .where(and(eq(recipients.documentId, match.d.id), eq(recipients.role, 'SIGNER')))
      .orderBy(asc(recipients.stepOrder));
    return {
      match: true,
      sha256: sha,
      kind: match.f.kind === 'CERTIFICATE' ? 'certificate' : match.f.kind === 'DOCUMENT_ONLY' ? 'signed copy (document only)' : 'signed copy',
      sealed: match.f.kind !== 'SIGNED',
      title: match.d.title,
      referenceNo: match.d.referenceNo,
      completedAt: match.d.completedAt,
      signers,
      ...signatureCheck,
    };
  }

  /** Cryptographic check of each signature, and whether its certificate is one Ruliba trusts. */
  private async signatureCheck(pdf: Buffer) {
    const report = await checkPdfSignatures(pdf);
    const fingerprints = [...new Set(report.signatures.map((s) => s.signerCertificate?.fingerprint256.replace(/:/g, '').toLowerCase()).filter((f): f is string => !!f))];
    const known = fingerprints.length ? await this.db.select().from(signingCertificates).where(inArray(signingCertificates.fingerprintSha256, fingerprints)) : [];
    const described = report.signatures.map((s) => describe(s, known));
    // RISA's own check, for GovCA signatures and signatures our records do not know (a plain Ruliba seal needs none).
    const govca = described.some((d) => d.kind === 'signature' && (!d.trusted || d.level === 'GOVCA')) ? await this.risaVerify(pdf) : null;
    if (govca) {
      for (const d of described) {
        if (d.kind !== 'signature' || !d.signer) continue;
        const risa = govca.signatures.find((g) => g.signerName === d.signer && g.signatureValid);
        if (!risa) continue;
        if (!d.trusted && risa.certificateTrusted) Object.assign(d, { trusted: true, trustedAs: 'GovCA certificate (checked with RISA)' });
        else if (d.trusted && d.level === 'GOVCA' && !risa.certificateTrusted) Object.assign(d, { trusted: false, trustedAs: null, problem: d.problem ?? `RISA: ${risa.trustReason ?? 'the certificate is no longer trusted (revoked?)'}` });
      }
    }
    const signatures = described.map(({ level: _l, ...d }) => d);
    const allGood =
      signatures.length > 0 && signatures.every((s) => s.intact && s.trusted && s.certificateValidAtSigning !== false) && report.afterLastSignature !== 'other';
    return {
      signatures,
      changedAfterLastSignature: report.afterLastSignature === 'other',
      allGood,
      govca: govca ? { message: govca.message, documentTrusted: govca.documentTrusted, allValid: govca.allValid, certified: govca.containsCertification } : null,
    };
  }

  /** The authority certificate, so anyone can add it to Adobe Reader's trusted list. */
  @Public()
  @Get('verify/authority-certificate')
  async authorityCertificate() {
    const ca = await this.sealer.authority();
    return new StreamableFile(Buffer.from(ca.certPem), { type: 'application/x-pem-file', disposition: 'attachment; filename="Ruliba-Clays-eSign-Authority.pem"' });
  }

  /** The authority's revocation list; its address is written into every seal certificate. */
  @Public()
  @Get('verify/crl')
  async revocationList() {
    return new StreamableFile(await this.sealer.crl(), { type: 'application/pkix-crl', disposition: 'inline; filename="Ruliba-Clays-eSign-Authority.crl"' });
  }

  @Roles('ADMIN', 'AUDITOR')
  @Get('signing/certificates')
  async certificates() {
    await this.sealer.authority(); // creates the authority and seal on first visit
    const rows = await this.db.select().from(signingCertificates).orderBy(asc(signingCertificates.createdAt));
    return rows.map(({ privateKeyEnc: _k, certPem: _p, ...r }) => r);
  }
}

type KnownCertificate = typeof signingCertificates.$inferSelect;
const cn = (subject: string) => /(?:^|\n)CN=([^\n]+)/.exec(subject)?.[1] ?? subject.split('\n')[0];

/** One signature, in words a reader understands; trust comes only from certificates in our records. */
function describe(s: SignatureCheck, known: KnownCertificate[]) {
  const c = s.signerCertificate;
  const row = c ? known.find((k) => k.fingerprintSha256 === c.fingerprint256.replace(/:/g, '').toLowerCase()) : undefined;
  const trustedAs = !row
    ? null
    : row.level === 'PLATFORM'
      ? 'Ruliba Clays eSign seal'
      : row.kind === 'PERSONAL'
        ? `Personal GovCA certificate of ${row.holderName}`
        : 'Ruliba Clays national stamp (GovCA)';
  // Replacing a certificate is not a revocation; a real revocation before the signing time is.
  const revokedBefore = !!row?.revokedAt && !/^Replaced/.test(row.revokeReason ?? '') && (!s.signedAt || row.revokedAt <= s.signedAt);
  return {
    level: row?.level ?? null,
    kind: s.kind,
    signer: c ? cn(c.subject) : (s.timestampAuthority ?? null),
    issuer: c ? cn(c.issuer) : null,
    trusted: s.kind === 'document timestamp' ? s.intact : !!row,
    trustedAs: s.kind === 'document timestamp' ? 'Trusted timestamp' : trustedAs,
    intact: s.intact,
    problem: s.problem,
    signedAt: s.signedAt,
    timeSource: s.timeSource,
    timestampAuthority: s.timestampAuthority,
    certificateValidAtSigning: s.certificateValidAtSigning === null ? null : s.certificateValidAtSigning && !revokedBefore,
    certificateValidUntil: c ? new Date(c.validTo) : null,
    locked: s.certification === 1 ? 'no changes allowed' : s.certification === 2 ? 'only further signatures allowed' : s.certification === 3 ? 'signatures and comments allowed' : null,
  };
}
