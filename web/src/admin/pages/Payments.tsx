import { useState } from 'react';
import { displayPhone, formatDateTime, formatMoney } from '../../shared/format';
import { Async, Badge, Card, Empty, useAsync } from '../../shared/ui';
import { useAuth } from '../auth';

interface PaymentRow {
  id: string;
  status: string;
  amount: number;
  currency: string;
  provider: string;
  createdAt: string;
  completedAt: string | null;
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
  const { api } = useAuth();
  const [status, setStatus] = useState('');
  const list = useAsync(() => api.get<{ payments: PaymentRow[] }>(`/v1/payments?limit=100${status ? `&status=${status}` : ''}`), [status]);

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
            These payments were reported as paid by the mobile money provider but the amount or order did not match, so no plan was given. Check the provider's records, then give the customer a plan by hand if it is right.
          </div>
        ) : null}
        <Async state={list}>
          {(d) =>
            d.payments.length === 0 ? (
              <Empty title="No payments here" />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Customer</th>
                      <th>Plan</th>
                      <th className="num">Amount</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.payments.map((p) => (
                      <tr key={p.id}>
                        <td>{formatDateTime(p.createdAt)}</td>
                        <td>{displayPhone(p.phone)}</td>
                        <td>{p.plan}</td>
                        <td className="num">{formatMoney(p.amount, p.currency)}</td>
                        <td>
                          <Badge tone={tone(p.status)}>{label(p.status)}</Badge>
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
    </>
  );
}
