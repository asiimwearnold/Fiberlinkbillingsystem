import type { Db, Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { activatePlan, type SubscriptionRow } from './subscriptions.js';
import { randomVoucherCode } from './util.js';

/** Ways staff can record money they took themselves (as opposed to a mobile money provider). */
export const MANUAL_PAYMENT_METHODS = ['cash', 'manual'] as const;
export type ManualPaymentMethod = (typeof MANUAL_PAYMENT_METHODS)[number];

/** A short, human-friendly receipt number that never repeats within one operator. */
export const receiptNumber = (n: number) => `R-${String(n).padStart(6, '0')}`;

/** Counts up per operator (payment receipts now, invoices later), safely under concurrency. */
export async function nextCounter(q: Queryable, tenantId: string, kind: string): Promise<number> {
  const r = await q.query<{ value: number }>(
    `insert into tenant_counters (tenant_id, kind, value) values ($1, $2, 1)
     on conflict (tenant_id, kind) do update set value = tenant_counters.value + 1
     returning value`,
    [tenantId, kind],
  );
  return Number(r.rows[0]!.value);
}

/** Gives a payment its receipt number once, even if called again later. */
async function ensureReceiptNo(q: Queryable, tenantId: string, paymentId: string): Promise<string> {
  const cur = await q.query<{ receipt_no: string | null }>('select receipt_no from payments where id = $1', [paymentId]);
  if (cur.rows[0]?.receipt_no) return cur.rows[0].receipt_no;
  const no = receiptNumber(await nextCounter(q, tenantId, 'payment_receipt'));
  await q.query('update payments set receipt_no = $2 where id = $1 and receipt_no is null', [paymentId, no]);
  return no;
}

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

type SettleOptions = { providerRef?: string; raw?: unknown; allowReview?: boolean };

/**
 * Marks a payment succeeded and grants its access, atomically. Guest payments
 * issue a voucher; subscriber-account payments activate the plan directly.
 * Callers must have confirmed the payment with the provider first.
 */
export async function settlePayment(db: Db, paymentId: string, opts: SettleOptions = {}): Promise<SubscriptionRow | null> {
  return db.tx((q) => settlePaymentTx(q, paymentId, opts));
}

/** The body of settlePayment, run on a connection the caller already opened a transaction on. */
async function settlePaymentTx(q: Queryable, paymentId: string, opts: SettleOptions): Promise<SubscriptionRow | null> {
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
  await ensureReceiptNo(q, payment.tenant_id, payment.id);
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
}

export interface ManualPaymentInput {
  customerId: string;
  planId: string;
  method: ManualPaymentMethod;
  note?: string | null;
  /** The staff member who took the money; null when recorded through an API key. */
  recordedBy: string | null;
}

/**
 * Records money a staff member took themselves (for example cash at the counter) and grants the
 * plan in the same transaction. The amount is the plan price, so totals and receipts agree with
 * the price list. Callers run this inside a transaction so the payment, plan and audit entry land
 * together.
 */
export async function recordManualPayment(
  q: Queryable,
  tenantId: string,
  input: ManualPaymentInput,
): Promise<{
  paymentId: string;
  receiptNo: string;
  planName: string;
  amount: number;
  currency: string;
  subscription: SubscriptionRow;
}> {
  const planRes = await q.query<{ id: string; name: string; price: number; currency: string; active: boolean }>(
    'select id, name, price, currency, active from plans where id = $1 and tenant_id = $2',
    [input.planId, tenantId],
  );
  const plan = planRes.rows[0];
  if (!plan) throw notFound('Plan');
  if (!plan.active) throw badRequest('plan_inactive', 'This plan is not available');
  if (plan.price <= 0) throw badRequest('plan_free', 'This plan is free. Give it without recording a payment.');

  const customer = await q.query('select 1 from customers where id = $1 and tenant_id = $2', [input.customerId, tenantId]);
  if (!customer.rows[0]) throw notFound('Customer');

  const ins = await q.query<{ id: string }>(
    `insert into payments (tenant_id, customer_id, plan_id, provider, amount, currency, recorded_by, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [tenantId, input.customerId, plan.id, input.method, plan.price, plan.currency, input.recordedBy, input.note?.trim() || null],
  );
  const paymentId = ins.rows[0]!.id;
  const subscription = await settlePaymentTx(q, paymentId, {});
  if (!subscription) throw new Error('A manual payment did not activate a plan');
  const receiptNo = await ensureReceiptNo(q, tenantId, paymentId);
  return { paymentId, receiptNo, planName: plan.name, amount: plan.price, currency: plan.currency, subscription };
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
