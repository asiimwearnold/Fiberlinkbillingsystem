import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { errorMessage } from '../shared/api';
import { Link, navigate, useRoute } from '../shared/router';
import { Button, Card, Modal, TextField, ToastProvider, useToast } from '../shared/ui';
import { AuthProvider, useAuth } from './auth';
import { Login } from './Login';
import { Agents } from './pages/Agents';
import { ApiKeys } from './pages/ApiKeys';
import { Audit } from './pages/Audit';
import { Customers } from './pages/Customers';
import { Overview } from './pages/Overview';
import { Payments } from './pages/Payments';
import { Plans } from './pages/Plans';
import { Poster } from './pages/Poster';
import { Reports } from './pages/Reports';
import { Routers } from './pages/Routers';
import { ServiceRequests } from './pages/ServiceRequests';
import { Settings } from './pages/Settings';
import { Team } from './pages/Team';
import { Traffic } from './pages/Traffic';
import { Vouchers } from './pages/Vouchers';

const BASE = '/admin';

const NAV: Array<{ path: string; label: string; permission: string; page: () => ReactElement }> = [
  { path: '/', label: 'Overview', permission: 'reports:read', page: Overview },
  { path: '/reports', label: 'Reports', permission: 'reports:read', page: Reports },
  { path: '/customers', label: 'Customers', permission: 'customers:read', page: Customers },
  { path: '/requests', label: 'Install requests', permission: 'customers:read', page: ServiceRequests },
  { path: '/traffic', label: 'Traffic', permission: 'traffic:read', page: Traffic },
  { path: '/routers', label: 'Routers', permission: 'routers:manage', page: Routers },
  { path: '/poster', label: 'Hotspot QR', permission: 'plans:read', page: Poster },
  { path: '/plans', label: 'Plans', permission: 'plans:read', page: Plans },
  { path: '/vouchers', label: 'Vouchers', permission: 'vouchers:read', page: Vouchers },
  { path: '/agents', label: 'Agents & wallets', permission: 'vouchers:read', page: Agents },
  { path: '/payments', label: 'Payments', permission: 'customers:read', page: Payments },
  { path: '/team', label: 'Team', permission: 'staff:manage', page: Team },
  { path: '/api-keys', label: 'API keys', permission: 'apikeys:manage', page: ApiKeys },
  { path: '/settings', label: 'Settings', permission: 'settings:manage', page: Settings },
  { path: '/audit', label: 'Activity log', permission: 'audit:read', page: Audit },
];

function Shell() {
  const { me, can, signOut } = useAuth();
  const [changingPassword, setChangingPassword] = useState(false);
  const route = useRoute(BASE);
  const allowed = NAV.filter((n) => can(n.permission));
  const current = allowed.find((n) => n.path === route);
  const first = allowed[0];

  // Send people to the first page they are allowed to see (the investor view lands on Overview).
  useEffect(() => {
    if (!current && first) navigate(`${BASE}${first.path === '/' ? '' : first.path}`, true);
  }, [current, first]);

  if (!me) return null;
  const Page = current?.page;
  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" fill="none">
              <path d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
              <circle cx="16" cy="26" r="1.7" fill="currentColor" />
            </svg>
          </span>
          <span className="brand-copy">
            <strong title={me.tenant.name}>{me.tenant.name}</strong>
            <small>FIBERLINK</small>
          </span>
        </div>
        <div className="nav-caption">WORKSPACE</div>
        <nav className="side-nav" aria-label="Main">
          {allowed.map((n) => (
            <Link
              key={n.path}
              to={`${BASE}${n.path === '/' ? '' : n.path}`}
              aria-current={n.path === route ? 'page' : undefined}
            >
              <span className="nav-dot" aria-hidden="true" />
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="side-user">
          <div className="user-avatar" aria-hidden="true">{(me.role ?? 'U').slice(0, 1).toUpperCase()}</div>
          <div className="user-details">
            <strong>{me.role === 'viewer' ? 'Read-only view' : `Signed in as ${me.role}`}</strong>
            <span>{me.tenant.slug}</span>
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <div>
            <span className="topbar-kicker">OPERATIONS</span>
            <strong>{current?.label ?? 'Dashboard'}</strong>
          </div>
          <div className="topbar-actions">
            <span className="tenant-chip" title={me.tenant.name}>{me.tenant.name}</span>
            <Button variant="ghost" className="topbar-signout" onClick={() => setChangingPassword(true)}>
              Change password
            </Button>
            <Button variant="ghost" className="topbar-signout" onClick={signOut}>
              Sign out
            </Button>
          </div>
        </header>
        <div className="main-content">
          {Page ? (
            <Page />
          ) : (
            <Card>
              <p>You do not have access to any pages. Ask the owner to change your role.</p>
            </Card>
          )}
        </div>
      </main>
      {changingPassword ? <ChangePassword onClose={() => setChangingPassword(false)} /> : null}
    </div>
  );
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next.length < 10) {
      setError('The new password must be at least 10 characters.');
      return;
    }
    if (next !== repeat) {
      setError('The new passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post('/v1/auth/password', { currentPassword: current, newPassword: next });
      toast('Password changed');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Change your password" onClose={onClose}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <TextField
          label="New password"
          hint="At least 10 characters."
          type="password"
          autoComplete="new-password"
          minLength={10}
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
        />
        <TextField
          label="Repeat new password"
          type="password"
          autoComplete="new-password"
          value={repeat}
          onChange={(e) => setRepeat(e.target.value)}
          required
        />
        <div className="actions">
          <Button type="submit" loading={busy}>
            Change password
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Gate() {
  const { me } = useAuth();
  return me ? <Shell /> : <Login />;
}

export function App({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  return (
    <ToastProvider>
      <AuthProvider fetchImpl={fetchImpl}>
        <Gate />
      </AuthProvider>
    </ToastProvider>
  );
}
