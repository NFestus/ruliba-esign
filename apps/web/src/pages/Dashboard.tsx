import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SVGProps, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { IconCheck, IconEdit, IconPlus, IconSend, IconSignHere } from '../components/icons';
import { ErrorBox, PageHead } from '../components/ui';
import { downloadPdf } from './documents/DocActions';
import { DocumentTable, FILTERS, FilterKey, StatusBadge } from './documents/DocumentTable';
import { DocRow } from './documents/types';
import { Folder, FolderDialog, useFolders } from '../components/Folders';

const TILES: { key: FilterKey; label: string; count: 'waiting' | 'progress' | 'completed' | 'drafts'; Icon: (p: SVGProps<SVGSVGElement>) => JSX.Element }[] = [
  { key: 'waiting', label: 'Waiting for you', count: 'waiting', Icon: IconSignHere },
  { key: 'progress', label: 'In progress', count: 'progress', Icon: IconSend },
  { key: 'completed', label: 'Completed', count: 'completed', Icon: IconCheck },
  { key: 'drafts', label: 'Drafts', count: 'drafts', Icon: IconEdit },
];

const shortDate = (d: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Kigali' }).format(new Date(d));

/** The latest documents, one line each, with the main link and a download. */
function RecentDocuments({ filter }: { filter: FilterKey }) {
  const { user } = useAuth();
  const docs = useQuery({ queryKey: ['documents', filter, '', ''], queryFn: () => api<DocRow[]>(`/documents?filter=${filter}&q=`) });
  const [error, setError] = useState<unknown>(null);
  const label = FILTERS.find((f) => f.key === filter)?.label;
  return (
    <section aria-labelledby="recent-h">
      <div className="recent-head">
        <h2 id="recent-h">{filter === 'all' ? 'Recent documents' : label}</h2>
        <Link to="/documents" className="btn-link">
          View all →
        </Link>
      </div>
      <ErrorBox error={docs.error ?? error} />
      <div className="panel">
        <ul className="recent">
          {docs.data?.slice(0, 8).map((d) => {
            const draft = d.status === 'DRAFT' && d.senderId === user?.id;
            const canDownload = d.status !== 'AWAITING_STAMP' && d.status !== 'AWAITING_SIGNATURES';
            return (
              <li key={d.id}>
                <span className="date">{shortDate(d.updatedAt)}</span>
                <Link className="title" to={`/documents/${d.id}`}>
                  {d.title}
                </Link>
                {d.myAction === 'approve' ? <span className="badge badge-warn">Your approval</span> : d.waitingForMe ? <span className="badge badge-warn">Waiting for you</span> : <StatusBadge status={d.status} />}
                <span className="links">
                  {d.waitingForMe && d.myAction === 'sign' ? (
                    <Link className="btn-link" to={`/documents/${d.id}/sign`}>
                      Sign
                    </Link>
                  ) : draft ? (
                    <Link className="btn-link" to={`/documents/${d.id}/prepare`}>
                      Edit
                    </Link>
                  ) : (
                    <Link className="btn-link" to={`/documents/${d.id}`}>
                      View
                    </Link>
                  )}
                  {canDownload && (
                    <button className="btn-link" onClick={() => downloadPdf(d).catch(setError)}>
                      Download
                    </button>
                  )}
                </span>
              </li>
            );
          })}
          {docs.data && !docs.data.length && <li className="muted">Nothing here yet.</li>}
          {docs.isLoading && <li className="muted">Loading…</li>}
        </ul>
      </div>
    </section>
  );
}

export function DashboardPage() {
  const { user, hasRole } = useAuth();
  const [filter, setFilter] = useState<FilterKey>('all');
  const counts = useQuery({ queryKey: ['documents', 'counts'], queryFn: () => api<Record<string, number>>('/documents/counts') });
  const firstName = user?.fullName.split(' ')[0];

  return (
    <>
      <PageHead
        title="Dashboard"
        intro={`Welcome, ${firstName}. Track every document from draft to signed.`}
        action={
          hasRole('SENDER') && (
            <Link to="/documents/new" className="btn btn-primary">
              <IconPlus /> New document
            </Link>
          )
        }
      />
      <div className="tiles">
        {TILES.map((t) => (
          <button key={t.key} className={`tile tile-${t.key}`} aria-pressed={filter === t.key} onClick={() => setFilter(filter === t.key ? 'all' : t.key)}>
            <b>{counts.data?.[t.count] ?? '–'}</b>
            <span>{t.label}</span>
            <i className="tile-icon">
              <t.Icon />
            </i>
          </button>
        ))}
      </div>
      <RecentDocuments filter={filter} />
    </>
  );
}

export function DocumentsPage() {
  const { hasRole } = useAuth();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [folderId, setFolderId] = useState<string>('');
  const notice = (useLocation().state as { notice?: string } | null)?.notice;
  const [dialog, setDialog] = useState<Folder | 'new' | null>(null);
  const folders = useFolders();
  const current = folders.data?.find((f) => f.id === folderId);
  const remove = useMutation({
    mutationFn: (f: Folder) => api(`/folders/${f.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setFolderId('');
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void qc.invalidateQueries({ queryKey: ['documents'] });
    },
  });
  return (
    <>
      <PageHead
        title="Documents"
        intro="Everything you have sent, signed or been sent. File them in your own folders."
        action={
          hasRole('SENDER') && (
            <Link to="/documents/new" className="btn btn-primary">
              <IconPlus /> New document
            </Link>
          )
        }
      />
      {notice && <div className="alert alert-ok" role="status">{notice}</div>}
      <section className="panel" aria-label="Folders" style={{ marginBottom: 16, paddingBottom: 14 }}>
        <div className="folders" role="group" aria-label="Folders">
          <button className="pill" aria-pressed={folderId === ''} onClick={() => setFolderId('')}>
            All documents
          </button>
          <button className="pill" aria-pressed={folderId === 'none'} onClick={() => setFolderId('none')}>
            Not in a folder
          </button>
          {folders.data?.map((f) => (
            <button key={f.id} className="pill folder-pill" aria-pressed={folderId === f.id} onClick={() => setFolderId(f.id)}>
              {f.name} <small>{f.documentCount}</small>
            </button>
          ))}
          <button className="btn-link small" onClick={() => setDialog('new')}>
            + New folder
          </button>
          {current && (
            <span className="row" style={{ marginLeft: 'auto', gap: 12 }}>
              <button className="btn-link small" onClick={() => setDialog(current)}>
                Rename
              </button>
              <button
                className="btn-link small danger"
                onClick={() => window.confirm(`Delete the folder "${current.name}"? Its documents are not deleted; they stay under All documents.`) && remove.mutate(current)}
              >
                Delete folder
              </button>
            </span>
          )}
        </div>
      </section>
      <DocumentTable filter={filter} onFilter={setFilter} extraFilters folderId={folderId || undefined} />
      {dialog && <FolderDialog folder={dialog === 'new' ? undefined : dialog} onClose={() => setDialog(null)} onSaved={(f) => dialog === 'new' && setFolderId(f.id)} />}
    </>
  );
}
