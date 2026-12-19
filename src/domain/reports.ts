import type { Queryable } from '../db.js';

/** The currency this operator sells plans in; falls back to UGX before any plan exists. */
export async function defaultCurrency(q: Queryable, tenantId: string): Promise<string> {
  const r = await q.query<{ currency: string }>(
    'select currency from plans where tenant_id = $1 order by created_at, id limit 1',
    [tenantId],
  );
  return r.rows[0]?.currency ?? 'UGX';
}

/** Totals only. Contains no personal data, so the investor (viewer) role may read it. */
export async function summary(q: Queryable, tenantId: string) {
  const totals = await q.query<{
    customers: number;
    active_subscriptions: number;
    new_customers_30d: number;
    revenue_30d: number;
    currency: string | null;
    payments_needing_review: number;
  }>(
    `select
       (select count(*)::int from customers where tenant_id = $1) as customers,
       (select count(*)::int from subscriptions where tenant_id = $1 and status = 'active') as active_subscriptions,
       (select count(*)::int from customers where tenant_id = $1 and created_at >= now() - interval '30 days') as new_customers_30d,
       (select coalesce(sum(amount), 0)::bigint from payments
         where tenant_id = $1 and status = 'succeeded' and completed_at >= now() - interval '30 days') as revenue_30d,
       (select currency from plans where tenant_id = $1 order by created_at, id limit 1) as currency,
       (select count(*)::int from payments where tenant_id = $1 and status = 'review') as payments_needing_review`,
    [tenantId],
  );
  const byPlan = await q.query<{ plan: string; active: number }>(
    `select p.name as plan, count(s.id)::int as active
       from plans p left join subscriptions s on s.plan_id = p.id and s.status = 'active'
      where p.tenant_id = $1 group by p.name order by p.name`,
    [tenantId],
  );
  const t = totals.rows[0]!;
  return {
    customers: t.customers,
    activeSubscriptions: t.active_subscriptions,
    newCustomers30d: t.new_customers_30d,
    revenue30d: t.revenue_30d,
    currency: t.currency ?? 'UGX',
    paymentsNeedingReview: t.payments_needing_review,
    activeByPlan: byPlan.rows,
  };
}

/**
 * Money received per day for the last `days` days (days with no sales show 0).
 * Days follow East Africa Time, independent of the database session timezone.
 * Totals only, no personal data.
 */
export async function revenueDaily(q: Queryable, tenantId: string, days: number): Promise<Array<{ date: string; amount: number }>> {
  const r = await q.query<{ date: string; amount: number }>(
    `with d as (
       select generate_series(
         ((now() at time zone 'Africa/Kampala')::date - ($2::int - 1)),
         ((now() at time zone 'Africa/Kampala')::date),
         interval '1 day'
       )::date as day
     )
     select to_char(d.day, 'YYYY-MM-DD') as date, coalesce(sum(p.amount), 0)::bigint as amount
       from d left join payments p
         on p.tenant_id = $1 and p.status = 'succeeded'
        and (p.completed_at at time zone 'Africa/Kampala')::date = d.day
      group by d.day order by d.day`,
    [tenantId, days],
  );
  return r.rows;
}

/** Succeeded payments are counted on the day they were paid; other days back to creation. */
const paidWithin = `coalesce(p.completed_at, p.created_at) >= now() - ($2::int * interval '1 day')`;

/**
 * Money received per plan for the last `days` days. Totals only, no personal data.
 * `days` is the second query parameter.
 */
export async function revenueByPlan(q: Queryable, tenantId: string, days: number) {
  const r = await q.query<{ plan: string; payments: number; revenue: number }>(
    `select pl.name as plan, count(*)::int as payments, coalesce(sum(p.amount), 0)::bigint as revenue
       from payments p join plans pl on pl.id = p.plan_id
      where p.tenant_id = $1 and p.status = 'succeeded' and ${paidWithin}
      group by pl.name
      order by revenue desc, pl.name`,
    [tenantId, days],
  );
  return r.rows.map((row) => ({ plan: row.plan, payments: row.payments, revenue: Number(row.revenue) }));
}

/**
 * Money received per payment method (for example MTN MoMo or cash) for the last `days` days.
 * Totals only, no personal data.
 */
export async function revenueByMethod(q: Queryable, tenantId: string, days: number) {
  const r = await q.query<{ method: string; payments: number; revenue: number }>(
    `select p.provider as method, count(*)::int as payments, coalesce(sum(p.amount), 0)::bigint as revenue
       from payments p
      where p.tenant_id = $1 and p.status = 'succeeded' and ${paidWithin}
      group by p.provider
      order by revenue desc, p.provider`,
    [tenantId, days],
  );
  return r.rows.map((row) => ({ method: row.method, payments: row.payments, revenue: Number(row.revenue) }));
}

export interface PaymentExportRow {
  createdAt: Date;
  completedAt: Date | null;
  receiptNo: string | null;
  phone: string;
  plan: string;
  method: string;
  status: string;
  amount: number;
  currency: string;
  recordedBy: string | null;
  note: string | null;
}

/** Payments for a spreadsheet export, newest first. Contains personal data: staff only. */
export async function paymentsForExport(
  q: Queryable,
  tenantId: string,
  days: number,
  status: string | null = null,
): Promise<PaymentExportRow[]> {
  const r = await q.query<any>(
    `select p.created_at, p.completed_at, p.receipt_no, c.phone, pl.name as plan, p.provider as method,
            p.status, p.amount, p.currency, s.name as recorded_by, p.note
       from payments p
       join customers c on c.id = p.customer_id
       join plans pl on pl.id = p.plan_id
       left join staff s on s.id = p.recorded_by
      where p.tenant_id = $1
        and ($2::text is null or p.status = $2)
        and coalesce(p.completed_at, p.created_at) >= now() - ($3::int * interval '1 day')
      order by coalesce(p.completed_at, p.created_at) desc, p.receipt_no desc nulls last
      limit 5000`,
    [tenantId, status, days],
  );
  return r.rows.map((row) => ({
    createdAt: row.created_at,
    completedAt: row.completed_at,
    receiptNo: row.receipt_no,
    phone: row.phone,
    plan: row.plan,
    method: row.method,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    recordedBy: row.recorded_by,
    note: row.note,
  }));
}

/** 2026-12-18 14:30 in East Africa Time, the way operators write dates. */
export function eatDateTime(value: Date | string | null): string {
  if (!value) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(value));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

const csvCell = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Stops a spreadsheet treating a note that starts with = or + as a formula.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function paymentsCsv(rows: PaymentExportRow[]): string {
  const header = [
    'Recorded at (EAT)',
    'Paid at (EAT)',
    'Receipt',
    'Customer phone',
    'Plan',
    'Method',
    'Status',
    'Amount',
    'Currency',
    'Recorded by',
    'Note',
  ];
  const lines = rows.map((row) =>
    [
      eatDateTime(row.createdAt),
      eatDateTime(row.completedAt),
      row.receiptNo ?? '',
      row.phone,
      row.plan,
      row.method,
      row.status,
      row.amount,
      row.currency,
      row.recordedBy ?? '',
      row.note ?? '',
    ]
      .map(csvCell)
      .join(','),
  );
  return `${[header.join(','), ...lines].join('\r\n')}\r\n`;
}
