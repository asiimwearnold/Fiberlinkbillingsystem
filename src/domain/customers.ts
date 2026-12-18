import type { Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { normalizePhone, randomDigits } from './util.js';
import { syncCustomerAccess } from './subscriptions.js';

export interface CustomerRow {
  id: string;
  tenant_id: string;
  phone: string;
  name: string | null;
  account_id: string | null;
  hotspot_password: string;
  reminders_enabled: boolean;
  created_at: Date;
}

/** Customer without the hotspot password, safe to return from list and read endpoints. */
export const publicCustomer = (c: CustomerRow) => ({
  id: c.id,
  phone: c.phone,
  name: c.name,
  accountId: c.account_id,
  createdAt: c.created_at,
});

export async function findOrCreateCustomer(
  q: Queryable,
  tenantId: string,
  phoneInput: string,
  name?: string | null,
): Promise<{ customer: CustomerRow; created: boolean }> {
  const phone = normalizePhone(phoneInput);
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');
  const found = await q.query<CustomerRow>('select * from customers where tenant_id = $1 and phone = $2', [
    tenantId,
    phone,
  ]);
  if (found.rows[0]) return { customer: found.rows[0], created: false };
  // The phone may be inserted by another request between the select and the insert (for example a
  // double-tapped guest checkout). ON CONFLICT makes that a lookup instead of an error.
  const ins = await q.query<CustomerRow>(
    `insert into customers (tenant_id, phone, name, hotspot_password) values ($1, $2, $3, $4)
     on conflict (tenant_id, phone) do nothing returning *`,
    [tenantId, phone, name ?? null, randomDigits(6)],
  );
  if (ins.rows[0]) return { customer: ins.rows[0], created: true };
  const raced = await q.query<CustomerRow>('select * from customers where tenant_id = $1 and phone = $2', [tenantId, phone]);
  if (!raced.rows[0]) throw new Error('Could not create or find the customer');
  return { customer: raced.rows[0], created: false };
}

export async function getCustomer(q: Queryable, tenantId: string, id: string): Promise<CustomerRow> {
  const r = await q.query<CustomerRow>('select * from customers where id = $1 and tenant_id = $2', [id, tenantId]);
  if (!r.rows[0]) throw notFound('Customer');
  return r.rows[0];
}

export async function setCustomerAccountId(
  q: Queryable,
  tenantId: string,
  id: string,
  accountId: string | null,
): Promise<CustomerRow> {
  try {
    const r = await q.query<CustomerRow>(
      'update customers set account_id = $3 where id = $1 and tenant_id = $2 returning *',
      [id, tenantId, accountId?.trim().toLowerCase() || null],
    );
    if (!r.rows[0]) throw notFound('Customer');
    return r.rows[0];
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('customer_account_exists', 'That subscriber account ID is already assigned');
    throw err;
  }
}

export async function resetHotspotPassword(q: Queryable, tenantId: string, id: string): Promise<string> {
  await getCustomer(q, tenantId, id);
  const password = randomDigits(6);
  await q.query('update customers set hotspot_password = $1 where id = $2 and tenant_id = $3', [password, id, tenantId]);
  await syncCustomerAccess(q, id);
  return password;
}
