import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { and, asc, count, desc, eq, isNull } from 'drizzle-orm';
import { X509Certificate } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/decorators';
import { CryptoService } from '../common/crypto.service';
import { RequestMeta } from '../common/request-meta';
import { AppConfig, CONFIG } from '../config';
import { Database, DbService } from '../db/db';
import { documents, recipients, settings, signingCertificates } from '../db/schema';
import { FinalizerService, StampConflict, WaiveForbidden } from '../documents/finalizer.service';
import { SLOW_SIGNING_MS } from '../pdf/seal.service';
import { GovcaError, GovcaSdk, GovcaStampResult, sharedGovcaSdk, useSharedGovcaSdk } from './govca-sdk';
import { certificateBelongsTo } from './holder-match';

const SETTINGS_KEY = 'govca';
interface GovcaSettings {
  enabled: boolean;
  /** Staff signers must sign with their own GovCA certificate (.pfx + password), unless exempted. */
  personalRequired?: boolean;
  addedBy?: { id: string; name: string } | null;
  addedAt?: string | null;
}

/** SDK codes that mean the certificate itself was refused (RISA: reject it and log the event). */
const CERTIFICATE_PROBLEMS = ['CERTIFICATE_REVOKED', 'CERTIFICATE_UNTRUSTED', 'INVALID_CERTIFICATE'];

/** Certificate verdicts when signing or stamping, in RISA's words where it gives them. */
const AT_SIGNING: Record<string, string> = {
  EXPIRED: 'This certificate has expired. Please renew it before signing.',
  REVOKED: 'This certificate has been revoked and can no longer be used. Contact RISA (pki@risa.gov.rw).',
  UNTRUSTED: 'This certificate was not issued by GovCA (Rwanda national PKI).',
  STATUS_UNKNOWN: "GovCA could not confirm the certificate's status (its revocation check did not answer). Try again in a few minutes.",
};

/** RISA's error codes in plain words for staff. */
function explain(e: unknown): Error {
  if (!(e instanceof GovcaError)) return e as Error;
  const message: Record<string, string> = {
    WRONG_PASSWORD: 'That password does not open the certificate.',
    CERTIFICATE_REVOKED: 'GovCA could not confirm this certificate: it has been withdrawn (revoked), or it does not lead back to GovCA. Contact RISA (pki@risa.gov.rw).',
    CERTIFICATE_UNTRUSTED: 'This certificate was not issued by GovCA (Rwanda national PKI).',
    INVALID_CERTIFICATE: 'This certificate has expired or cannot be used. Renew it with GovCA.',
    STAMPING_NOT_ALLOWED: 'This is an individual certificate. The national stamp needs Ruliba\'s organisation certificate.',
    TSA_UNAVAILABLE: "RISA's timestamp service cannot be reached. Try again in a few minutes.",
    INVALID_INPUT: 'This file is not a certificate (.pfx or .p12) that GovCA can read.',
  };
  const text = message[e.code];
  if (!text) return new UnprocessableEntityException(`GovCA: ${e.message}`);
  return e.code === 'WRONG_PASSWORD' || e.code === 'INVALID_INPUT' ? new BadRequestException({ message: text, code: e.code }) : new UnprocessableEntityException({ message: text, code: e.code });
}

/**
 * National level (RISA GovCA). Ruliba's organisation certificate (a PKCS#12 file) is kept encrypted
 * with the master key; its password is never stored: an administrator types it to add the certificate
 * and again each time documents are stamped (RISA's rule). Documents at this level wait, after the
 * last signature, until they are stamped (FinalizerService.applyGovcaStamp).
 */
@Injectable()
export class GovcaService {
  private readonly log = new Logger('GovCA');
  private readonly db: Database;

  constructor(
    @Inject(DbService) dbs: { db: Database },
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly finalizer: FinalizerService,
    @Inject(CONFIG) private readonly config: Pick<AppConfig, 'GOVCA_WORK_DIR'>,
  ) {
    this.db = dbs.db;
  }

  /** RISA's SDK, shared by the whole process (see sharedGovcaSdk). */
  private sdk(): Promise<GovcaSdk> {
    return sharedGovcaSdk(this.config.GOVCA_WORK_DIR).catch((e) => {
      this.log.error(`RISA GovCA SDK could not be loaded: ${(e as Error).message}`);
      throw e;
    });
  }

  /** Tests: the SDK accepts only real GovCA certificates, so they use a stand-in. */
  useSdk(sdk: GovcaSdk) {
    useSharedGovcaSdk(sdk);
  }

  private async settings(): Promise<GovcaSettings> {
    const row = await this.db.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
    return { enabled: false, ...((row?.value as GovcaSettings | undefined) ?? {}) };
  }

  private currentCertificate() {
    return this.db.query.signingCertificates.findFirst({
      where: and(eq(signingCertificates.level, 'GOVCA'), eq(signingCertificates.kind, 'ORGANIZATION_SEAL'), isNull(signingCertificates.revokedAt)),
      orderBy: [desc(signingCertificates.createdAt)],
    });
  }

  /** Whether senders may choose the national level: switched on, with a certificate that has not expired. */
  async isEnabled(): Promise<boolean> {
    const [s, cert] = await Promise.all([this.settings(), this.currentCertificate()]);
    return s.enabled && !!cert && cert.notAfter > new Date();
  }

  /** The three steps of the settings page: signing software, organisation certificate, switched on. */
  async status() {
    const [s, cert, waiting] = await Promise.all([
      this.settings(),
      this.currentCertificate(),
      this.db.select({ n: count() }).from(documents).where(eq(documents.status, 'AWAITING_STAMP')),
    ]);
    let software: { installed: boolean; version: string | null; problem: string | null };
    try {
      const v = await (await this.sdk()).version();
      software = { installed: true, version: v.engine, problem: null };
    } catch (e) {
      software = { installed: false, version: null, problem: (e as Error).message };
    }
    return {
      software,
      certificate: cert
        ? {
            holderName: cert.holderName,
            holderEmail: cert.holderEmail,
            serialNumber: cert.serialNumber,
            fingerprintSha256: cert.fingerprintSha256,
            notBefore: cert.notBefore,
            notAfter: cert.notAfter,
            expired: cert.notAfter <= new Date(),
            addedBy: s.addedBy?.name ?? null,
            addedAt: s.addedAt ?? cert.createdAt.toISOString(),
          }
        : null,
      enabled: s.enabled && !!cert && cert.notAfter > new Date(),
      personalRequired: !!s.personalRequired,
      waiting: waiting[0]?.n ?? 0,
    };
  }

  /**
   * Adds (or replaces) Ruliba's organisation certificate. The password is used to open the file and
   * have GovCA check it, then forgotten. Individual, expired, revoked or non-GovCA certificates are refused.
   */
  private async availableSdk() {
    return this.sdk().catch(() => {
      throw new UnprocessableEntityException("RISA's signing software is not available on the server. Tell the IT office.");
    });
  }

  /** Opens a PKCS#12 with its password and has GovCA check it; refuses anything GovCA does not accept. */
  private async openChecked(pfx: Buffer | undefined, password: string, who: { actor: AuthUser; meta: RequestMeta; kind: 'organisation' | 'personal' }) {
    if (!pfx?.length) throw new BadRequestException('Choose the certificate file (.pfx or .p12).');
    if (!password) throw new BadRequestException('Enter the certificate password.');
    const sdk = await this.availableSdk();
    let der: Buffer;
    let info;
    let status;
    try {
      der = sdk.certificateDer(pfx, password);
      info = await sdk.inspect(pfx, password);
      status = await sdk.check(pfx, password);
    } catch (e) {
      if (e instanceof GovcaError && CERTIFICATE_PROBLEMS.includes(e.code)) await this.recordRefusal(who, e.code, null);
      throw this.unexpected(e, 'checking the certificate');
    }
    if (!status.valid) {
      await this.recordRefusal(who, status.verdict, status.certificate?.commonName ?? info?.commonName ?? null);
      const why: Record<string, string> = {
        EXPIRED: 'This certificate has expired. Please renew it with GovCA before signing.',
        REVOKED: 'This certificate has been revoked and can no longer be used. Contact RISA (pki@risa.gov.rw).',
        UNTRUSTED: 'This certificate was not issued by GovCA (Rwanda national PKI).',
        OWNERSHIP_NOT_PROVEN: 'The file does not contain the private key that belongs to this certificate.',
        STATUS_UNKNOWN: "GovCA could not confirm this certificate's status. Check the server's internet connection and try again.",
      };
      throw new UnprocessableEntityException({ message: why[status.verdict] ?? `GovCA did not accept this certificate (${status.verdict}).`, code: status.verdict });
    }
    const x509 = new X509Certificate(der);
    return { info, status, x509, fingerprint: x509.fingerprint256.replace(/:/g, '').toLowerCase() };
  }

  /**
   * RISA's codes become plain messages (explain). Anything else the SDK or the network throws (no
   * answer from GovCA, an engine fault) is logged in full for the IT office and shown as a readable
   * message, never as "Internal server error".
   */
  private unexpected(e: unknown, doing: string): Error {
    if (e instanceof GovcaError || e instanceof HttpException) return explain(e);
    this.log.error(`Unexpected failure while ${doing}: ${(e as Error)?.stack ?? String(e)}`);
    return new UnprocessableEntityException({
      message: `GovCA's check could not be completed (${String((e as Error)?.message ?? e).slice(0, 160)}). Try again in a few minutes; if it keeps failing, tell the IT office.`,
      code: 'GOVCA_CHECK_FAILED',
    });
  }

  /**
   * Stores a checked certificate. The same certificate added again after it was removed or replaced
   * reuses its earlier row (fingerprints are unique and the row is kept for the audit trail), instead
   * of failing on the unique key.
   */
  private async saveCertificate(tx: Parameters<Parameters<Database['transaction']>[0]>[0], values: typeof signingCertificates.$inferInsert) {
    const same = await tx.query.signingCertificates.findFirst({ where: eq(signingCertificates.fingerprintSha256, values.fingerprintSha256) });
    if (same) {
      if (!same.revokedAt) throw new ConflictException('This certificate is already registered in eSign.');
      await tx.update(signingCertificates).set({ ...values, revokedAt: null, revokeReason: null }).where(eq(signingCertificates.id, same.id));
      return;
    }
    const serialTaken = await tx.query.signingCertificates.findFirst({ where: eq(signingCertificates.serialNumber, values.serialNumber) });
    if (serialTaken) throw new ConflictException('A different certificate with the same serial number is already registered. Tell the IT office.');
    await tx.insert(signingCertificates).values(values);
  }

  /**
   * RISA: a revoked, expired or untrusted certificate is refused and the refusal is kept in the audit
   * log. Written outside any transaction, so it stays even though the request fails.
   */
  private async recordRefusal(who: { actor: AuthUser; meta: RequestMeta; kind: 'organisation' | 'personal' }, reason: string, holder: string | null, documentId?: string) {
    this.log.warn(`GovCA refused a ${who.kind} certificate (${reason})`);
    await this.audit.record({ type: 'govca.certificate_refused', meta: who.meta, actor: who.actor, documentId: documentId ?? null, details: { certificate: who.kind, reason, holder } }).catch((e: Error) => this.log.error(`Refusal not recorded: ${e.message}`));
  }

  /** Times an SDK signing call (RISA expects 0.3 to 1.5 seconds) and records certificate refusals. */
  private async timed(what: 'stamp' | 'personal signature', run: () => Promise<GovcaStampResult>, who: { actor: AuthUser; meta: RequestMeta; kind: 'organisation' | 'personal' }, documentId: string): Promise<GovcaStampResult> {
    const started = Date.now();
    try {
      const r = await run();
      const durationMs = Date.now() - started;
      if (durationMs > SLOW_SIGNING_MS) this.log.warn(`GovCA ${what} of ${documentId} took ${durationMs} ms (RISA expects 300-1500 ms)`);
      return { ...r, durationMs };
    } catch (e) {
      if (e instanceof GovcaError && CERTIFICATE_PROBLEMS.includes(e.code)) await this.recordRefusal(who, e.code, null, documentId);
      throw explain(e);
    }
  }

  async addCertificate(pfx: Buffer | undefined, password: string, by: AuthUser, meta: RequestMeta) {
    const { info, status, x509, fingerprint } = await this.openChecked(pfx, password, { actor: by, meta, kind: 'organisation' });
    if (info.individual) throw explain(new GovcaError('STAMPING_NOT_ALLOWED', 'individual certificate'));
    const replaced = await this.currentCertificate();
    if (replaced?.fingerprintSha256 === fingerprint) throw new ConflictException('This certificate is already the one in use.');
    await this.db.transaction(async (tx) => {
      if (replaced) await tx.update(signingCertificates).set({ revokedAt: new Date(), revokeReason: 'Replaced by a new GovCA certificate' }).where(eq(signingCertificates.id, replaced.id));
      await this.saveCertificate(tx, {
        kind: 'ORGANIZATION_SEAL',
        level: 'GOVCA',
        holderName: info.commonName.slice(0, 160),
        holderEmail: info.email?.slice(0, 254) ?? null,
        serialNumber: x509.serialNumber.toLowerCase(),
        fingerprintSha256: fingerprint,
        certPem: x509.toString(),
        privateKeyEnc: this.crypto.encryptSecret(pfx!.toString('base64'), `govca:${fingerprint}`),
        notBefore: new Date(x509.validFrom),
        notAfter: new Date(x509.validTo),
      });
      const s = await tx.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
      const value: GovcaSettings = { enabled: false, ...((s?.value as GovcaSettings | undefined) ?? {}), addedBy: { id: by.id, name: by.name }, addedAt: new Date().toISOString() };
      await tx.insert(settings).values({ key: SETTINGS_KEY, value, updatedById: by.id }).onConflictDoUpdate({ target: settings.key, set: { value, updatedById: by.id } });
      await this.audit.record(
        {
          type: 'govca.certificate_added',
          meta,
          actor: by,
          details: { holder: info.commonName, issuer: info.issuer, serial: x509.serialNumber, fingerprint, notAfter: new Date(x509.validTo).toISOString(), verdict: status.verdict, replaces: replaced?.fingerprintSha256 ?? null },
        },
        tx,
      );
    });
    return this.status();
  }

  /** Whether staff signers must sign with their own GovCA certificate. */
  async personalRequired(): Promise<boolean> {
    return !!(await this.settings()).personalRequired;
  }

  /** Administrator: require (or stop requiring) staff signers to sign with their GovCA certificate. */
  async setPersonalRequired(required: boolean, by: AuthUser, meta: RequestMeta) {
    if (required) await this.availableSdk(); // the signing software must be there before anyone depends on it
    await this.db.transaction(async (tx) => {
      const s = await tx.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
      const value: GovcaSettings = { enabled: false, ...((s?.value as GovcaSettings | undefined) ?? {}), personalRequired: required };
      await tx.insert(settings).values({ key: SETTINGS_KEY, value, updatedById: by.id }).onConflictDoUpdate({ target: settings.key, set: { value, updatedById: by.id } });
      await this.audit.record({ type: required ? 'govca.personal_required_on' : 'govca.personal_required_off', meta, actor: by }, tx);
    });
    return this.status();
  }

  /**
   * At signing, when certificates are required: the signer's password must open their registered
   * certificate, and GovCA must confirm it is still valid (not revoked or expired). The password is
   * used for this request only. Returns the certificate's fingerprint for the audit entry.
   */
  async confirmPersonalCertificate(person: { id: string; email: string; name: string }, password: string, documentId: string, meta: RequestMeta): Promise<string> {
    const cert = await this.personalCertificate(person.id);
    if (!cert?.privateKeyEnc) throw new UnprocessableEntityException({ message: 'You must sign with your GovCA certificate. Add it under Settings, My signature (the .pfx file from RISA), or ask the sender to let you sign without it.', code: 'GOVCA_CERTIFICATE_REQUIRED' });
    if (cert.notAfter <= new Date()) throw new UnprocessableEntityException({ message: 'This certificate has expired. Please renew it with GovCA before signing, then add the new one under Settings, My signature.', code: 'GOVCA_CERTIFICATE_REQUIRED' });
    const sdk = await this.availableSdk();
    const pfx = Buffer.from(this.crypto.decryptSecret(cert.privateKeyEnc, `govca:${cert.fingerprintSha256}`), 'base64');
    const actor = person as AuthUser;
    await this.authenticateHolder(sdk, pfx, password, { actor, meta, kind: 'personal' }, cert.holderName, documentId, () => this.audit.record({ type: 'govca.personal_password_wrong', meta, actor, documentId }));
    return cert.fingerprintSha256;
  }

  /**
   * RISA's holder authentication (sdk.authenticate), required before signing on someone's behalf: the
   * password must open the certificate and GovCA must confirm it (chain, validity, revocation). A wrong
   * password or a refused certificate is recorded and refused. "Revocation status not confirmed"
   * (AUTHENTICATED_WITH_WARNING) is refused too: eSign does not sign on an unconfirmed certificate.
   */
  private async authenticateHolder(
    sdk: GovcaSdk,
    pfx: Buffer,
    password: string,
    who: { actor: AuthUser; meta: RequestMeta; kind: 'organisation' | 'personal' },
    holder: string,
    documentId: string | undefined,
    onWrongPassword: () => Promise<unknown>,
  ) {
    let r;
    try {
      r = await sdk.authenticate(pfx, password);
    } catch (e) {
      throw this.unexpected(e, 'checking the certificate');
    }
    if (r.status === 'AUTHENTICATED') return;
    if (r.status === 'WRONG_PASSWORD') {
      await onWrongPassword();
      throw explain(new GovcaError('WRONG_PASSWORD', r.message));
    }
    const verdict = r.status === 'AUTHENTICATED_WITH_WARNING' ? 'STATUS_UNKNOWN' : (r.verdict ?? r.status);
    await this.recordRefusal(who, verdict, holder, documentId);
    throw new UnprocessableEntityException({ message: AT_SIGNING[verdict] ?? `GovCA did not accept this certificate (${verdict}).`, code: verdict });
  }

  /**
   * The sender or an administrator lets one staff signer sign without a GovCA certificate (when
   * certificates are required), with a reason kept in the audit log. Only before that person signs.
   */
  async exemptSigner(documentId: string, recipientId: string, reason: string, user: AuthUser, meta: RequestMeta) {
    const doc = await this.db.query.documents.findFirst({ where: eq(documents.id, documentId), with: { recipients: true } });
    if (!doc) throw new NotFoundException('Document not found.');
    if (doc.senderId !== user.id && !user.roles.includes('ADMIN')) throw new ForbiddenException('Only the sender or an administrator can do this.');
    const r = doc.recipients.find((x) => x.id === recipientId);
    if (!r || r.role !== 'SIGNER' || !r.userId) throw new BadRequestException('Only staff signers sign with a GovCA certificate.');
    if (!['WAITING', 'SENT', 'VIEWED'].includes(r.status)) throw new ConflictException(`${r.fullName} has already finished.`);
    if (r.govcaWaivedAt) return { ok: true };
    await this.db.transaction(async (tx) => {
      await tx.update(recipients).set({ govcaWaivedAt: new Date() }).where(eq(recipients.id, r.id));
      await this.audit.record({ type: 'govca.signer_exempted', meta, actor: user, documentId, recipientId: r.id, details: { signer: r.fullName, reason } }, tx);
    });
    return { ok: true };
  }

  /** Lets senders choose the national level (or stops new documents using it; those already sent keep it). */
  async setEnabled(enabled: boolean, by: AuthUser, meta: RequestMeta) {
    const cert = await this.currentCertificate();
    if (enabled && (!cert || cert.notAfter <= new Date())) throw new BadRequestException('Add a valid organisation certificate first.');
    await this.db.transaction(async (tx) => {
      const s = await tx.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });
      const value: GovcaSettings = { ...((s?.value as GovcaSettings | undefined) ?? {}), enabled };
      await tx.insert(settings).values({ key: SETTINGS_KEY, value, updatedById: by.id }).onConflictDoUpdate({ target: settings.key, set: { value, updatedById: by.id } });
      await this.audit.record({ type: enabled ? 'govca.switched_on' : 'govca.switched_off', meta, actor: by, details: { certificate: cert?.fingerprintSha256 ?? null } }, tx);
    });
    return this.status();
  }

  /** Documents everyone has signed that wait for the national stamp, oldest first. */
  async waiting() {
    const rows = await this.db.query.documents.findMany({
      where: eq(documents.status, 'AWAITING_STAMP'),
      orderBy: [asc(documents.completedAt)],
      columns: { id: true, title: true, referenceNo: true, completedAt: true, counterparty: true },
      with: { sender: { columns: { fullName: true } }, documentType: { columns: { name: true } } },
    });
    return rows.map((d) => ({ id: d.id, title: d.title, referenceNo: d.referenceNo, counterparty: d.counterparty, signedAt: d.completedAt, sender: d.sender.fullName, type: d.documentType.name }));
  }

  /**
   * Stamps documents with Ruliba's organisation certificate. The password is checked once, used for
   * this request only and never stored or logged. Each document succeeds or fails on its own.
   */
  async stamp(ids: string[], password: string, by: AuthUser, meta: RequestMeta) {
    const cert = await this.currentCertificate();
    if (!cert || !cert.privateKeyEnc) throw new BadRequestException('No organisation certificate has been added.');
    if (cert.notAfter <= new Date()) throw new UnprocessableEntityException('The organisation certificate has expired. Add the renewed one first.');
    const sdk = await this.availableSdk();
    const pfx = Buffer.from(this.crypto.decryptSecret(cert.privateKeyEnc, `govca:${cert.fingerprintSha256}`), 'base64');
    // RISA: authenticate the holder first; a wrong password or a refused certificate stops here, before any document is touched.
    await this.authenticateHolder(sdk, pfx, password, { actor: by, meta, kind: 'organisation' }, cert.holderName, undefined, () =>
      this.audit.record({ type: 'govca.stamp_password_wrong', meta, actor: by, details: { documents: ids.length } }),
    );

    const results: { id: string; stamped: boolean; message?: string }[] = [];
    for (const id of ids) {
      try {
        await this.finalizer.applyGovcaStamp(
          id,
          {
            certificateFingerprint: cert.fingerprintSha256,
            holder: cert.holderName,
            stamp: (pdf, what) => this.timed('stamp', () => sdk.certify(pdf, pfx, password, `${id}:${what}:${by.id}`), { actor: by, meta, kind: 'organisation' }, id),
          },
          by,
          meta,
        );
        results.push({ id, stamped: true });
      } catch (e) {
        const message = e instanceof StampConflict ? e.message : e instanceof Error && 'getResponse' in e ? (e as Error).message : 'The stamp could not be applied. Try again; if it keeps failing, tell the IT office.';
        if (!(e instanceof StampConflict)) this.log.error(`GovCA stamp of ${id} failed: ${(e as Error).message}`);
        await this.audit.record({ type: 'govca.stamp_failed', meta, actor: by, documentId: id, details: { reason: (e as Error).message.slice(0, 300) } });
        results.push({ id, stamped: false, message });
      }
    }
    return { results, stamped: results.filter((r) => r.stamped).length };
  }

  // ───────────── Personal GovCA certificates (staff) ─────────────

  private personalCertificate(userId: string) {
    return this.db.query.signingCertificates.findFirst({
      where: and(eq(signingCertificates.level, 'GOVCA'), eq(signingCertificates.kind, 'PERSONAL'), eq(signingCertificates.userId, userId), isNull(signingCertificates.revokedAt)),
      orderBy: [desc(signingCertificates.createdAt)],
    });
  }

  /** Whether this person can choose to add a GovCA signature when signing (a registered, unexpired certificate). */
  /** For the signing screen: the person's certificate that can sign now (name and end date), if any. */
  async usablePersonalCertificate(userId: string) {
    const c = await this.personalCertificate(userId);
    return c && c.notAfter > new Date() ? { holderName: c.holderName, notAfter: c.notAfter } : null;
  }

  /** Whether RISA's signing software runs on this server (GovCA signing can be offered). */
  async softwareAvailable(): Promise<boolean> {
    return this.sdk().then(
      () => true,
      () => false,
    );
  }

  async hasUsablePersonalCertificate(userId: string) {
    const c = await this.personalCertificate(userId);
    return !!c && c.notAfter > new Date();
  }

  async myCertificate(user: AuthUser) {
    const c = await this.personalCertificate(user.id);
    return {
      software: (await this.sdk().then(() => true).catch(() => false)) as boolean,
      certificate: c ? { holderName: c.holderName, holderEmail: c.holderEmail, notAfter: c.notAfter, expired: c.notAfter <= new Date(), fingerprintSha256: c.fingerprintSha256, addedAt: c.createdAt } : null,
    };
  }

  /** A staff member registers their own (individual) GovCA certificate. The password is not kept. */
  async addMyCertificate(pfx: Buffer | undefined, password: string, user: AuthUser, meta: RequestMeta) {
    const { info, status, x509, fingerprint } = await this.openChecked(pfx, password, { actor: user, meta, kind: 'personal' });
    if (!info.individual) throw new UnprocessableEntityException("This is an organisation certificate. Add your personal (individual) GovCA certificate here; Ruliba's organisation certificate is managed by the administrator.");
    // RISA's registration without VID: the person is known from their sign-in, so the certificate must be theirs.
    if (!certificateBelongsTo(info, user)) {
      await this.recordRefusal({ actor: user, meta, kind: 'personal' }, 'NOT_THE_HOLDER', info.commonName);
      throw new UnprocessableEntityException({
        message: `This certificate belongs to ${info.commonName}, not to you (${user.name}). Add your own GovCA certificate. If your name is written differently in eSign, ask an administrator to correct it.`,
        code: 'NOT_THE_HOLDER',
      });
    }
    const replaced = await this.personalCertificate(user.id);
    if (replaced?.fingerprintSha256 === fingerprint) throw new ConflictException('This certificate is already the one in use.');
    const taken = await this.db.query.signingCertificates.findFirst({ where: and(eq(signingCertificates.fingerprintSha256, fingerprint), isNull(signingCertificates.revokedAt)) });
    if (taken) throw new ConflictException('This certificate is already registered to someone else in eSign.');
    await this.db.transaction(async (tx) => {
      if (replaced) await tx.update(signingCertificates).set({ revokedAt: new Date(), revokeReason: 'Replaced by the holder' }).where(eq(signingCertificates.id, replaced.id));
      await this.saveCertificate(tx, {
        kind: 'PERSONAL',
        level: 'GOVCA',
        userId: user.id,
        holderName: info.commonName.slice(0, 160),
        holderEmail: info.email?.slice(0, 254) ?? null,
        serialNumber: x509.serialNumber.toLowerCase(),
        fingerprintSha256: fingerprint,
        certPem: x509.toString(),
        privateKeyEnc: this.crypto.encryptSecret(pfx!.toString('base64'), `govca:${fingerprint}`),
        notBefore: new Date(x509.validFrom),
        notAfter: new Date(x509.validTo),
      });
      await this.audit.record(
        { type: 'govca.personal_certificate_added', meta, actor: user, details: { holder: info.commonName, issuer: info.issuer, serial: x509.serialNumber, fingerprint, notAfter: new Date(x509.validTo).toISOString(), verdict: status.verdict, replaces: replaced?.fingerprintSha256 ?? null } },
        tx,
      );
    });
    return this.myCertificate(user);
  }

  async removeMyCertificate(user: AuthUser, meta: RequestMeta) {
    const c = await this.personalCertificate(user.id);
    if (!c) return this.myCertificate(user);
    await this.db.transaction(async (tx) => {
      await tx.update(signingCertificates).set({ revokedAt: new Date(), revokeReason: 'Removed by the holder' }).where(eq(signingCertificates.id, c.id));
      await this.audit.record({ type: 'govca.personal_certificate_removed', meta, actor: user, details: { fingerprint: c.fingerprintSha256 } }, tx);
    });
    return this.myCertificate(user);
  }

  /** Adds the signed-in person's GovCA signature to a finished document waiting for it. */
  async signAsMe(documentId: string, password: string, user: Pick<AuthUser, 'id' | 'email' | 'name'>, meta: RequestMeta, opts: { authenticated?: boolean } = {}) {
    const cert = await this.personalCertificate(user.id);
    if (!cert?.privateKeyEnc) throw new BadRequestException('Add your GovCA certificate first (Settings, My signature).');
    if (cert.notAfter <= new Date()) throw new UnprocessableEntityException('Your GovCA certificate has expired. Add the renewed one under Settings, My signature.');
    const sdk = await this.availableSdk();
    const pfx = Buffer.from(this.crypto.decryptSecret(cert.privateKeyEnc, `govca:${cert.fingerprintSha256}`), 'base64');
    // RISA: authenticate the holder before signing for them (skipped when it was done moments ago, at signing).
    if (!opts.authenticated) {
      await this.authenticateHolder(sdk, pfx, password, { actor: user as AuthUser, meta, kind: 'personal' }, cert.holderName, documentId, () =>
        this.audit.record({ type: 'govca.personal_password_wrong', meta, actor: user as AuthUser, documentId }),
      );
    }
    try {
      return await this.finalizer.applyPersonalSignature(
        documentId,
        user,
        (pdf) => this.timed('personal signature', () => sdk.sign(pdf, pfx, password, `${documentId}:${user.id}`), { actor: user as AuthUser, meta, kind: 'personal' }, documentId),
        { fingerprint: cert.fingerprintSha256, holder: cert.holderName },
        meta,
      );
    } catch (e) {
      if (e instanceof StampConflict) throw new ConflictException(e.message);
      throw e;
    }
  }

  /** The sender or an administrator completes a document without one signer's GovCA signature. */
  async waive(documentId: string, recipientId: string, user: AuthUser, meta: RequestMeta) {
    try {
      await this.finalizer.waivePersonalSignature(documentId, recipientId, user, meta);
    } catch (e) {
      if (e instanceof StampConflict) throw new ConflictException(e.message);
      if (e instanceof WaiveForbidden) throw new ForbiddenException('Only the sender or an administrator can complete the document without it.');
      throw e;
    }
    return { ok: true };
  }
}
