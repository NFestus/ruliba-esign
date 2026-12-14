import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, apiBytes } from '../../api';
import { useAuth } from '../../auth';
import { ADMIN_DELETABLE, DeleteDocumentDialog } from '../../components/DeleteDocument';
import { useFolders } from '../../components/Folders';
import { Dialog, ErrorBox } from '../../components/ui';
import { DocRow } from './types';

/** Finished documents can be archived; the rest must be cancelled (or, for drafts, deleted) first. */
export const ARCHIVABLE = ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'];

/** The signed copy once completed, otherwise the PDF being signed. */
export async function downloadPdf(d: { id: string; title: string; status: string }) {
  const signed = d.status === 'COMPLETED';
  const bytes = await apiBytes(`/documents/${d.id}/files/${signed ? 'signed' : 'prepared'}?download=1`);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const name = `${d.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'document'}${signed ? ' (signed)' : ''}.pdf`;
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Favourite, archive and bring back, for one or more documents. */
export function useListActions() {
  const qc = useQueryClient();
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['documents'] });
    void qc.invalidateQueries({ queryKey: ['folders'] });
  };
  const favorite = useMutation({ mutationFn: ({ id, favorite }: { id: string; favorite: boolean }) => api(`/documents/${id}/favorite`, { method: 'PUT', body: { favorite } }), onSuccess: done });
  const archive = useMutation({
    mutationFn: async ({ ids, archived }: { ids: string[]; archived: boolean }) => {
      for (const id of ids) await api(`/documents/${id}/archive`, { method: 'PUT', body: { archived } });
    },
    onSuccess: done,
  });
  return { favorite, archive };
}

/** Move one or more documents into one of my folders (or out of every folder). */
export function MoveDialog({ ids, onClose, onMoved }: { ids: string[]; onClose: () => void; onMoved?: () => void }) {
  const qc = useQueryClient();
  const folders = useFolders();
  const [folderId, setFolderId] = useState('');
  const move = useMutation({
    mutationFn: async () => {
      for (const id of ids) await api(`/documents/${id}/folder`, { method: 'PUT', body: { folderId: folderId || null } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['documents'] });
      void qc.invalidateQueries({ queryKey: ['folders'] });
      onMoved?.();
      onClose();
    },
  });
  return (
    <Dialog title={ids.length === 1 ? 'Move to folder' : `Move ${ids.length} documents to a folder`} onClose={onClose}>
      <p style={{ marginBottom: 12 }}>Folders are yours alone. Moving a document never changes who can see it.</p>
      <ErrorBox error={move.error ?? folders.error} />
      <div className="field">
        <label htmlFor="move-to">Folder</label>
        <select id="move-to" className="input" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
          <option value="">Not in a folder</option>
          {folders.data?.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        {folders.data && !folders.data.length && <span className="hint">You have no folders yet. Make one with + New folder on Documents.</span>}
      </div>
      <div className="row-end">
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={move.isPending} onClick={() => move.mutate()}>
          Move
        </button>
      </div>
    </Dialog>
  );
}

/** The "⋯" menu at the end of a document row. */
export function RowMenu({ d, onError }: { d: DocRow; onError: (e: unknown) => void }) {
  const { hasRole, user } = useAuth();
  const navigate = useNavigate();
  const { favorite, archive } = useListActions();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<'move' | 'delete' | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const item = (label: string, run: () => void, danger = false) => (
    <button
      role="menuitem"
      className={`row-menu-item${danger ? ' danger' : ''}`}
      onClick={() => {
        setOpen(false);
        run();
      }}
    >
      {label}
    </button>
  );
  const canDownload = d.status !== 'AWAITING_STAMP' && d.status !== 'AWAITING_SIGNATURES';

  return (
    <div className="row-menu" ref={box}>
      <button className="icon-btn" aria-label={`Actions for ${d.title}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div className="row-menu-list" role="menu">
          {item('View', () => navigate(`/documents/${d.id}`))}
          {d.status === 'DRAFT' && d.senderId === user?.id && item('Edit', () => navigate(`/documents/${d.id}/prepare`))}
          {item('Move to folder', () => setDialog('move'))}
          {item(d.favorite ? 'Remove from favourites' : 'Favourite', () => favorite.mutate({ id: d.id, favorite: !d.favorite }, { onError }))}
          {ARCHIVABLE.includes(d.status) && item(d.archived ? 'Bring back to my lists' : 'Archive', () => archive.mutate({ ids: [d.id], archived: !d.archived }, { onError }))}
          {canDownload && item('Download PDF', () => downloadPdf(d).catch(onError))}
          {hasRole('ADMIN') && ADMIN_DELETABLE.includes(d.status) && item('Delete', () => setDialog('delete'), true)}
        </div>
      )}
      {dialog === 'move' && <MoveDialog ids={[d.id]} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && <DeleteDocumentDialog doc={d} onClose={() => setDialog(null)} onDeleted={() => setDialog(null)} />}
    </div>
  );
}
