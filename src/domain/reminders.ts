import type { Db, Queryable } from '../db.js';
import type { SmsSender } from '../sms.js';
import { audit } from './audit.js';
import { notFound } from './errors.js';

/** Short plans (hourly, daily) are used while the customer is at the hotspot, so a text would only be noise. */
export const MIN_REMINDER_PLAN_MINUTES = 3 * 1440;
export const MAX_REMINDER_ATTEMPTS = 3;
/** Protects the SMS bill: no operator sends more reminders than this in 24 hours. */
export const MAX_REMINDERS_PER_OPERATOR_PER_DAY = 500;
export const REMINDER_HOUR_CHOICES = [12, 24, 48, 72] as const;

export interface ReminderSettings {
  enabled: boolean;
  hours: number;
}

export async function getReminderSettings(q: Queryable, tenantId: string): Promise<ReminderSettings> {
  const r = await q.query<{ reminders_enabled: boolean; reminder_hours: number }>(
    'select reminders_enabled, reminder_hours from tenant_settings where tenant_id = $1',
    [tenantId],
  );
  const row = r.rows[0];
  return row ? { enabled: row.reminders_enabled, hours: row.reminder_hours } : { enabled: false, hours: 24 };
}

export async function saveReminderSettings(q: Queryable, tenantId: string, s: ReminderSettings): Promise<void> {
  await q.query(
    `insert into tenant_settings (tenant_id, reminders_enabled, reminder_hours) values ($1, $2, $3)
     on conflict (tenant_id) do update set reminders_enabled = excluded.reminders_enabled,
       reminder_hours = excluded.reminder_hours, updated_at = now()`,
    [tenantId, s.enabled, s.hours],
  );
}

export async function setCustomerReminders(q: Queryable, tenantId: string, customerId: string, enabled: boolean): Promise<void> {
  const r = await q.query('update customers set reminders_enabled = $3 where id = $1 and tenant_id = $2 returning id', [
    customerId,
    tenantId,
    enabled,
  ]);
  if (r.rowCount === 0) throw notFound('Customer');
}

/** Plain characters only, so the text stays a single SMS. */
export function reminderMessage(a: { operator: string; plan: string; expiresAt: Date; link: string | null }): string {
  const when = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(a.expiresAt);
  const plan = a.plan.length > 30 ? a.plan.slice(0, 30) : a.plan;
  return `${a.operator}: your ${plan} WiFi plan ends ${when}.${a.link ? ` Renew: ${a.link}` : ''}`;
}

/**
 * Texts customers whose paid plan is about to end. Each plan period gets at most one reminder.
 * Skipped when the operator has not turned reminders on, the customer opted out, the plan is short
 * or free, or the customer already has another plan lined up.
 */
export async function sendExpiryReminders(
  db: Db,
  sms: SmsSender,
  opts: { publicBaseUrl?: string | null; now?: Date } = {},
): Promise<{ sent: number; failed: number; capped: number }> {
  const now = (opts.now ?? new Date()).toISOString();
  const due = await db.query<{
    id: string;
    tenant_id: string;
    expires_at: Date;
    phone: string;
    plan: string;
    slug: string;
    tenant_name: string;
  }>(
    `select s.id, s.tenant_id, s.expires_at, c.phone, p.name as plan, t.slug, t.name as tenant_name
       from subscriptions s
       join customers c on c.id = s.customer_id
       join plans p on p.id = s.plan_id
       join tenants t on t.id = s.tenant_id
       join tenant_settings ts on ts.tenant_id = s.tenant_id and ts.reminders_enabled
      where s.status = 'active'
        and s.reminder_sent_at is null
        and s.reminder_attempts < $2
        and (s.reminder_claimed_at is null or s.reminder_claimed_at < $1::timestamptz - interval '5 minutes')
        and c.reminders_enabled
        and t.status = 'active'
        and p.price > 0
        and p.duration_minutes >= $3
        and s.expires_at > $1::timestamptz
        -- never remind in the first half of a plan, even if the operator chose a long lead time
        and s.expires_at <= $1::timestamptz + least(ts.reminder_hours * 60, p.duration_minutes / 2) * interval '1 minute'
        and not exists (select 1 from subscriptions q where q.customer_id = s.customer_id and q.status = 'queued')
      order by s.expires_at
      limit 100`,
    [now, MAX_REMINDER_ATTEMPTS, MIN_REMINDER_PLAN_MINUTES],
  );

  const todayCount = new Map<string, number>();
  const recent = await db.query<{ tenant_id: string; n: number }>(
    `select tenant_id, count(*)::int as n from subscriptions
      where reminder_sent_at > $1::timestamptz - interval '24 hours' group by tenant_id`,
    [now],
  );
  for (const r of recent.rows) todayCount.set(r.tenant_id, r.n);

  let sent = 0;
  let failed = 0;
  let capped = 0;
  for (const r of due.rows) {
    if ((todayCount.get(r.tenant_id) ?? 0) >= MAX_REMINDERS_PER_OPERATOR_PER_DAY) {
      capped++;
      continue;
    }
    // Claim it first, so two servers running at once cannot both text the same customer.
    const claim = await db.query(
      `update subscriptions set reminder_claimed_at = $2::timestamptz, reminder_attempts = reminder_attempts + 1
        where id = $1 and reminder_sent_at is null and reminder_attempts < $3
          and (reminder_claimed_at is null or reminder_claimed_at < $2::timestamptz - interval '5 minutes')
        returning id`,
      [r.id, now, MAX_REMINDER_ATTEMPTS],
    );
    if (claim.rowCount === 0) continue;
    try {
      await sms.send(
        r.phone,
        reminderMessage({
          operator: r.tenant_name,
          plan: r.plan,
          expiresAt: new Date(r.expires_at),
          link: opts.publicBaseUrl ? `${opts.publicBaseUrl}/p/${r.slug}` : null,
        }),
      );
      await db.query('update subscriptions set reminder_sent_at = $2::timestamptz where id = $1', [r.id, now]);
      todayCount.set(r.tenant_id, (todayCount.get(r.tenant_id) ?? 0) + 1);
      sent++;
    } catch {
      failed++;
      const state = await db.query<{ attempts: number }>(
        `update subscriptions set reminder_claimed_at = null where id = $1 and reminder_sent_at is null
          returning reminder_attempts as attempts`,
        [r.id],
      );
      if ((state.rows[0]?.attempts ?? 0) >= MAX_REMINDER_ATTEMPTS) {
        await audit(db, {
          tenantId: r.tenant_id,
          actorType: 'system',
          action: 'reminder.gave_up',
          entity: 'subscription',
          entityId: r.id,
        }).catch(() => undefined);
      }
    }
  }
  return { sent, failed, capped };
}
