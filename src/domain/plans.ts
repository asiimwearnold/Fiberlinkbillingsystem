import type { Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';

export interface PlanInput {
  name: string;
  price: number;
  durationMinutes: number;
  rateLimit?: string | null;
  dataCapMb?: number | null;
  sharedUsers?: number;
  maxFreePerCustomer?: number | null;
  graceMinutes?: number;
  throttleRate?: string | null;
  agentPrice?: number | null;
}

/** The router's own counter is 32-bit (about 4 GB), so larger limits need the app to count them. */
export const ROUTER_DATA_CAP_MAX_MB = 4000;

function assertCapRule(dataCapMb: number | null, throttleRate: string | null): void {
  if (dataCapMb != null && dataCapMb > ROUTER_DATA_CAP_MAX_MB && !throttleRate) {
    throw badRequest('throttle_required', 'Data limits above 4000 MB need a slower speed to use after the limit');
  }
}

/** An agent cannot pay more per voucher than the customer price, or they would lose money. */
function assertAgentPriceRule(price: number, agentPrice: number | null): void {
  if (agentPrice != null && agentPrice > price) {
    throw badRequest('agent_price_too_high', 'The agent price cannot be more than the plan price');
  }
}

const toApi = (p: any) => ({
  id: p.id,
  name: p.name,
  price: p.price,
  currency: p.currency,
  durationMinutes: p.duration_minutes,
  rateLimit: p.rate_limit,
  dataCapMb: p.data_cap_mb,
  throttleRate: p.throttle_rate,
  graceMinutes: p.grace_minutes,
  agentPrice: p.agent_price,
  sharedUsers: p.shared_users,
  maxFreePerCustomer: p.max_free_per_customer,
  accountRequired: p.price > 0 && p.duration_minutes >= 30 * 24 * 60,
  active: p.active,
  createdAt: p.created_at,
});

export async function createPlan(q: Queryable, tenantId: string, i: PlanInput) {
  assertCapRule(i.dataCapMb ?? null, i.throttleRate ?? null);
  assertAgentPriceRule(i.price, i.agentPrice ?? null);
  try {
    const r = await q.query(
      `insert into plans (tenant_id, name, price, duration_minutes, rate_limit, data_cap_mb, shared_users,
                          max_free_per_customer, grace_minutes, throttle_rate, agent_price)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
      [
        tenantId,
        i.name,
        i.price,
        i.durationMinutes,
        i.rateLimit ?? null,
        i.dataCapMb ?? null,
        i.sharedUsers ?? 1,
        i.price === 0 ? (i.maxFreePerCustomer ?? null) : null,
        i.graceMinutes ?? 0,
        i.throttleRate ?? null,
        i.agentPrice ?? null,
      ],
    );
    return toApi(r.rows[0]);
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('plan_exists', 'A plan with that name already exists');
    throw err;
  }
}

export async function listPlans(q: Queryable, tenantId: string, includeInactive = false) {
  const r = await q.query(
    `select * from plans where tenant_id = $1 ${includeInactive ? '' : 'and active'} order by price, name`,
    [tenantId],
  );
  return r.rows.map(toApi);
}

export interface PlanPatch {
  name?: string;
  price?: number;
  active?: boolean;
  rateLimit?: string | null;
  durationMinutes?: number;
  dataCapMb?: number | null;
  sharedUsers?: number;
  maxFreePerCustomer?: number | null;
  graceMinutes?: number;
  throttleRate?: string | null;
  agentPrice?: number | null;
}

export async function updatePlan(q: Queryable, tenantId: string, id: string, patch: PlanPatch) {
  const cur = await q.query('select * from plans where id = $1 and tenant_id = $2', [id, tenantId]);
  if (!cur.rows[0]) throw notFound('Plan');
  const p = cur.rows[0];
  const price = patch.price ?? p.price;
  // The free-use limit only means something for a plan that is still free.
  const maxFree =
    price === 0
      ? patch.maxFreePerCustomer === undefined
        ? p.max_free_per_customer
        : patch.maxFreePerCustomer
      : null;
  const dataCapMb = patch.dataCapMb === undefined ? p.data_cap_mb : patch.dataCapMb;
  const throttleRate = patch.throttleRate === undefined ? p.throttle_rate : patch.throttleRate;
  const agentPrice = patch.agentPrice === undefined ? p.agent_price : patch.agentPrice;
  assertCapRule(dataCapMb, throttleRate);
  assertAgentPriceRule(price, agentPrice);
  try {
    const r = await q.query(
      `update plans
          set name = $3, price = $4, active = $5, rate_limit = $6,
              duration_minutes = $7, data_cap_mb = $8, shared_users = $9, max_free_per_customer = $10,
              grace_minutes = $11, throttle_rate = $12, agent_price = $13
        where id = $1 and tenant_id = $2 returning *`,
      [
        id,
        tenantId,
        patch.name ?? p.name,
        price,
        patch.active ?? p.active,
        patch.rateLimit === undefined ? p.rate_limit : patch.rateLimit,
        patch.durationMinutes ?? p.duration_minutes,
        dataCapMb,
        patch.sharedUsers ?? p.shared_users,
        maxFree,
        patch.graceMinutes ?? p.grace_minutes,
        throttleRate,
        agentPrice,
      ],
    );
    return toApi(r.rows[0]);
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('plan_exists', 'A plan with that name already exists');
    throw err;
  }
}
