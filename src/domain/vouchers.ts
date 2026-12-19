import type { Queryable } from '../db.js';
import { walletBalance } from './agents.js';
import { badRequest, conflict, notFound } from './errors.js';
import { findOrCreateCustomer } from './customers.js';
import { activatePlan } from './subscriptions.js';
import { normalizePhone, randomVoucherCode } from './util.js';

/**
 * Creates a batch of vouchers. When an agent creates the batch and the plan has an agent price,
 * the batch is charged to that agent's wallet (and fails when the wallet cannot cover it).
 * Without an agent price nothing is charged, which is how agents worked before wallets existed.
 */
export async function createVoucherBatch(
  q: Queryable,
  tenantId: string,
  planId: string,
  quantity: number,
  createdBy: string | null,
  note?: string,
  opts: { agentId?: string | null } = {},
) {
  const plan = await q.query<{ active: boolean; name: string; currency: string; agent_price: number | null }>(
    'select active, name, currency, agent_price from plans where id = $1 and tenant_id = $2',
    [planId, tenantId],
  );
  if (!plan.rows[0]) throw notFound('Plan');
  if (!plan.rows[0].active) throw badRequest('plan_inactive', 'This plan is not available');
  const p = plan.rows[0];

  let unitCost: number | null = null;
  let totalCost = 0;
  let walletAfter: number | undefined;
  if (opts.agentId) {
    unitCost = p.agent_price ?? null;
    if (unitCost != null) {
      totalCost = unitCost * quantity;
      // Lock the agent row first so two batches at once cannot spend the same balance.
      const locked = await q.query(`select id from staff where id = $1 and tenant_id = $2 and role = 'agent' for update`, [
        opts.agentId,
        tenantId,
      ]);
      if (locked.rowCount === 0) throw notFound('Agent');
      if (totalCost > 0) {
        const balance = await walletBalance(q, tenantId, opts.agentId);
        if (balance < totalCost) {
          throw conflict(
            'insufficient_balance',
            `Not enough wallet balance for this batch. It costs ${p.currency} ${totalCost} and the wallet has ${p.currency} ${balance}.`,
          );
        }
      }
    }
  }

  const batch = await q.query<{ id: string }>(
    `insert into voucher_batches (tenant_id, plan_id, created_by, note, quantity, unit_cost)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [tenantId, planId, createdBy, note ?? null, quantity, unitCost],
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

  if (opts.agentId && totalCost > 0) {
    await q.query(
      `insert into agent_wallet_entries (tenant_id, staff_id, kind, amount, note, batch_id, created_by)
       values ($1, $2, 'voucher_batch', $3, $4, $5, $6)`,
      [tenantId, opts.agentId, -totalCost, `${quantity} x ${p.name}`, batchId, opts.agentId],
    );
  }
  if (opts.agentId && unitCost != null) walletAfter = await walletBalance(q, tenantId, opts.agentId);
  return {
    batchId,
    codes,
    ...(unitCost != null ? { unitCost, totalCost } : {}),
    ...(walletAfter !== undefined ? { walletBalance: walletAfter } : {}),
  };
}

/** Cancels an unused voucher from a batch. Payment-issued vouchers are left alone. */
export async function voidVoucher(
  q: Queryable,
  tenantId: string,
  codeInput: string,
  opts: { ownBatchOf?: string | null } = {},
): Promise<{ code: string }> {
  const code = codeInput.trim().toUpperCase();
  const r = await q.query<{
    id: string;
    status: string;
    payment_id: string | null;
    created_by: string | null;
    unit_cost: number | null;
    batch_id: string | null;
  }>(
    `select v.id, v.status, v.payment_id, b.created_by, b.unit_cost, b.id as batch_id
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
  // A cancelled voucher from an agent batch goes back to the agent's wallet.
  if (voucher.unit_cost != null && voucher.unit_cost > 0 && voucher.created_by) {
    const agent = await q.query(`select id from staff where id = $1 and tenant_id = $2 and role = 'agent'`, [
      voucher.created_by,
      tenantId,
    ]);
    if (agent.rowCount) {
      await q.query(
        `insert into agent_wallet_entries (tenant_id, staff_id, kind, amount, note, batch_id, created_by)
         values ($1, $2, 'adjustment', $3, $4, $5, $6)`,
        [tenantId, voucher.created_by, voucher.unit_cost, `Voucher ${code} cancelled`, voucher.batch_id, voucher.created_by],
      );
    }
  }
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
