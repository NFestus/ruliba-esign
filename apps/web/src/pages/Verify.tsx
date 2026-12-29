import { DragEvent, ReactNode, useRef, useState } from 'react';
import { ApiError } from '../api';
import { formatDate, PageHead } from '../components/ui';

interface Result {
  match: boolean;
  sha256: string;
  kind?: string;
  sealed?: boolean;
  title?: string;
  referenceNo?: string | null;
  completedAt?: string | null;
  signers?: { fullName: string; completedAt: string | null }[];
  signatures?: Signature[];
  changedAfterLastSignature?: boolean;
  allGood?: boolean;
  /** RISA's own check (GovCA signatures, or signatures our records do not know). */
  govca?: { message: string | null; documentTrusted: boolean; allValid: boolean; certified: boolean } | null;
}

interface Signature {
  kind: 'signature' | 'document timestamp';
  signer: string | null;
  issuer: string | null;
  trusted: boolean;
  trustedAs: string | null;
  intact: boolean;
  problem: string | null;
  signedAt: string | null;
  timeSource: string | null;
  timestampAuthority: string | null;
  certificateValidAtSigning: boolean | null;
  certificateValidUntil: string | null;
  locked: string | null;
}

function Check({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  return (
    <li className={ok === false ? 'sig-check bad' : ok ? 'sig-check good' : 'sig-check'}>
      <span aria-hidden="true">{ok === false ? '✗' : ok ? '✓' : '–'}</span> {children}
    </li>
  );
}

/**
 * Each digital signature in the file, checked on its own (RISA PKI guidelines): the signature is
 * cryptographically valid, the signed part is unchanged, the certificate is trusted, and it was
 * valid when the signature was made.
 */
function SignatureList({ result }: { result: Result }) {
  const sigs = result.signatures ?? [];
  return (
    <div style={{ marginTop: 16 }}>
      <h3>Digital signatures in this file</h3>
      {sigs.length === 0 ? (
        <p className="small muted">This file carries no digital signature.</p>
      ) : (
        <ol className="sig-list">
          {sigs.map((s, i) => (
            <li key={i}>
              <b>{s.kind === 'document timestamp' ? `Timestamp by ${s.signer ?? 'unknown authority'}` : (s.signer ?? 'Unknown signer')}</b>
              {s.trustedAs && s.kind === 'signature' && <span className="muted small"> · {s.trustedAs}</span>}
              <ul className="sig-checks">
                <Check ok={s.intact}>{s.intact ? 'Signature is valid and the signed content has not been changed' : (s.problem ?? 'Signature is not valid')}</Check>
                {s.kind === 'signature' && (
                  <Check ok={s.trusted}>{s.trusted ? 'Certificate is trusted' : `Certificate is not one Ruliba Clays trusts${s.issuer ? ` (issued by ${s.issuer})` : ''}`}</Check>
                )}
                {s.kind === 'signature' && (
                  <Check ok={s.certificateValidAtSigning}>
                    {s.certificateValidAtSigning === null
                      ? 'Signing time unknown, so the certificate dates cannot be checked'
                      : s.certificateValidAtSigning
                        ? 'Certificate was valid when the signature was made'
                        : 'Certificate was not valid when the signature was made (expired, not yet valid or revoked)'}
                  </Check>
                )}
                <Check ok={s.signedAt ? true : null}>
                  {s.signedAt ? `Signed ${formatDate(s.signedAt)}${s.timeSource === 'trusted timestamp' ? ` (trusted timestamp${s.timestampAuthority ? ` from ${s.timestampAuthority}` : ''})` : " (signer's own clock)"}` : 'No signing time'}
                </Check>
                {s.locked && <Check ok>Locked: {s.locked}</Check>}
              </ul>
            </li>
          ))}
        </ol>
      )}
      {result.govca && (
        <p className={`small govca-verdict ${result.govca.allValid && result.govca.documentTrusted ? 'ok' : 'danger'}`}>
          <b>RISA GovCA check:</b> {result.govca.message ?? (result.govca.allValid && result.govca.documentTrusted ? 'All signatures are valid and trusted.' : 'Not all signatures are valid and trusted.')}
        </p>
      )}
      {result.changedAfterLastSignature && (
        <div className="alert alert-error" role="alert">
          Something other than validation data was added to this file after its last signature. Treat it as changed.
        </div>
      )}
    </div>
  );
}

/**
 * "Check a document". Public: a supplier, bank or court can confirm that a PDF is exactly a copy
 * signed through Ruliba Clays eSign. The file is only fingerprinted; it is not kept.
 */
export function VerifyPanel() {
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function check(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/verify', { method: 'POST', body: form, headers: { 'x-esign-csrf': '1' }, credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(res.status, body.message ?? 'The check did not work. Try again.');
      setResult(body as Result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void check(e.dataTransfer.files[0]);
  };

  return (
    <div className="verify-wrap stack">
      <section className={`drop${over ? ' over' : ''}`} onDragOver={(e) => (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={onDrop}>
        <p style={{ marginBottom: 12 }}>Drop the signed PDF here, or</p>
        <button className="btn btn-primary" onClick={() => input.current?.click()} disabled={busy}>
          {busy ? 'Checking…' : 'Choose a PDF'}
        </button>
        <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => void check(e.target.files?.[0])} />
        <p className="small muted" style={{ marginTop: 12 }}>
          The file is not kept: its fingerprint is compared with our records and its digital signatures are checked.
        </p>
      </section>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {result && (
        <section className="panel panel-pad" aria-live="polite">
          {result.match ? (
            <div className="verdict good">
              <span className="mark" aria-hidden="true">✓</span>
              <div>
                <h2>This is a genuine {result.kind} from Ruliba Clays eSign</h2>
                <p>It has not been changed since it was {result.sealed ? 'signed and sealed' : 'signed'}.</p>
                <dl className="facts" style={{ marginTop: 12 }}>
                  <dt>Document</dt>
                  <dd>{result.title}</dd>
                  <dt>Reference</dt>
                  <dd>{result.referenceNo ?? 'None'}</dd>
                  <dt>Completed</dt>
                  <dd>{formatDate(result.completedAt)}</dd>
                  <dt>Signed by</dt>
                  <dd>
                    {result.signers?.map((s) => (
                      <div key={s.fullName}>
                        {s.fullName} <span className="muted small">{formatDate(s.completedAt)}</span>
                      </div>
                    ))}
                  </dd>
                </dl>
                <SignatureList result={result} />
              </div>
            </div>
          ) : (
            <div className="verdict bad">
              <span className="mark" aria-hidden="true">!</span>
              <div>
                <h2>No match</h2>
                <p>
                  This file is not a copy signed through Ruliba Clays eSign, or it has been changed since (even re-saving or printing to PDF changes it). Ask the sender for the copy
                  they received by email, or contact sign@ruliba.com.
                </p>
                {(result.signatures?.length ?? 0) > 0 && <SignatureList result={result} />}
              </div>
            </div>
          )}
          <p className="mono small muted fingerprint" style={{ marginTop: 14, wordBreak: 'break-all' }}>
            Fingerprint (SHA-256): {result.sha256}
          </p>
        </section>
      )}
      <p className="small muted">
        Signed copies also carry Ruliba Clays' digital seal, which PDF readers show in their signature panel. To have Adobe Reader show it as trusted, add the{' '}
        <a href="/api/verify/authority-certificate">Ruliba Clays eSign Authority certificate</a> to its trusted certificates.
      </p>
    </div>
  );
}

export function VerifyPage() {
  return (
    <>
      <PageHead title="Check a document" intro="Upload a signed PDF to confirm it is exactly the copy that was signed, with nothing changed." />
      <VerifyPanel />
    </>
  );
}
