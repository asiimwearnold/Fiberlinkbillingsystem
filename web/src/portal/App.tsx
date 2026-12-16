import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createApi, type Api } from '../shared/api';
import { dataLabel, displayPhone, formatDateTime, formatDuration, formatMoney, speedLabel, timeLeft } from '../shared/format';
import { Button, Card, CheckField, CopyButton, Modal, SelectField, Spinner, TextField, ToastProvider, useAsync, useToast } from '../shared/ui';
import { customerMessage } from './messages';

interface PlanInfo {
  id: string;
  name: string;
  price: number;
  currency: string;
  durationMinutes: number;
  accountRequired: boolean;
  rateLimit: string | null;
  dataCapMb: number | null;
}
interface PublicPlans {
  operator: string;
  plans: PlanInfo[];
}
interface PaymentMethod {
  id: 'mtn_momo';
  name: string;
}
interface Me {
  phone: string;
  name: string | null;
  hotspot: { username: string; password: string };
  reminders?: boolean;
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
          <Guest slug={slug} api={api} plans={plans.data.plans} onSignedIn={signedIn} notice={notice} pollMs={pollMs} />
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

function Guest({
  slug,
  api,
  plans,
  onSignedIn,
  notice,
  pollMs,
}: {
  slug: string;
  api: Api;
  plans: PlanInfo[];
  onSignedIn: (t: string) => void;
  notice: string | null;
  pollMs: number;
}) {
  const [signingIn, setSigningIn] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<PlanInfo | null>(null);
  const [selectedAccountPlan, setSelectedAccountPlan] = useState<PlanInfo | null>(null);
  const [voucher, setVoucher] = useState('');
  const [redeemed, setRedeemed] = useState<{ status: 'active' | 'queued'; expiresAt: string } | null>(null);
  const [voucherBusy, setVoucherBusy] = useState(false);
  const [voucherError, setVoucherError] = useState<string | null>(null);
  const methods = useAsync(() => api.get<{ providers: PaymentMethod[] }>(`/portal/${slug}/payment-methods`), [slug]);

  async function redeem(e: FormEvent) {
    e.preventDefault();
    setVoucherBusy(true);
    setVoucherError(null);
    try {
      const result = await api.post<{ subscription: { status: 'active' | 'queued'; expiresAt: string } }>(`/portal/${slug}/guest-redeem`, { code: voucher });
      setRedeemed(result.subscription);
    } catch (err) {
      setVoucherError(customerMessage(err));
    } finally {
      setVoucherBusy(false);
    }
  }

  return (
    <>
      {notice ? <div className="note note-warn">{notice}</div> : null}
      {signingIn ? (
        <Login slug={slug} api={api} onDone={onSignedIn} onBack={() => setSigningIn(false)} />
      ) : (
        <>
          <Card title="Plans">
            {plans.length === 0 ? <p className="muted">No plans are on sale right now.</p> : null}
            {methods.error ? <div className="note note-bad" role="alert">Could not load payment options. Please refresh and try again.</div> : null}
            {plans.map((p) => (
              <div className="plan-card" key={p.id}>
                <div>
                  <PlanSummary plan={p} />
                </div>
                {p.price > 0 ? (
                  <Button
                    onClick={() => p.accountRequired ? setSelectedAccountPlan(p) : setSelectedPlan(p)}
                    disabled={methods.data === null}
                  >
                    {p.accountRequired ? 'Pay with subscriber ID' : 'Buy without an account'}
                  </Button>
                ) : null}
              </div>
            ))}
          </Card>
          <Button style={{ width: '100%' }} onClick={() => setSigningIn(true)}>
            Get started with my phone (SMS code)
          </Button>
          <p className="muted" style={{ marginTop: 12, textAlign: 'center' }}>
            Sign in with an SMS code to manage your account. Short plans can be bought without an account; 30-day and longer plans need a subscriber ID.
          </p>
          <Card title="Redeem a WiFi voucher">
            {redeemed ? (
              <div className="note note-good" role="status">
                {redeemed.status === 'active' ? 'Voucher activated.' : 'Voucher accepted; your plan will start when the current plan ends.'}{' '}
                Connect to the WiFi and enter the voucher code as both your hotspot username and password. Reuse it to reconnect until {formatDateTime(redeemed.expiresAt)}.
              </div>
            ) : (
              <form onSubmit={redeem}>
                <TextField
                  label="Voucher code"
                  value={voucher}
                  onChange={(e) => setVoucher(e.target.value.toUpperCase())}
                  autoCapitalize="characters"
                  autoComplete="off"
                  required
                />
                {voucherError ? <div className="note note-bad" role="alert">{voucherError}</div> : null}
                <Button type="submit" loading={voucherBusy} disabled={voucher.trim().length < 4}>
                  Activate voucher
                </Button>
              </form>
            )}
          </Card>
        </>
      )}
      {selectedPlan ? (
        <GuestCheckout
          slug={slug}
          api={api}
          plan={selectedPlan}
          providers={methods.data?.providers ?? []}
          pollMs={pollMs}
          onClose={() => setSelectedPlan(null)}
        />
      ) : null}
      {selectedAccountPlan ? (
        <AccountCheckout
          slug={slug}
          api={api}
          plan={selectedAccountPlan}
          providers={methods.data?.providers ?? []}
          pollMs={pollMs}
          onClose={() => setSelectedAccountPlan(null)}
        />
      ) : null}
    </>
  );
}

function GuestCheckout({
  slug,
  api,
  plan,
  providers,
  pollMs,
  onClose,
}: {
  slug: string;
  api: Api;
  plan: PlanInfo;
  providers: PaymentMethod[];
  pollMs: number;
  onClose: () => void;
}) {
  const [phone, setPhone] = useState('');
  const [provider, setProvider] = useState<PaymentMethod['id']>(providers[0]?.id ?? 'mtn_momo');
  const [paymentId, setPaymentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const payment = await api.post<{ paymentId: string }>(`/portal/${slug}/guest-purchase`, {
        planId: plan.id,
        phone,
        provider,
      });
      setPaymentId(payment.paymentId);
    } catch (err) {
      setError(customerMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Buy ${plan.name}`} onClose={onClose}>
      {paymentId ? (
        <GuestPaymentStatus slug={slug} api={api} paymentId={paymentId} phone={phone} plan={plan} pollMs={pollMs} onClose={onClose} />
      ) : (
        <form onSubmit={submit}>
          <p style={{ marginBottom: 8 }}>
            <strong>{formatMoney(plan.price, plan.currency)}</strong> for {formatDuration(plan.durationMinutes)}.
          </p>
          <p className="muted">Enter the number that will approve the Mobile Money request. A one-time WiFi voucher will be sent here after payment.</p>
          {error ? <div className="note note-bad" role="alert">{error}</div> : null}
          {providers.length === 0 ? (
            <div className="note note-warn">Mobile Money is not configured for this WiFi operator yet.</div>
          ) : (
            <>
              <TextField label="Mobile number" placeholder="0772 123 456" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
              <SelectField label="Pay with" value={provider} onChange={(e) => setProvider(e.target.value as PaymentMethod['id'])}>
                {providers.map((method) => <option key={method.id} value={method.id}>{method.name}</option>)}
              </SelectField>
            </>
          )}
          <div className="actions">
            {providers.length > 0 ? <Button type="submit" loading={busy}>Send payment request</Button> : null}
            <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function GuestPaymentStatus({
  slug,
  api,
  paymentId,
  phone,
  plan,
  pollMs,
  onClose,
}: {
  slug: string;
  api: Api;
  paymentId: string;
  phone: string;
  plan: PlanInfo;
  pollMs: number;
  onClose: () => void;
}) {
  const [status, setStatus] = useState<PayState>('pending');
  const [accessSmsSent, setAccessSmsSent] = useState(false);
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  const [checkError, setCheckError] = useState(false);

  useEffect(() => {
    if (status !== 'pending' && (status !== 'succeeded' || accessSmsSent)) return;
    let alive = true;
    const started = Date.now();
    async function check() {
      try {
        const result = await api.get<{ status: PayState; accessSmsSent: boolean }>(`/portal/${slug}/guest-payments/${paymentId}`);
        if (alive) {
          setStatus(result.status);
          setAccessSmsSent(result.accessSmsSent);
          setCheckError(false);
        }
      } catch {
        if (alive) setCheckError(true);
      }
      if (alive && Date.now() - started > POLL_LIMIT_MS) setWaitedTooLong(true);
    }
    void check();
    const timer = setInterval(() => {
      if (Date.now() - started > POLL_LIMIT_MS) {
        clearInterval(timer);
        setWaitedTooLong(true);
        return;
      }
      void check();
    }, pollMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [accessSmsSent, api, paymentId, pollMs, slug, status]);

  return (
    <div className="big-status" aria-live="polite">
      {status === 'pending' ? (
        <>
          <h2>Approve the payment on your phone</h2>
          <p className="muted">We sent a request for {formatMoney(plan.price, plan.currency)}. Enter your Mobile Money PIN to approve it.</p>
          {checkError ? <p className="note note-warn" role="status">We could not check the payment just now. We will keep trying.</p> : null}
          {waitedTooLong ? <p>Still waiting. If you approved it, the voucher will be sent once payment is confirmed.</p> : <p><span className="spinner spinner-dark" aria-hidden="true" /> Waiting…</p>}
        </>
      ) : null}
      {status === 'succeeded' ? (
        <>
          <h2>Payment received</h2>
          <p className="muted">
            {accessSmsSent
              ? `Your voucher has been sent to ${displayPhone(phone.replace(/\D/g, '').replace(/^0/, '256'))}. Enter it in the voucher box on this billing page to activate it.`
              : 'Your payment is confirmed. We are sending your voucher by SMS.'}
          </p>
        </>
      ) : null}
      {status === 'failed' ? <><h2>The payment was not completed</h2><p className="muted">You have not been charged for a plan. You can try again.</p></> : null}
      {status === 'review' ? <><h2>We are checking your payment</h2><p className="muted">Please contact the WiFi operator and tell them when you paid.</p></> : null}
      {(status !== 'pending' && (status !== 'succeeded' || accessSmsSent)) || waitedTooLong ? (
        <div className="actions" style={{ justifyContent: 'center' }}>
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      ) : null}
    </div>
  );
}

function AccountCheckout({
  slug,
  api,
  plan,
  providers,
  pollMs,
  onClose,
}: {
  slug: string;
  api: Api;
  plan: PlanInfo;
  providers: PaymentMethod[];
  pollMs: number;
  onClose: () => void;
}) {
  const [accountId, setAccountId] = useState('');
  const [phone, setPhone] = useState('');
  const [provider, setProvider] = useState<PaymentMethod['id']>(providers[0]?.id ?? 'mtn_momo');
  const [paymentId, setPaymentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const payment = await api.post<{ paymentId: string }>(`/portal/${slug}/account-purchase`, {
        planId: plan.id,
        accountId,
        phone,
        provider,
      });
      setPaymentId(payment.paymentId);
    } catch (err) {
      setError(customerMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Subscribe to ${plan.name}`} onClose={onClose}>
      {paymentId ? (
        <AccountPaymentStatus slug={slug} api={api} paymentId={paymentId} plan={plan} pollMs={pollMs} onClose={onClose} />
      ) : (
        <form onSubmit={submit}>
          <p style={{ marginBottom: 8 }}>
            <strong>{formatMoney(plan.price, plan.currency)}</strong> for {formatDuration(plan.durationMinutes)}.
          </p>
          <p className="muted">Enter the subscriber ID and the phone number that should receive the payment prompt. Payment activates the plan on that subscriber account.</p>
          {error ? <div className="note note-bad" role="alert">{error}</div> : null}
          {providers.length === 0 ? (
            <div className="note note-warn">Mobile Money is not configured for this WiFi operator yet.</div>
          ) : (
            <>
              <TextField label="Subscriber account ID" placeholder="fiber45723" value={accountId} onChange={(e) => setAccountId(e.target.value)} autoComplete="off" required />
              <TextField label="Payer mobile number" placeholder="0772 123 456" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
              <SelectField label="Pay with" value={provider} onChange={(e) => setProvider(e.target.value as PaymentMethod['id'])}>
                {providers.map((method) => <option key={method.id} value={method.id}>{method.name}</option>)}
              </SelectField>
            </>
          )}
          <div className="actions">
            {providers.length > 0 ? <Button type="submit" loading={busy}>Send payment request</Button> : null}
            <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function AccountPaymentStatus({
  slug,
  api,
  paymentId,
  plan,
  pollMs,
  onClose,
}: {
  slug: string;
  api: Api;
  paymentId: string;
  plan: PlanInfo;
  pollMs: number;
  onClose: () => void;
}) {
  const [status, setStatus] = useState<PayState>('pending');
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  const [checkError, setCheckError] = useState(false);

  useEffect(() => {
    if (status !== 'pending') return;
    let alive = true;
    const started = Date.now();
    async function check() {
      try {
        const result = await api.get<{ status: PayState }>(`/portal/${slug}/account-payments/${paymentId}`);
        if (alive) {
          setStatus(result.status);
          setCheckError(false);
        }
      } catch {
        if (alive) setCheckError(true);
      }
      if (alive && Date.now() - started > POLL_LIMIT_MS) setWaitedTooLong(true);
    }
    void check();
    const timer = setInterval(() => {
      if (Date.now() - started > POLL_LIMIT_MS) {
        clearInterval(timer);
        setWaitedTooLong(true);
        return;
      }
      void check();
    }, pollMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, paymentId, pollMs, slug, status]);

  return (
    <div className="big-status" aria-live="polite">
      {status === 'pending' ? (
        <>
          <h2>Approve the payment on your phone</h2>
          <p className="muted">We sent a request for {formatMoney(plan.price, plan.currency)}. Enter your Mobile Money PIN to approve it.</p>
          {checkError ? <p className="note note-warn" role="status">We could not check the payment just now. We will keep trying.</p> : null}
          {waitedTooLong ? <p>Still waiting. If you approved it, the plan will activate once payment is confirmed.</p> : <p><span className="spinner spinner-dark" aria-hidden="true" /> Waiting…</p>}
        </>
      ) : null}
      {status === 'succeeded' ? (
        <>
          <h2>Payment received</h2>
          <p className="muted">The {plan.name} plan is active or queued on the subscriber account. The subscriber can reconnect with their existing WiFi login.</p>
        </>
      ) : null}
      {status === 'failed' ? <><h2>The payment was not completed</h2><p className="muted">You have not been charged for a plan. You can try again.</p></> : null}
      {status === 'review' ? <><h2>We are checking your payment</h2><p className="muted">Please contact the WiFi operator and tell them when you paid.</p></> : null}
      {(status !== 'pending' || waitedTooLong) ? (
        <div className="actions" style={{ justifyContent: 'center' }}>
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      ) : null}
    </div>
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
  const methods = useAsync(() => api.get<{ providers: PaymentMethod[] }>(`/portal/${slug}/payment-methods`), [slug]);
  const [now, setNow] = useState(() => new Date());
  const [confirming, setConfirming] = useState<PlanInfo | null>(null);
  const [accountPlan, setAccountPlan] = useState<PlanInfo | null>(null);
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
        {methods.error ? <div className="note note-bad" role="alert">Could not load payment options. Please refresh and try again.</div> : null}
        {plans.map((p) => (
          <div className="plan-card" key={p.id}>
            <div>
              <PlanSummary plan={p} />
            </div>
            <Button
              loading={busyPlan === p.id}
              disabled={p.price > 0 && p.accountRequired && methods.data === null}
              aria-label={p.price === 0 ? `Try ${p.name} free` : `Buy ${p.name}`}
              onClick={() => (p.price === 0 ? buy(p) : p.accountRequired ? setAccountPlan(p) : setConfirming(p))}
            >
              {p.price === 0 ? 'Try free' : p.accountRequired ? 'Subscriber ID' : 'Buy'}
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

      <ReminderToggle slug={slug} api={api} initial={d.reminders ?? true} />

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
      {accountPlan ? (
        <AccountCheckout
          slug={slug}
          api={api}
          plan={accountPlan}
          providers={methods.data?.providers ?? []}
          pollMs={pollMs}
          onClose={() => {
            setAccountPlan(null);
            me.reload();
          }}
        />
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

function ReminderToggle({ slug, api, initial }: { slug: string; api: Api; initial: boolean }) {
  const toast = useToast();
  const [on, setOn] = useState(initial);
  return (
    <Card title="Reminders">
      <CheckField
        label="Text me before my plan ends"
        hint="One SMS, a day or so before a longer plan runs out, with a link to renew."
        checked={on}
        onChange={async (e) => {
          const next = e.target.checked;
          setOn(next);
          try {
            await api.post(`/portal/${slug}/preferences`, { reminders: next });
            toast(next ? 'We will remind you' : 'No more reminders');
          } catch (err) {
            setOn(!next);
            toast(customerMessage(err), 'bad');
          }
        }}
      />
    </Card>
  );
}
