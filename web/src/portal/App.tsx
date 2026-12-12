import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createApi, type Api } from '../shared/api';
import { dataLabel, displayPhone, formatDateTime, formatDuration, formatMoney, speedLabel, timeLeft } from '../shared/format';
import { Button, Card, CopyButton, Modal, Spinner, TextField, ToastProvider, useAsync, useToast } from '../shared/ui';
import { customerMessage } from './messages';

interface PlanInfo {
  id: string;
  name: string;
  price: number;
  currency: string;
  durationMinutes: number;
  rateLimit: string | null;
  dataCapMb: number | null;
}
interface PublicPlans {
  operator: string;
  plans: PlanInfo[];
}
interface Me {
  phone: string;
  name: string | null;
  hotspot: { username: string; password: string };
  subscriptions: Array<{ id: string; status: string; startsAt: string; expiresAt: string; plan: string }>;
}

const tokenKey = (slug: string) => `portal_token:${slug}`;
const payKey = (slug: string) => `portal_payment:${slug}`;

export function App({ slug, fetchImpl, pollMs = 3000 }: { slug: string; fetchImpl?: typeof fetch; pollMs?: number }) {
  const [token, setToken] = useState<string | null>(() => window.localStorage.getItem(tokenKey(slug)));
  const [notice, setNotice] = useState<string | null>(null);

  const api = useMemo(
    () =>
      createApi({
        getToken: () => window.localStorage.getItem(tokenKey(slug)),
        fetchImpl,
        onUnauthorized: () => {
          window.localStorage.removeItem(tokenKey(slug));
          setToken(null);
          setNotice('Please sign in again.');
        },
      }),
    [slug, fetchImpl],
  );

  const plans = useAsync(() => api.get<PublicPlans>(`/portal/${slug}/plans`), [slug]);

  function signedIn(t: string) {
    window.localStorage.setItem(tokenKey(slug), t);
    setToken(t);
    setNotice(null);
  }
  function signOut() {
    window.localStorage.removeItem(tokenKey(slug));
    window.sessionStorage.removeItem(payKey(slug));
    setToken(null);
  }

  const operator = plans.data?.operator;
  return (
    <ToastProvider>
      <div className="portal">
        <header className="portal-head">
          <h1>{operator ?? 'WiFi'}</h1>
          <p>{token ? 'Your account' : 'Get online in a few minutes'}</p>
        </header>
        {plans.error ? (
          <Card>
            <p>This WiFi page was not found. Check the link you were given.</p>
          </Card>
        ) : plans.data === null ? (
          <Spinner />
        ) : token ? (
          <Home slug={slug} api={api} plans={plans.data.plans} operator={plans.data.operator} onSignOut={signOut} pollMs={pollMs} />
        ) : (
          <Guest slug={slug} api={api} plans={plans.data.plans} onSignedIn={signedIn} notice={notice} />
        )}
      </div>
    </ToastProvider>
  );
}

function PlanSummary({ plan }: { plan: PlanInfo }) {
  const bits = [formatDuration(plan.durationMinutes), speedLabel(plan.rateLimit) ?? 'Full speed', dataLabel(plan.dataCapMb)];
  return (
    <>
      <h3>{plan.name}</h3>
      <div className="meta">{bits.join(' · ')}</div>
      <div className="price">{plan.price === 0 ? 'Free' : formatMoney(plan.price, plan.currency)}</div>
    </>
  );
}

// ------------------------------------------------------------------- signed out

function Guest({ slug, api, plans, onSignedIn, notice }: { slug: string; api: Api; plans: PlanInfo[]; onSignedIn: (t: string) => void; notice: string | null }) {
  const [signingIn, setSigningIn] = useState(false);
  return (
    <>
      {notice ? <div className="note note-warn">{notice}</div> : null}
      {signingIn ? (
        <Login slug={slug} api={api} onDone={onSignedIn} onBack={() => setSigningIn(false)} />
      ) : (
        <>
          <Card title="Plans">
            {plans.length === 0 ? <p className="muted">No plans are on sale right now.</p> : null}
            {plans.map((p) => (
              <div className="plan-card" key={p.id}>
                <div>
                  <PlanSummary plan={p} />
                </div>
              </div>
            ))}
          </Card>
          <Button style={{ width: '100%' }} onClick={() => setSigningIn(true)}>
            Get started with my phone number
          </Button>
          <p className="muted" style={{ marginTop: 12, textAlign: 'center' }}>
            We will send a code to your phone to check it is you.
          </p>
        </>
      )}
    </>
  );
}

function Login({ slug, api, onDone, onBack }: { slug: string; api: Api; onDone: (t: string) => void; onBack: () => void }) {
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function sendCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post(`/portal/${slug}/otp/request`, { phone });
      setStep('code');
      setCooldown(30);
    } catch (err) {
      setError(customerMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ token: string }>(`/portal/${slug}/otp/verify`, { phone, code });
      onDone(r.token);
    } catch (err) {
      setError(customerMessage(err));
      setBusy(false);
    }
  }

  return (
    <Card title={step === 'phone' ? 'Your phone number' : 'Enter the code'}>
      {error ? (
        <div className="note note-bad" role="alert">
          {error}
        </div>
      ) : null}
      {step === 'phone' ? (
        <form onSubmit={sendCode}>
          <TextField label="Mobile number" placeholder="0772 123 456" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
          <div className="actions">
            <Button type="submit" loading={busy}>
              Send me a code
            </Button>
            <Button variant="secondary" onClick={onBack}>
              Back
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={verify}>
          <p className="muted" style={{ marginBottom: 12 }}>
            We sent a 6-digit code by SMS to {displayPhone(phone.replace(/\D/g, '').replace(/^0/, '256'))}.
          </p>
          <div className="code-input">
            <TextField label="Code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
          </div>
          <div className="actions">
            <Button type="submit" loading={busy} disabled={code.length !== 6}>
              Continue
            </Button>
            <Button variant="secondary" disabled={cooldown > 0 || busy} onClick={() => sendCode()}>
              {cooldown > 0 ? `Send again in ${cooldown}s` : 'Send again'}
            </Button>
          </div>
          <div className="actions">
            <Button variant="ghost" onClick={() => setStep('phone')}>
              Change number
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

// -------------------------------------------------------------------- signed in

function Home({ slug, api, plans, operator, onSignOut, pollMs }: { slug: string; api: Api; plans: PlanInfo[]; operator: string; onSignOut: () => void; pollMs: number }) {
  const toast = useToast();
  const me = useAsync(() => api.get<Me>(`/portal/${slug}/me`), []);
  const [now, setNow] = useState(() => new Date());
  const [confirming, setConfirming] = useState<PlanInfo | null>(null);
  const [paying, setPaying] = useState<{ paymentId: string; plan: PlanInfo } | null>(() => {
    try {
      const raw = window.sessionStorage.getItem(payKey(slug));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [voucher, setVoucher] = useState('');
  const [voucherBusy, setVoucherBusy] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  // Use the current time whenever fresh plan details arrive, so "time left" is never stale.
  useEffect(() => {
    setNow(new Date());
  }, [me.data]);

  async function buy(plan: PlanInfo) {
    setBusyPlan(plan.id);
    try {
      const r = await api.post<{ paymentId?: string; status: string }>(`/portal/${slug}/purchase`, { planId: plan.id });
      if (plan.price === 0) {
        toast('Your free plan has started');
        me.reload();
      } else if (r.paymentId) {
        const p = { paymentId: r.paymentId, plan };
        window.sessionStorage.setItem(payKey(slug), JSON.stringify(p));
        setPaying(p);
      }
    } catch (err) {
      toast(customerMessage(err), 'bad');
    } finally {
      setBusyPlan(null);
      setConfirming(null);
    }
  }

  async function redeem(e: FormEvent) {
    e.preventDefault();
    setVoucherBusy(true);
    try {
      await api.post(`/portal/${slug}/redeem`, { code: voucher });
      toast('Voucher accepted. Your plan has started.');
      setVoucher('');
      me.reload();
    } catch (err) {
      toast(customerMessage(err), 'bad');
    } finally {
      setVoucherBusy(false);
    }
  }

  if (paying) {
    return (
      <PayStatus
        slug={slug}
        api={api}
        operator={operator}
        payment={paying}
        pollMs={pollMs}
        onClose={() => {
          window.sessionStorage.removeItem(payKey(slug));
          setPaying(null);
          me.reload();
        }}
      />
    );
  }

  if (me.error) {
    return (
      <div className="note note-bad" role="alert">
        <span>{customerMessage(me.error)}</span>
        <Button variant="secondary" onClick={me.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (me.data === null) return <Spinner />;
  const d = me.data;
  const current = d.subscriptions.filter((s) => s.status === 'active');
  const queued = d.subscriptions.filter((s) => s.status === 'queued');

  return (
    <>
      <Card title="Your WiFi login">
        <p className="muted" style={{ marginBottom: 6 }}>
          Connect to the WiFi, open the login page, and enter these.
        </p>
        <div className="cred">
          <div>
            <div className="label">Username</div>
            <div className="value">{displayPhone(d.hotspot.username)}</div>
          </div>
          <CopyButton text={d.hotspot.username} label="Copy username" />
        </div>
        <div className="cred">
          <div>
            <div className="label">Password</div>
            <div className="value mono">{d.hotspot.password}</div>
          </div>
          <CopyButton text={d.hotspot.password} label="Copy password" />
        </div>
      </Card>

      <Card title="Your plan">
        {current.length === 0 ? (
          <p>You do not have a plan running. Choose one below to get online.</p>
        ) : (
          current.map((s) => (
            <div key={s.id}>
              <p>
                <strong>{s.plan}</strong>
              </p>
              <p className="muted">
                {timeLeft(s.expiresAt, now)} · ends {formatDateTime(s.expiresAt)}
              </p>
            </div>
          ))
        )}
        {queued.length > 0 ? (
          <p className="muted" style={{ marginTop: 10 }}>
            Next: {queued.map((s) => `${s.plan} (starts ${formatDateTime(s.startsAt)})`).join(', ')}
          </p>
        ) : null}
      </Card>

      <Card title="Choose a plan">
        {plans.length === 0 ? <p className="muted">No plans are on sale right now.</p> : null}
        {plans.map((p) => (
          <div className="plan-card" key={p.id}>
            <div>
              <PlanSummary plan={p} />
            </div>
            <Button
              loading={busyPlan === p.id}
              aria-label={p.price === 0 ? `Try ${p.name} free` : `Buy ${p.name}`}
              onClick={() => (p.price === 0 ? buy(p) : setConfirming(p))}
            >
              {p.price === 0 ? 'Try free' : 'Buy'}
            </Button>
          </div>
        ))}
        <p className="field-hint">If you already have a plan running, the new one starts when it ends.</p>
      </Card>

      <Card title="Have a voucher?">
        <form onSubmit={redeem}>
          <TextField label="Voucher code" value={voucher} onChange={(e) => setVoucher(e.target.value.toUpperCase())} autoCapitalize="characters" autoComplete="off" required />
          <Button type="submit" loading={voucherBusy} disabled={voucher.trim().length < 4}>
            Use voucher
          </Button>
        </form>
      </Card>

      <Button variant="ghost" style={{ width: '100%' }} onClick={onSignOut}>
        Sign out
      </Button>

      {confirming ? (
        <Modal title={`Buy ${confirming.name}`} onClose={() => setConfirming(null)}>
          <p style={{ marginBottom: 8 }}>
            <strong>{formatMoney(confirming.price, confirming.currency)}</strong> for {formatDuration(confirming.durationMinutes)}.
          </p>
          <p className="muted" style={{ marginBottom: 14 }}>
            We will send a payment request to {displayPhone(d.phone)}. Approve it with your Mobile Money PIN.
          </p>
          <div className="actions">
            <Button loading={busyPlan === confirming.id} onClick={() => buy(confirming)}>
              Send payment request
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

// -------------------------------------------------------------------- payments

type PayState = 'pending' | 'succeeded' | 'failed' | 'review';
const POLL_LIMIT_MS = 3 * 60_000;

function PayStatus({ slug, api, operator, payment, pollMs, onClose }: { slug: string; api: Api; operator: string; payment: { paymentId: string; plan: PlanInfo }; pollMs: number; onClose: () => void }) {
  const [state, setState] = useState<PayState>('pending');
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (state !== 'pending') return;
    let alive = true;
    const started = Date.now();
    async function check() {
      try {
        const r = await api.get<{ status: PayState }>(`/portal/${slug}/payments/${payment.paymentId}`);
        if (alive && r.status !== 'pending') setState(r.status);
      } catch {
        /* keep waiting; a brief network problem should not end the wait */
      }
      if (alive && Date.now() - started > POLL_LIMIT_MS) setWaitedTooLong(true);
    }
    check();
    const t = setInterval(() => {
      if (Date.now() - started > POLL_LIMIT_MS) {
        clearInterval(t);
        setWaitedTooLong(true);
        return;
      }
      check();
    }, pollMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [api, slug, payment.paymentId, pollMs, state, attempt]);

  return (
    <Card>
      <div className="big-status" aria-live="polite">
        {state === 'pending' ? (
          <>
            <div className="icon" aria-hidden="true">
              📱
            </div>
            <h2>Approve the payment on your phone</h2>
            <p className="muted">
              We sent a request for {formatMoney(payment.plan.price, payment.plan.currency)} ({payment.plan.name}). Enter your Mobile Money PIN to approve it.
            </p>
            {waitedTooLong ? (
              <>
                <p style={{ marginTop: 12 }}>Still waiting. If you approved it, your plan will start automatically within a few minutes.</p>
                <div className="actions" style={{ justifyContent: 'center' }}>
                  <Button
                    onClick={() => {
                      setWaitedTooLong(false);
                      setAttempt((a) => a + 1);
                    }}
                  >
                    Check again
                  </Button>
                  <Button variant="secondary" onClick={onClose}>
                    Back
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p style={{ marginTop: 14 }}>
                  <span className="spinner spinner-dark" aria-hidden="true" /> Waiting…
                </p>
                <div className="actions" style={{ justifyContent: 'center' }}>
                  <Button variant="secondary" onClick={onClose}>
                    Back
                  </Button>
                </div>
              </>
            )}
          </>
        ) : null}
        {state === 'succeeded' ? (
          <>
            <div className="icon" aria-hidden="true">
              ✅
            </div>
            <h2>Payment received</h2>
            <p className="muted">Your {payment.plan.name} plan is ready. Connect to the WiFi and log in with your phone number and password.</p>
            <div className="actions" style={{ justifyContent: 'center' }}>
              <Button onClick={onClose}>Show my login</Button>
            </div>
          </>
        ) : null}
        {state === 'failed' ? (
          <>
            <div className="icon" aria-hidden="true">
              ❌
            </div>
            <h2>The payment was not completed</h2>
            <p className="muted">You have not been charged for a plan. You can try again.</p>
            <div className="actions" style={{ justifyContent: 'center' }}>
              <Button onClick={onClose}>Back to plans</Button>
            </div>
          </>
        ) : null}
        {state === 'review' ? (
          <>
            <div className="icon" aria-hidden="true">
              🔎
            </div>
            <h2>We are checking your payment</h2>
            <p className="muted">Something about this payment needs a person to look at it. Please contact {operator} and tell them the time you paid.</p>
            <div className="actions" style={{ justifyContent: 'center' }}>
              <Button onClick={onClose}>Back</Button>
            </div>
          </>
        ) : null}
      </div>
    </Card>
  );
}
