import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { dataLabel, formatDuration, formatMoney, speedLabel } from '../../shared/format';
import { Async, Badge, Button, Card, Empty, Modal, SelectField, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

export interface PlanRow {
  id: string;
  name: string;
  price: number;
  currency: string;
  durationMinutes: number;
  accountRequired: boolean;
  rateLimit: string | null;
  dataCapMb: number | null;
  throttleRate: string | null;
  graceMinutes: number;
  agentPrice: number | null;
  sharedUsers: number;
  maxFreePerCustomer: number | null;
  active: boolean;
}

const THROTTLE_CHOICES = [
  ['', 'Stop (no more data)'],
  ['256k/256k', 'Slow to 256 Kbps'],
  ['512k/512k', 'Slow to 512 Kbps'],
  ['1M/1M', 'Slow to 1 Mbps'],
  ['2M/2M', 'Slow to 2 Mbps'],
] as const;

const speedToRate = (mbps: string) => (mbps.trim() ? `${Number(mbps)}M/${Number(mbps)}M` : null);
const rateToSpeed = (rate: string | null) => {
  const m = rate ? /^(\d+)M\/\1M$/.exec(rate) : null;
  return m ? m[1]! : '';
};
function splitDuration(minutes: number): { amount: string; unit: 'minutes' | 'hours' | 'days' } {
  if (minutes % 1440 === 0) return { amount: String(minutes / 1440), unit: 'days' };
  if (minutes % 60 === 0) return { amount: String(minutes / 60), unit: 'hours' };
  return { amount: String(minutes), unit: 'minutes' };
}

export function Plans() {
  const { api, can } = useAuth();
  const toast = useToast();
  const list = useAsync(() => api.get<{ plans: PlanRow[] }>('/v1/plans?all=true'), []);
  const [editing, setEditing] = useState<PlanRow | 'new' | null>(null);
  const canWrite = can('plans:write');

  async function setActive(p: PlanRow, active: boolean) {
    try {
      await api.patch(`/v1/plans/${p.id}`, { active });
      toast(active ? 'Plan is on sale again' : 'Plan taken off sale');
      list.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Plans</h1>
        {canWrite ? <Button onClick={() => setEditing('new')}>New plan</Button> : null}
      </div>
      <Card>
        <Async state={list}>
          {(d) =>
            d.plans.length === 0 ? (
              <Empty title="No plans yet">{canWrite ? 'Create your first plan, for example a free 30-minute trial or a daily plan.' : 'The owner has not created any plans yet.'}</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Plan</th>
                      <th className="num">Price</th>
                      <th>Lasts</th>
                      <th>Speed</th>
                      <th>Data</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.plans.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.name}</strong>
                          {p.price === 0 && p.maxFreePerCustomer ? <div className="muted">Free, {p.maxFreePerCustomer}x per customer</div> : null}
                          {p.accountRequired ? <div className="muted">Subscriber account ID required</div> : null}
                        </td>
                        <td className="num">
                          {p.price === 0 ? 'Free' : formatMoney(p.price, p.currency)}
                          {p.agentPrice != null ? <div className="muted">Agent: {formatMoney(p.agentPrice, p.currency)}</div> : null}
                        </td>
                        <td>
                          {formatDuration(p.durationMinutes)}
                          {p.graceMinutes > 0 ? <div className="muted">then slow WiFi for {formatDuration(p.graceMinutes)}</div> : null}
                        </td>
                        <td>{speedLabel(p.rateLimit) ?? 'Full speed'}</td>
                        <td>
                          {dataLabel(p.dataCapMb)}
                          {p.dataCapMb != null && p.throttleRate ? (
                            <div className="muted">then {speedLabel(p.throttleRate)}</div>
                          ) : null}
                        </td>
                        <td>{p.active ? <Badge tone="good">On sale</Badge> : <Badge>Off sale</Badge>}</td>
                        <td className="num">
                          {canWrite ? (
                            <span className="actions" style={{ margin: 0, justifyContent: 'flex-end' }}>
                              <Button variant="secondary" className="btn-small" onClick={() => setEditing(p)}>
                                Edit
                              </Button>
                              <Button variant="secondary" className="btn-small" onClick={() => setActive(p, !p.active)}>
                                {p.active ? 'Take off sale' : 'Put on sale'}
                              </Button>
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Card>
      {editing ? (
        <PlanForm
          plan={editing === 'new' ? null : editing}
          onClose={(saved) => {
            setEditing(null);
            if (saved) list.reload();
          }}
        />
      ) : null}
    </>
  );
}

function PlanForm({ plan, onClose }: { plan: PlanRow | null; onClose: (saved: boolean) => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const [name, setName] = useState(plan?.name ?? '');
  const [price, setPrice] = useState(String(plan?.price ?? ''));
  const [agentPrice, setAgentPrice] = useState(plan?.agentPrice != null ? String(plan.agentPrice) : '');
  const initialDuration = plan ? splitDuration(plan.durationMinutes) : { amount: '1', unit: 'days' as const };
  const [amount, setAmount] = useState(initialDuration.amount);
  const [unit, setUnit] = useState<'minutes' | 'hours' | 'days'>(initialDuration.unit);
  const [speed, setSpeed] = useState(rateToSpeed(plan?.rateLimit ?? null));
  const [dataCap, setDataCap] = useState(plan?.dataCapMb != null ? String(plan.dataCapMb) : '');
  const [throttle, setThrottle] = useState(plan?.throttleRate ?? '');
  const [grace, setGrace] = useState(String(plan?.graceMinutes ?? 0));
  const [devices, setDevices] = useState(String(plan?.sharedUsers ?? 1));
  const [freeLimit, setFreeLimit] = useState(plan?.maxFreePerCustomer != null ? String(plan.maxFreePerCustomer) : '1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isNew = plan === null;
  const isFree = price.trim() === '0';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const mult = unit === 'minutes' ? 1 : unit === 'hours' ? 60 : 1440;
      const payload = {
        name: name.trim(),
        price: Number(price),
        durationMinutes: Math.round(Number(amount) * mult),
        rateLimit: speedToRate(speed),
        dataCapMb: dataCap.trim() ? Number(dataCap) : null,
        throttleRate: throttle || null,
        graceMinutes: Math.max(0, Math.round(Number(grace) || 0)),
        agentPrice: agentPrice.trim() ? Number(agentPrice) : null,
        sharedUsers: Number(devices) || 1,
        ...(isFree ? { maxFreePerCustomer: freeLimit.trim() ? Number(freeLimit) : null } : {}),
      };
      if (isNew) {
        await api.post('/v1/plans', payload);
        toast('Plan created');
      } else {
        await api.patch(`/v1/plans/${plan.id}`, payload);
        toast('Plan saved');
      }
      onClose(true);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={isNew ? 'New plan' : 'Edit plan'} onClose={() => onClose(false)}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <TextField label="Plan name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Daily 2 Mbps" required />
        <TextField label="Price (UGX)" hint="Enter 0 for a free plan" type="number" min={0} step={1} value={price} onChange={(e) => setPrice(e.target.value)} required />
        <TextField
          label="Agent price (UGX)"
          hint="What an agent pays from their wallet for each voucher. Leave empty for agents to create vouchers without a wallet charge."
          type="number"
          min={0}
          step={1}
          value={agentPrice}
          onChange={(e) => setAgentPrice(e.target.value)}
        />
        <div className="row">
          <TextField label="Lasts" type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} required />
          <SelectField label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as typeof unit)}>
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </SelectField>
        </div>
        <div className="actions" aria-label="Common plan durations">
          <span className="field-hint">Quick terms:</span>
          {[
            { label: '1 month · 30 days', days: 30 },
            { label: '3 months · 90 days', days: 90 },
            { label: '1 year · 365 days', days: 365 },
          ].map(({ label, days }) => (
            <Button
              key={days}
              type="button"
              variant="secondary"
              className="btn-small"
              aria-pressed={unit === 'days' && amount === String(days)}
              onClick={() => {
                setUnit('days');
                setAmount(String(days));
              }}
            >
              {label}
            </Button>
          ))}
        </div>
        <p className="field-hint" style={{ marginBottom: 14 }}>
          {isNew
            ? 'Paid plans of 30 days or longer require a subscriber account ID at checkout.'
            : 'Changing the length affects new purchases only. Customers already on this plan keep the time they paid for.'}
        </p>
        <TextField label="Speed (Mbps)" hint="Leave empty for full speed" type="number" min={1} value={speed} onChange={(e) => setSpeed(e.target.value)} />
        <TextField
          label="Data limit (MB)"
          hint="Leave empty for unlimited. Limits above 4000 MB need a slower speed after the limit, because the router cannot count that high on its own."
          type="number"
          min={1}
          value={dataCap}
          onChange={(e) => setDataCap(e.target.value)}
        />
        <SelectField
          label="After data runs out"
          hint="Only used when a data limit is set. Customers keep slow WiFi instead of being cut off."
          value={throttle}
          onChange={(e) => setThrottle(e.target.value)}
        >
          {THROTTLE_CHOICES.map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
          {throttle && !THROTTLE_CHOICES.some(([value]) => value === throttle) ? <option value={throttle}>{speedLabel(throttle) ?? throttle}</option> : null}
        </SelectField>
        <TextField
          label="Grace after the plan ends (minutes)"
          hint="0 cuts the customer off when the plan ends. Up to 7 days (10080): they keep slow WiFi until they buy again."
          type="number"
          min={0}
          max={10080}
          value={grace}
          onChange={(e) => setGrace(e.target.value)}
        />
        <TextField
          label="Devices at the same time"
          hint="Changing these limits applies when a customer next logs in."
          type="number"
          min={1}
          max={10}
          value={devices}
          onChange={(e) => setDevices(e.target.value)}
        />
        {isFree ? (
          <TextField label="Times each customer can use this free plan" hint="Leave empty for no limit" type="number" min={1} value={freeLimit} onChange={(e) => setFreeLimit(e.target.value)} />
        ) : null}
        <div className="actions">
          <Button type="submit" loading={busy}>
            {isNew ? 'Create plan' : 'Save'}
          </Button>
          <Button variant="secondary" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}
