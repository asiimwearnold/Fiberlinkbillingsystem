import type { Db } from '../db.js';
import type { SmsSender } from '../sms.js';
import { loadProvider } from '../payments/providers.js';
import type { PaymentProvider } from '../payments/provider.js';
import { audit } from './audit.js';
import { retryGuestAccessSms } from './guest-delivery.js';
import { confirmPayment } from './payment-confirm.js';
import { failPayment } from './payments.js';

export interface ReconcileDeps {
  secretsKey: Buffer;
  sms: SmsSender;
  fetchImpl?: typeof fetch;
}

/**
 * Settles payments the customer approved after closing the portal, and gives up
 * on payments still pending after 24 hours. Run every minute.
 */
export async function reconcilePendingPayments(
  db: Db,
  deps: ReconcileDeps,
): Promise<{
  checked: number;
  settled: number;
  expired: number;
  guestSmsSent: number;
  guestSmsFailures: Array<{ paymentId: string; error: unknown }>;
}> {
  const stale = await db.query<{ id: string }>(
    `select id from payments where status = 'pending' and created_at < now() - interval '24 hours'
      order by created_at limit 200`,
  );
  for (const row of stale.rows) await failPayment(db, row.id, { reason: 'expired after 24 hours' });

  const due = await db.query<{ id: string; tenant_id: string }>(
    `select id, tenant_id from payments
      where status = 'pending' and provider_ref is not null
        and created_at < now() - interval '20 seconds'
        and (last_checked_at is null or last_checked_at < now() - interval '55 seconds')
      order by created_at limit 50`,
  );

  const providers = new Map<string, PaymentProvider | null>();
  let settled = 0;
  for (const p of due.rows) {
    try {
      if (!providers.has(p.tenant_id)) providers.set(p.tenant_id, await loadProvider(db, deps.secretsKey, p.tenant_id, deps.fetchImpl));
      const provider = providers.get(p.tenant_id);
      if (!provider) continue;
      if ((await confirmPayment(db, provider, p.id)) === 'succeeded') settled++;
    } catch (err) {
      await audit(db, {
        tenantId: p.tenant_id,
        actorType: 'system',
        action: 'payment.check_failed',
        entity: 'payment',
        entityId: p.id,
        meta: { error: (err as Error).message },
      }).catch(() => undefined);
    }
  }
  const delivery = await retryGuestAccessSms(db, deps.sms);
  return {
    checked: due.rows.length,
    settled,
    expired: stale.rows.length,
    guestSmsSent: delivery.sent,
    guestSmsFailures: delivery.failures,
  };
}
