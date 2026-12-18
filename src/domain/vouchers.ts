import type { Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { findOrCreateCustomer } from './customers.js';
import { activatePlan } from './subscriptions.js';
import { normalizePhone, randomVoucherCode } from './util.js';

export async function createVoucherBatch(
  q: Queryable,
  tenantId: string,
  planId: string,
  quantity: number,
  createdBy: string | null,
  note?: string,
) {
  const plan = await q.query<{ active: boolean }>('select active from plans where id = $1 and tenant_id = $2', [
    planId,
    tenantId,
  ]);
  if (!plan.rows[0]) throw notFound('Plan');
  if (!plan.rows[0].active) throw badRequest('plan_inactive', 'This plan is not available');

  const batch = await q.query<{ id: string }>(
    `insert into voucher_batches (tenant_id, plan_id, created_by, note, quantity) values ($1, $2, $3, $4, $5) returning id`,
    [tenantId, planId, createdBy, note ?? null, quantity],
  );
  const batchId = batch.rows[0]!.id;

  const codes: string[] = [];
  for (let attempt = 0; attempt < 20 && codes.length < quantity; attempt++) {
    const wanted = new Set<string>();
    while (wanted.size < quantity - codes.length) wanted.add(randomVoucherCode());
    // One round trip for the whole batch instead of one insert per code.
    const r = await q.query<{ code: string }>(
      `insert into vouchers (tenant_id, batch_id, plan_id, code)
       select $1, $2, $3, c from unnest($4::text[]) as t(c)
       on conflict (code) do nothing returning code`,
      [tenantId, batchId, planId, [...wanted]],
    );
    for (const row of r.rows) codes.push(row.code);
  }
  if (codes.length < quantity) throw new Error('Could not generate enough unique voucher codes');
  return { batchId, codes };
}

/** Cancels an unused voucher from a batch. Payment-issued vouchers are left alone. */
export async function voidVoucher(
  q: Queryable,
  tenantId: string,
  codeInput: string,
  opts: { ownBatchOf?: string | null } = {},
): Promise<{ code: string }> {
  const code = codeInput.trim().toUpperCase();
  const r = await q.query<{ id: string; status: string; payment_id: string | null; created_by: string | null }>(
    `select v.id, v.status, v.payment_id, b.created_by
       from vouchers v left join voucher_batches b on b.id = v.batch_id
      where v.code = $1 and v.tenant_id = $2
      for update of v`,
    [code, tenantId],
  );
  const voucher = r.rows[0];
  if (!voucher) throw notFound('Voucher');
  if (opts.ownBatchOf && voucher.created_by !== opts.ownBatchOf) throw notFound('Voucher');
  if (voucher.payment_id) {
    throw badRequest('payment_voucher', 'Vouchers issued from a payment cannot be cancelled here');
  }
  if (voucher.status !== 'unused') {
    throw conflict('voucher_not_unused', 'Only an unused voucher can be cancelled');
  }
  await q.query(`update vouchers set status = 'void' where id = $1`, [voucher.id]);
  return { code };
}

export async function redeemVoucher(
  q: Queryable,
  tenant: { id: string; slug: string },
  codeInput: string,
  phoneInput: string,
  name?: string | null,
) {
  if (!normalizePhone(phoneInput)) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');
  const code = codeInput.trim().toUpperCase();
  const v = await q.query<{ id: string; plan_id: string; status: string }>(
    'select id, plan_id, status from vouchers where code = $1 and tenant_id = $2 for update',
    [code, tenant.id],
  );
  const voucher = v.rows[0];
  if (!voucher) throw notFound('Voucher');
  if (voucher.status !== 'unused') throw conflict('voucher_used', 'This voucher has already been used or cancelled');

  const { customer } = await findOrCreateCustomer(q, tenant.id, phoneInput, name);
  const subscription = await activatePlan(q, tenant, customer.id, voucher.plan_id, {
    source: 'voucher',
    voucherId: voucher.id,
  });
  await q.query(`update vouchers set status = 'redeemed', redeemed_at = now(), redeemed_by = $2 where id = $1`, [
    voucher.id,
    customer.id,
  ]);
  return { customerId: customer.id, hotspotPassword: customer.hotspot_password, subscription };
}

export async function redeemPaymentVoucher(
  q: Queryable,
  tenant: { id: string; slug: string },
  codeInput: string,
) {
  const code = codeInput.trim().toUpperCase();
  const v = await q.query<{
    id: string;
    plan_id: string;
    status: string;
    payment_id: string | null;
    payment_status: string | null;
    customer_id: string | null;
  }>(
    `select v.id, v.plan_id, v.status, v.payment_id,
            p.status as payment_status, p.customer_id
       from vouchers v
       left join payments p on p.id = v.payment_id
      where v.code = $1 and v.tenant_id = $2
      for update of v`,
    [code, tenant.id],
  );
  const voucher = v.rows[0];
  if (!voucher?.payment_id || voucher.payment_status !== 'succeeded' || !voucher.customer_id) throw notFound('Voucher');
  if (voucher.status !== 'unused') throw conflict('voucher_used', 'This voucher has already been used');

  const subscription = await activatePlan(q, tenant, voucher.customer_id, voucher.plan_id, {
    source: 'voucher',
    voucherId: voucher.id,
    allowInactivePlan: true,
  });
  await q.query(
    `update vouchers set status = 'redeemed', redeemed_at = now(), redeemed_by = $2 where id = $1`,
    [voucher.id, voucher.customer_id],
  );
  return { customerId: voucher.customer_id, subscription };
}
