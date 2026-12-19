import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime, formatMoney } from '../../shared/format';
import { Link } from '../../shared/router';
import { Async, Badge, Button, Card, ConfirmButton, CopyButton, Empty, Modal, SelectField, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';
import type { PlanRow } from './Plans';

interface VoucherRow {
  code: string;
  status: string;
  plan: string;
  createdAt: string;
  redeemedAt: string | null;
  source: 'batch' | 'guest_payment';
}

export function Vouchers() {
  const { api, can, me } = useAuth();
  const toast = useToast();
  const [filter, setFilter] = useState<'' | 'unused' | 'redeemed' | 'void'>('');
  const list = useAsync(() => api.get<{ vouchers: VoucherRow[] }>(`/v1/vouchers?limit=200${filter ? `&status=${filter}` : ''}`), [filter]);
  const isAgent = me?.role === 'agent';
  const wallet = useAsync(
    () => (isAgent ? api.get<{ balance: number; currency: string }>('/v1/agent/wallet') : Promise.resolve(null)),
    [isAgent],
  );
  const [creating, setCreating] = useState(false);
  const [made, setMade] = useState<{ codes: string[]; plan: string } | null>(null);

  async function cancelVoucher(code: string) {
    try {
      await api.post(`/v1/vouchers/${encodeURIComponent(code)}/void`);
      toast('Voucher cancelled');
      list.reload();
      wallet.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Vouchers</h1>
        {can('vouchers:write') ? <Button onClick={() => setCreating(true)}>Create vouchers</Button> : null}
      </div>
      {isAgent && wallet.data ? (
        <div className="note note-info" role="status">
          <span>
            Wallet balance: <strong>{formatMoney(wallet.data.balance, wallet.data.currency)}</strong>
          </span>
          <Link className="text-link" to="/admin/agents">
            Open my wallet
          </Link>
        </div>
      ) : null}
      <Card>
        <div className="tabs" role="group" aria-label="Filter vouchers">
          {(
            [
              ['', 'All'],
              ['unused', 'Not used'],
              ['redeemed', 'Used'],
              ['void', 'Cancelled'],
            ] as const
          ).map(([value, label]) => (
            <button key={value} type="button" className="tab" aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        <Async state={list}>
          {(d) =>
            d.vouchers.length === 0 ? (
              <Empty title="No vouchers here">Create a batch to sell or hand out. Each code works once.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Plan</th>
                      <th>Source</th>
                      <th>Status</th>
                      <th>Created</th>
                      <th>Used</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.vouchers.map((v) => (
                      <tr key={v.code}>
                        <td className="mono">{v.code}</td>
                        <td>{v.plan}</td>
                        <td>{v.source === 'guest_payment' ? <Badge tone="info">Guest payment</Badge> : <span className="muted">Batch</span>}</td>
                        <td>
                          {v.status === 'unused' ? (
                            <Badge tone="info">Not used</Badge>
                          ) : v.status === 'redeemed' ? (
                            <Badge tone="good">Used</Badge>
                          ) : v.status === 'void' ? (
                            <Badge>Cancelled</Badge>
                          ) : (
                            <Badge>{v.status}</Badge>
                          )}
                        </td>
                        <td>{formatDateTime(v.createdAt)}</td>
                        <td>{v.redeemedAt ? formatDateTime(v.redeemedAt) : '-'}</td>
                        <td className="num">
                          {v.status === 'unused' && v.source !== 'guest_payment' && can('vouchers:write') ? (
                            <ConfirmButton small label="Cancel" confirmLabel="Yes, cancel it" onConfirm={() => cancelVoucher(v.code)} />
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
      {creating ? (
        <CreateVouchers
          onClose={(result) => {
            setCreating(false);
            if (result) {
              setMade(result);
              list.reload();
              wallet.reload();
            }
          }}
        />
      ) : null}
      {made ? <NewCodes made={made} onClose={() => setMade(null)} /> : null}
    </>
  );
}

function CreateVouchers({ onClose }: { onClose: (result?: { codes: string[]; plan: string }) => void }) {
  const { api, me } = useAuth();
  const plans = useAsync(() => api.get<{ plans: PlanRow[] }>('/v1/plans'), []);
  const [planId, setPlanId] = useState('');
  const [quantity, setQuantity] = useState('10');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = plans.data?.plans.find((p) => p.id === planId) ?? null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ codes: string[] }>('/v1/voucher-batches', { planId, quantity: Number(quantity), ...(note.trim() ? { note: note.trim() } : {}) });
      const plan = plans.data?.plans.find((p) => p.id === planId)?.name ?? '';
      onClose({ codes: r.codes, plan });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="Create vouchers" onClose={() => onClose()}>
      <Async state={plans}>
        {(d) => (
          <form onSubmit={submit}>
            {error ? (
              <div className="note note-bad" role="alert">
                {error}
              </div>
            ) : null}
            <SelectField label="Plan" value={planId} onChange={(e) => setPlanId(e.target.value)} required>
              <option value="">Choose a plan</option>
              {d.plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </SelectField>
            <TextField label="How many" type="number" min={1} max={500} value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
            {me?.role === 'agent' && selected?.agentPrice != null && Number(quantity) > 0 ? (
              <p className="field-hint">
                This batch costs {formatMoney(selected.agentPrice * Number(quantity), selected.currency)} from your wallet.
              </p>
            ) : null}
            <TextField label="Note (optional)" hint="For your own records, for example the agent or event" value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="actions">
              <Button type="submit" loading={busy} disabled={!planId}>
                Create
              </Button>
              <Button variant="secondary" onClick={() => onClose()}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Async>
    </Modal>
  );
}

function NewCodes({ made, onClose }: { made: { codes: string[]; plan: string }; onClose: () => void }) {
  return (
    <Modal title={`${made.codes.length} voucher${made.codes.length === 1 ? '' : 's'} created`} onClose={onClose} wide>
      <div className="note note-warn no-print">Save or print these now. You can see unused codes again in the list.</div>
      <div className="print-area">
        <div className="codes">
          {made.codes.map((c) => (
            <div className="code" key={c}>
              {c}
              <small>{made.plan}</small>
            </div>
          ))}
        </div>
      </div>
      <div className="actions no-print">
        <CopyButton text={made.codes.join('\n')} label="Copy all codes" />
        <Button variant="secondary" onClick={() => window.print()}>
          Print
        </Button>
        <Button onClick={onClose}>Done</Button>
      </div>
    </Modal>
  );
}
