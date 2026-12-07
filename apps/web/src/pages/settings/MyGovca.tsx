import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { api, apiUpload } from '../../api';
import { Dialog, ErrorBox, formatDate, PasswordField } from '../../components/ui';

interface MyGovca {
  software: boolean;
  certificate: { holderName: string; holderEmail: string | null; notAfter: string; expired: boolean; fingerprintSha256: string; addedAt: string } | null;
}

/**
 * Settings → My signature: a staff member's own GovCA (individual) certificate. With it, they may
 * choose, each time they sign, to also add a personal GovCA digital signature. Optional.
 */
export function MyGovcaCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['my-govca'], queryFn: () => api<MyGovca>('/govca/my-certificate') });
  const [adding, setAdding] = useState(false);
  const remove = useMutation({
    mutationFn: () => api<MyGovca>('/govca/my-certificate', { method: 'DELETE' }),
    onSuccess: (d) => qc.setQueryData(['my-govca'], d),
  });
  const c = q.data?.certificate;
  if (q.data && !q.data.software) return null; // RISA's software is not available on this server

  return (
    <section className="panel panel-pad">
      <h2>My GovCA certificate</h2>
      <p className="small muted" style={{ margin: '8px 0 14px' }}>
        Optional. If you hold a personal certificate from Rwanda's national certification authority (RISA's GovCA), add it here. Then, each time you sign, you can choose to also add
        your GovCA digital signature. You type the certificate password when it is added; eSign never keeps it.
      </p>
      <ErrorBox error={q.error ?? remove.error} />
      {c ? (
        <>
          <p>
            <b>{c.holderName}</b>
            <span className="small muted" style={{ display: 'block' }}>
              {c.expired ? 'Expired ' : 'Valid until '}
              {formatDate(c.notAfter).split(',')[0]}, added {formatDate(c.addedAt).split(',')[0]}
            </span>
          </p>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn btn-secondary" onClick={() => setAdding(true)}>
              Replace
            </button>
            <button className="btn-link danger" onClick={() => window.confirm('Remove your GovCA certificate from eSign? You can add it again later.') && remove.mutate()}>
              Remove
            </button>
          </div>
        </>
      ) : (
        q.data && (
          <button className="btn btn-secondary" onClick={() => setAdding(true)}>
            Add my GovCA certificate
          </button>
        )
      )}
      {adding && <AddDialog onClose={() => setAdding(false)} onDone={(d) => { qc.setQueryData(['my-govca'], d); setAdding(false); }} />}
    </section>
  );
}

function AddDialog({ onClose, onDone }: { onClose: () => void; onDone: (d: MyGovca) => void }) {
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
      onDone(await apiUpload<MyGovca>('/govca/my-certificate', form, 'PUT'));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Add my GovCA certificate" onClose={onClose}>
      <form onSubmit={submit}>
        <p className="small">Choose your personal GovCA certificate file (.pfx or .p12) and type its password. eSign asks GovCA to check it. The password is not kept.</p>
        <ErrorBox error={error} />
        <div className="field">
          <label htmlFor="mypfx">Certificate file</label>
          <input id="mypfx" className="input" type="file" accept=".pfx,.p12,application/x-pkcs12" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required />
        </div>
        <PasswordField label="Certificate password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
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
