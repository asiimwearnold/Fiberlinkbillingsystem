import type { Db, Queryable } from '../db.js';
import { conflict, notFound } from './errors.js';
import { activatePlan, type SubscriptionRow } from './subscriptions.js';
import { randomVoucherCode } from './util.js';

export async function createPendingPayment(
  q: Queryable,
  tenantId: string,
  customerId: string,
  planId: string,
  provider: string,
  providerRef: string | null = null,
  guestCheckout = false,
  accountCheckout = false,
) {
  const plan = await q.query<{ price: number; currency: string; active: boolean }>(
    'select price, currency, active from plans where id = $1 and tenant_id = $2',
    [planId, tenantId],
  );
  if (!plan.rows[0]) throw notFound('Plan');
  const cust = await q.query('select 1 from customers where id = $1 and tenant_id = $2', [customerId, tenantId]);
  if (!cust.rows[0]) throw notFound('Customer');
  const r = await q.query<{ id: string }>(
    `insert into payments (tenant_id, customer_id, plan_id, provider, provider_ref, amount, currency, guest_checkout, account_checkout)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [tenantId, customerId, planId, provider, providerRef, plan.rows[0].price, plan.rows[0].currency, guestCheckout, accountCheckout],
  );
  return r.rows[0]!.id;
}

async function ensurePaymentVoucher(q: Queryable, tenantId: string, planId: string, paymentId: string) {
  const existing = await q.query<{ id: string; code: string }>(
    'select id, code from vouchers where payment_id = $1',
    [paymentId],
  );
  if (existing.rows[0]) return existing.rows[0];

  for (let attempt = 0; attempt < 20; attempt++) {
    const code = randomVoucherCode(12);
    const inserted = await q.query<{ id: string; code: string }>(
      `insert into vouchers (tenant_id, batch_id, plan_id, code, payment_id)
       values ($1, null, $2, $3, $4)
       on conflict do nothing returning id, code`,
      [tenantId, planId, code, paymentId],
    );
    if (inserted.rows[0]) return inserted.rows[0];
    const raced = await q.query<{ id: string; code: string }>(
      'select id, code from vouchers where payment_id = $1',
      [paymentId],
    );
    if (raced.rows[0]) return raced.rows[0];
  }
  throw new Error('Could not generate a unique guest voucher code');
}

/**
 * Marks a payment succeeded and grants its access, atomically. Guest payments
 * issue a voucher; subscriber-account payments activate the plan directly.
 * Callers must have confirmed the payment with the provider first.
 */
export async function settlePayment(
  db: Db,
  paymentId: string,
  opts: { providerRef?: string; raw?: unknown; allowReview?: boolean } = {},
): Promise<SubscriptionRow | null> {
  return db.tx(async (q) => {
    const p = await q.query<{
      id: string;
      tenant_id: string;
      customer_id: string;
      plan_id: string;
      status: string;
      guest_checkout: boolean;
    }>('select id, tenant_id, customer_id, plan_id, status, guest_checkout from payments where id = $1 for update', [paymentId]);
    const payment = p.rows[0];
    if (!payment) throw notFound('Payment');
    if (payment.status === 'failed') throw conflict('payment_failed', 'This payment already failed');
    if (payment.status === 'review' && !opts.allowReview) {
      throw conflict('payment_needs_review', 'This payment is waiting for a person to check it');
    }

    const tenant = (await q.query<{ id: string; slug: string }>('select id, slug from tenants where id = $1', [
      payment.tenant_id,
    ])).rows[0]!;

    if (payment.status === 'pending' || payment.status === 'review') {
      if (payment.guest_checkout) {
        await ensurePaymentVoucher(q, payment.tenant_id, payment.plan_id, payment.id);
      }
      await q.query(
        `update payments set status = 'succeeded', completed_at = now(),
                provider_ref = coalesce($2, provider_ref), raw = coalesce($3::jsonb, raw)
          where id = $1`,
        [paymentId, opts.providerRef ?? null, opts.raw === undefined ? null : JSON.stringify(opts.raw)],
      );
    }
    if (payment.guest_checkout) {
      await ensurePaymentVoucher(q, payment.tenant_id, payment.plan_id, payment.id);
      return null;
    }
    // A plan the customer already paid for stays honoured even if it was deactivated or made free
    // while the payment was pending. The payment row keeps the amount and currency that were charged.
    return activatePlan(q, tenant, payment.customer_id, payment.plan_id, {
      source: 'payment',
      paymentId,
      allowInactivePlan: true,
    });
  });
}

/**
 * An operator resolves a payment held for review: approve it (grant what was paid for) or reject it
 * (mark it failed). Both decisions are explicit and audited by the caller.
 */
export async function resolveReviewPayment(
  db: Db,
  tenantId: string,
  paymentId: string,
  action: 'approve' | 'reject',
): Promise<{ status: 'succeeded' | 'failed' }> {
  const found = await db.query<{ status: string }>('select status from payments where id = $1 and tenant_id = $2', [
    paymentId,
    tenantId,
  ]);
  const payment = found.rows[0];
  if (!payment) throw notFound('Payment');
  if (payment.status !== 'review') throw conflict('not_in_review', 'This payment is not waiting for review');

  if (action === 'reject') {
    const updated = await db.query(
      `update payments set status = 'failed', completed_at = now()
        where id = $1 and tenant_id = $2 and status = 'review'`,
      [paymentId, tenantId],
    );
    if (updated.rowCount === 0) throw conflict('not_in_review', 'This payment is not waiting for review');
    return { status: 'failed' };
  }
  await settlePayment(db, paymentId, { allowReview: true });
  return { status: 'succeeded' };
}

export async function failPayment(q: Queryable, paymentId: string, raw?: unknown): Promise<void> {
  await q.query(
    `update payments set status = 'failed', completed_at = now(), raw = coalesce($2::jsonb, raw)
      where id = $1 and status = 'pending'`,
    [paymentId, raw === undefined ? null : JSON.stringify(raw)],
  );
}
