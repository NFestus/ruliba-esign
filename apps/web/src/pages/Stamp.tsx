import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Empty, ErrorBox, formatDate, PageHead, PasswordField } from '../components/ui';
import { useGovcaStatus } from './settings/Govca';

interface Waiting {
  id: string;
  title: string;
  referenceNo: string | null;
  counterparty: string | null;
  signedAt: string | null;
  sender: string;
  type: string;
}

interface StampResult {
  results: { id: string; stamped: boolean; message?: string }[];
  stamped: number;
}

/**
 * National level: documents everyone has signed that wait for Ruliba's GovCA stamp. An administrator
 * types the organisation certificate password (never stored) to stamp the ones chosen.
 */
export function StampPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['govca-waiting'], queryFn: () => api<Waiting[]>('/govca/waiting') });
  const status = useGovcaStatus();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<StampResult | null>(null);

  const rows = q.data ?? [];
  const all = rows.length > 0 && rows.every((r) => chosen.has(r.id));
  const toggle = (id: string) => setChosen((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const titles = new Map(rows.map((r) => [r.id, r.title]));

  async function stamp(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const r = await api<StampResult>('/govca/stamp', { body: { documentIds: [...chosen], password } });
      setResult(r);
      // Keep the ones that failed chosen, so they can be tried again.
      setChosen(new Set(r.results.filter((x) => !x.stamped).map((x) => x.id)));
      setPassword('');
      void qc.invalidateQueries({ queryKey: ['govca-waiting'] });
      void qc.invalidateQueries({ queryKey: ['govca-status'] });
      void qc.invalidateQueries({ queryKey: ['documents'] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const cert = status.data?.certificate;
  return (
    <>
      <PageHead
        title="Documents to stamp"
        intro="Everyone has signed these documents at the national level. Apply Ruliba's GovCA stamp to complete them; everyone involved then receives the signed copy."
      />
      <ErrorBox error={q.error} />
      {result && (
        <div className={`alert ${result.stamped === result.results.length ? 'alert-ok' : 'alert-warn'}`} role="status">
          {result.stamped} of {result.results.length} {result.results.length === 1 ? 'document' : 'documents'} stamped and completed.
          {result.results
            .filter((r) => !r.stamped)
            .map((r) => (
              <div key={r.id} className="small" style={{ marginTop: 6 }}>
                <b>{titles.get(r.id)}</b>: {r.message}
              </div>
            ))}
        </div>
      )}
      {q.data && rows.length === 0 ? (
        <section className="panel">
          <Empty title="Nothing to stamp">Documents appear here when everyone has signed one at the national level.</Empty>
        </section>
      ) : (
        <form onSubmit={stamp} className="stack">
          <section className="panel">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 36 }}>
                    <input type="checkbox" aria-label="Choose all" checked={all} onChange={() => setChosen(all ? new Set() : new Set(rows.map((r) => r.id)))} />
                  </th>
                  <th>Document</th>
                  <th>Sent by</th>
                  <th>Everyone signed</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} onClick={() => toggle(r.id)} style={{ cursor: 'pointer' }}>
                    <td>
                      <input type="checkbox" aria-label={`Choose ${r.title}`} checked={chosen.has(r.id)} onChange={() => toggle(r.id)} onClick={(e) => e.stopPropagation()} />
                    </td>
                    <td>
                      <b>{r.title}</b>
                      <span className="small muted" style={{ display: 'block' }}>
                        {[r.referenceNo, r.type, r.counterparty].filter(Boolean).join(', ')}
                      </span>
                    </td>
                    <td className="small">{r.sender}</td>
                    <td className="small">{formatDate(r.signedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="panel panel-pad">
            <h2>Apply the stamp</h2>
            <p className="small muted" style={{ margin: '8px 0 14px' }}>
              {cert ? (
                <>
                  Certificate: <b>{cert.holderName}</b>, valid until {formatDate(cert.notAfter).split(',')[0]}.{' '}
                </>
              ) : (
                <>
                  No organisation certificate yet: <Link to="/settings/signing">add it under Settings</Link>.{' '}
                </>
              )}
              The password is used for this stamp only and is not kept.
            </p>
            <ErrorBox error={error} />
            <PasswordField label="Certificate password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
            <button className="btn btn-primary" disabled={busy || !chosen.size || !password || !cert}>
              {busy ? 'Stamping…' : `Stamp ${chosen.size || ''} ${chosen.size === 1 ? 'document' : 'documents'}`}
            </button>
          </section>
        </form>
      )}
    </>
  );
}
