import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReactNode, useEffect, useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { vi } from 'vitest';
import { applySession } from './api';
import { AuthProvider, useAuth } from './auth';
import { DocumentViewPage } from './pages/documents/DocumentView';
import { DocumentTable } from './pages/documents/DocumentTable';

const me = { id: 'u1', email: 'buyer@ruliba.com', fullName: 'Grace Buyer', jobTitle: null, departmentId: null, roles: ['SENDER'], mfaEnabled: false, mfaMethod: null, mfaRequired: false, mustChangePassword: false };
let session = { accessToken: 't', expiresIn: 600, idleExpiresAt: new Date(Date.now() + 1_800_000).toISOString(), sessionExpiresAt: new Date(Date.now() + 43_200_000).toISOString(), idleMinutes: 30, user: me };

const doc = (over: object = {}) => ({
  id: 'd1',
  myFolderId: null,
  archived: false,
  title: 'Supply agreement',
  status: 'COMPLETED',
  referenceNo: 'RC/PRO/2026/001',
  sensitivity: 'INTERNAL',
  routingMode: 'SEQUENTIAL',
  locale: 'en',
  counterparty: null,
  contractValue: null,
  currency: null,
  reminderEveryDays: null,
  purgedAt: null,
  emailSubject: null,
  emailMessage: null,
  expiresAt: null,
  sentAt: '2026-12-01T08:00:00Z',
  completedAt: '2026-12-02T08:00:00Z',
  voidReason: null,
  createdAt: '2026-12-01T08:00:00Z',
  updatedAt: '2026-12-02T08:00:00Z',
  isSender: true,
  documentType: { code: 'FRM', name: 'Form', requiresApproval: false },
  signatureLevel: 'PLATFORM',
  department: { code: 'PRO', name: 'Procurement' },
  sender: { id: 'u1', fullName: 'Grace Buyer', email: 'buyer@ruliba.com' },
  recipients: [],
  fields: [],
  files: [],
  events: [],
  ...over,
});

function serve(routes: Record<string, () => unknown>, calls: { url: string; method?: string; body?: unknown }[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (u.includes('/auth/refresh')) return new Response(JSON.stringify(session), { status: 200 });
      const key = Object.keys(routes).find((k) => u.endsWith(k));
      return new Response(JSON.stringify(key ? routes[key]() : []), { status: 200 });
    }),
  );
  return calls;
}

function WhenSignedIn({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!user) return;
    const t = setTimeout(() => setReady(true), 0);
    return () => clearTimeout(t);
  }, [user]);
  return ready ? <>{children}</> : null;
}

function renderDoc() {
  applySession(session);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/documents/d1']}>
        <AuthProvider>
          <WhenSignedIn>
            <Routes>
              <Route path="/documents/:id" element={<DocumentViewPage />} />
              <Route path="/documents" element={<p>Documents list</p>} />
            </Routes>
          </WhenSignedIn>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('archiving a document', () => {
  beforeEach(() => {
    localStorage.clear();
    session = { ...session, user: me };
  });

  it('archives a finished document after confirming, then returns to the list', async () => {
    const calls = serve({ '/documents/d1': () => doc(), '/documents/d1/archive': () => ({ archived: true }) });
    vi.stubGlobal('confirm', vi.fn(() => true));
    renderDoc();
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    await screen.findByText('Documents list');
    expect(calls.find((c) => c.url.endsWith('/documents/d1/archive'))).toMatchObject({ method: 'PUT', body: { archived: true } });
  });

  it('offers no Archive button while a document is still in progress', async () => {
    serve({ '/documents/d1': () => doc({ status: 'IN_PROGRESS', completedAt: null }) });
    renderDoc();
    await screen.findByText('Supply agreement');
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
  });

  it('shows an archived document with a button to bring it back', async () => {
    let archived = true;
    const calls = serve({
      '/documents/d1': () => doc({ archived }),
      '/documents/d1/archive': () => ((archived = false), { archived: false }),
    });
    renderDoc();
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back to my lists' }));
    await screen.findByText('Back in your lists.');
    expect(calls.find((c) => c.url.endsWith('/archive'))?.body).toEqual({ archived: false });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Bring back to my lists' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument();
  });
});

describe('administrators deleting a document', () => {
  beforeEach(() => {
    localStorage.clear();
    session = { ...session, user: { ...me, roles: ['ADMIN'] } };
  });

  it('deletes a cancelled document only after a reason is given', async () => {
    const calls = serve({ '/documents/d1': () => doc({ status: 'VOIDED', voidReason: 'Wrong supplier.', isSender: false }), '/cleanup/documents/d1/delete': () => ({ deleted: true }) });
    renderDoc();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete document' }));
    const confirm = screen.getByRole('button', { name: 'Delete for good' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Sent by mistake' } });
    fireEvent.click(confirm);
    await screen.findByText('Documents list');
    expect(calls.find((c) => c.url.endsWith('/cleanup/documents/d1/delete'))?.body).toEqual({ reason: 'Sent by mistake' });
  });

  it('never offers to delete a completed document', async () => {
    serve({ '/documents/d1': () => doc({ isSender: false }) });
    renderDoc();
    await screen.findByText('Supply agreement');
    expect(screen.queryByRole('button', { name: 'Delete document' })).toBeNull();
  });
});

describe('the document list', () => {
  const row = (over: object = {}) => ({
    id: 'd1',
    title: 'Supply agreement',
    status: 'COMPLETED',
    referenceNo: 'RC/PRO/2026/001',
    counterparty: null,
    updatedAt: '2026-12-02T08:00:00Z',
    senderId: 'u1',
    senderName: 'Grace Buyer',
    waitingForMe: false,
    myAction: null,
    folderId: null,
    favorite: false,
    archived: false,
    recipients: [],
    ...over,
  });
  beforeEach(() => {
    localStorage.clear();
    session = { ...session, user: me };
  });

  it('ticks documents and archives only the finished ones from the bulk bar', async () => {
    const calls = serve({ '/documents?filter=all&q=': () => [row(), row({ id: 'd2', title: 'Open contract', status: 'IN_PROGRESS' })] });
    applySession(session);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AuthProvider>
            <WhenSignedIn>
              <DocumentTable filter="all" onFilter={() => {}} />
            </WhenSignedIn>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all' }));
    expect(screen.getByText('Selected: 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Archive (1 finished)' }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/archive')).map((c) => c.url)).toEqual([expect.stringContaining('/documents/d1/archive')]));
    await waitFor(() => expect(screen.queryByText(/Selected:/)).toBeNull());
  });

  it('offers the right actions in each row menu', async () => {
    serve({ '/documents?filter=all&q=': () => [row({ status: 'DRAFT', title: 'My draft' })] });
    applySession(session);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AuthProvider>
            <WhenSignedIn>
              <DocumentTable filter="all" onFilter={() => {}} />
            </WhenSignedIn>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for My draft' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['View', 'Edit', 'Move to folder', 'Favourite', 'Download PDF', 'Delete']);
  });

  it('deletes ticked drafts and, for administrators, cancelled ones with a reason', async () => {
    session = { ...session, user: { ...me, roles: ['SENDER', 'ADMIN'] } };
    const calls = serve({
      '/documents?filter=all&q=': () => [row({ status: 'DRAFT', title: 'My draft' }), row({ id: 'd2', title: 'Wrong supplier', status: 'VOIDED' }), row({ id: 'd3', title: 'Signed one' })],
      '/cleanup/documents/d2/delete': () => ({ deleted: true }),
    });
    applySession(session);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <AuthProvider>
            <WhenSignedIn>
              <DocumentTable filter="all" onFilter={() => {}} />
            </WhenSignedIn>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete (2)' }));
    const confirm = screen.getByRole('button', { name: 'Delete for good' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Test documents' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByText(/Selected:/)).toBeNull());
    expect(calls.find((c) => c.url.endsWith('/documents/d1') && c.method === 'DELETE')).toBeTruthy();
    expect(calls.find((c) => c.url.endsWith('/cleanup/documents/d2/delete'))?.body).toEqual({ reason: 'Test documents' });
    expect(calls.some((c) => c.url.includes('d3') && c.method)).toBe(false);
  });
});
