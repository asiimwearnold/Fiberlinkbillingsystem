import type { Queryable } from '../db.js';

type TrafficState = 'setup_required' | 'schema_incomplete' | 'ready';

interface TrafficSession {
  username: string;
  nas_ip: string;
  framed_ip: string | null;
  started_at: Date | string;
  last_seen: Date | string;
  stopped_at: Date | string | null;
  session_seconds: number;
  input_bytes: number;
  output_bytes: number;
}

interface TrafficRouter {
  nas_ip: string;
  open_sessions: number;
  sessions_30d: number;
  traffic_bytes_30d: number;
  last_seen: Date | string;
  recently_seen: boolean;
}

const EMPTY_REPORT = {
  openSessions: 0,
  sessions30d: 0,
  trafficBytes30d: 0,
  detectedRouters: 0,
  lastAccountingAt: null,
  routers: [] as Array<{
    nasIp: string;
    openSessions: number;
    sessions30d: number;
    trafficBytes30d: number;
    lastSeen: Date | string;
    recentlySeen: boolean;
    name?: string | null;
    site?: string | null;
  }>,
  recentSessions: [] as Array<{
    username: string;
    nasIp: string;
    framedIp: string | null;
    startedAt: Date | string;
    lastSeen: Date | string;
    stoppedAt: Date | string | null;
    sessionSeconds: number;
    inputBytes: number;
    outputBytes: number;
  }>,
};

/** Reads tenant-isolated usage from FreeRADIUS accounting; it never creates or owns radacct. */
export async function radiusTraffic(q: Queryable, tenantId: string) {
  const relation = await q.query<{ available: boolean }>("select to_regclass('radacct') is not null as available");
  if (!relation.rows[0]?.available) {
    return { state: 'setup_required' as const, missingColumns: [], ...EMPTY_REPORT };
  }

  const columnRows = await q.query<{ column_name: string }>(
    `select column_name
       from information_schema.columns
      where table_name = 'radacct'
        and table_schema = any(current_schemas(false))`,
  );
  const columns = new Set(columnRows.rows.map((r) => r.column_name));
  const required = ['username', 'nasipaddress', 'acctstarttime', 'acctupdatetime', 'acctstoptime', 'acctinputoctets', 'acctoutputoctets'];
  const missingColumns = required.filter((name) => !columns.has(name));
  if (missingColumns.length) {
    return { state: 'schema_incomplete' as const, missingColumns, ...EMPTY_REPORT };
  }

  const tenant = await q.query<{ slug: string }>('select slug from tenants where id = $1', [tenantId]);
  const slug = tenant.rows[0]?.slug;
  if (!slug) throw new Error('Tenant not found while loading RADIUS traffic');

  const inputBytes = `coalesce(r.acctinputoctets, 0)::numeric${
    columns.has('acctinputgigawords') ? ' + coalesce(r.acctinputgigawords, 0)::numeric * 4294967296' : ''
  }`;
  const outputBytes = `coalesce(r.acctoutputoctets, 0)::numeric${
    columns.has('acctoutputgigawords') ? ' + coalesce(r.acctoutputgigawords, 0)::numeric * 4294967296' : ''
  }`;
  const framedIp = columns.has('framedipaddress') ? 'r.framedipaddress::text' : 'null::text';
  const sessionSeconds = columns.has('acctsessiontime') ? 'coalesce(r.acctsessiontime, 0)::bigint' : '0::bigint';
  const tenantSessions = `select r.username,
           coalesce(r.nasipaddress::text, 'Unknown NAS') as nas_ip,
           ${framedIp} as framed_ip,
           r.acctstarttime as started_at,
           coalesce(r.acctupdatetime, r.acctstarttime) as last_seen,
           r.acctstoptime as stopped_at,
           ${sessionSeconds} as session_seconds,
           ${inputBytes} as input_bytes,
           ${outputBytes} as output_bytes
      from radacct r
      join (
        -- Everything this operator's customers log in as: their phone number, or a voucher
        -- code issued after a guest payment.
        select c.phone || '@' || $2 || '.wifi' as username from customers c where c.tenant_id = $1
        union
        select v.code || '@' || $2 || '.wifi' from vouchers v where v.tenant_id = $1 and v.payment_id is not null
      ) u on u.username = r.username`;
  const params = [tenantId, slug];

  const totals = await q.query<{
    open_sessions: number;
    sessions_30d: number;
    traffic_bytes_30d: number;
    detected_routers: number;
    last_accounting_at: Date | null;
  }>(
    `with sessions as (${tenantSessions})
     select count(*) filter (where stopped_at is null)::int as open_sessions,
            count(*) filter (where started_at >= now() - interval '30 days')::int as sessions_30d,
            coalesce(sum(input_bytes + output_bytes) filter (where started_at >= now() - interval '30 days'), 0)::float8 as traffic_bytes_30d,
            count(distinct nas_ip) filter (where last_seen >= now() - interval '30 days')::int as detected_routers,
            max(last_seen) as last_accounting_at
       from sessions`,
    params,
  );
  const routerRows = await q.query<TrafficRouter>(
    `with sessions as (${tenantSessions})
     select nas_ip,
            count(*) filter (where stopped_at is null)::int as open_sessions,
            count(*) filter (where started_at >= now() - interval '30 days')::int as sessions_30d,
            coalesce(sum(input_bytes + output_bytes) filter (where started_at >= now() - interval '30 days'), 0)::float8 as traffic_bytes_30d,
            max(last_seen) as last_seen,
            bool_or(last_seen >= now() - interval '10 minutes') as recently_seen
       from sessions
      where last_seen >= now() - interval '30 days'
      group by nas_ip
      order by max(last_seen) desc
      limit 20`,
    params,
  );
  const sessionRows = await q.query<TrafficSession>(
    `with sessions as (${tenantSessions})
     select username, nas_ip, framed_ip, started_at, last_seen, stopped_at, session_seconds, input_bytes::float8, output_bytes::float8
       from sessions
      where started_at >= now() - interval '30 days'
      order by last_seen desc
      limit 20`,
    params,
  );
  const t = totals.rows[0]!;
  // Routers the operator registered get their own names (and site) in the report.
  const known = await q.query<{ nas_ip: string; name: string; site: string | null }>(
    `select r.nas_ip, r.name, s.name as site from routers r left join sites s on s.id = r.site_id where r.tenant_id = $1`,
    [tenantId],
  );
  const byIp = new Map(known.rows.map((r) => [r.nas_ip, r]));

  return {
    state: 'ready' as const,
    missingColumns: [],
    openSessions: t.open_sessions,
    sessions30d: t.sessions_30d,
    trafficBytes30d: t.traffic_bytes_30d,
    detectedRouters: t.detected_routers,
    lastAccountingAt: t.last_accounting_at,
    routers: routerRows.rows.map((r) => ({
      nasIp: r.nas_ip,
      openSessions: r.open_sessions,
      sessions30d: r.sessions_30d,
      trafficBytes30d: r.traffic_bytes_30d,
      lastSeen: r.last_seen,
      recentlySeen: r.recently_seen,
      name: byIp.get(r.nas_ip)?.name ?? null,
      site: byIp.get(r.nas_ip)?.site ?? null,
    })),
    recentSessions: sessionRows.rows.map((r) => ({
      username: r.username,
      nasIp: r.nas_ip,
      framedIp: r.framed_ip,
      startedAt: r.started_at,
      lastSeen: r.last_seen,
      stoppedAt: r.stopped_at,
      sessionSeconds: r.session_seconds,
      inputBytes: r.input_bytes,
      outputBytes: r.output_bytes,
    })),
  };
}
