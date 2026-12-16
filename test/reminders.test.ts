import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_REMINDERS_PER_OPERATOR_PER_DAY, MAX_REMINDER_ATTEMPTS, reminderMessage, sendExpiryReminders } from '../src/domain/reminders.js';
import { client, createTestApp, login, makeTenant } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

const HOUR = 3_600_000;
const BASE_URL = 'https://billing.example.test';

async function operator(slug: string, opts: { reminders?: boolean; hours?: number } = {}) {
  const t = await makeTenant(ctx.app, slug);
  const api = client(ctx.app, { token: await login(ctx.app, slug, t.email) });
  if (opts.reminders !== false) {
    const r = await api.fetch('PUT', '/v1/settings/reminders', { enabled: true, hours: opts.hours ?? 24 });
    expect(r.statusCode).toBe(200);
  }
  return { ...t, slug, api };
}

async function plan(o: Awaited<ReturnType<typeof operator>>, name: string, price: number, durationMinutes: number) {
  return (await o.api.post('/v1/plans', { name, price, durationMinutes })).json().id as string;
}

/** A customer with a plan running; returns when it ends. */
async function subscribe(o: Awaited<ReturnType<typeof operator>>, phone: string, planId: string) {
  const c = (await o.api.post('/v1/customers', { phone })).json();
  const s = (await o.api.post(`/v1/customers/${c.id}/subscriptions`, { planId })).json();
  return { customerId: c.id as string, subscriptionId: s.id as string, endsAt: new Date(s.expiresAt) };
}

/** Texts sent to one phone since the test started, so tests sharing this database do not see each other's. */
const textsTo = (phone: string) => ctx.sms.sent.filter((m) => m.phone === phone);
const remind = (now: Date) => sendExpiryReminders(ctx.db, ctx.sms, { publicBaseUrl: BASE_URL, now });

describe('renewal reminders', () => {
  it('sends nothing until the operator turns reminders on', async () => {
    const o = await operator('rm-off', { reminders: false });
    const monthly = await plan(o, 'Monthly', 30000, 43200);
    const s = await subscribe(o, '0772000101', monthly);
    await remind(new Date(s.endsAt.getTime() - 2 * HOUR));
    expect(textsTo('256772000101')).toHaveLength(0);
  });

  it('texts once, in the window, with the plan, the end time and a renewal link', async () => {
    const o = await operator('rm-basic');
    const monthly = await plan(o, 'Monthly 5 Mbps', 30000, 43200);
    const s = await subscribe(o, '0772000102', monthly);

    await remind(new Date(s.endsAt.getTime() - 25 * HOUR)); // too early
    expect(textsTo('256772000102')).toHaveLength(0);

    const r = await remind(new Date(s.endsAt.getTime() - 23 * HOUR));
    expect(r.sent).toBeGreaterThanOrEqual(1);
    const texts = textsTo('256772000102');
    expect(texts).toHaveLength(1);
    expect(texts[0]!.message).toContain('rm-basic WiFi');
    expect(texts[0]!.message).toContain('Monthly 5 Mbps');
    expect(texts[0]!.message).toContain(`${BASE_URL}/p/rm-basic`);
    expect(texts[0]!.message.length).toBeLessThanOrEqual(160);

    await remind(new Date(s.endsAt.getTime() - 22 * HOUR)); // never twice for the same plan
    await remind(new Date(s.endsAt.getTime() - 1 * HOUR));
    expect(textsTo('256772000102')).toHaveLength(1);
  });

  it('does not text for short plans, free plans, or plans that already ended', async () => {
    const o = await operator('rm-skip');
    const daily = await plan(o, 'Daily', 1000, 1440);
    const freeFourDays = await plan(o, 'Free 4 days', 0, 5760);
    const monthly = await plan(o, 'Monthly', 30000, 43200);
    const a = await subscribe(o, '0772000103', daily);
    const b = await subscribe(o, '0772000104', freeFourDays);
    const c = await subscribe(o, '0772000105', monthly);
    await remind(new Date(c.endsAt.getTime() + 1 * HOUR)); // the monthly plan has already ended
    await remind(new Date(a.endsAt.getTime() - 1 * HOUR)); // a daily plan, about to end
    await remind(new Date(b.endsAt.getTime() - 1 * HOUR)); // a free plan, about to end
    for (const p of ['256772000103', '256772000104', '256772000105']) expect(textsTo(p)).toHaveLength(0);
  });

  it('does not text a customer who has already lined up another plan', async () => {
    const o = await operator('rm-queued');
    const monthly = await plan(o, 'Monthly', 30000, 43200);
    const s = await subscribe(o, '0772000106', monthly);
    await o.api.post(`/v1/customers/${s.customerId}/subscriptions`, { planId: monthly }); // queued behind the first
    await remind(new Date(s.endsAt.getTime() - 2 * HOUR));
    expect(textsTo('256772000106')).toHaveLength(0);
  });

  it('respects a customer who switched reminders off, and staff can switch them off', async () => {
    const o = await operator('rm-optout');
    const monthly = await plan(o, 'Monthly', 30000, 43200);
    const s = await subscribe(o, '0772000107', monthly);
    const off = await o.api.fetch('PUT', `/v1/customers/${s.customerId}/reminders`, { enabled: false });
    expect(off.statusCode).toBe(200);
    expect((await o.api.get(`/v1/customers/${s.customerId}`)).json().remindersEnabled).toBe(false);
    await remind(new Date(s.endsAt.getTime() - 2 * HOUR));
    expect(textsTo('256772000107')).toHaveLength(0);
    await o.api.fetch('PUT', `/v1/customers/${s.customerId}/reminders`, { enabled: true });
    await remind(new Date(s.endsAt.getTime() - 2 * HOUR));
    expect(textsTo('256772000107')).toHaveLength(1);
  });

  it('never reminds in the first half of a short plan, however long the lead time', async () => {
    const o = await operator('rm-half', { hours: 72 });
    const threeDay = await plan(o, 'Three day', 5000, 4320);
    const s = await subscribe(o, '0772000108', threeDay);
    await remind(new Date(s.endsAt.getTime() - 40 * HOUR)); // 72h lead would allow it, half the plan (36h) does not
    expect(textsTo('256772000108')).toHaveLength(0);
    await remind(new Date(s.endsAt.getTime() - 35 * HOUR));
    expect(textsTo('256772000108')).toHaveLength(1);
  });

  it('only reminds customers of operators who turned it on', async () => {
    const on = await operator('rm-on');
    const off = await operator('rm-off2', { reminders: false });
    const a = await subscribe(on, '0772000109', await plan(on, 'Monthly', 30000, 43200));
    const b = await subscribe(off, '0772000110', await plan(off, 'Monthly', 30000, 43200));
    await remind(new Date(Math.min(a.endsAt.getTime(), b.endsAt.getTime()) - 2 * HOUR));
    expect(textsTo('256772000109')).toHaveLength(1);
    expect(textsTo('256772000110')).toHaveLength(0);
  });

  it('retries a failing text a few times, then stops and leaves a note', async () => {
    const o = await operator('rm-fail');
    const s = await subscribe(o, '0772000111', await plan(o, 'Monthly', 30000, 43200));
    let tries = 0;
    const broken = {
      async send(phone: string) {
        if (phone === '256772000111') tries++;
        throw new Error('provider down');
      },
    };
    const now = new Date(s.endsAt.getTime() - 2 * HOUR);
    for (let i = 0; i < MAX_REMINDER_ATTEMPTS + 4; i++) await sendExpiryReminders(ctx.db, broken, { publicBaseUrl: BASE_URL, now });
    expect(tries).toBe(MAX_REMINDER_ATTEMPTS);
    expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('reminder.gave_up');
  });

  it('delivers after a temporary failure', async () => {
    const o = await operator('rm-blip');
    const s = await subscribe(o, '0772000112', await plan(o, 'Monthly', 30000, 43200));
    let fails = 1;
    let delivered = 0;
    const flaky = {
      async send(phone: string) {
        if (phone !== '256772000112') throw new Error('not this test');
        if (fails-- > 0) throw new Error('blip');
        delivered++;
      },
    };
    const now = new Date(s.endsAt.getTime() - 2 * HOUR);
    for (let i = 0; i < 3; i++) await sendExpiryReminders(ctx.db, flaky, { publicBaseUrl: BASE_URL, now });
    expect(delivered).toBe(1);
  });

  it('stops an operator from sending more than the daily limit', async () => {
    const o = await operator('rm-cap');
    const monthly = await plan(o, 'Monthly', 30000, 43200);
    const s = await subscribe(o, '0772000113', monthly);
    const now = new Date(s.endsAt.getTime() - 2 * HOUR);
    // Pretend the daily limit's worth of reminders already went out in the last few hours.
    await ctx.db.query(
      `insert into customers (tenant_id, phone, hotspot_password)
       select $1, '2567000' || lpad(g::text, 5, '0'), '000000' from generate_series(1, $2::int) g`,
      [o.tenantId, MAX_REMINDERS_PER_OPERATOR_PER_DAY],
    );
    await ctx.db.query(
      `insert into subscriptions (tenant_id, customer_id, plan_id, starts_at, expires_at, status, source, reminder_sent_at)
       select $1, c.id, $2, $3::timestamptz - interval '40 days', $3::timestamptz - interval '10 days', 'expired', 'admin', $3::timestamptz - interval '3 hours'
         from customers c where c.tenant_id = $1 and c.phone like '2567000%'`,
      [o.tenantId, monthly, now.toISOString()],
    );
    const r = await remind(now);
    expect(r.capped).toBeGreaterThanOrEqual(1);
    expect(textsTo('256772000113')).toHaveLength(0);
  });

  it('builds a short, plain message', () => {
    const msg = reminderMessage({ operator: 'Bakuli WiFi', plan: 'Monthly', expiresAt: new Date('2026-12-20T11:05:00Z'), link: null });
    expect(msg).toBe('Bakuli WiFi: your Monthly WiFi plan ends 20 Dec, 14:05.');
  });
});

describe('reminder settings and preferences', () => {
  it('lets only the owner change reminder settings, and checks the values', async () => {
    const o = await operator('rm-settings', { reminders: false });
    expect((await o.api.get('/v1/settings/reminders')).json()).toMatchObject({ enabled: false, hours: 24, minPlanDays: 3, dailyLimit: 500 });
    expect((await o.api.fetch('PUT', '/v1/settings/reminders', { enabled: true, hours: 48 })).statusCode).toBe(200);
    expect((await o.api.get('/v1/settings/reminders')).json()).toMatchObject({ enabled: true, hours: 48 });
    expect((await o.api.fetch('PUT', '/v1/settings/reminders', { enabled: true, hours: 5 })).statusCode).toBe(400);

    await o.api.post('/v1/staff', { email: 'm@rm-settings.test', name: 'M', role: 'manager', password: 'a-long-password-1' });
    const manager = client(ctx.app, { token: await login(ctx.app, 'rm-settings', 'm@rm-settings.test', 'a-long-password-1') });
    expect((await manager.get('/v1/settings/reminders')).statusCode).toBe(403);
    expect((await manager.fetch('PUT', '/v1/settings/reminders', { enabled: false, hours: 24 })).statusCode).toBe(403);
  });

  it('lets a signed-in customer switch reminders off and on from the portal', async () => {
    const o = await operator('rm-portal', { reminders: false });
    await ctx.app.inject({ method: 'POST', url: '/portal/rm-portal/otp/request', payload: { phone: '0772000120' } });
    const code = ctx.sms.lastCode('256772000120');
    const ver = await ctx.app.inject({ method: 'POST', url: '/portal/rm-portal/otp/verify', payload: { phone: '0772000120', code } });
    const headers = { authorization: `Bearer ${ver.json().token}` };
    const me = async () => (await ctx.app.inject({ method: 'GET', url: '/portal/rm-portal/me', headers })).json();
    expect((await me()).reminders).toBe(true);
    const off = await ctx.app.inject({ method: 'POST', url: '/portal/rm-portal/preferences', headers, payload: { reminders: false } });
    expect(off.statusCode).toBe(200);
    expect((await me()).reminders).toBe(false);
    // Not signed in: no access.
    expect((await ctx.app.inject({ method: 'POST', url: '/portal/rm-portal/preferences', payload: { reminders: true } })).statusCode).toBe(401);
    void o;
  });
});
