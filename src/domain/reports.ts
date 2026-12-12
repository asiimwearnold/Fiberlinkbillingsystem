import type { Queryable } from '../db.js';

/** Totals only. Contains no personal data, so the investor (viewer) role may read it. */
export async function summary(q: Queryable, tenantId: string) {
  const totals = await q.query<{
    customers: number;
    active_subscriptions: number;
    new_customers_30d: number;
    revenue_30d: number;
  }>(
    `select
       (select count(*)::int from customers where tenant_id = $1) as customers,
       (select count(*)::int from subscriptions where tenant_id = $1 and status = 'active') as active_subscriptions,
       (select count(*)::int from customers where tenant_id = $1 and created_at >= now() - interval '30 days') as new_customers_30d,
       (select coalesce(sum(amount), 0)::int from payments
         where tenant_id = $1 and status = 'succeeded' and completed_at >= now() - interval '30 days') as revenue_30d`,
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
    currency: 'UGX',
    activeByPlan: byPlan.rows,
  };
}

/**
 * Money received per day for the last `days` days (days with no sales show 0).
 * Days follow East Africa Time (UTC+3, no daylight saving). Totals only, no personal data.
 */
export async function revenueDaily(q: Queryable, tenantId: string, days: number) {
  const r = await q.query<{ date: string; amount: number }>(
    `with d as (
       select generate_series(((now() + interval '3 hours')::date - ($2::int - 1)), (now() + interval '3 hours')::date, interval '1 day')::date as day
     )
     select to_char(d.day, 'YYYY-MM-DD') as date, coalesce(sum(p.amount), 0)::int as amount
       from d left join payments p
         on p.tenant_id = $1 and p.status = 'succeeded' and (p.completed_at + interval '3 hours')::date = d.day
      group by d.day order by d.day`,
    [tenantId, days],
  );
  return r.rows;
}
