import type { Db, Queryable } from '../db.js';
import { notFound } from './errors.js';
import { syncCustomerAccess } from './subscriptions.js';

export async function listTenants(q: Queryable) {
  const r = await q.query<{ id: string; slug: string; name: string; status: string; created_at: Date }>(
    'select id, slug, name, status, created_at from tenants order by created_at desc',
  );
  return r.rows.map((t) => ({ id: t.id, slug: t.slug, name: t.name, status: t.status, createdAt: t.created_at }));
}

/**
 * Suspending an operator stops its staff and portal logins and removes its customers' FreeRADIUS
 * credentials. Resuming puts the credentials back for subscriptions that are still active.
 */
export async function setTenantStatus(db: Db, tenantId: string, status: 'active' | 'suspended') {
  return db.tx(async (q) => {
    const r = await q.query<{ slug: string; status: string }>(
      'update tenants set status = $2 where id = $1 returning slug, status',
      [tenantId, status],
    );
    const tenant = r.rows[0];
    if (!tenant) throw notFound('Tenant');

    if (status === 'suspended') {
      // Usernames are "<phone or voucher>@<slug>.wifi"; slugs cannot contain LIKE wildcards.
      const suffix = `%@${tenant.slug}.wifi`;
      await q.query('delete from radcheck where username like $1', [suffix]);
      await q.query('delete from radreply where username like $1', [suffix]);
      await q.query('delete from app_radius_windows where username like $1', [suffix]);
    } else {
      const active = await q.query<{ customer_id: string }>(
        `select distinct s.customer_id from subscriptions s
          where s.tenant_id = $1 and s.status = 'active'`,
        [tenantId],
      );
      for (const row of active.rows) await syncCustomerAccess(q, row.customer_id);
    }
    return tenant;
  });
}
