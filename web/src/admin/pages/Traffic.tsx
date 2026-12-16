import { useEffect } from 'react';
import { displayPhone, formatBytes, formatDateTime } from '../../shared/format';
import { Async, Badge, Card, Empty, useAsync } from '../../shared/ui';
import { useAuth } from '../auth';

interface Router {
  nasIp: string;
  name?: string | null;
  site?: string | null;
  openSessions: number;
  sessions30d: number;
  trafficBytes30d: number;
  lastSeen: string;
  recentlySeen: boolean;
}

interface Session {
  username: string;
  nasIp: string;
  framedIp: string | null;
  startedAt: string;
  lastSeen: string;
  stoppedAt: string | null;
  sessionSeconds: number;
  inputBytes: number;
  outputBytes: number;
}

interface TrafficReport {
  state: 'setup_required' | 'schema_incomplete' | 'ready';
  missingColumns: string[];
  openSessions: number;
  sessions30d: number;
  trafficBytes30d: number;
  detectedRouters: number;
  lastAccountingAt: string | null;
  routers: Router[];
  recentSessions: Session[];
}

function durationLabel(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function Traffic() {
  const { api } = useAuth();
  const report = useAsync(() => api.get<TrafficReport>('/v1/reports/traffic'), []);
  useEffect(() => {
    const timer = window.setInterval(report.reload, 30_000);
    return () => window.clearInterval(timer);
  }, [report.reload]);

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">NETWORK OPERATIONS</span>
          <h1>Traffic &amp; routers</h1>
          <p className="page-subtitle">Usage, sessions and routers detected by FreeRADIUS accounting.</p>
        </div>
        <span className="period-chip">Last 30 days | auto-refresh 30s</span>
      </div>
      <Async state={report}>
        {(r) => {
          if (r.state === 'setup_required') {
            return (
              <Card>
                <div className="setup-state">
                  <span className="setup-icon" aria-hidden="true">R</span>
                  <div>
                    <span className="eyebrow">ACCOUNTING NOT DETECTED</span>
                    <h2>Waiting for FreeRADIUS accounting</h2>
                    <p>
                      Import FreeRADIUS&apos;s PostgreSQL schema and enable accounting on the router. A router appears
                      here automatically after its first customer accounting record arrives.
                    </p>
                  </div>
                </div>
              </Card>
            );
          }
          if (r.state === 'schema_incomplete') {
            return (
              <div className="note note-warn" role="status">
                <div>
                  <strong>FreeRADIUS accounting schema is incomplete.</strong>
                  <p>Missing columns: {r.missingColumns.join(', ')}</p>
                </div>
              </div>
            );
          }

          return (
            <>
              <div className="stats stats-network">
                <div className="stat stat-accent">
                  <div className="stat-label">Open RADIUS sessions</div>
                  <div className="stat-value">{r.openSessions}</div>
                  <div className="stat-hint">Accounting records without a stop event</div>
                </div>
                <div className="stat">
                  <div className="stat-label">Traffic recorded</div>
                  <div className="stat-value">{formatBytes(r.trafficBytes30d)}</div>
                  <div className="stat-hint">Sessions started in the last 30 days</div>
                </div>
                <div className="stat">
                  <div className="stat-label">Sessions started</div>
                  <div className="stat-value">{r.sessions30d}</div>
                  <div className="stat-hint">Last 30 days</div>
                </div>
                <div className="stat">
                  <div className="stat-label">Routers detected</div>
                  <div className="stat-value">{r.detectedRouters}</div>
                  <div className="stat-hint">NAS devices with recent accounting</div>
                </div>
              </div>

              <div className="traffic-grid">
                <Card title="Detected routers" actions={<span className="muted">NAS address</span>}>
                  {r.routers.length === 0 ? (
                    <Empty title="No routers detected yet">
                      A router will appear after it sends its first accounting record for a customer.
                    </Empty>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Router / NAS</th>
                            <th>Open sessions</th>
                            <th>Traffic (30d)</th>
                            <th>Last accounting</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.routers.map((router) => (
                            <tr key={router.nasIp}>
                              <td>
                                {router.name ? <strong>{router.name}</strong> : null}
                                {router.name ? <div className="table-sub">{router.site ? `${router.site} · ` : ''}<span className="mono">{router.nasIp}</span></div> : <span className="mono">{router.nasIp}</span>}
                                <div className="table-sub">
                                  <Badge tone={router.recentlySeen ? 'good' : 'neutral'}>
                                    {router.recentlySeen ? 'Report under 10 min' : 'No recent report'}
                                  </Badge>
                                </div>
                              </td>
                              <td>{router.openSessions}</td>
                              <td>{formatBytes(router.trafficBytes30d)}</td>
                              <td>{formatDateTime(router.lastSeen)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>
                <Card title="Accounting status">
                  <div className="status-panel">
                    <span className={`status-mark${r.lastAccountingAt ? ' is-good' : ''}`} aria-hidden="true" />
                    <div>
                      <strong>{r.lastAccountingAt ? 'Records received' : 'Waiting for first session'}</strong>
                      <p className="muted">
                        {r.lastAccountingAt ? `Last report ${formatDateTime(r.lastAccountingAt)}` : 'No customer sessions recorded yet.'}
                      </p>
                    </div>
                  </div>
                  <p className="help-copy">
                    "Recent report" means FreeRADIUS received an accounting update within 10 minutes. It is not a
                    router ping or a live bandwidth measurement.
                  </p>
                </Card>
              </div>

              <Card title="Recent customer sessions" actions={<span className="muted">Latest 20 | last 30 days</span>}>
                {r.recentSessions.length === 0 ? (
                  <Empty title="No sessions recorded yet">Sessions will appear after a router sends accounting data.</Empty>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Subscriber</th>
                          <th>Router / NAS</th>
                          <th>Hotspot IP</th>
                          <th>Received</th>
                          <th>Sent</th>
                          <th>Duration</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.recentSessions.map((session) => (
                          <tr key={`${session.username}-${session.nasIp}-${session.startedAt}`}>
                            <td className="mono">{displayPhone(session.username.split('@')[0] ?? session.username)}</td>
                            <td className="mono">{session.nasIp}</td>
                            <td className="mono">{session.framedIp ?? '-'}</td>
                            <td>{formatBytes(session.inputBytes)}</td>
                            <td>{formatBytes(session.outputBytes)}</td>
                            <td>{durationLabel(session.sessionSeconds)}</td>
                            <td><Badge tone={session.stoppedAt ? 'neutral' : 'good'}>{session.stoppedAt ? 'Closed' : 'Open'}</Badge></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </>
          );
        }}
      </Async>
    </>
  );
}
