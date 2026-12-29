import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The part of RISA's GovCA SDK (@risa/pki-signing, https://documentation.govca.rw) that eSign uses,
 * behind a small interface so the rest of the app does not depend on the SDK's types and tests can
 * use a stand-in (the SDK accepts only real GovCA certificates).
 *
 * The SDK is an ES module whose package exports only an "import" entry, so it is loaded with a real
 * dynamic import (TypeScript would turn a plain import() into require() in this CommonJS build).
 */

export interface GovcaCertificateInfo {
  subject: string;
  commonName: string;
  issuer: string;
  serialNumber: string;
  email: string | null;
  notBefore: string;
  notAfter: string;
  /** true = an Individual certificate, which GovCA does not allow to certify (stamp). */
  individual: boolean;
  currentlyValid: boolean;
}

export interface GovcaCertificateStatus {
  verdict: string; // VALID, OWNERSHIP_NOT_PROVEN, EXPIRED, REVOKED, UNTRUSTED, STATUS_UNKNOWN
  valid: boolean;
  detail: string | null;
  certificate: GovcaCertificateInfo;
}

export interface GovcaStampResult {
  document: Buffer;
  /** false = the PDF already carried a signature and only got an approval signature. */
  certified: boolean;
  padesLevel: string | null;
  signingTime: string | null;
  timestampSource: string | null;
  /** How long the SDK call took (measured by GovcaService; RISA expects 300-1500 ms). */
  durationMs?: number;
}

/** RISA's holder check before signing for someone: password + GovCA status in one call. */
export interface GovcaAuthResult {
  /** AUTHENTICATED, AUTHENTICATED_WITH_WARNING (revocation not confirmed), WRONG_PASSWORD or DENIED. */
  status: string;
  message: string;
  /** The certificate verdict (VALID, REVOKED, EXPIRED, UNTRUSTED, STATUS_UNKNOWN), when the password was right. */
  verdict: string | null;
}

/** One signature as RISA's verify() judges it. */
export interface GovcaVerifiedSignature {
  type: string | null;
  /** VALID, VALID_WITH_LATER_CHANGES or INVALID. */
  status: string | null;
  signatureValid: boolean;
  /** The chain validates against GovCA and the certificate is not revoked. */
  certificateTrusted: boolean;
  trustReason: string | null;
  signerName: string | null;
  signingTime: string | null;
  signingTimeSource: string | null;
}

/** RISA's verdict on a whole PDF (sdk.verify): its accept gate is allValid && documentTrusted. */
export interface GovcaVerifyReport {
  allValid: boolean;
  documentTrusted: boolean;
  containsCertification: boolean;
  /** Plain-English verdict, ready to show. */
  message: string | null;
  signatures: GovcaVerifiedSignature[];
}

export interface GovcaSdk {
  version(): Promise<{ engine: string; runtime: string }>;
  /** The certificate inside a PKCS#12 file (DER). Throws WRONG_PASSWORD when the password does not open it. */
  certificateDer(pfx: Buffer, password: string): Buffer;
  inspect(pfx: Buffer, password: string): Promise<GovcaCertificateInfo>;
  /** Asks GovCA: ownership, validity, chain and revocation. */
  check(pfx: Buffer, password: string): Promise<GovcaCertificateStatus>;
  /** Certifying (DocMDP) signature with an organisation certificate: must be the PDF's first signature. */
  certify(document: Buffer, pfx: Buffer, password: string, signerId: string): Promise<GovcaStampResult>;
  /** Approval signature with a personal (individual) certificate, added after any existing signatures. */
  sign(document: Buffer, pfx: Buffer, password: string, signerId: string): Promise<GovcaStampResult>;
  /** RISA's login step before signing on someone's behalf: password, then GovCA chain, validity and revocation. */
  authenticate(pfx: Buffer, password: string): Promise<GovcaAuthResult>;
  /** RISA's check of every signature in a PDF (integrity, GovCA trust, revocation, timestamps). */
  verify(pdf: Buffer): Promise<GovcaVerifyReport>;
  /** An RFC 3161 timestamp token (DER) over `data` from RISA's central timestamp authority. */
  timestamp(data: Buffer): Promise<Buffer>;
}

/** A failure reported by the SDK, with RISA's stable code (WRONG_PASSWORD, CERTIFICATE_REVOKED, ...). */
export class GovcaError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const importModule = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<Record<string, unknown>>;

type SdkVerificationReport = {
  allValid?: boolean;
  verificationSummary?: { documentTrusted?: boolean; containsCertification?: boolean; verificationMessage?: string };
  signatures?: {
    signatureType?: string;
    verificationStatus?: string;
    signatureValid?: boolean;
    certificateTrusted?: boolean;
    trustDecision?: { reason?: string };
    signerName?: string;
    signingTime?: string;
    signingTimeSource?: string;
  }[];
};

type SdkModule = {
  SigningClient: new (config?: Record<string, unknown>) => {
    version(): Promise<{ engine: string; runtime: string }>;
    inspect(p: { pfx: Uint8Array; password: string }): Promise<GovcaCertificateInfo>;
    checkCertificate(p: { pfx: Uint8Array; password: string }): Promise<GovcaCertificateStatus>;
    certify(p: { document: Uint8Array; pfx: Uint8Array; password: string; options?: Record<string, unknown> }): Promise<GovcaStampResult>;
    sign(p: { document: Uint8Array; pfx: Uint8Array; password: string; options?: Record<string, unknown> }): Promise<GovcaStampResult>;
    authenticate(p: { pfx: Uint8Array; password: string }): Promise<{ status: string; message: string; certificate?: { verdict?: string } }>;
    verify(document: Uint8Array, fileName?: string): Promise<SdkVerificationReport>;
    timestamp(data: Uint8Array): Promise<{ token: Uint8Array }>;
  };
  Pfx: { load(pfx: Uint8Array, password: string): { certificate(): { der: Uint8Array } } };
  SigningError: new (...a: never[]) => Error & { code: string };
  configureLogging(o: { rootLevel: string }): void;
};

/** Turns the SDK's SigningError into a GovcaError; anything else is passed on unchanged. */
function translate(mod: SdkModule, e: unknown): unknown {
  return e instanceof mod.SigningError ? new GovcaError(e.code, e.message) : e;
}

/**
 * Loads RISA's SDK. Strict policies: a stamp without RISA's trusted timestamp or without current
 * revocation data is refused rather than produced (it would be weaker evidence).
 */
export async function loadGovcaSdk(workDirectory: string): Promise<GovcaSdk> {
  const mod = (await importModule('@risa/pki-signing')) as unknown as SdkModule;
  mod.configureLogging({ rootLevel: 'WARN' });
  mkdirSync(workDirectory, { recursive: true });
  const client = new mod.SigningClient({ workDirectory, onTsaFailure: 'FAIL', onCrlMissing: 'FAIL', networkTimeoutMs: 10_000 });
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw translate(mod, e);
    }
  };
  return {
    version: () => wrap(() => client.version()),
    certificateDer(pfx, password) {
      try {
        return Buffer.from(mod.Pfx.load(new Uint8Array(pfx), password).certificate().der);
      } catch (e) {
        throw translate(mod, e);
      }
    },
    inspect: (pfx, password) => wrap(() => client.inspect({ pfx: new Uint8Array(pfx), password })),
    check: (pfx, password) => wrap(() => client.checkCertificate({ pfx: new Uint8Array(pfx), password })),
    certify: (document, pfx, password, signerId) =>
      wrap(async () => {
        const r = await client.certify({
          document: new Uint8Array(document),
          pfx: new Uint8Array(pfx),
          password,
          // Invisible: every page already names the document, and PDF readers show the certification in
          // their signature panel. allowPrint keeps the file printable (a locked file cannot be printed).
          options: { visible: false, allowPrint: true, signerId },
        });
        return { ...r, document: Buffer.from(r.document) };
      }),
    sign: (document, pfx, password, signerId) =>
      wrap(async () => {
        // Invisible approval signature: the person's drawn signature is already on the page; PDF readers
        // list this one, with the holder's GovCA certificate and RISA's timestamp, in their signature panel.
        const r = await client.sign({ document: new Uint8Array(document), pfx: new Uint8Array(pfx), password, options: { visible: false, signerId } });
        return { ...r, document: Buffer.from(r.document) };
      }),
    authenticate: (pfx, password) =>
      wrap(async () => {
        const r = await client.authenticate({ pfx: new Uint8Array(pfx), password });
        return { status: r.status, message: r.message, verdict: r.certificate?.verdict ?? null };
      }),
    verify: (pdf) =>
      wrap(async () => {
        const r = await client.verify(new Uint8Array(pdf), 'document.pdf');
        return {
          allValid: !!r.allValid,
          documentTrusted: !!r.verificationSummary?.documentTrusted,
          containsCertification: !!r.verificationSummary?.containsCertification,
          message: r.verificationSummary?.verificationMessage ?? null,
          signatures: (r.signatures ?? []).map((x) => ({
            type: x.signatureType ?? null,
            status: x.verificationStatus ?? null,
            signatureValid: !!x.signatureValid,
            certificateTrusted: !!x.certificateTrusted,
            trustReason: x.trustDecision?.reason ?? null,
            signerName: x.signerName ?? null,
            signingTime: x.signingTime ?? null,
            signingTimeSource: x.signingTimeSource ?? null,
          })),
        };
      }),
    timestamp: (data) => wrap(async () => Buffer.from((await client.timestamp(new Uint8Array(data))).token)),
  };
}

/**
 * For the long-term validation data of seals timestamped by RISA's TSA: the GovCA anchors bundled with
 * RISA's engine (production RootCA and GovCA; the "Dev" test anchors are left out) and the engine's
 * LDAP reader, since the GovCA root publishes its revocation list on ldap.govca.rw only.
 */
export function govcaChainSources(): { issuers: () => Promise<Buffer[]>; ldap: (url: string) => Promise<Buffer> } {
  let anchors: Promise<Buffer[]> | null = null;
  return {
    issuers: () =>
      (anchors ??= (async () => {
        const dir = join(dirname(require.resolve('@risa/pki-signing-engine/package.json')), 'resources', 'trustCerts');
        return readdirSync(dir)
          .filter((f) => /\.(der|cer|crt)$/i.test(f))
          .map((f) => readFileSync(join(dir, f)));
      })()),
    ldap: async (url) => {
      const mod = (await importModule('@risa/pki-signing-engine/core/ldap/ldap')) as unknown as {
        ldapFetchValues(url: string, attributes: string[], timeoutMs: number): Promise<Uint8Array[]>;
      };
      const attrs = ['certificateRevocationList;binary', 'certificateRevocationList', 'authorityRevocationList;binary', 'authorityRevocationList'];
      const [first] = await mod.ldapFetchValues(url, attrs, 10_000);
      if (!first?.length) throw new Error(`No revocation list at ${url}`);
      return Buffer.from(first);
    },
  };
}

/**
 * One SDK per process (RISA: the engine settings are process-wide), shared by the GovCA service, the
 * seal (RISA's timestamp) and the public check. A failed load is retried after a minute.
 */
let shared: Promise<GovcaSdk> | null = null;
export function sharedGovcaSdk(workDirectory: string): Promise<GovcaSdk> {
  if (!shared) {
    shared = loadGovcaSdk(workDirectory).catch((e) => {
      setTimeout(() => (shared = null), 60_000).unref();
      throw e;
    });
  }
  return shared;
}

/** Tests: the SDK accepts only real GovCA certificates, so they use a stand-in. */
export function useSharedGovcaSdk(sdk: GovcaSdk) {
  shared = Promise.resolve(sdk);
}
