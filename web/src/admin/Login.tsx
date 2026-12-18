import { useState, type FormEvent } from 'react';
import { ApiError, errorMessage } from '../shared/api';
import { Button, TextField } from '../shared/ui';
import { useAuth } from './auth';

export function Login() {
  const { signIn, notice } = useAuth();
  const [tenant, setTenant] = useState(() => window.localStorage.getItem('admin_tenant') ?? '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(tenant.trim().toLowerCase(), email.trim(), password);
    } catch (err) {
      if (err instanceof ApiError) {
        console.error('[sign-in] API request failed', {
          method: err.context?.method ?? 'POST',
          url: err.context?.url ?? '/v1/auth/login',
          status: err.status,
          code: err.code,
          message: err.message,
          ...(err.context?.responseBody ? { responseBody: err.context.responseBody } : {}),
          ...(err.context?.requestId ? { requestId: err.context.requestId } : {}),
          ...(err.context?.cause ? { cause: err.context.cause } : {}),
        });
      } else {
        console.error('[sign-in] Unexpected error', err);
      }
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="center-page">
      <form className="login-card" onSubmit={submit}>
        <a className="login-back-link" href="/">
          ← Back to welcome page
        </a>
        <div className="login-brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" fill="none">
              <path d="M5 12a16 16 0 0 1 22 0M9 17a10 10 0 0 1 14 0m-10 5a4 4 0 0 1 6 0" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
              <circle cx="16" cy="26" r="1.7" fill="currentColor" />
            </svg>
          </span>
          <div className="login-brand-copy">
            <strong>Fiberlink</strong>
            <small>HOTSPOT BILLING</small>
          </div>
        </div>
        <h1>WiFi billing</h1>
        <p className="muted">Sign in to your dashboard</p>
        {notice ? <div className="note note-warn">{notice}</div> : null}
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Operator name" hint="The short name you were given, for example bakuli" value={tenant} onChange={(e) => setTenant(e.target.value)} autoCapitalize="none" autoComplete="organization" required />
        <TextField label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        <TextField label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        <Button type="submit" loading={busy} style={{ width: '100%' }}>
          Sign in
        </Button>
      </form>
    </div>
  );
}
