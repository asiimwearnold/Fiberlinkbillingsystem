import { useState } from 'react';
import { errorMessage } from '../../shared/api';
import { formatMoney, paymentMethodLabel } from '../../shared/format';
import { Async, Button, Card, Empty, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface RevenueByPlan {
  currency: string;
  rows: Array<{ plan: string; payments: number; revenue: number }>;
}
interface RevenueByMethod {
  currency: string;
  rows: Array<{ method: string; payments: number; revenue: number }>;
}

const PERIODS = [
  [7, 'Last 7 days'],
  [30, 'Last 30 days'],
  [90, 'Last 90 days'],
] as const;

export function Reports() {
  const { api, can } = useAuth();
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const byPlan = useAsync(() => api.get<RevenueByPlan>(`/v1/reports/revenue-by-plan?days=${days}`), [days]);
  const byMethod = useAsync(() => api.get<RevenueByMethod>(`/v1/reports/revenue-by-method?days=${days}`), [days]);
  const canExport = can('customers:read');

  async function downloadCsv() {
    setBusy(true);
    try {
      const csv = await api.getText(`/v1/reports/payments.csv?days=${days}`);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `payments-${days}-days.csv`;
      a.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      toast(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">MONEY</span>
          <h1>Reports</h1>
          <p className="page-subtitle">Where the money came from. Totals only, no customer details.</p>
        </div>
        <span className="period-chip">EAT</span>
      </div>

      <Card>
        <div className="tabs" role="group" aria-label="Report period">
          {PERIODS.map(([value, text]) => (
            <button key={value} type="button" className="tab" aria-pressed={days === value} onClick={() => setDays(value)}>
              {text}
            </button>
          ))}
        </div>
        <p className="field-hint">Money received from paid plans, counted on the day it was paid.</p>
      </Card>

      <div className="overview-columns">
        <Card title="Revenue by plan">
          <Async state={byPlan}>
            {(d) =>
              d.rows.length === 0 ? (
                <Empty title="No payments yet">Paid plans and recorded payments show up here.</Empty>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Plan</th>
                        <th className="num">Payments</th>
                        <th className="num">Received</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.rows.map((r) => (
                        <tr key={r.plan}>
                          <td>{r.plan}</td>
                          <td className="num">{r.payments}</td>
                          <td className="num">{formatMoney(r.revenue, d.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Async>
        </Card>

        <Card title="Revenue by payment method">
          <Async state={byMethod}>
            {(d) =>
              d.rows.length === 0 ? (
                <Empty title="No payments yet">Mobile money and cash payments show up here.</Empty>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Method</th>
                        <th className="num">Payments</th>
                        <th className="num">Received</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.rows.map((r) => (
                        <tr key={r.method}>
                          <td>{paymentMethodLabel(r.method)}</td>
                          <td className="num">{r.payments}</td>
                          <td className="num">{formatMoney(r.revenue, d.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Async>
        </Card>
      </div>

      <Card title="Download payments">
        {canExport ? (
          <>
            <p className="muted" style={{ marginBottom: 12 }}>
              A spreadsheet of payments in this period, for your records or your accountant. Includes customer phone
              numbers, so keep the file safe.
            </p>
            <Button variant="secondary" loading={busy} onClick={downloadCsv}>
              Download CSV
            </Button>
          </>
        ) : (
          <p className="muted">Ask an owner, manager or support person to download payment records.</p>
        )}
      </Card>
    </>
  );
}