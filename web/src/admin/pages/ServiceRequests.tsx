import { useState } from 'react';
import { errorMessage } from '../../shared/api';
import { displayPhone, formatDateTime } from '../../shared/format';
import { Async, Badge, Button, Card, Empty, useAsync, useToast } from '../../shared/ui';
import { useAuth } from '../auth';

interface RequestRow {
  id: string;
  service: string;
  name: string | null;
  phone: string;
  location: string;
  notes: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

const TABS = [
  ['', 'All'],
  ['new', 'New'],
  ['contacted', 'Contacted'],
  ['closed', 'Closed'],
] as const;

const tone = (s: string) => (s === 'new' ? 'warn' : s === 'contacted' ? 'info' : 'neutral');
const label = (s: string) => (s === 'new' ? 'New' : s === 'contacted' ? 'Contacted' : 'Closed');

export function ServiceRequests() {
  const { api, can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const list = useAsync(
    () => api.get<{ requests: RequestRow[] }>(`/v1/service-requests?limit=100${status ? `&status=${status}` : ''}`),
    [status],
  );

  async function setStatusFor(r: RequestRow, next: 'new' | 'contacted' | 'closed') {
    try {
      await api.patch(`/v1/service-requests/${r.id}`, { status: next });
      toast(`Marked ${label(next).toLowerCase()}`);
      list.reload();
    } catch (err) {
      toast(errorMessage(err), 'bad');
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">FIBER &amp; INSTALLATIONS</span>
          <h1>Installation requests</h1>
          <p className="page-subtitle">People who asked for a fiber installation from your hotspot page.</p>
        </div>
      </div>
      <Card>
        <div className="tabs" role="group" aria-label="Filter requests">
          {TABS.map(([value, text]) => (
            <button key={value} type="button" className="tab" aria-pressed={status === value} onClick={() => setStatus(value)}>
              {text}
            </button>
          ))}
        </div>
        <Async state={list}>
          {(d) =>
            d.requests.length === 0 ? (
              <Empty title="No installation requests here">
                Requests from your customer page appear here with the person&apos;s phone, location and notes.
              </Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Person</th>
                      <th>Location</th>
                      <th>Notes</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.requests.map((r) => (
                      <tr key={r.id}>
                        <td>{formatDateTime(r.createdAt)}</td>
                        <td>
                          <strong>{displayPhone(r.phone)}</strong>
                          {r.name ? <div className="muted">{r.name}</div> : null}
                        </td>
                        <td>{r.location}</td>
                        <td>{r.notes ?? <span className="muted">-</span>}</td>
                        <td>
                          <Badge tone={tone(r.status)}>{label(r.status)}</Badge>
                        </td>
                        <td className="num">
                          {can('customers:write') ? (
                            <span className="actions" style={{ margin: 0, justifyContent: 'flex-end' }}>
                              {r.status === 'new' ? (
                                <Button variant="secondary" className="btn-small" onClick={() => setStatusFor(r, 'contacted')}>
                                  Mark contacted
                                </Button>
                              ) : null}
                              {r.status !== 'closed' ? (
                                <Button variant="secondary" className="btn-small" onClick={() => setStatusFor(r, 'closed')}>
                                  Close
                                </Button>
                              ) : (
                                <Button variant="secondary" className="btn-small" onClick={() => setStatusFor(r, 'new')}>
                                  Reopen
                                </Button>
                              )}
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
    </>
  );
}
