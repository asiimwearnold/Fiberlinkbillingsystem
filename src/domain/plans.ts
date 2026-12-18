import type { Queryable } from '../db.js';
import { conflict, notFound } from './errors.js';

export interface PlanInput {
  name: string;
  price: number;
  durationMinutes: number;
  rateLimit?: string | null;
  dataCapMb?: number | null;
  sharedUsers?: number;
  maxFreePerCustomer?: number | null;
}

const toApi = (p: any) => ({
  id: p.id,
  name: p.name,
  price: p.price,
  currency: p.currency,
  durationMinutes: p.duration_minutes,
  rateLimit: p.rate_limit,
  dataCapMb: p.data_cap_mb,
  sharedUsers: p.shared_users,
  maxFreePerCustomer: p.max_free_per_customer,
  accountRequired: p.price > 0 && p.duration_minutes >= 30 * 24 * 60,
  active: p.active,
  createdAt: p.created_at,
});

export async function createPlan(q: Queryable, tenantId: string, i: PlanInput) {
  try {
    const r = await q.query(
      `insert into plans (tenant_id, name, price, duration_minutes, rate_limit, data_cap_mb, shared_users, max_free_per_customer)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [
        tenantId,
        i.name,
        i.price,
        i.durationMinutes,
        i.rateLimit ?? null,
        i.dataCapMb ?? null,
        i.sharedUsers ?? 1,
        i.price === 0 ? (i.maxFreePerCustomer ?? null) : null,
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
  try {
    const r = await q.query(
      `update plans
          set name = $3, price = $4, active = $5, rate_limit = $6,
              duration_minutes = $7, data_cap_mb = $8, shared_users = $9, max_free_per_customer = $10
        where id = $1 and tenant_id = $2 returning *`,
      [
        id,
        tenantId,
        patch.name ?? p.name,
        price,
        patch.active ?? p.active,
        patch.rateLimit === undefined ? p.rate_limit : patch.rateLimit,
        patch.durationMinutes ?? p.duration_minutes,
        patch.dataCapMb === undefined ? p.data_cap_mb : patch.dataCapMb,
        patch.sharedUsers ?? p.shared_users,
        maxFree,
      ],
    );
    return toApi(r.rows[0]);
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('plan_exists', 'A plan with that name already exists');
    throw err;
  }
}
