import type { Db } from '../db.js';
import { audit } from './audit.js';
import type { SmsSender } from '../sms.js';

/** After this many failed tries we stop texting a number and leave it for a person to look at. */
export const MAX_GUEST_SMS_ATTEMPTS = 10;

export async function sendGuestAccessToken(db: Db, sms: SmsSender, paymentId: string): Promise<boolean> {
  const claim = await db.query<{ id: string }>(
    `update payments
        set guest_access_sms_claimed_at = now(),
            guest_access_sms_attempts = guest_access_sms_attempts + 1
      where id = $1 and guest_checkout and status = 'succeeded'
        and guest_access_sms_sent_at is null
        and guest_access_sms_attempts < $2
        and (guest_access_sms_claimed_at is null or guest_access_sms_claimed_at < now() - interval '2 minutes')
      returning id`,
    [paymentId, MAX_GUEST_SMS_ATTEMPTS],
  );
  if (!claim.rows[0]) {
    const state = await db.query<{ guest_checkout: boolean; sent_at: Date | null }>(
      'select guest_checkout, guest_access_sms_sent_at as sent_at from payments where id = $1',
      [paymentId],
    );
    return Boolean(state.rows[0]?.guest_checkout && state.rows[0].sent_at);
  }

  try {
    const r = await db.query<{
      phone: string;
      code: string;
      plan: string;
      operator: string;
    }>(
      `select c.phone, v.code, p.name as plan, t.name as operator
         from payments pay
         join customers c on c.id = pay.customer_id
         join plans p on p.id = pay.plan_id
         join tenants t on t.id = pay.tenant_id
         join vouchers v on v.payment_id = pay.id
        where pay.id = $1`,
      [paymentId],
    );
    const purchase = r.rows[0];
    if (!purchase) throw new Error('Guest payment access details not found');

    await sms.send(
      purchase.phone,
      `${purchase.operator} WiFi payment confirmed for ${purchase.plan}. Voucher: ${purchase.code}. Enter this code on the billing page to activate it, then use the same code as your WiFi username and password.`,
    );
    const sent = await db.query(
      `update payments
          set guest_access_sms_sent_at = now(), guest_access_sms_claimed_at = null
        where id = $1 and guest_access_sms_sent_at is null`,
      [paymentId],
    );
    if (sent.rowCount !== 1) throw new Error('Could not record guest access SMS delivery');
    return true;
  } catch (error) {
    const state = await db.query<{ tenant_id: string; attempts: number }>(
      `update payments set guest_access_sms_claimed_at = null
        where id = $1 and guest_access_sms_sent_at is null
        returning tenant_id, guest_access_sms_attempts as attempts`,
      [paymentId],
    );
    const row = state.rows[0];
    if (row && row.attempts >= MAX_GUEST_SMS_ATTEMPTS) {
      // Leave a trace so the operator can contact the customer by hand.
      await audit(db, {
        tenantId: row.tenant_id,
        actorType: 'system',
        action: 'payment.guest_sms_gave_up',
        entity: 'payment',
        entityId: paymentId,
      }).catch(() => undefined);
    }
    throw error;
  }
}

export async function retryGuestAccessSms(
  db: Db,
  sms: SmsSender,
): Promise<{ checked: number; sent: number; failures: Array<{ paymentId: string; error: unknown }> }> {
  const pending = await db.query<{ id: string }>(
    `select id from payments
      where guest_checkout and status = 'succeeded' and guest_access_sms_sent_at is null
        and guest_access_sms_attempts < $1
      order by created_at limit 50`,
    [MAX_GUEST_SMS_ATTEMPTS],
  );
  let sent = 0;
  const failures: Array<{ paymentId: string; error: unknown }> = [];
  for (const payment of pending.rows) {
    try {
      if (await sendGuestAccessToken(db, sms, payment.id)) sent++;
    } catch (error) {
      failures.push({ paymentId: payment.id, error });
    }
  }
  return { checked: pending.rows.length, sent, failures };
}
