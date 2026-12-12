import type { Db } from '../db.js';
import type { PaymentProvider } from '../payments/provider.js';
import { audit } from './audit.js';
import { notFound } from './errors.js';
import { failPayment, settlePayment } from './payments.js';

export type ConfirmResult = 'succeeded' | 'failed' | 'pending' | 'review';

/**
 * Asks the payment provider what really happened and acts on it. The caller's
 * claim (a customer tapping "check", or a provider callback) is never trusted:
 * only the provider's own answer, matched against our order, grants a plan.
 */
export async function confirmPayment(db: Db, provider: PaymentProvider, paymentId: string): Promise<ConfirmResult> {
  const r = await db.query<{
    id: string;
    tenant_id: string;
    status: string;
    provider_ref: string | null;
    amount: number;
    currency: string;
  }>('select id, tenant_id, status, provider_ref, amount, currency from payments where id = $1', [paymentId]);
  const p = r.rows[0];
  if (!p) throw notFound('Payment');
  if (p.status === 'succeeded') return 'succeeded';
  if (p.status === 'failed') return 'failed';
  if (p.status === 'review') return 'review';
  if (!p.provider_ref) return 'pending';

  await db.query('update payments set last_checked_at = now() where id = $1', [p.id]);
  const s = await provider.getStatus(p.provider_ref);

  if (s.state === 'pending') return 'pending';
  if (s.state === 'failed') {
    await failPayment(db, p.id, s.raw);
    return 'failed';
  }

  const matches =
    s.externalId === p.id &&
    s.currency !== null &&
    s.currency.toUpperCase() === p.currency.toUpperCase() &&
    s.amount !== null &&
    Math.abs(s.amount - p.amount) <= 0.001;
  if (!matches) {
    // Money may have moved but it does not match the order: hold it for a person to look at.
    await db.query(`update payments set status = 'review', raw = $2::jsonb where id = $1 and status = 'pending'`, [
      p.id,
      JSON.stringify(s.raw),
    ]);
    await audit(db, {
      tenantId: p.tenant_id,
      actorType: 'system',
      action: 'payment.needs_review',
      entity: 'payment',
      entityId: p.id,
      meta: { expected: { amount: p.amount, currency: p.currency }, got: { amount: s.amount, currency: s.currency, externalId: s.externalId } },
    });
    return 'review';
  }

  await settlePayment(db, p.id, { providerRef: p.provider_ref, raw: s.raw });
  return 'succeeded';
}
