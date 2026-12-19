import { useState } from 'react';
import { errorMessage } from '../../shared/api';
import { displayPhone, formatDateTime, formatMoney, paymentMethodLabel } from '../../shared/format';
import { Async, Badge, Button, Card, ConfirmButton, Empty, Modal, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface PaymentRow {
  id: string;
  status: string;
  amount: number;
  currency: string;
  provider: string;
  createdAt: string;
  completedAt: string | null;
  providerResponse?: { amount?: string | number; currency?: string; externalId?: string } | null;
  receiptNo: string | null;
  note: string | null;
  recordedBy: string | null;
  phone: string;
  plan: string;
}

const TABS = [
  ['', 'All'],
  ['pending', 'Waiting'],
  ['succeeded', 'Paid'],
  ['failed', 'Failed'],
  ['review', 'Needs checking'],
] as const;

const tone = (s: string) => (s === 'succeeded' ? 'good' : s === 'pending' ? 'info' : s === 'review' ? 'warn' : 'bad');
const label = (s: string) => (s === 'succeeded' ? 'Paid' : s === 'pending' ? 'Waiting' : s === 'review' ? 'Needs checking' : 'Failed');

export function Payments() {
  const { api, can, me } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [receipt, setReceipt] = useState<PaymentRow | null>(null);
  const list = useAsync(() => api.get<{ payments: PaymentRow[] }>(`/v1/payments?limit=100${status ? `&status=${status}` : ''}`), [status]);
  const canResolve = can('payments:resolve');

  async function resolve(id: string, action: 'approve' | 'reject') {
    try {
      await api.post(`/v1/payments/${id}/resolve`, { action });
      toast(action === 'approve' ? 'Payment approved and access granted' : 'Payment rejected');
      list.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>Payments</h1>
      </div>
      <Card>
        <div className="tabs" role="group" aria-label="Filter payments">
          {TABS.map(([value, text]) => (
            <button key={value} type="button" className="tab" aria-pressed={status === value} onClick={() => setStatus(value)}>
              {text}
            </button>
          ))}
        </div>
        {status === 'review' ? (
          <div className="note note-warn">
            These payments were reported as paid by the mobile money provider but the amount or order did not match, so no plan was given. Check the provider&apos;s records: approve to grant the plan, or reject to mark it failed.
          </div>
        ) : null}
        <Async state={list}>
          {(d) =>
            d.payments.length === 0 ? (
              <Empty title="No payments here">
                Mobile money payments and payments recorded by staff appear here, newest first.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Customer</th>
                      <th>Plan</th>
                      <th>Method</th>
                      <th className="num">Amount</th>
                      <th>Receipt</th>
                      <th>Status</th>
                      {canResolve ? <th /> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {d.payments.map((p) => (
                      <tr key={p.id}>
                        <td>{formatDateTime(p.createdAt)}</td>
                        <td>{displayPhone(p.phone)}</td>
                        <td>{p.plan}</td>
                        <td>{paymentMethodLabel(p.provider)}</td>
                        <td className="num">{formatMoney(p.amount, p.currency)}</td>
                        <td>
                          {p.receiptNo ? (
                            <Button variant="ghost" className="btn-small" onClick={() => setReceipt(p)} aria-label={`View receipt ${p.receiptNo}`}>
                              <span className="mono">{p.receiptNo}</span>
                            </Button>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          <Badge tone={tone(p.status)}>{label(p.status)}</Badge>
                          {p.status === 'review' && p.providerResponse ? (
                            <div className="field-hint">
                              Provider reported {String(p.providerResponse.amount ?? '?')} {p.providerResponse.currency ?? ''} (order{' '}
                              {String(p.providerResponse.externalId ?? '?')})
                            </div>
                          ) : null}
                        </td>
                        {canResolve ? (
                          <td className="num">
                            {p.status === 'review' ? (
                              <div className="actions" style={{ justifyContent: 'flex-end' }}>
                                <ConfirmButton
                                  small
                                  label="Approve"
                                  confirmLabel="Yes, approve"
                                  onConfirm={() => resolve(p.id, 'approve')}
                                />
                                <ConfirmButton
                                  small
                                  label="Reject"
                                  confirmLabel="Yes, reject"
                                  onConfirm={() => resolve(p.id, 'reject')}
                                />
                              </div>
                            ) : null}
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Card>

      {receipt ? (
        <Modal title="Receipt" onClose={() => setReceipt(null)}>
          <div className="print-area">
            <h3>{me?.tenant.name}</h3>
            <p className="muted" style={{ marginBottom: 12 }}>
              Payment receipt
            </p>
            <div className="cred">
              <div>
                <div className="label">Receipt number</div>
                <div className="value mono">{receipt.receiptNo ?? '—'}</div>
              </div>
            </div>
            <div className="cred">
              <div>
                <div className="label">Customer</div>
                <div className="value" style={{ fontSize: '1rem' }}>
                  {displayPhone(receipt.phone)}
                </div>
              </div>
            </div>
            <div className="cred">
              <div>
                <div className="label">Plan</div>
                <div className="value" style={{ fontSize: '1rem' }}>
                  {receipt.plan}
                </div>
              </div>
              <div>
                <div className="label">Amount</div>
                <div className="value" style={{ fontSize: '1rem' }}>
                  {formatMoney(receipt.amount, receipt.currency)}
                </div>
              </div>
            </div>
            <p className="field-hint" style={{ marginTop: 10 }}>
              {receipt.status === 'succeeded' ? 'Paid' : label(receipt.status)} {formatDateTime(receipt.completedAt ?? receipt.createdAt, true)} ·{' '}
              {paymentMethodLabel(receipt.provider)}
              {receipt.recordedBy ? ` · recorded by ${receipt.recordedBy}` : ''}
            </p>
            {receipt.note ? <p className="field-hint">Note: {receipt.note}</p> : null}
          </div>
          <div className="actions no-print">
            <Button variant="secondary" onClick={() => window.print()}>
              Print receipt
            </Button>
            <Button variant="secondary" onClick={() => setReceipt(null)}>
              Done
            </Button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
