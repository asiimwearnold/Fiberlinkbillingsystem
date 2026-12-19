import { useState, type FormEvent } from 'react';
import { errorMessage } from '../../shared/api';
import { formatDateTime, formatMoney } from '../../shared/format';
import { Async, Badge, Button, Card, Empty, Modal, Stat, TextField, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface AgentRow {
  id: string;
  name: string;
  email: string;
  active: boolean;
  balance: number;
  vouchers: number;
  createdAt: string;
}
interface WalletEntry {
  id: number;
  kind: string;
  amount: number;
  note: string | null;
  batchId: string | null;
  createdAt: string;
  createdBy: string | null;
}
interface Wallet {
  staffId: string;
  name: string;
  balance: number;
  currency: string;
  summary: { batches: number; issued: number; redeemed: number; spent: number; toppedUp: number; redeemedValue: number };
  entries: WalletEntry[];
}

const kindLabel = (e: WalletEntry) =>
  e.kind === 'top_up' ? 'Top-up' : e.kind === 'voucher_batch' ? 'Voucher batch' : e.amount > 0 ? 'Refund or correction' : 'Correction';

export function Agents() {
  const { me } = useAuth();
  return me?.role === 'agent' ? <MyWallet /> : <AgentsAdmin />;
}

function MyWallet() {
  const { api } = useAuth();
  const wallet = useAsync(() => api.get<Wallet>('/v1/agent/wallet'), []);
  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">RESELLER</span>
          <h1>My wallet</h1>
          <p className="page-subtitle">Your float with the operator, and what you have sold.</p>
        </div>
      </div>
      <Async state={wallet}>
        {(w) => (
          <>
            <div className="stats">
              <Stat label="Wallet balance" value={formatMoney(w.balance, w.currency)} accent hint="Used to create voucher batches" />
              <Stat label="Vouchers issued" value={w.summary.issued} hint={`${w.summary.batches} batch${w.summary.batches === 1 ? '' : 'es'}`} />
              <Stat label="Vouchers used" value={w.summary.redeemed} hint="Redeemed by customers" />
              <Stat label="Value used" value={formatMoney(w.summary.redeemedValue, w.currency)} hint="At plan price" />
            </div>
            <Card title="Wallet activity">
              <WalletEntries w={w} />
            </Card>
          </>
        )}
      </Async>
    </>
  );
}

function WalletEntries({ w }: { w: Wallet }) {
  if (w.entries.length === 0) {
    return <Empty title="No wallet activity yet">Top-ups and voucher batches appear here once the operator records them.</Empty>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>What</th>
            <th className="num">Amount</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {w.entries.map((e) => (
            <tr key={e.id}>
              <td>{formatDateTime(e.createdAt)}</td>
              <td>{kindLabel(e)}</td>
              <td className="num">
                {e.amount > 0 ? '+' : '-'}
                {formatMoney(Math.abs(e.amount), w.currency)}
              </td>
              <td>{e.note ?? <span className="muted">-</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AgentsAdmin() {
  const { api } = useAuth();
  const list = useAsync(() => api.get<{ currency: string; agents: AgentRow[] }>('/v1/agents'), []);
  const [topUp, setTopUp] = useState<{ agent: AgentRow; currency: string } | null>(null);
  const [viewing, setViewing] = useState<AgentRow | null>(null);

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">RESELLERS</span>
          <h1>Agents &amp; wallets</h1>
          <p className="page-subtitle">Agents who sell vouchers for you: their float, top-ups and statements.</p>
        </div>
      </div>
      <Async state={list}>
        {(d) => (
          <Card>
            {d.agents.length === 0 ? (
              <Empty title="No agents yet">
                Add someone with the agent role on the Team page, then top up their wallet here and set an agent price on a
                plan.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th className="num">Wallet</th>
                      <th className="num">Vouchers</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.agents.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <strong>{a.name}</strong>
                          <div className="muted">{a.email}</div>
                        </td>
                        <td className="num">{formatMoney(a.balance, d.currency)}</td>
                        <td className="num">{a.vouchers}</td>
                        <td>{a.active ? <Badge tone="good">Active</Badge> : <Badge>Off</Badge>}</td>
                        <td className="num">
                          <span className="actions" style={{ margin: 0, justifyContent: 'flex-end' }}>
                            <Button variant="secondary" className="btn-small" onClick={() => setViewing(a)}>
                              Statement
                            </Button>
                            <Button variant="secondary" className="btn-small" onClick={() => setTopUp({ agent: a, currency: d.currency })}>
                              Top up
                            </Button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </Async>
      {topUp ? (
        <TopUpModal
          agent={topUp.agent}
          currency={topUp.currency}
          onClose={(changed) => {
            setTopUp(null);
            if (changed) list.reload();
          }}
        />
      ) : null}
      {viewing ? <StatementModal agent={viewing} onClose={() => setViewing(null)} /> : null}
    </>
  );
}

function TopUpModal({ agent, currency, onClose }: { agent: AgentRow; currency: string; onClose: (changed: boolean) => void }) {
  const { api } = useAuth();
  const toast = useToast();
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post(`/v1/agents/${agent.id}/wallet`, {
        amount: Number(amount),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      toast('Wallet updated');
      onClose(true);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Top up ${agent.name}`} onClose={() => onClose(false)}>
      <form onSubmit={submit}>
        {error ? (
          <div className="note note-bad" role="alert">
            {error}
          </div>
        ) : null}
        <p className="muted" style={{ marginBottom: 12 }}>
          Current wallet: {formatMoney(agent.balance, currency)}
        </p>
        <TextField
          label="Amount"
          hint="Positive when the agent pays you; negative to correct a mistake."
          type="number"
          step={1}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          required
        />
        <TextField label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
        <div className="actions">
          <Button type="submit" loading={busy} disabled={!amount.trim() || Number(amount) === 0}>
            Save
          </Button>
          <Button variant="secondary" onClick={() => onClose(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function StatementModal({ agent, onClose }: { agent: AgentRow; onClose: () => void }) {
  const { api } = useAuth();
  const wallet = useAsync(() => api.get<Wallet>(`/v1/agents/${agent.id}/wallet`), [agent.id]);
  return (
    <Modal title={`${agent.name} — statement`} onClose={onClose} wide>
      <Async state={wallet}>
        {(w) => (
          <>
            <p style={{ marginBottom: 4 }}>
              <strong>Balance: {formatMoney(w.balance, w.currency)}</strong>
            </p>
            <p className="muted" style={{ marginBottom: 12 }}>
              Topped up {formatMoney(w.summary.toppedUp, w.currency)} · spent on vouchers {formatMoney(w.summary.spent, w.currency)} ·
              vouchers used {w.summary.redeemed} of {w.summary.issued} ({formatMoney(w.summary.redeemedValue, w.currency)})
            </p>
            <WalletEntries w={w} />
          </>
        )}
      </Async>
      <div className="actions">
        <Button variant="secondary" onClick={onClose}>
          Done
        </Button>
      </div>
    </Modal>
  );
}