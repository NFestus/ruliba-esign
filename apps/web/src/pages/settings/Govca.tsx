import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, apiUpload } from '../../api';
import { useAuth } from '../../auth';
import { Dialog, ErrorBox, formatDate, PasswordField } from '../../components/ui';

export interface GovcaStatus {
  enabled: boolean;
  software?: { installed: boolean; version: string | null; problem: string | null };
  certificate?: {
    holderName: string;
    holderEmail: string | null;
    serialNumber: string;
    fingerprintSha256: string;
    notBefore: string;
    notAfter: string;
    expired: boolean;
    addedBy: string | null;
    addedAt: string;
  } | null;
  waiting?: number;
  /** Staff signers must sign with their own GovCA certificate (.pfx and password). */
  personalRequired?: boolean;
}

export const useGovcaStatus = (enabled = true) => useQuery({ queryKey: ['govca-status'], queryFn: () => api<GovcaStatus>('/govca/status'), enabled, staleTime: 30_000 });

function Step({ n, done, title, children }: { n: number; done: boolean; title: string; children: React.ReactNode }) {
  return (
    <li className={done ? 'done' : 'todo'}>
      <span className="govca-dot" aria-hidden="true">{done ? '✓' : n}</span>
      <b>{title}</b>
      <span className="small muted">{children}</span>
      <span className="sr-only">{done ? '(done)' : '(to do)'}</span>
    </li>
  );
}

/** Settings → national level (RISA GovCA): signing software, organisation certificate, switched on. */
export function GovcaPanel() {
  const { hasRole } = useAuth();
  const admin = hasRole('ADMIN');
  const qc = useQueryClient();
  const q = useGovcaStatus();
  const [adding, setAdding] = useState(false);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api<GovcaStatus>('/govca/enabled', { method: 'PUT', body: { enabled } }),
    onSuccess: (s) => qc.setQueryData(['govca-status'], s),
  });
  const required = useMutation({
    mutationFn: (on: boolean) => api<GovcaStatus>('/govca/personal-required', { method: 'PUT', body: { required: on } }),
    onSuccess: (st) => qc.setQueryData(['govca-status'], st),
  });
  const s = q.data;
  const cert = s?.certificate;
  const certOk = !!cert && !cert.expired;

  return (
    <section className="panel panel-pad govca">
      <div className="govca-intro">
        <h2>
          National level (GovCA) <span className={`badge ${s?.enabled ? 'badge-ok' : ''}`}>{s?.enabled ? 'On' : 'Off'}</span>
        </h2>
        <p className="muted">
          Documents certified with Ruliba's organisation certificate from Rwanda's national certification authority (RISA's GovCA), recognised by law and by any PDF reader. When
          Ruliba holds its certificate, add it here and switch it on. Documents at this level wait, after the last signature, for an administrator to apply the stamp.
        </p>
      </div>
      <div>
        <ErrorBox error={q.error ?? toggle.error} />
        {s && (
          <ol className="govca-steps">
            <Step n={1} done={!!s.software?.installed} title="Signing software">
              {s.software?.installed ? `RISA's GovCA software is installed (version ${s.software.version})` : 'Not available on the server. Tell the IT office.'}
            </Step>
            <Step n={2} done={certOk} title="Organisation certificate">
              {cert ? (
                <>
                  {cert.holderName}
                  {cert.addedBy ? `, added by ${cert.addedBy}` : ''}
                  <br />
                  {cert.expired ? 'Expired ' : 'Valid until '}
                  {formatDate(cert.notAfter).split(',')[0]}
                </>
              ) : (
                'Not added yet'
              )}
            </Step>
            <Step n={3} done={s.enabled} title="Switched on">
              Then senders can choose the national level
            </Step>
          </ol>
        )}
        {s && admin && (
          <div className="govca-actions">
            <label className={`switch ${!certOk ? 'disabled' : ''}`}>
              <input type="checkbox" role="switch" checked={s.enabled} disabled={!certOk || toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
              <span className="switch-track" aria-hidden="true" />
              Switch on to let senders choose the national level
            </label>
            <button className="btn-link" onClick={() => setAdding(true)} disabled={!s.software?.installed}>
              {cert ? 'Replace the certificate' : 'Add the organisation certificate'}
            </button>
          </div>
        )}
        {s && admin && (
          <div className="govca-required">
            <h3>Staff signatures</h3>
            <ErrorBox error={required.error} />
            <label className={`switch ${!s.software?.installed ? 'disabled' : ''}`}>
              <input
                type="checkbox"
                role="switch"
                checked={!!s.personalRequired}
                disabled={!s.software?.installed || required.isPending}
                onChange={(e) =>
                  (!e.target.checked || window.confirm('From now on, every staff signer must add their own GovCA certificate (Settings, My signature) and type its password to sign. Staff without one cannot sign until the sender or an administrator lets them. Switch on?')) &&
                  required.mutate(e.target.checked)
                }
              />
              <span className="switch-track" aria-hidden="true" />
              Staff must sign with their GovCA certificate (.pfx file and password)
            </label>
            <p className="small muted" style={{ marginTop: 6 }}>
              Each staff member adds the certificate RISA gave them once, under Settings, My signature; they type its password every time they sign. Outside signers (suppliers, customers) sign as before. Switch this on only once staff have their certificates.
            </p>
          </div>
        )}
        {s && admin && !!s.waiting && (
          <p className="alert alert-info" style={{ marginTop: 14 }}>
            {s.waiting} {s.waiting === 1 ? 'document is' : 'documents are'} waiting for the national stamp. <Link to="/stamp">Stamp them</Link>
          </p>
        )}
        {cert && (
          <p className="small muted mono" style={{ marginTop: 12, wordBreak: 'break-all' }}>
            Fingerprint (SHA-256): {cert.fingerprintSha256.match(/.{1,2}/g)?.join(':').toUpperCase()}
          </p>
        )}
      </div>
      {adding && <AddCertificateDialog replacing={!!cert} onClose={() => setAdding(false)} onDone={(st) => { qc.setQueryData(['govca-status'], st); setAdding(false); }} />}
    </section>
  );
}

function AddCertificateDialog({ replacing, onClose, onDone }: { replacing: boolean; onClose: () => void; onDone: (s: GovcaStatus) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('password', password);
      form.append('file', file);
      onDone(await apiUpload<GovcaStatus>('/govca/certificate', form, 'PUT'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={replacing ? 'Replace the organisation certificate' : 'Add the organisation certificate'} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="small">
          Choose Ruliba's GovCA <b>organisation</b> certificate file (.pfx or .p12) and type its password. eSign opens it, asks GovCA to check it, then keeps the file encrypted.
          <b> The password is not kept:</b> you will type it each time you stamp documents.
        </p>
        <ErrorBox error={error} />
        <div className="field">
          <label htmlFor="pfx">Certificate file</label>
          <input id="pfx" className="input" type="file" accept=".pfx,.p12,application/x-pkcs12" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required />
        </div>
        <PasswordField label="Certificate password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
        {replacing && <p className="small muted">Documents already stamped keep the old certificate. New stamps use this one.</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !file || !password}>
            {busy ? 'Checking with GovCA…' : 'Check and add'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
