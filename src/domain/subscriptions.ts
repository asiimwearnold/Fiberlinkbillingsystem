import type { Db, Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { radiusUsername, radiusVoucherUsername, removeRadiusAccess, writeRadiusAccess } from './radius.js';

export interface SubscriptionRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  plan_id: string;
  starts_at: Date;
  expires_at: Date;
  status: 'active' | 'queued' | 'expired' | 'cancelled';
  source: 'payment' | 'voucher' | 'admin' | 'free';
  payment_id: string | null;
  voucher_id: string | null;
  created_at: Date;
}

interface PlanRow {
  id: string;
  price: number;
  duration_minutes: number;
  active: boolean;
  max_free_per_customer: number | null;
}

export interface ActivateOptions {
  source: SubscriptionRow['source'];
  paymentId?: string;
  voucherId?: string;
  allowInactivePlan?: boolean;
  now?: Date;
}

/**
 * Gives a customer a plan. Starts now if they have nothing active or queued,
 * otherwise queues behind their last subscription. Repeating a call for the
 * same payment or voucher returns the original subscription.
 */
export async function activatePlan(
  q: Queryable,
  tenant: { id: string; slug: string },
  customerId: string,
  planId: string,
  opts: ActivateOptions,
): Promise<SubscriptionRow> {
  const now = opts.now ?? new Date();

  if (opts.paymentId) {
    const dup = await q.query<SubscriptionRow>('select * from subscriptions where payment_id = $1', [opts.paymentId]);
    if (dup.rows[0]) return dup.rows[0];
  }
  if (opts.voucherId) {
    const dup = await q.query<SubscriptionRow>('select * from subscriptions where voucher_id = $1', [opts.voucherId]);
    if (dup.rows[0]) return dup.rows[0];
  }

  const cust = await q.query('select id from customers where id = $1 and tenant_id = $2 for update', [
    customerId,
    tenant.id,
  ]);
  if (!cust.rows[0]) throw notFound('Customer');

  const planRes = await q.query<PlanRow>('select * from plans where id = $1 and tenant_id = $2', [planId, tenant.id]);
  const plan = planRes.rows[0];
  if (!plan) throw notFound('Plan');
  if (!plan.active && !opts.allowInactivePlan) throw badRequest('plan_inactive', 'This plan is not available');

  // The free-plan limit guards free trials. A payment that was already taken keeps its entitlement
  // even if the operator later makes the plan free or changes its terms.
  if (opts.source !== 'payment' && plan.price === 0 && plan.max_free_per_customer != null) {
    const used = await q.query<{ n: number }>(
      `select count(*)::int as n from subscriptions where customer_id = $1 and plan_id = $2 and status <> 'cancelled'`,
      [customerId, planId],
    );
    if (used.rows[0]!.n >= plan.max_free_per_customer) {
      throw conflict('free_limit_reached', 'This customer has already used the free plan the allowed number of times');
    }
  }

  const last = await q.query<{ last: Date | null }>(
    `select max(expires_at) as last from subscriptions where customer_id = $1 and status in ('active', 'queued')`,
    [customerId],
  );
  const lastEnd = last.rows[0]?.last ? new Date(last.rows[0].last) : null;
  const startsAt = lastEnd && lastEnd > now ? lastEnd : now;
  const expiresAt = new Date(startsAt.getTime() + plan.duration_minutes * 60_000);
  const status = startsAt <= now ? 'active' : 'queued';

  const ins = await q.query<SubscriptionRow>(
    `insert into subscriptions (tenant_id, customer_id, plan_id, starts_at, expires_at, status, source, payment_id, voucher_id)
     values ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, $7, $8, $9) returning *`,
    [
      tenant.id,
      customerId,
      planId,
      startsAt.toISOString(),
      expiresAt.toISOString(),
      status,
      opts.source,
      opts.paymentId ?? null,
      opts.voucherId ?? null,
    ],
  );
  if (status === 'active') await syncCustomerAccess(q, customerId);
  return ins.rows[0]!;
}

/** Makes FreeRADIUS match the customer's current active subscription (or lack of one). */
export async function syncCustomerAccess(q: Queryable, customerId: string): Promise<void> {
  const c = await q.query<{ phone: string; hotspot_password: string; slug: string }>(
    `select c.phone, c.hotspot_password, t.slug from customers c join tenants t on t.id = c.tenant_id where c.id = $1`,
    [customerId],
  );
  const customer = c.rows[0];
  if (!customer) return;
  const phoneUsername = radiusUsername(customer.slug, customer.phone);
  const guestVouchers = await q.query<{ code: string }>(
    `select v.code from vouchers v
       join subscriptions s on s.voucher_id = v.id
      where s.customer_id = $1 and v.payment_id is not null`,
    [customerId],
  );
  for (const voucher of guestVouchers.rows) {
    await removeRadiusAccess(q, radiusVoucherUsername(customer.slug, voucher.code));
  }
  await removeRadiusAccess(q, phoneUsername);

  const a = await q.query<{
    starts_at: Date;
    expires_at: Date;
    rate_limit: string | null;
    data_cap_mb: number | null;
    shared_users: number;
    voucher_code: string | null;
    payment_voucher: boolean;
  }>(
    `select s.starts_at, s.expires_at, p.rate_limit, p.data_cap_mb, p.shared_users,
            v.code as voucher_code, (v.payment_id is not null) as payment_voucher
       from subscriptions s join plans p on p.id = s.plan_id
       left join vouchers v on v.id = s.voucher_id
      where s.customer_id = $1 and s.status = 'active'`,
    [customerId],
  );
  const active = a.rows[0];
  if (!active) return;
  const username = active.payment_voucher && active.voucher_code
    ? radiusVoucherUsername(customer.slug, active.voucher_code)
    : phoneUsername;
  await writeRadiusAccess(q, {
    username,
    password: active.payment_voucher && active.voucher_code ? active.voucher_code : customer.hotspot_password,
    startsAt: new Date(active.starts_at),
    expiresAt: new Date(active.expires_at),
    rateLimit: active.rate_limit,
    dataCapMb: active.data_cap_mb,
    sharedUsers: active.shared_users,
  });
}

export async function cancelSubscription(q: Queryable, tenantId: string, subscriptionId: string): Promise<SubscriptionRow> {
  const r = await q.query<SubscriptionRow>(
    `update subscriptions set status = 'cancelled'
      where id = $1 and tenant_id = $2 and status in ('active', 'queued') returning *`,
    [subscriptionId, tenantId],
  );
  const sub = r.rows[0];
  if (!sub) throw notFound('Active or queued subscription');
  await syncCustomerAccess(q, sub.customer_id);
  return sub;
}

/** Expires finished subscriptions, starts queued ones, and re-syncs RADIUS. Run every minute. */
export async function advanceSubscriptions(db: Db, now = new Date()): Promise<{ expired: number; promoted: number }> {
  return db.tx(async (q) => {
    const iso = now.toISOString();
    const expired = await q.query<{ customer_id: string }>(
      `update subscriptions set status = 'expired'
        where status = 'active' and expires_at <= $1::timestamptz returning customer_id`,
      [iso],
    );
    const promoted = await q.query<{ customer_id: string }>(
      `update subscriptions set status = 'active'
        where id in (
          select distinct on (s.customer_id) s.id from subscriptions s
           where s.status = 'queued' and s.starts_at <= $1::timestamptz
             and not exists (select 1 from subscriptions a where a.customer_id = s.customer_id and a.status = 'active')
           order by s.customer_id, s.starts_at
        ) returning customer_id`,
      [iso],
    );
    const affected = new Set([...expired.rows, ...promoted.rows].map((r) => r.customer_id));
    for (const id of affected) await syncCustomerAccess(q, id);
    return { expired: expired.rowCount, promoted: promoted.rowCount };
  });
}
