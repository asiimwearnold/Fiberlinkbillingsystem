import { useEffect } from 'react';
import { formatBytes, formatDay, formatMoney } from '../../shared/format';
import { Link } from '../../shared/router';
import { Async, Badge, Card, Stat, useAsync } from '../../shared/ui';
import { useAuth } from '../auth';

interface Summary {
  customers: number;
  activeSubscriptions: number;
  newCustomers30d: number;
  revenue30d: number;
  currency: string;
  paymentsNeedingReview: number;
  activeByPlan: Array<{ plan: string; active: number }>;
}
interface Daily {
  currency: string;
  days: Array<{ date: string; amount: number }>;
}

interface Traffic {
  state: 'setup_required' | 'schema_incomplete' | 'ready';
  openSessions: number;
  trafficBytes30d: number;
  detectedRouters: number;
  routers: Array<{ nasIp: string; openSessions: number; lastSeen: string; recentlySeen: boolean }>;
}

function SetupChecklist({
  summary,
  trafficState,
  can,
}: {
  summary: Summary;
  trafficState: Traffic['state'] | undefined;
  can: (permission: string) => boolean;
}) {
  const steps: Array<{ title: string; description: string; href: string; action: string; done: boolean }> = [];
  if (can('plans:write')) {
    steps.push({
      title: 'Create your first plan',
      description: 'Set the price, speed and duration customers can buy.',
      href: '/admin/plans',
      action: 'Open plans',
      done: summary.activeByPlan.length > 0,
    });
  }
  if (can('customers:write')) {
    steps.push({
      title: 'Add your first customer',
      description: 'Add a customer yourself or share your portal link.',
      href: '/admin/customers',
      action: 'Open customers',
      done: summary.customers > 0,
    });
  }
  if (can('traffic:read') && trafficState && trafficState !== 'ready') {
    steps.push({
      title: 'Connect FreeRADIUS accounting',
      description: 'Enable accounting on your router; it will appear after its first report.',
      href: '/admin/traffic',
      action: 'View setup',
      done: false,
    });
  }

  const completed = steps.filter((step) => step.done).length;
  if (!steps.some((step) => !step.done)) return null;

  return (
    <Card title="Get started" actions={<span className="muted">{completed} of {steps.length} complete</span>}>
      <ol className="setup-checklist">
        {steps.map((step, index) => (
          <li className={`setup-checklist-item${step.done ? ' is-done' : ''}`} key={step.title}>
            <span className="setup-checklist-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <div className="setup-checklist-copy">
              <strong>{step.title}</strong>
              <p>{step.description}</p>
            </div>
            {step.done ? <Badge tone="good">Done</Badge> : <Link className="text-link" to={step.href}>{step.action}</Link>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

function RevenueChart({ data }: { data: Daily }) {
  const width = 1000;
  const height = 250;
  const max = Math.max(1, ...data.days.map((x) => x.amount));
  const points = data.days.map((item, index) => {
    const x = data.days.length <= 1 ? width / 2 : (index / (data.days.length - 1)) * width;
    const y = height - (item.amount / max) * (height - 24) - 12;
    return { ...item, x, y };
  });
  const line = points.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' ');
  const area = `${line} L ${width} ${height} L 0 ${height} Z`;
  const total = data.days.reduce((n, x) => n + x.amount, 0);

  return (
    <>
      {total === 0 ? <p className="chart-empty">No payments yet in this period.</p> : null}
      <svg className="revenue-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Daily money received, total ${formatMoney(total, data.currency)}`}>
        <defs>
          <linearGradient id="revenue-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" className="chart-gradient-start" />
            <stop offset="100%" className="chart-gradient-end" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map((row) => (
          <line key={row} className="chart-gridline" x1="0" x2={width} y1={(height / 3) * row} y2={(height / 3) * row} />
        ))}
        <path className="chart-area" d={area} />
        <path className="chart-line" d={line} />
        {points.map((point) => (
          <circle key={point.date} className="chart-point" cx={point.x} cy={point.y} r="4">
            <title>{`${formatDay(point.date)}: ${formatMoney(point.amount, data.currency)}`}</title>
          </circle>
        ))}
      </svg>
      <div className="bar-axis">
        <span>{formatDay(data.days[0]!.date)}</span>
        <span>{formatDay(data.days[data.days.length - 1]!.date)}</span>
      </div>
    </>
  );
}

export function Overview() {
  const { api, can } = useAuth();
  const summary = useAsync(() => api.get<Summary>('/v1/reports/summary'), []);
  const daily = useAsync(() => api.get<Daily>('/v1/reports/revenue-daily?days=30'), []);
  // Traffic details are only for roles allowed to see them; the read-only investor view is not.
  const canSeeTraffic = can('traffic:read');
  const traffic = useAsync(() => (canSeeTraffic ? api.get<Traffic>('/v1/reports/traffic') : Promise.resolve(null)), [canSeeTraffic]);
  useEffect(() => {
    if (!canSeeTraffic) return;
    const timer = window.setInterval(traffic.reload, 30_000);
    return () => window.clearInterval(timer);
  }, [traffic.reload, canSeeTraffic]);

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">BUSINESS SNAPSHOT</span>
          <h1>Overview</h1>
          <p className="page-subtitle">Revenue, subscribers and hotspot activity at a glance.</p>
        </div>
        <span className="period-chip">Last 30 days | EAT</span>
      </div>
      <Async state={summary}>
        {(s) => (
          <>
            <SetupChecklist summary={s} trafficState={traffic.data?.state} can={can} />
            <div className="stats">
              <Stat label="Money received" value={formatMoney(s.revenue30d, s.currency)} hint="All payment methods · last 30 days" accent />
              <Stat label="Active subscriptions" value={s.activeSubscriptions} hint="Plans running now" />
              <Stat label="Total subscribers" value={s.customers} />
              <Stat label="New subscribers" value={s.newCustomers30d} hint="Last 30 days" />
            </div>
            {s.paymentsNeedingReview > 0 && can('customers:read') ? (
              <div className="note note-warn" role="status">
                <span>
                  <strong>{s.paymentsNeedingReview}</strong> payment{s.paymentsNeedingReview === 1 ? '' : 's'} need checking before
                  access can be granted.
                </span>
                <Link className="text-link" to="/admin/payments">
                  Review payments
                </Link>
              </div>
            ) : null}
            <div className="overview-columns">
              <Card title="Plans running now">
                {s.activeByPlan.length === 0 ? (
                  <p className="muted">No plans yet.</p>
                ) : (
                  <div className="plan-rows">
                    {s.activeByPlan.map((p) => (
                      <div className="plan-row" key={p.plan}>
                        <span>{p.plan}</span>
                        <progress className="plan-progress" max={Math.max(1, ...s.activeByPlan.map((x) => x.active))} value={p.active} aria-label={`${p.plan}: ${p.active} active`} />
                        <strong>{p.active}</strong>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
              {canSeeTraffic ? (
              <Card title="Hotspot activity" actions={<Link className="text-link" to="/admin/traffic">View traffic</Link>}>
                <Async state={traffic}>
                  {(t) => (
                    <>
                      <div className="activity-stats">
                        <div>
                          <span className="stat-label">Open sessions</span>
                          <strong>{t.state === 'ready' ? t.openSessions : '—'}</strong>
                        </div>
                        <div>
                          <span className="stat-label">Traffic · 30 days</span>
                          <strong>{t.state === 'ready' ? formatBytes(t.trafficBytes30d) : '—'}</strong>
                        </div>
                        <div>
                          <span className="stat-label">Routers detected</span>
                          <strong>{t.state === 'ready' ? t.detectedRouters : '—'}</strong>
                        </div>
                      </div>
                      {t.state === 'setup_required' ? (
                        <div className="inline-status"><span className="status-mark" /> Waiting for FreeRADIUS accounting</div>
                      ) : t.state === 'schema_incomplete' ? (
                        <div className="inline-status"><span className="status-mark is-warn" /> FreeRADIUS schema needs attention</div>
                      ) : t.routers.length > 0 ? (
                        <div className="router-preview">
                          {t.routers.slice(0, 3).map((router) => (
                            <div className="router-preview-row" key={router.nasIp}>
                              <span className="router-dot" aria-hidden="true" />
                              <span className="mono">{router.nasIp}</span>
                              <span>{router.openSessions} open</span>
                              <Badge tone={router.recentlySeen ? 'good' : 'neutral'}>{router.recentlySeen ? 'Recent' : 'Quiet'}</Badge>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="inline-status"><span className="status-mark" /> No router accounting seen yet</div>
                      )}
                    </>
                  )}
                </Async>
              </Card>
              ) : null}
            </div>
          </>
        )}
      </Async>
      <Card title="Revenue trend" actions={<span className="muted">Daily | {daily.data?.currency ?? 'UGX'}</span>}>
        <Async state={daily}>
          {(d) => <RevenueChart data={d} />}
        </Async>
      </Card>
    </>
  );
}
