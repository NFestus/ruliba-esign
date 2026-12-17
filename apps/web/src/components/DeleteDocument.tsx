import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { DOC_STATUS } from '../labels';
import { Dialog, ErrorBox, Field, formatDate } from './ui';

/** Statuses an administrator may delete. Completed documents go only through the retention review. */
export const ADMIN_DELETABLE = ['VOIDED', 'DECLINED', 'EXPIRED'];

/** Administrators: permanently delete an unfinished document, with a reason that goes into the activity log. */
export function DeleteDocumentDialog({ doc, onClose, onDeleted }: { doc: { id: string; title: string }; onClose: () => void; onDeleted: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const del = useMutation({
    mutationFn: () => api(`/cleanup/documents/${doc.id}/delete`, { body: { reason: reason.trim() } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      void qc.invalidateQueries({ queryKey: ['cleanup'] });
      onDeleted();
    },
  });
  return (
    <Dialog title="Delete this document?" onClose={onClose}>
      <p style={{ marginBottom: 12 }}>
        “{doc.title}” and its files are deleted for good and disappear from everyone's lists. This cannot be undone. The activity log keeps a record of what it was, who deleted it
        and why.
      </p>
      <ErrorBox error={del.error} />
      <Field label="Reason" id="del-why" hint="For example: sent by mistake, duplicate, test document.">
        <textarea id="del-why" className="input" rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="row-end">
        <button className="btn btn-secondary" onClick={onClose}>
          Keep it
        </button>
        <button className="btn btn-danger" disabled={reason.trim().length < 5 || del.isPending} onClick={() => del.mutate()}>
          Delete for good
        </button>
      </div>
    </Dialog>
  );
}

/** Who may delete a document from their lists: anyone their own draft, administrators cancelled, declined and expired ones. */
export function canDeleteFromList(d: { status: string; senderId: string }, userId: string | undefined, isAdmin: boolean) {
  return (d.status === 'DRAFT' && d.senderId === userId) || (isAdmin && ADMIN_DELETABLE.includes(d.status));
}

/** Delete one or more documents from the list. Drafts go at once; anything else needs a reason for the activity log. */
export function DeleteFromListDialog({ docs, onClose, onDeleted }: { docs: { id: string; title: string; status: string }[]; onClose: () => void; onDeleted: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const needsReason = docs.some((d) => d.status !== 'DRAFT');
  const del = useMutation({
    mutationFn: async () => {
      for (const d of docs) {
        if (d.status === 'DRAFT') await api(`/documents/${d.id}`, { method: 'DELETE' });
        else await api(`/cleanup/documents/${d.id}/delete`, { body: { reason: reason.trim() } });
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void qc.invalidateQueries({ queryKey: ['cleanup'] });
    },
    onSuccess: onDeleted,
  });
  const one = docs.length === 1;
  return (
    <Dialog title={one ? (docs[0].status === 'DRAFT' ? 'Delete this draft?' : 'Delete this document?') : `Delete ${docs.length} documents?`} onClose={onClose}>
      <p style={{ marginBottom: 12 }}>
        {one ? `“${docs[0].title}” and its files are` : 'These documents and their files are'} deleted for good. This cannot be undone.
        {needsReason && ' They disappear from everyone’s lists; the activity log keeps a record of what was deleted, who deleted it and why.'}
      </p>
      {!one && (
        <ul className="small" style={{ margin: '0 0 12px', paddingLeft: 18 }}>
          {docs.map((d) => (
            <li key={d.id}>
              {d.title} <span className="muted">({DOC_STATUS[d.status]?.label ?? d.status})</span>
            </li>
          ))}
        </ul>
      )}
      <ErrorBox error={del.error} />
      {needsReason && (
        <Field label="Reason" id="del-many-why" hint="For example: sent by mistake, duplicate, test document.">
          <textarea id="del-many-why" className="input" rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
        </Field>
      )}
      <div className="row-end">
        <button className="btn btn-secondary" onClick={onClose}>
          Keep {one ? 'it' : 'them'}
        </button>
        <button className="btn btn-danger" disabled={(needsReason && reason.trim().length < 5) || del.isPending} onClick={() => del.mutate()}>
          Delete for good
        </button>
      </div>
    </Dialog>
  );
}

interface Candidate {
  id: string;
  title: string;
  status: string;
  reference_no: string | null;
  updated_at: string;
  sender_name: string;
}

/** Reports page, administrators only: unfinished documents that may be deleted. */
export function CleanupPanel() {
  const list = useQuery({ queryKey: ['cleanup'], queryFn: () => api<Candidate[]>('/cleanup/documents') });
  const [deleting, setDeleting] = useState<Candidate | null>(null);
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Delete unfinished documents</h2>
        <span className="muted small">Cancelled, declined and expired documents, and drafts nobody has changed for 30 days. Signed documents are never listed here.</span>
      </div>
      <ErrorBox error={list.error} />
      <table className="table">
        <tbody>
          {list.data?.map((d) => (
            <tr key={d.id}>
              <td>
                {d.title}
                <span className="sub small muted" style={{ display: 'block' }}>
                  {d.reference_no ? `${d.reference_no}, ` : ''}from {d.sender_name}
                </span>
              </td>
              <td className="small">
                {DOC_STATUS[d.status]?.label ?? d.status}, last changed {formatDate(d.updated_at)}
              </td>
              <td style={{ textAlign: 'right' }}>
                <button className="btn btn-danger btn-sm" onClick={() => setDeleting(d)}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
          {list.data && !list.data.length && (
            <tr>
              <td className="muted">Nothing to clean up.</td>
            </tr>
          )}
        </tbody>
      </table>
      {deleting && <DeleteDocumentDialog doc={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
    </section>
  );
}
