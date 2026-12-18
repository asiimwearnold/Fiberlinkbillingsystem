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
export async function revenueDaily(q: Queryable, tenantId: string, days: number) {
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
