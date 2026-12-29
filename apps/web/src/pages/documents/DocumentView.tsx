import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, apiBytes } from '../../api';
import { useAuth } from '../../auth';
import { Dialog, ErrorBox, Field, formatDate, PasswordField } from '../../components/ui';
import { eventLabel, FILE_LABEL, RECIPIENT_STATUS, SIGNER_COLOURS } from '../../labels';
import { StatusBadge } from './DocumentTable';
import { FolderSelect } from '../../components/Folders';
import { ADMIN_DELETABLE, DeleteDocumentDialog } from '../../components/DeleteDocument';
import { IconDownload } from '../../components/icons';
import { DocFile, DocumentDetail } from './types';
import { useGovcaStatus } from '../settings/Govca';

async function download(id: string, kind: string, file: DocFile) {
  const bytes = await apiBytes(`/documents/${id}/files/${kind}?download=1`);
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
  const a = Object.assign(document.createElement('a'), { href: url, download: file.fileName });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const APPROVAL_STATUS: Record<string, string> = {
  WAITING: 'Waiting for the earlier approval',
  SENT: 'Asked to approve',
  VIEWED: 'Asked to approve',
  COMPLETED: 'Approved',
  CANCELLED: 'Cancelled',
};

const money = (v: string | null, c: string | null) => (v === null ? null : `${new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(Number(v))} ${c ?? ''}`.trim());

export function DocumentViewPage() {
  const { id } = useParams<{ id: string }>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, hasRole } = useAuth();
  const q = useQuery({ queryKey: ['document', id], queryFn: () => api<DocumentDetail>(`/documents/${id}`) });
  const [voiding, setVoiding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [reason, setReason] = useState('');
  const [approving, setApproving] = useState<'approve' | 'return' | null>(null);
  const [comment, setComment] = useState('');
  const [notice, setNotice] = useState<string | null>(params.get('sent') ? 'Sent. The first signers have been emailed.' : null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['document', id] });
    void qc.invalidateQueries({ queryKey: ['documents'] });
  };

  const voidM = useMutation({
    mutationFn: () => api(`/documents/${id}/void`, { body: { reason } }),
    onSuccess: () => {
      setVoiding(false);
      setNotice('Cancelled. Everyone who had the link was told, and the links no longer work.');
      refresh();
    },
  });
  const [govcaSigning, setGovcaSigning] = useState(false);
  const [exempting, setExempting] = useState<{ id: string; fullName: string } | null>(null);
  const govcaStatus = useGovcaStatus();
  const waiveM = useMutation({
    mutationFn: (rid: string) => api(`/govca/documents/${id}/recipients/${rid}/complete-without`, { body: {} }),
    onSuccess: () => refresh(),
  });
  const resendM = useMutation({
    mutationFn: (rid: string) => api(`/documents/${id}/recipients/${rid}/resend`, { body: {} }),
    onSuccess: (_d, rid) => {
      setNotice(`A new link was emailed to ${q.data?.recipients.find((r) => r.id === rid)?.fullName}. The old one no longer works.`);
      refresh();
    },
  });
  const approveM = useMutation({
    mutationFn: () =>
      approving === 'approve'
        ? api(`/documents/${id}/approve`, { body: { comment: comment.trim() || null } })
        : api(`/documents/${id}/return`, { body: { reason: comment.trim() } }),
    onSuccess: () => {
      setNotice(approving === 'approve' ? 'Approved. The next person has been told.' : 'Returned to the sender with your reason.');
      setApproving(null);
      setComment('');
      refresh();
    },
  });
  const deleteM = useMutation({
    mutationFn: () => api(`/documents/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      navigate('/documents', { replace: true });
    },
  });

  const archiveM = useMutation({
    mutationFn: (archived: boolean) => api<{ archived: boolean }>(`/documents/${id}/archive`, { method: 'PUT', body: { archived } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      if (r.archived) navigate('/documents', { replace: true, state: { notice: 'Archived. It is hidden from your lists; find it under Archived.' } });
      else {
        setNotice('Back in your lists.');
        refresh();
      }
    },
  });

  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data;
  if (!d) return <p className="muted">Opening the document…</p>;

  const me = d.recipients.find((r) => r.role === 'SIGNER' && (r.userId === user?.id || r.email === user?.email));
  const myTurn = d.status === 'IN_PROGRESS' && me && ['SENT', 'VIEWED'].includes(me.status);
  // While a national-level document waits for the GovCA stamp, its files are not final and cannot be downloaded.
  const final = !d.purgedAt && d.status !== 'AWAITING_STAMP' && d.status !== 'AWAITING_SIGNATURES';
  const govcaPending = d.recipients.filter((r) => r.govcaRequestedAt && !r.govcaSignedAt && !r.govcaWaivedAt);
  const signed = final ? (d.files.find((f) => f.kind === 'SEALED') ?? d.files.find((f) => f.kind === 'SIGNED')) : undefined;
  const certificate = final ? d.files.find((f) => f.kind === 'CERTIFICATE') : undefined;
  const docOnly = final ? d.files.find((f) => f.kind === 'DOCUMENT_ONLY') : undefined;
  const signers = d.recipients.filter((r) => r.role === 'SIGNER');
  const approvers = d.recipients.filter((r) => r.role === 'APPROVER');
  const myApproval = d.status === 'PENDING_APPROVAL' && approvers.find((r) => r.userId === user?.id && ['SENT', 'VIEWED'].includes(r.status));
  const value = money(d.contractValue, d.currency);
  const done = signers.filter((s) => s.status === 'COMPLETED').length;
  const events = [...d.events].filter((e) => e.type !== 'document.file_opened').reverse();

  return (
    <div className="doc-view">
      {notice && <div className="alert alert-ok" role="status">{notice}</div>}
      {d.status === 'AWAITING_SIGNATURES' && (
        <div className="alert alert-info" role="status">
          Everyone has signed. {govcaPending.map((r) => r.fullName).join(', ')} chose to add a GovCA digital signature; the document is complete, and sent to everyone, once
          it is added.
          {govcaPending.some((r) => r.userId === user?.id) && (
            <div style={{ marginTop: 10 }}>
              <button className="btn btn-primary" onClick={() => setGovcaSigning(true)}>
                Add my GovCA signature
              </button>
            </div>
          )}
        </div>
      )}
      {exempting && <ExemptDialog documentId={d.id} recipient={exempting} onClose={() => setExempting(null)} onDone={() => { setExempting(null); refresh(); }} />}
      {govcaSigning && <GovcaSignDialog documentId={d.id} onClose={() => setGovcaSigning(false)} onDone={() => { setGovcaSigning(false); refresh(); }} />}
      <ErrorBox error={waiveM.error} />
      {d.status === 'AWAITING_STAMP' && (
        <div className="alert alert-info" role="status">
          Everyone has signed. This document is at the national level (GovCA): it is complete once an administrator applies Ruliba's GovCA stamp. Everyone then receives the signed copy by
          email.{hasRole('ADMIN') && (<> <Link to="/stamp">Stamp it now</Link></>)}
        </div>
      )}
      <ErrorBox error={voidM.error ?? resendM.error ?? deleteM.error} />
      {myApproval && (
        <div className="alert alert-warn approval-ask">
          <span>
            <b>Your approval is needed</b>{/\(([^)]+)\)$/.exec(myApproval.fullName) ? ` as ${/\(([^)]+)\)$/.exec(myApproval.fullName)![1]}` : ''}. Read the document, then approve it or send it back to {d.sender.fullName} with what to change.
          </span>
          <span className="row">
            <button className="btn btn-secondary" onClick={() => setApproving('return')}>
              Return for changes
            </button>
            <button className="btn btn-primary" onClick={() => setApproving('approve')}>
              Approve
            </button>
          </span>
        </div>
      )}
      <div className="page-head">
        <div>
          <h1>{d.title}</h1>
          <span className="zigzag" aria-hidden="true" />
          <div className="row">
            <StatusBadge status={d.status} />
            {d.referenceNo && <span className="ref">{d.referenceNo}</span>}
            <span className="muted small">
              {d.documentType.name}, {d.department.name}, from {d.sender.fullName}
            </span>
          </div>
        </div>
        <div className="row">
          {myTurn && (
            <Link className="btn btn-primary" to={`/documents/${d.id}/sign`}>
              Sign now
            </Link>
          )}
          {certificate && (
            <button className="btn btn-secondary" title="The certificate of completion on its own" onClick={() => download(d.id, 'certificate', certificate)}>
              <IconDownload /> Certificate
            </button>
          )}
          {docOnly && (
            <button className="btn btn-secondary" title="The signed document without the certificate of completion" onClick={() => download(d.id, 'document', docOnly)}>
              <IconDownload /> Document only
            </button>
          )}
          {signed && (
            <button className="btn btn-primary" title="The signed document with its Document ID on every page and the certificate of completion at the end" onClick={() => download(d.id, 'signed', signed)}>
              <IconDownload /> Signed PDF
            </button>
          )}
          {d.status === 'DRAFT' && d.isSender && (
            <>
              <Link className="btn btn-primary" to={`/documents/${d.id}/prepare`}>
                Continue preparing
              </Link>
              <button className="btn btn-danger" onClick={() => window.confirm('Delete this draft? This cannot be undone.') && deleteM.mutate()}>
                Delete draft
              </button>
            </>
          )}
          {!d.archived && ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'].includes(d.status) && (
            <button
              className="btn btn-secondary"
              title="Hide this document from your lists. Nothing is deleted, and other people still see it."
              disabled={archiveM.isPending}
              onClick={() => window.confirm('Archive this document? It will be hidden from your lists. Nothing is deleted: you can find it under All documents → Archived and bring it back at any time.') && archiveM.mutate(true)}
            >
              Archive
            </button>
          )}
          {hasRole('ADMIN') && ADMIN_DELETABLE.includes(d.status) && (
            <button className="btn btn-danger" onClick={() => setDeleting(true)}>
              Delete document
            </button>
          )}
          {['IN_PROGRESS', 'PENDING_APPROVAL'].includes(d.status) && d.isSender && (
            <button className="btn btn-danger" onClick={() => setVoiding(true)}>
              Cancel document
            </button>
          )}
        </div>
      </div>

      {d.status === 'DECLINED' && (
        <div className="alert alert-error">
          {signers.find((s) => s.status === 'DECLINED')?.fullName} declined: “{signers.find((s) => s.status === 'DECLINED')?.declineReason}”. To continue, correct the document and send a new one.
        </div>
      )}
      {archiveM.error && <ErrorBox error={archiveM.error} />}
      {deleting && (
        <DeleteDocumentDialog
          doc={d}
          onClose={() => setDeleting(false)}
          onDeleted={() => navigate('/documents', { replace: true, state: { notice: `“${d.title}” was deleted.` } })}
        />
      )}
      {d.archived && (
        <div className="alert alert-info row" style={{ justifyContent: 'space-between' }}>
          <span>You archived this document, so it is hidden from your lists. Nothing was deleted.</span>
          <button className="btn btn-secondary" disabled={archiveM.isPending} onClick={() => archiveM.mutate(false)}>
            Bring back to my lists
          </button>
        </div>
      )}
      {d.status === 'VOIDED' && <div className="alert alert-warn">Cancelled by the sender: “{d.voidReason}”.</div>}
      {d.status === 'EXPIRED' && <div className="alert alert-warn">The signing links expired before everyone signed. To continue, send a new document.</div>}
      {d.purgedAt && <div className="alert alert-warn">The files of this document were deleted at the end of its retention period ({formatDate(d.purgedAt)}). The record and fingerprints remain.</div>}
      {d.status === 'PENDING_APPROVAL' && !myApproval && (
        <div className="alert alert-info">Waiting for internal approval. Signers are emailed once everyone below has approved; the reference number is given then.</div>
      )}

      <div className="doc-grid">
        <div className="stack">
        {approvers.length > 0 && (
          <section className="panel">
            <div className="panel-head">
              <h2>Approval</h2>
              <span className="muted small">
                {approvers.filter((a) => a.status === 'COMPLETED').length} of {approvers.length} approved
              </span>
            </div>
            <ol className="timeline-people">
              {approvers.map((r) => (
                <li key={r.id}>
                  <span className="person-step" style={{ background: r.status === 'COMPLETED' ? 'var(--ok)' : 'var(--line)' }}>
                    {r.status === 'COMPLETED' ? '✓' : r.stepOrder}
                  </span>
                  <div>
                    <b>{r.fullName}</b> <span className="muted small">{r.email}</span>
                    <div className="small">
                      <span className={r.status === 'COMPLETED' ? 'ok' : ''}>{APPROVAL_STATUS[r.status] ?? r.status}</span>
                      {r.completedAt && <span className="muted">, {formatDate(r.completedAt)}</span>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}
        <section className="panel">
          <div className="panel-head">
            <h2>People</h2>
            {d.status !== 'DRAFT' && signers.length > 0 && (
              <span className="muted small">
                {done} of {signers.length} signed
              </span>
            )}
          </div>
          <ol className="timeline-people">
            {[...signers, ...d.recipients.filter((r) => r.role === 'CC')].map((r, i) => (
              <li key={r.id}>
                <span className="person-step" style={{ background: r.role === 'SIGNER' ? SIGNER_COLOURS[signers.indexOf(r) % SIGNER_COLOURS.length] : 'var(--line)' }}>
                  {r.role === 'CC' ? 'cc' : d.routingMode === 'PARALLEL' ? '•' : r.stepOrder}
                </span>
                <div>
                  <b>{r.fullName}</b> <span className="muted small">{r.email}</span>
                  {!r.isExternal && <span className="badge" style={{ marginLeft: 6 }}>Staff</span>}
                  <div className="small">
                    {r.role === 'CC' ? (
                      'Gets the signed copy'
                    ) : (
                      <>
                        <span className={r.status === 'COMPLETED' ? 'ok' : r.status === 'DECLINED' ? 'danger' : ''}>{RECIPIENT_STATUS[r.status] ?? r.status}</span>
                        {r.completedAt && <span className="muted">, {formatDate(r.completedAt)}</span>}
                        {!r.completedAt && r.viewedAt && <span className="muted">, opened {formatDate(r.viewedAt)}</span>}
                        {!r.completedAt && !r.viewedAt && r.sentAt && <span className="muted">, {formatDate(r.sentAt)}</span>}
                      </>
                    )}
                  </div>
                  {r.govcaWaivedAt && !r.govcaRequestedAt && <div className="small muted">Allowed to sign without a GovCA certificate</div>}
                  {govcaStatus.data?.personalRequired && r.role === 'SIGNER' && !r.isExternal && !r.govcaWaivedAt && ['WAITING', 'SENT', 'VIEWED'].includes(r.status) && (d.isSender || hasRole('ADMIN')) && (
                    <button className="btn-link small" onClick={() => setExempting(r)}>
                      Let sign without a GovCA certificate
                    </button>
                  )}
                  {r.govcaRequestedAt && (
                    <div className="small">
                      GovCA signature:{' '}
                      {r.govcaSignedAt ? (
                        <span className="ok">added {formatDate(r.govcaSignedAt)}</span>
                      ) : r.govcaWaivedAt ? (
                        <span className="muted">document completed without it ({formatDate(r.govcaWaivedAt)})</span>
                      ) : (
                        <span>waiting for {r.userId === user?.id ? 'you' : r.fullName}</span>
                      )}
                      {d.status === 'AWAITING_SIGNATURES' && !r.govcaSignedAt && !r.govcaWaivedAt && (d.isSender || hasRole('ADMIN')) && (
                        <button
                          className="btn-link small"
                          style={{ marginLeft: 8 }}
                          disabled={waiveM.isPending}
                          onClick={() => window.confirm(`Complete the document without ${r.fullName}'s GovCA signature? Their signature on the page stays; this is recorded in the activity log.`) && waiveM.mutate(r.id)}
                        >
                          Complete without it
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {d.isSender && d.status === 'IN_PROGRESS' && ['SENT', 'VIEWED'].includes(r.status) && (
                  <button className="btn-link small" onClick={() => resendM.mutate(r.id)} disabled={resendM.isPending}>
                    Send link again
                  </button>
                )}
                {i < signers.length - 1 && <span className="sr-only">then</span>}
              </li>
            ))}
            {!signers.length && <li className="muted">No signers yet.</li>}
          </ol>
        </section>
        </div>

        <section className="panel panel-pad">
          <h2>Details</h2>
          <dl className="facts">
            {d.counterparty && (
              <>
                <dt>Supplier or partner</dt>
                <dd>{d.counterparty}</dd>
              </>
            )}
            {value && (
              <>
                <dt>Contract value</dt>
                <dd>{value}</dd>
              </>
            )}
            <dt>Sent</dt>
            <dd>{formatDate(d.sentAt)}</dd>
            <dt>Links stop working</dt>
            <dd>{formatDate(d.expiresAt)}</dd>
            {d.completedAt && (
              <>
                <dt>Completed</dt>
                <dd>{formatDate(d.completedAt)}</dd>
              </>
            )}
            <dt>Order</dt>
            <dd>{{ SEQUENTIAL: 'One after another', PARALLEL: 'All at once', MIXED: 'In groups' }[d.routingMode]}</dd>
            <dt>My folder</dt>
            <dd>
              <FolderSelect documentId={d.id} value={d.myFolderId} onChange={(f) => qc.setQueryData(['document', id], { ...d, myFolderId: f })} />
            </dd>
            <dt>Reminders</dt>
            <dd>{d.reminderEveryDays ? `Every ${d.reminderEveryDays} days until signed` : 'Off'}</dd>
          </dl>
          <h3 style={{ marginTop: 18 }}>Files</h3>
          <ul className="files">
            {d.files.map((f) => (
              <li key={f.id}>
                {d.purgedAt ? (
                  <span>{FILE_LABEL[f.kind] ?? f.kind}</span>
                ) : (
                  <button className="btn-link" onClick={() => download(d.id, f.kind.toLowerCase(), f)}>
                    {FILE_LABEL[f.kind] ?? f.kind}
                  </button>
                )}
                <span className="small muted">
                  {(f.sizeBytes / 1024).toFixed(0)} KB{f.pageCount ? `, ${f.pageCount} pages` : ''}
                </span>
                <span className="mono muted fingerprint" title="SHA-256 fingerprint">
                  {f.sha256.slice(0, 16)}…
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="panel">
        <div className="panel-head">
          <h2>Activity</h2>
          <span className="muted small">Every step, with time and IP address. This record cannot be changed.</span>
        </div>
        <table className="table">
          <tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td className="small" style={{ whiteSpace: 'nowrap' }}>
                  {formatDate(e.occurredAt)}
                </td>
                <td>
                  {eventLabel(e.type, e.details)}
                  {e.type === 'recipient.declined' && <span className="muted">: “{String(e.details.reason ?? '')}”</span>}
                  {e.type === 'document.voided' && <span className="muted">: “{String(e.details.reason ?? '')}”</span>}
                  {e.type === 'approval.returned' && <span className="muted">: “{String(e.details.reason ?? '')}”</span>}
                  {e.type === 'approval.approved' && e.details.comment ? <span className="muted">: “{String(e.details.comment)}”</span> : null}
                </td>
                <td className="small">{e.actorName ?? e.actorEmail ?? (typeof e.details.name === 'string' ? `To ${e.details.name}` : 'System')}</td>
                <td className="small mono muted">{e.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {approving && (
        <Dialog title={approving === 'approve' ? 'Approve this document?' : 'Return for changes?'} onClose={() => setApproving(null)}>
          <p style={{ marginBottom: 12 }}>
            {approving === 'approve'
              ? approvers.filter((a) => a.status !== 'COMPLETED').length > 1
                ? 'The next approver is asked straight away.'
                : 'You are the last approver: the document gets its reference number and goes to the signers.'
              : `The document goes back to ${d.sender.fullName} as a draft. They correct it and send it again, and approval starts over.`}
          </p>
          <ErrorBox error={approveM.error} />
          <Field label={approving === 'approve' ? 'Comment (optional)' : 'What needs to change?'} id="cmt" hint={approving === 'approve' ? 'Kept in the activity record.' : `Sent to ${d.sender.fullName}.`}>
            <textarea id="cmt" className="input" rows={3} value={comment} maxLength={500} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <div className="row-end">
            <button className="btn btn-secondary" onClick={() => setApproving(null)}>
              Back
            </button>
            <button
              className={approving === 'approve' ? 'btn btn-primary' : 'btn btn-danger'}
              disabled={approveM.isPending || (approving === 'return' && comment.trim().length < 3)}
              onClick={() => approveM.mutate()}
            >
              {approving === 'approve' ? 'Approve' : 'Return for changes'}
            </button>
          </div>
        </Dialog>
      )}
      {voiding && (
        <Dialog title="Cancel this document?" onClose={() => setVoiding(false)}>
          <p style={{ marginBottom: 12 }}>Signing stops for everyone. People who were invited are told, and their links stop working. Signatures already given stay in the record.</p>
          <ErrorBox error={voidM.error} />
          <Field label="Why are you cancelling it?" id="why" hint="Sent to the signers.">
            <textarea id="why" className="input" rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="row-end">
            <button className="btn btn-secondary" onClick={() => setVoiding(false)}>
              Keep it
            </button>
            <button className="btn btn-danger" disabled={reason.trim().length < 3 || voidM.isPending} onClick={() => voidM.mutate()}>
              Cancel document
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

/** The sender or an administrator lets one staff signer sign without a GovCA certificate, with a reason. */
function ExemptDialog({ documentId, recipient, onClose, onDone }: { documentId: string; recipient: { id: string; fullName: string }; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => api(`/govca/documents/${documentId}/recipients/${recipient.id}/exempt`, { body: { reason: reason.trim() } }), onSuccess: onDone });
  return (
    <Dialog title={`Let ${recipient.fullName} sign without a GovCA certificate?`} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          m.mutate();
        }}
      >
        <p className="small">They will sign with their eSign signature only. The reason is kept in the activity log.</p>
        <ErrorBox error={m.error} />
        <Field label="Reason" id="exempt-reason" hint="For example: certificate not yet issued by RISA.">
          <input id="exempt-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
        </Field>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={m.isPending || reason.trim().length < 5}>
            Allow
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** The signed-in person types their GovCA certificate password to add their digital signature. */
function GovcaSignDialog({ documentId, onClose, onDone }: { documentId: string; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/govca/documents/${documentId}/sign`, { body: { password } });
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }
  return (
    <Dialog title="Add my GovCA signature" onClose={onClose}>
      <form onSubmit={submit}>
        <p className="small">Your GovCA digital signature is added to the finished document, with RISA's trusted timestamp. Type your certificate password; eSign does not keep it.</p>
        <ErrorBox error={error} />
        <PasswordField label="Certificate password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !password}>
            {busy ? 'Signing…' : 'Add my signature'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
