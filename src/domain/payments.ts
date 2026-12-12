import type { Db, Queryable } from '../db.js';
import { conflict, notFound } from './errors.js';
import { activatePlan, type SubscriptionRow } from './subscriptions.js';

export async function createPendingPayment(
  q: Queryable,
  tenantId: string,
  customerId: string,
  planId: string,
  provider: string,
  providerRef: string | null = null,
) {
  const plan = await q.query<{ price: number; currency: string; active: boolean }>(
    'select price, currency, active from plans where id = $1 and tenant_id = $2',
    [planId, tenantId],
  );
  if (!plan.rows[0]) throw notFound('Plan');
  const cust = await q.query('select 1 from customers where id = $1 and tenant_id = $2', [customerId, tenantId]);
  if (!cust.rows[0]) throw notFound('Customer');
  const r = await q.query<{ id: string }>(
    `insert into payments (tenant_id, customer_id, plan_id, provider, provider_ref, amount, currency)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [tenantId, customerId, planId, provider, providerRef, plan.rows[0].price, plan.rows[0].currency],
  );
  return r.rows[0]!.id;
}

/**
 * Marks a payment succeeded and grants the plan, atomically. Safe to call more
 * than once for the same payment: later calls return the original subscription.
 * Callers must have confirmed the payment with the provider first.
 */
export async function settlePayment(
  db: Db,
  paymentId: string,
  opts: { providerRef?: string; raw?: unknown } = {},
): Promise<SubscriptionRow> {
  return db.tx(async (q) => {
    const p = await q.query<{
      id: string;
      tenant_id: string;
      customer_id: string;
      plan_id: string;
      status: string;
    }>('select id, tenant_id, customer_id, plan_id, status from payments where id = $1 for update', [paymentId]);
    const payment = p.rows[0];
    if (!payment) throw notFound('Payment');
    if (payment.status === 'failed') throw conflict('payment_failed', 'This payment already failed');

    const tenant = (await q.query<{ id: string; slug: string }>('select id, slug from tenants where id = $1', [
      payment.tenant_id,
    ])).rows[0]!;

    if (payment.status === 'pending' || payment.status === 'review') {
      await q.query(
        `update payments set status = 'succeeded', completed_at = now(),
                provider_ref = coalesce($2, provider_ref), raw = coalesce($3::jsonb, raw)
          where id = $1`,
        [paymentId, opts.providerRef ?? null, opts.raw === undefined ? null : JSON.stringify(opts.raw)],
      );
    }
    return activatePlan(q, tenant, payment.customer_id, payment.plan_id, { source: 'payment', paymentId });
  });
}

export async function failPayment(q: Queryable, paymentId: string, raw?: unknown): Promise<void> {
  await q.query(
    `update payments set status = 'failed', completed_at = now(), raw = coalesce($2::jsonb, raw)
      where id = $1 and status = 'pending'`,
    [paymentId, raw === undefined ? null : JSON.stringify(raw)],
  );
}
