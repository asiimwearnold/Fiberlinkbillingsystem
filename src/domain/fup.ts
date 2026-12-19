import type { Db } from '../db.js';
import { audit } from './audit.js';
import { throttleCustomerSessions, type CoaOptions } from './coa.js';
import { syncCustomerAccess } from './subscriptions.js';
import { bytesUsedSince, customerUsernames } from './usage.js';

/**
 * Fair-use throttling: a plan with a slow speed after its data limit is counted here (not by the
 * router), so the limit can be any size, including above 4 GB. Once the limit is reached the
 * customer's RADIUS speed is lowered and open sessions are told about it when CoA is switched on.
 */
export async function enforceDataCaps(
  db: Db,
  opts: { coa?: CoaOptions } = {},
): Promise<{ throttled: number; coa: { acknowledged: number; failed: number } | null }> {
  const radacct = await db.query<{ ok: boolean }>("select to_regclass('radacct') is not null as ok");
  if (!radacct.rows[0]?.ok) return { throttled: 0, coa: null };

  const due = await db.query<{
    id: string;
    customer_id: string;
    tenant_id: string;
    slug: string;
    starts_at: Date;
    data_cap_mb: number;
    throttle_rate: string;
  }>(
    `select s.id, s.customer_id, s.tenant_id, t.slug, s.starts_at, p.data_cap_mb, p.throttle_rate
       from subscriptions s
       join plans p on p.id = s.plan_id
       join tenants t on t.id = s.tenant_id
      where s.status = 'active' and s.data_cap_applied_at is null
        and p.data_cap_mb is not null and p.throttle_rate is not null
        and s.expires_at > now()
      order by s.starts_at
      limit 100`,
  );

  let throttled = 0;
  let acknowledged = 0;
  let failed = 0;
  let coaTried = false;
  for (const row of due.rows) {
    const usernames = await customerUsernames(db, row.tenant_id, row.slug, row.customer_id);
    if (usernames.length === 0) continue;
    const used = await bytesUsedSince(db, usernames, new Date(row.starts_at));
    if (used < row.data_cap_mb * 1024 * 1024) continue;
    // Claim the change first so two maintenance runs cannot both apply it.
    const claimed = await db.query(
      `update subscriptions set data_cap_applied_at = now()
        where id = $1 and data_cap_applied_at is null returning id`,
      [row.id],
    );
    if (claimed.rowCount === 0) continue;
    await syncCustomerAccess(db, row.customer_id);
    throttled++;
    await audit(db, {
      tenantId: row.tenant_id,
      actorType: 'system',
      action: 'subscription.throttled',
      entity: 'subscription',
      entityId: row.id,
      meta: { usedBytes: used, dataCapMb: row.data_cap_mb, rateLimit: row.throttle_rate },
    }).catch(() => undefined);
    if (opts.coa?.enabled) {
      coaTried = true;
      const outcome = await throttleCustomerSessions(db, row.tenant_id, row.slug, row.customer_id, row.throttle_rate, opts.coa).catch(
        () => null,
      );
      if (outcome) {
        acknowledged += outcome.acknowledged;
        failed += outcome.failed;
      }
    }
  }
  return { throttled, coa: coaTried ? { acknowledged, failed } : null };
}