import type { Queryable } from '../db.js';

/**
 * How much one customer has used, read from FreeRADIUS accounting. Like the Traffic report this
 * never creates or writes `radacct`; on a server without it the screen simply waits for setup.
 */

type UsageState = 'setup_required' | 'schema_incomplete' | 'ready';

const REQUIRED_COLUMNS = [
  'username',
  'acctstarttime',
  'acctupdatetime',
  'acctstoptime',
  'acctinputoctets',
  'acctoutputoctets',
];

export interface CustomerUsage {
  state: UsageState;
  missingColumns: string[];
  plan: {
    name: string;
    startsAt: Date | string;
    expiresAt: Date | string;
    dataCapMb: number | null;
    rateLimit: string | null;
  } | null;
  /** Bytes used since the current plan started. */
  usedBytes: number;
  /** Bytes used in the last 30 days, across plans. */
  usedBytes30d: number;
  /** The plan's data cap in bytes, or null when the plan has no cap. */
  limitBytes: number | null;
  openSession: {
    startedAt: Date | string;
    lastSeen: Date | string;
    framedIp: string | null;
    device: string | null;
    sessionSeconds: number;
    bytes: number;
  } | null;
  lastSeen: Date | string | null;
}

async function activePlan(q: Queryable, tenantId: string, customerId: string): Promise<CustomerUsage['plan']> {
  const r = await q.query<{
    name: string;
    starts_at: Date;
    expires_at: Date;
    data_cap_mb: number | null;
    rate_limit: string | null;
  }>(
    `select p.name, s.starts_at, s.expires_at, p.data_cap_mb, p.rate_limit
       from subscriptions s join plans p on p.id = s.plan_id
      where s.customer_id = $1 and s.tenant_id = $2 and s.status = 'active'
      limit 1`,
    [customerId, tenantId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    name: row.name,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    dataCapMb: row.data_cap_mb,
    rateLimit: row.rate_limit,
  };
}

export async function customerUsage(
  q: Queryable,
  tenantId: string,
  tenantSlug: string,
  customerId: string,
): Promise<CustomerUsage> {
  const plan = await activePlan(q, tenantId, customerId);
  const empty = {
    plan,
    usedBytes: 0,
    usedBytes30d: 0,
    limitBytes: plan?.dataCapMb ? plan.dataCapMb * 1024 * 1024 : null,
    openSession: null,
    lastSeen: null as Date | string | null,
  };

  const relation = await q.query<{ available: boolean }>("select to_regclass('radacct') is not null as available");
  if (!relation.rows[0]?.available) return { state: 'setup_required', missingColumns: [], ...empty };

  const columnRows = await q.query<{ column_name: string }>(
    `select column_name
       from information_schema.columns
      where table_name = 'radacct'
        and table_schema = any(current_schemas(false))`,
  );
  const columns = new Set(columnRows.rows.map((r) => r.column_name));
  const missingColumns = REQUIRED_COLUMNS.filter((name) => !columns.has(name));
  if (missingColumns.length) return { state: 'schema_incomplete', missingColumns, ...empty };

  const names = await customerUsernames(q, tenantId, tenantSlug, customerId);
  if (names.length === 0) return { state: 'ready', missingColumns: [], ...empty };


  const bytes = `(coalesce(r.acctinputoctets, 0)::numeric${
    columns.has('acctinputgigawords') ? ' + coalesce(r.acctinputgigawords, 0)::numeric * 4294967296' : ''
  } + coalesce(r.acctoutputoctets, 0)::numeric${
    columns.has('acctoutputgigawords') ? ' + coalesce(r.acctoutputgigawords, 0)::numeric * 4294967296' : ''
  })`;
  const framedIp = columns.has('framedipaddress') ? 'r.framedipaddress::text' : 'null::text';
  const device = columns.has('callingstationid') ? 'r.callingstationid::text' : 'null::text';
  const sessionSeconds = columns.has('acctsessiontime') ? 'coalesce(r.acctsessiontime, 0)::bigint' : '0::bigint';
  const windowStart = plan ? new Date(plan.startsAt).toISOString() : null;

  const totals = await q.query<{ used_bytes: number; used_bytes_30d: number; last_seen: Date | null }>(
    `select coalesce(sum(${bytes}) filter (where $2::timestamptz is not null and r.acctstarttime >= $2::timestamptz), 0)::float8 as used_bytes,
            coalesce(sum(${bytes}) filter (where r.acctstarttime >= now() - interval '30 days'), 0)::float8 as used_bytes_30d,
            max(coalesce(r.acctupdatetime, r.acctstarttime)) as last_seen
       from radacct r
      where r.username = any($1::text[])`,
    [names, windowStart],
  );
  const t = totals.rows[0]!;

  const open = await q.query<{
    started_at: Date;
    last_seen: Date;
    framed_ip: string | null;
    device: string | null;
    session_seconds: number;
    bytes: number;
  }>(
    `select r.acctstarttime as started_at,
            coalesce(r.acctupdatetime, r.acctstarttime) as last_seen,
            ${framedIp} as framed_ip,
            ${device} as device,
            ${sessionSeconds} as session_seconds,
            (${bytes})::float8 as bytes
       from radacct r
      where r.username = any($1::text[]) and r.acctstoptime is null
      order by r.acctstarttime desc
      limit 1`,
    [names],
  );
  const s = open.rows[0];

  return {
    state: 'ready',
    missingColumns: [],
    plan,
    usedBytes: Number(t.used_bytes),
    usedBytes30d: Number(t.used_bytes_30d),
    limitBytes: plan?.dataCapMb ? plan.dataCapMb * 1024 * 1024 : null,
    openSession: s
      ? {
          startedAt: s.started_at,
          lastSeen: s.last_seen,
          framedIp: s.framed_ip,
          device: s.device,
          sessionSeconds: Number(s.session_seconds),
          bytes: Number(s.bytes),
        }
      : null,
    lastSeen: t.last_seen,
  };
}

/** Every username this customer logs in with: their phone number, plus guest vouchers they redeemed. */
export async function customerUsernames(
  q: Queryable,
  tenantId: string,
  tenantSlug: string,
  customerId: string,
): Promise<string[]> {
  const r = await q.query<{ username: string }>(
    `select c.phone || '@' || $2 || '.wifi' as username from customers c where c.id = $1 and c.tenant_id = $3
     union
     select v.code || '@' || $2 || '.wifi'
       from subscriptions s join vouchers v on v.id = s.voucher_id
      where s.customer_id = $1 and s.tenant_id = $3 and v.payment_id is not null`,
    [customerId, tenantSlug, tenantId],
  );
  return r.rows.map((row) => row.username);
}

/** Bytes these users have used since `since`, from FreeRADIUS accounting (0 when accounting is not set up). */
export async function bytesUsedSince(q: Queryable, usernames: string[], since: Date): Promise<number> {
  if (usernames.length === 0) return 0;
  const relation = await q.query<{ available: boolean }>("select to_regclass('radacct') is not null as available");
  if (!relation.rows[0]?.available) return 0;
  const columnRows = await q.query<{ column_name: string }>(
    `select column_name
       from information_schema.columns
      where table_name = 'radacct'
        and table_schema = any(current_schemas(false))`,
  );
  const cols = new Set(columnRows.rows.map((row) => row.column_name));
  if (!cols.has('username') || !cols.has('acctstarttime') || !cols.has('acctinputoctets') || !cols.has('acctoutputoctets')) {
    return 0;
  }
  const bytes = `(coalesce(r.acctinputoctets, 0)::numeric${
    cols.has('acctinputgigawords') ? ' + coalesce(r.acctinputgigawords, 0)::numeric * 4294967296' : ''
  } + coalesce(r.acctoutputoctets, 0)::numeric${
    cols.has('acctoutputgigawords') ? ' + coalesce(r.acctoutputgigawords, 0)::numeric * 4294967296' : ''
  })`;
  const r = await q.query<{ total: number }>(
    `select coalesce(sum(${bytes}), 0)::float8 as total
       from radacct r
      where r.username = any($1::text[]) and r.acctstarttime >= $2::timestamptz`,
    [usernames, since.toISOString()],
  );
  return Number(r.rows[0]?.total ?? 0);
}