import type { Db, Queryable } from '../db.js';
import { disconnectCustomerSessions, throttleCustomerSessions, type CoaOptions } from './coa.js';
import { badRequest, conflict, notFound } from './errors.js';
import { GRACE_RATE_LIMIT, radiusUsername, radiusVoucherUsername, removeRadiusAccess, writeRadiusAccess } from './radius.js';

export interface SubscriptionRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  plan_id: string;
  starts_at: Date;
  expires_at: Date;
  grace_until: Date | null;
  data_cap_applied_at: Date | null;
  status: 'active' | 'queued' | 'grace' | 'expired' | 'cancelled';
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
  if (status === 'active') {
    // A new plan ends any slow grace window left from the previous one.
    await q.query(`update subscriptions set status = 'expired' where customer_id = $1 and status = 'grace'`, [customerId]);
    await syncCustomerAccess(q, customerId);
  }
  return ins.rows[0]!;
}

/** Makes FreeRADIUS match the customer's current plan (or slow grace window, or lack of access). */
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
    grace_until: Date | null;
    status: string;
    data_cap_applied_at: Date | null;
    rate_limit: string | null;
    data_cap_mb: number | null;
    throttle_rate: string | null;
    shared_users: number;
    voucher_code: string | null;
    payment_voucher: boolean;
  }>(
    `select s.starts_at, s.expires_at, s.grace_until, s.status, s.data_cap_applied_at,
            p.rate_limit, p.data_cap_mb, p.throttle_rate, p.shared_users,
            v.code as voucher_code, (v.payment_id is not null) as payment_voucher
       from subscriptions s join plans p on p.id = s.plan_id
       left join vouchers v on v.id = s.voucher_id
      where s.customer_id = $1 and s.status in ('active', 'grace')
      order by case when s.status = 'active' then 0 else 1 end
      limit 1`,
    [customerId],
  );
  const active = a.rows[0];
  if (!active) return;
  const grace = active.status === 'grace';
  const expiresAt = grace ? active.grace_until : active.expires_at;
  if (!expiresAt) return;
  const username = active.payment_voucher && active.voucher_code
    ? radiusVoucherUsername(customer.slug, active.voucher_code)
    : phoneUsername;
  const throttled = !grace && Boolean(active.throttle_rate) && active.data_cap_applied_at != null;
  const paidSeconds = Math.max(
    1,
    Math.round((new Date(active.expires_at).getTime() - new Date(active.starts_at).getTime()) / 1000),
  );
  await writeRadiusAccess(q, {
    username,
    password: active.payment_voucher && active.voucher_code ? active.voucher_code : customer.hotspot_password,
    startsAt: new Date(grace ? active.expires_at : active.starts_at),
    expiresAt: new Date(expiresAt),
    rateLimit: grace ? GRACE_RATE_LIMIT : throttled ? active.throttle_rate : active.rate_limit,
    // The router's data counter is only used when there is no slow-down speed; plans with a
    // throttle speed are counted by the app, which also handles limits above 4 GB.
    dataCapMb: grace || active.throttle_rate ? null : active.data_cap_mb,
    sharedUsers: active.shared_users,
    sessionCapSeconds: grace ? null : paidSeconds,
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

/** Tells routers their live sessions changed: cut them, or slow them into the grace window. */
async function notifySessions(db: Db, cut: string[], graced: string[], coa: CoaOptions): Promise<void> {
  const ids = [...new Set([...cut, ...graced])].slice(0, 25);
  if (ids.length === 0) return;
  const rows = await db.query<{ id: string; tenant_id: string; slug: string }>(
    `select c.id, c.tenant_id, t.slug
       from customers c join tenants t on t.id = c.tenant_id
      where c.id = any($1::uuid[])`,
    [ids],
  );
  const cutSet = new Set(cut);
  for (const row of rows.rows) {
    try {
      if (cutSet.has(row.id)) {
        await disconnectCustomerSessions(db, row.tenant_id, row.slug, row.id, coa);
      } else {
        await throttleCustomerSessions(db, row.tenant_id, row.slug, row.id, GRACE_RATE_LIMIT, coa);
      }
    } catch {
      // Best effort: RADIUS rows already say the right thing, so the next login is correct too.
    }
  }
}

/**
 * Expires finished subscriptions (after a slow grace window when the plan has one), starts queued
 * ones, re-syncs RADIUS and asks routers to drop or slow live sessions. Run every minute.
 */
export async function advanceSubscriptions(
  db: Db,
  now = new Date(),
  opts: { coa?: CoaOptions } = {},
): Promise<{ expired: number; promoted: number }> {
  const iso = now.toISOString();
  const result = await db.tx(async (q) => {
    // Active plans that end now and do not get a grace window: grace is off, grace is already
    // over, or a queued plan is waiting to take over.
    const expiredActive = await q.query<{ customer_id: string }>(
      `update subscriptions s
          set status = 'expired'
         from plans p
        where p.id = s.plan_id
          and s.status = 'active'
          and s.expires_at <= $1::timestamptz
          and (
            p.grace_minutes = 0
            or s.expires_at + (p.grace_minutes * interval '1 minute') <= $1::timestamptz
            or exists (select 1 from subscriptions q where q.customer_id = s.customer_id and q.status = 'queued')
          )
        returning s.customer_id`,
      [iso],
    );
    // The paid part is over: keep slow WiFi on until grace_until.
    const graced = await q.query<{ customer_id: string }>(
      `update subscriptions s
          set status = 'grace', grace_until = s.expires_at + (p.grace_minutes * interval '1 minute')
         from plans p
        where p.id = s.plan_id
          and s.status = 'active'
          and p.grace_minutes > 0
          and s.expires_at <= $1::timestamptz
          and s.expires_at + (p.grace_minutes * interval '1 minute') > $1::timestamptz
        returning s.customer_id`,
      [iso],
    );
    const expiredGrace = await q.query<{ customer_id: string }>(
      `update subscriptions set status = 'expired'
        where status = 'grace' and grace_until <= $1::timestamptz
        returning customer_id`,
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
    // A plan that started (queued) while a grace window was open replaces the slow access.
    const graceAfterPromotion = await q.query<{ customer_id: string }>(
      `update subscriptions s
          set status = 'expired'
        where s.status = 'grace'
          and exists (select 1 from subscriptions a where a.customer_id = s.customer_id and a.status = 'active')
        returning s.customer_id`,
    );
    const affected = new Set(
      [...expiredActive.rows, ...graced.rows, ...expiredGrace.rows, ...promoted.rows, ...graceAfterPromotion.rows].map(
        (r) => r.customer_id,
      ),
    );
    for (const id of affected) await syncCustomerAccess(q, id);
    const cut = [
      ...new Set([...expiredActive.rows, ...expiredGrace.rows, ...promoted.rows, ...graceAfterPromotion.rows].map((r) => r.customer_id)),
    ];
    return {
      expired:
        expiredActive.rowCount + graced.rowCount + expiredGrace.rowCount + graceAfterPromotion.rowCount,
      promoted: promoted.rowCount,
      cut,
      graced: [...new Set(graced.rows.map((r) => r.customer_id))],
    };
  });

  if (opts.coa?.enabled && (result.cut.length || result.graced.length)) {
    await notifySessions(db, result.cut, result.graced, opts.coa).catch(() => undefined);
  }
  return { expired: result.expired, promoted: result.promoted };
}
