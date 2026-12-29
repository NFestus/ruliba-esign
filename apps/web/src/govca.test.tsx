import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReactNode, useEffect, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { applySession } from './api';
import { AuthProvider, useAuth } from './auth';
import { StampPage } from './pages/Stamp';
import { GovcaPanel } from './pages/settings/Govca';

const admin = { id: 'a1', email: 'admin@ruliba.com', fullName: 'Gisa Admin', jobTitle: null, departmentId: null, roles: ['ADMIN'], mfaEnabled: true, mfaMethod: 'TOTP' as const, mfaRequired: false, mustChangePassword: false };
const session = { accessToken: 't', expiresIn: 600, idleExpiresAt: new Date(Date.now() + 1_800_000).toISOString(), sessionExpiresAt: new Date(Date.now() + 43_200_000).toISOString(), idleMinutes: 30, user: admin };
const certificate = {
  holderName: 'Ruliba Clays Ltd',
  holderEmail: 'it@ruliba.com',
  serialNumber: '0a1b',
  fingerprintSha256: 'ab'.repeat(32),
  notBefore: '2026-11-01T00:00:00Z',
  notAfter: '2028-11-01T00:00:00Z',
  expired: false,
  addedBy: 'Gisa Admin',
  addedAt: '2026-12-04T10:00:00Z',
};
const status = (over: object = {}) => ({ enabled: false, software: { installed: true, version: '1.1.2', problem: null }, certificate: null, waiting: 0, ...over });

function serve(routes: Record<string, unknown>, calls: { url: string; body?: unknown }[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (u.includes('/auth/refresh')) return new Response(JSON.stringify(session), { status: 200 });
      const key = Object.keys(routes).find((k) => u.endsWith(k));
      return new Response(JSON.stringify(key ? routes[key] : {}), { status: 200 });
    }),
  );
  return calls;
}

/** Like the app: pages mount once the person is signed in (signing in clears the data cache). */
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

function renderWith(node: ReactNode) {
  applySession(session);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <AuthProvider>
          <WhenSignedIn>{node}</WhenSignedIn>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('national level (GovCA) settings', () => {
  beforeEach(() => localStorage.clear());

  it('shows the three steps and keeps the switch off until a certificate is added', async () => {
    serve({ '/govca/status': status() });
    renderWith(<GovcaPanel />);
    await waitFor(() => {
      expect(screen.getByText("RISA's GovCA software is installed (version 1.1.2)")).toBeInTheDocument();
      expect(screen.getByText('Not added yet')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /national level/ })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add the organisation certificate' })).toBeInTheDocument();
    });
  });

  it('shows who added the certificate and switches the national level on', async () => {
    const calls = serve({ '/govca/status': status({ certificate }), '/govca/enabled': status({ certificate, enabled: true }) });
    renderWith(<GovcaPanel />);
    await waitFor(() => {
      expect(screen.getByText(/Ruliba Clays Ltd, added by Gisa Admin/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Replace the certificate' })).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /national level/ })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole('switch', { name: /national level/ }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/govca/enabled') && (c.body as { enabled: boolean }).enabled === true)).toBe(true));
    await waitFor(() => expect(screen.getByRole('switch', { name: /national level/ })).toBeChecked());
  });
});

describe('staff must sign with their GovCA certificate', () => {
  it('an administrator switches it on after confirming', async () => {
    const calls = serve({ '/govca/status': status(), '/govca/personal-required': status({ personalRequired: true }) });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderWith(<GovcaPanel />);
    const sw = await screen.findByRole('switch', { name: /Staff must sign with their GovCA certificate/ });
    expect(sw).toBeEnabled();
    expect(sw).not.toBeChecked();
    fireEvent.click(sw);
    expect(confirm).toHaveBeenCalled();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/govca/personal-required') && (c.body as { required: boolean }).required === true)).toBe(true));
    await waitFor(() => expect(screen.getByRole('switch', { name: /Staff must sign/ })).toBeChecked());
    confirm.mockRestore();
  });
});

describe('documents to stamp', () => {
  beforeEach(() => localStorage.clear());

  it('stamps the chosen documents with the password typed for this stamp only', async () => {
    const waiting = [
      { id: 'd1', title: 'Supply contract', referenceNo: 'RCL/PRO/CON/2026/0007', counterparty: 'Nyamata Quarry', signedAt: '2026-12-04T09:00:00Z', sender: 'Sam Sender', type: 'Contract' },
      { id: 'd2', title: 'Lease', referenceNo: null, counterparty: null, signedAt: '2026-12-04T09:30:00Z', sender: 'Sam Sender', type: 'Contract' },
    ];
    const calls = serve({ '/govca/waiting': waiting, '/govca/status': status({ certificate, enabled: true, waiting: 2 }), '/govca/stamp': { stamped: 1, results: [{ id: 'd1', stamped: true }] } });
    renderWith(<StampPage />);
    expect(await screen.findByText('Supply contract')).toBeInTheDocument();
    const button = () => screen.getByRole('button', { name: /^Stamp/ });
    expect(button()).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Choose Supply contract' }));
    fireEvent.change(screen.getByLabelText('Certificate password'), { target: { value: 'pfx-password' } });
    expect(button()).toHaveTextContent('Stamp 1 document');
    fireEvent.click(button());
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/govca/stamp'))?.body).toEqual({ documentIds: ['d1'], password: 'pfx-password' }));
    expect(await screen.findByText(/1 of 1 document stamped and completed/)).toBeInTheDocument();
    expect(screen.getByLabelText('Certificate password')).toHaveValue('');
  });
});
