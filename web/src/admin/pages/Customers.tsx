import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { dataLabel, displayPhone, formatBytes, formatDateTime, formatMoney } from '../../shared/format';
import { Async, Badge, Button, Card, CheckField, ConfirmButton, CopyButton, Empty, Modal, SelectField, Spinner, TextField, useAsync, useDebounced, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface CustomerRow {
  id: string;
  phone: string;
  name: string | null;
  accountId: string | null;
  createdAt: string;
  activePlan: string | null;
  activeUntil: string | null;
}
interface Detail {
  id: string;
  phone: string;
  name: string | null;
  accountId: string | null;
  remindersEnabled: boolean;
  createdAt: string;
  subscriptions: Array<{
    id: string;
    status: string;
    startsAt: string;
    expiresAt: string;
    graceUntil: string | null;
    source: string;
    plan: string;
  }>;
}
interface Plan {
  id: string;
  name: string;
  price: number;
  currency: string;
  active: boolean;
}

const statusTone = (s: string) =>
  s === 'active' ? 'good' : s === 'queued' ? 'info' : s === 'grace' ? 'warn' : s === 'cancelled' ? 'bad' : 'neutral';

export function Customers() {
  const { api, can } = useAuth();
  const [search, setSearch] = useState('');
  const q = useDebounced(search);
  const list = useAsync(() => api.get<{ customers: CustomerRow[] }>(`/v1/customers?limit=100&q=${encodeURIComponent(q)}`), [q]);
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <>
      <div className="page-head">
        <h1>Customers</h1>
        {can('customers:write') ? <Button onClick={() => setAdding(true)}>Add customer</Button> : null}
      </div>
      <Card>
        <TextField
          label="Search"
          placeholder="Phone number, name or subscriber ID"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Async state={list}>
          {(d) =>
            d.customers.length === 0 ? (
              <Empty title={q ? 'No customers match that search' : 'No customers yet'}>
                {q ? 'Try a different number or name.' : 'Customers appear here when they register on the portal or you add them.'}
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Phone</th>
                      <th>Name</th>
                      <th>Subscriber ID</th>
                      <th>Plan now</th>
                      <th>Until</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.customers.map((c) => (
                      <tr
                        key={c.id}
                        className="clickable"
                        tabIndex={0}
                        onClick={() => setOpenId(c.id)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setOpenId(c.id);
                          }
                        }}
                      >
                        <td>
                          <button type="button" className="btn btn-ghost btn-small" onClick={() => setOpenId(c.id)} aria-label={`Open ${displayPhone(c.phone)}`}>
                            {displayPhone(c.phone)}
                          </button>
                        </td>
                        <td>{c.name ?? <span className="muted">No name</span>}</td>
                        <td>{c.accountId ?? <span className="muted">Not assigned</span>}</td>
                        <td>{c.activePlan ? <Badge tone="good">{c.activePlan}</Badge> : <span className="muted">None</span>}</td>
                        <td>{c.activeUntil ? formatDateTime(c.activeUntil) : <span className="muted">-</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Card>
      {adding ? (
        <AddCustomer
          onClose={() => {
            setAdding(false);
            list.reload();
          }}
        />
      ) : null}
      {openId ? (
        <CustomerDetail
          id={openId}
          onClose={() => {
            setOpenId(null);
            list.reload();
          }}
        />
      ) : null}
    </>
  );
}

function AddCustomer({ onClose }: { onClose: () => void }) {
  const { api } = useAuth();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ phone: string; hotspotPassword: string; created: boolean } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setResult(await api.post('/v1/customers', {
        phone,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
      }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={result ? (result.created ? 'Customer added' : 'Customer already exists') : 'Add customer'} onClose={onClose}>
      {result ? (
        <>
          <p className="muted" style={{ marginBottom: 12 }}>
            The customer logs in to the WiFi with their phone number and this password.
          </p>
          <div className="cred">
            <div>
              <div className="label">Username (phone number)</div>
              <div className="value">{displayPhone(result.phone)}</div>
            </div>
          </div>
          <div className="cred">
            <div>
              <div className="label">Password</div>
              <div className="value mono">{result.hotspotPassword}</div>
            </div>
            <CopyButton text={result.hotspotPassword} label="Copy password" />
          </div>
          <div className="actions">
            <Button onClick={onClose}>Done</Button>
          </div>
        </>
      ) : (
        <form onSubmit={submit}>
          {error ? (
            <div className="note note-bad" role="alert">
              {error}
            </div>
          ) : null}
          <TextField label="Phone number" placeholder="0772 123 456" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" required />
          <TextField label="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField label="Subscriber account ID (optional)" hint="For example, fiber45723. Used for 30-day and longer plans." value={accountId} onChange={(e) => setAccountId(e.target.value)} autoComplete="off" />
          <div className="actions">
            <Button type="submit" loading={busy}>
              Add customer
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function CustomerDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { api, can } = useAuth();
  const toast = useToast();
  const detail = useAsync(() => api.get<Detail>(`/v1/customers/${id}`), [id]);
  const plans = useAsync(() => (can('plans:read') ? api.get<{ plans: Plan[] }>('/v1/plans') : Promise.resolve({ plans: [] as Plan[] })), []);
  const [planId, setPlanId] = useState('');
  const [busy, setBusy] = useState(false);
  const [newPassword, setNewPassword] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      await action();
      toast(success);
      detail.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Customer" onClose={onClose} wide>
      <Async state={detail}>
        {(c) => (
          <>
            <h3 style={{ marginBottom: 4 }}>{displayPhone(c.phone)}</h3>
            <p className="muted" style={{ marginBottom: 16 }}>
              {c.name ?? 'No name'} · joined {formatDateTime(c.createdAt, true)}
            </p>

            {can('customers:write') ? <AccountIdEditor key={c.accountId ?? ''} id={id} accountId={c.accountId} onSaved={detail.reload} /> : null}

            {can('payments:record') ? (
              <RecordPayment id={id} plans={plans.data ? plans.data.plans : null} onRecorded={detail.reload} />
            ) : null}

            <UsageCard id={id} />

            {can('customers:write') ? <DisconnectNow id={id} /> : null}

            {can('subscriptions:write') ? (
              <Card title="Give a plan">
                {plans.data === null ? (
                  <Spinner />
                ) : (
                  <div className="row">
                    <SelectField label="Plan" value={planId} onChange={(e) => setPlanId(e.target.value)}>
                      <option value="">Choose a plan</option>
                      {plans.data.plans.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.price === 0 ? ' (free)' : ''}
                        </option>
                      ))}
                    </SelectField>
                    <div className="field">
                      <Button disabled={!planId} loading={busy} onClick={() => run(() => api.post(`/v1/customers/${id}/subscriptions`, { planId }), 'Plan given')}>
                        Give plan
                      </Button>
                    </div>
                  </div>
                )}
                <p className="field-hint">If the customer already has a plan running, the new one starts when it ends.</p>
              </Card>
            ) : null}

            <Card title="Plans">
              {c.subscriptions.length === 0 ? (
                <p className="muted">This customer has not had a plan yet.</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Plan</th>
                        <th>Status</th>
                        <th>From</th>
                        <th>Until</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {c.subscriptions.map((s) => (
                        <tr key={s.id}>
                          <td>{s.plan}</td>
                          <td>
                            <Badge tone={statusTone(s.status)}>{s.status}</Badge>
                          </td>
                          <td>{formatDateTime(s.startsAt)}</td>
                          <td>
                            {formatDateTime(s.expiresAt)}
                            {s.status === 'grace' && s.graceUntil ? (
                              <div className="field-hint">Slow WiFi until {formatDateTime(s.graceUntil)}</div>
                            ) : null}
                          </td>
                          <td className="num">
                            {can('subscriptions:write') && (s.status === 'active' || s.status === 'queued') ? (
                              <ConfirmButton small label="Cancel" confirmLabel="Yes, cancel it" onConfirm={() => run(() => api.post(`/v1/subscriptions/${s.id}/cancel`), 'Plan cancelled')} />
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            {can('customers:write') ? (
              <Card title="WiFi password">
                {newPassword ? (
                  <div className="note note-good">
                    <span>
                      New password: <strong className="mono">{newPassword}</strong>
                    </span>
                    <CopyButton text={newPassword} label="Copy password" />
                  </div>
                ) : null}
                <ConfirmButton
                  label="Reset WiFi password"
                  confirmLabel="Yes, reset it"
                  onConfirm={async () => {
                    try {
                      const r = await api.post<{ hotspotPassword: string }>(`/v1/customers/${id}/reset-password`);
                      setNewPassword(r.hotspotPassword);
                    } catch (err) {
                      toast(errorMessage(err), 'bad');
                    }
                  }}
                />
                <p className="field-hint" style={{ marginTop: 8 }}>
                  The old password stops working straight away. Tell the customer the new one.
                </p>
              </Card>
            ) : null}
            {can('customers:write') ? <ReminderSwitch id={id} initial={c.remindersEnabled} /> : null}
          </>
        )}
      </Async>
    </Modal>
  );
}

interface CoaOutcome {
  attempted: number;
  acknowledged: number;
  failed: number;
  skipped: 'disabled' | 'no_sessions' | null;
}

/** Cuts the customer's live WiFi sessions now (needs RADIUS CoA switched on in the server). */
function DisconnectNow({ id }: { id: string }) {
  const { api } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function disconnect() {
    setBusy(true);
    try {
      const r = await api.post<CoaOutcome>(`/v1/customers/${id}/disconnect`);
      if (r.skipped === 'disabled') {
        toast('Instant disconnect is off on this server (set RADIUS_COA_ENABLED=true to use it)', 'bad');
      } else if (r.attempted === 0) {
        toast('No open session to disconnect');
      } else if (r.acknowledged > 0 && r.failed === 0) {
        toast(`Disconnected ${r.acknowledged} session${r.acknowledged === 1 ? '' : 's'}`);
      } else if (r.acknowledged > 0) {
        toast(`Disconnected ${r.acknowledged}, but ${r.failed} session${r.failed === 1 ? '' : 's'} did not answer`, 'bad');
      } else {
        toast('The router did not answer the disconnect request', 'bad');
      }
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Disconnect now">
      <Button variant="secondary" loading={busy} onClick={disconnect}>
        Disconnect WiFi now
      </Button>
      <p className="field-hint" style={{ marginTop: 8 }}>
        Cuts this customer&apos;s live sessions straight away. Needs instant disconnect (RADIUS CoA) switched on for the
        server; otherwise they stay connected until their session ends.
      </p>
    </Card>
  );
}

function ReminderSwitch({ id, initial }: { id: string; initial: boolean }) {
  const { api } = useAuth();
  const toast = useToast();
  const [on, setOn] = useState(initial);
  return (
    <Card title="SMS reminders">
      <CheckField
        label="Text this customer before their plan ends"
        hint="Only used when you have turned reminders on in Settings. Switch off for customers who ask not to be texted."
        checked={on}
        onChange={async (e) => {
          const next = e.target.checked;
          setOn(next);
          try {
            await api.put(`/v1/customers/${id}/reminders`, { enabled: next });
            toast(next ? 'Reminders on' : 'Reminders off');
          } catch (err) {
            setOn(!next);
            toast(errorMessage(err), 'bad');
          }
        }}
      />
    </Card>
  );
}

function AccountIdEditor({ id, accountId, onSaved }: { id: string; accountId: string | null; onSaved: () => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const [value, setValue] = useState(accountId ?? '');
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.patch(`/v1/customers/${id}`, { accountId: value.trim() || null });
      toast('Subscriber account ID saved');
      onSaved();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Subscriber account">
      <form onSubmit={save}>
        <TextField
          label="Account ID"
          hint="Unique per operator; used for 30-, 90-, and 365-day plans."
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
        />
        <Button type="submit" loading={busy} disabled={value.trim() === (accountId ?? '')}>
          Save account ID
        </Button>
      </form>
    </Card>
  );
}

/** Records money taken at the counter (cash or another method) and gives the plan straight away. */
function RecordPayment({ id, plans, onRecorded }: { id: string; plans: Plan[] | null; onRecorded: () => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const paidPlans = (plans ?? []).filter((p) => p.price > 0);
  const [planId, setPlanId] = useState('');
  const [method, setMethod] = useState<'cash' | 'manual'>('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.post<{ receiptNo: string }>('/v1/payments', {
        customerId: id,
        planId,
        method,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      toast(`Payment recorded. Receipt ${r.receiptNo}`);
      setPlanId('');
      setNote('');
      onRecorded();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Record a payment">
      {plans === null ? (
        <Spinner />
      ) : paidPlans.length === 0 ? (
        <p className="muted">Create a paid plan first. This records the plan price as received.</p>
      ) : (
        <form onSubmit={submit}>
          <SelectField
            label="Plan paid for"
            value={planId}
            onChange={(e) => setPlanId(e.target.value)}
            hint="The plan starts now, or when the current plan ends."
          >
            <option value="">Choose a plan</option>
            {paidPlans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {formatMoney(p.price, p.currency)}
              </option>
            ))}
          </SelectField>
          <SelectField label="How it was paid" value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'manual')}>
            <option value="cash">Cash</option>
            <option value="manual">Other (bank or another mobile money number)</option>
          </SelectField>
          <TextField
            label="Note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={200}
            hint="For example: receipt book no. 14, or paid by Alice."
          />
          <Button type="submit" loading={busy} disabled={!planId}>
            Record payment
          </Button>
        </form>
      )}
    </Card>
  );
}

interface UsageInfo {
  state: 'setup_required' | 'schema_incomplete' | 'ready';
  plan: { name: string; dataCapMb: number | null } | null;
  usedBytes: number;
  usedBytes30d: number;
  limitBytes: number | null;
  openSession: { startedAt: string; lastSeen: string; framedIp: string | null; device: string | null } | null;
  lastSeen: string | null;
}

/** How much data this customer has used, read from FreeRADIUS accounting. */
function UsageCard({ id }: { id: string }) {
  const { api } = useAuth();
  const usage = useAsync(() => api.get<UsageInfo>(`/v1/customers/${id}/usage`), [id]);
  return (
    <Card title="Usage">
      <Async state={usage}>
        {(u) =>
          u.state === 'setup_required' ? (
            <p className="muted">Usage appears here once FreeRADIUS accounting is connected.</p>
          ) : u.state === 'schema_incomplete' ? (
            <p className="muted">FreeRADIUS accounting is missing some columns. Check the Traffic page for details.</p>
          ) : (
            <>
              <div className="activity-stats">
                <div>
                  <span className="stat-label">{u.plan ? 'Used this plan' : 'Used · 30 days'}</span>
                  <strong>{formatBytes(u.plan ? u.usedBytes : u.usedBytes30d)}</strong>
                </div>
                <div>
                  <span className="stat-label">Plan limit</span>
                  <strong>{u.plan ? dataLabel(u.plan.dataCapMb) : '—'}</strong>
                </div>
                <div>
                  <span className="stat-label">Last report</span>
                  <strong>{u.lastSeen ? formatDateTime(u.lastSeen) : '—'}</strong>
                </div>
              </div>
              {u.openSession ? (
                <p className="field-hint" style={{ marginTop: 8 }}>
                  Connected now
                  {u.openSession.framedIp ? ` · IP ${u.openSession.framedIp}` : ''}
                  {u.openSession.device ? ` · device ${u.openSession.device}` : ''} · since{' '}
                  {formatDateTime(u.openSession.startedAt)}
                </p>
              ) : (
                <p className="field-hint" style={{ marginTop: 8 }}>
                  Not connected now. Updated when the router sends usage reports.
                </p>
              )}
            </>
          )
        }
      </Async>
    </Card>
  );
}
