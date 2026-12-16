import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { retryGuestAccessSms, MAX_GUEST_SMS_ATTEMPTS } from '../src/domain/guest-delivery.js';
import { createPendingPayment, settlePayment } from '../src/domain/payments.js';
import { redeemPaymentVoucher } from '../src/domain/vouchers.js';
import { client, createTestApp, login, makeTenant } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  ctx = await createTestApp({ publicPaymentPromptsPerHour: 3 });
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

async function operator(slug: string) {
  const t = await makeTenant(ctx.app, slug);
  const api = client(ctx.app, { token: await login(ctx.app, slug, t.email) });
  const planId = (await api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json().id as string;
  return { ...t, slug, api, planId };
}

async function paidGuest(o: Awaited<ReturnType<typeof operator>>, phone: string, ref: string) {
  const cust = (await o.api.post('/v1/customers', { phone })).json();
  const payId = await createPendingPayment(ctx.db, o.tenantId, cust.id, o.planId, 'mtn_momo', ref, true, false);
  await settlePayment(ctx.db, payId, { providerRef: ref });
  return { payId, custId: cust.id as string };
}

describe('traffic report', () => {
  it('counts sessions that logged in with a voucher code from a guest payment', async () => {
    const o = await operator('fx-traffic');
    const { payId } = await paidGuest(o, '0772800001', 'fx-t-1');
    const code = (await ctx.db.query<{ code: string }>('select code from vouchers where payment_id = $1', [payId])).rows[0]!.code;
    await redeemPaymentVoucher(ctx.db, { id: o.tenantId, slug: o.slug }, code);
    await ctx.db.exec(`create table if not exists radacct (username text, nasipaddress text, framedipaddress text,
      acctstarttime timestamptz, acctupdatetime timestamptz, acctstoptime timestamptz, acctsessiontime bigint,
      acctinputoctets bigint, acctoutputoctets bigint)`);
    await ctx.db.query(
      `insert into radacct values ($1, '10.77.0.2', '10.10.0.9', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 1000, 2000)`,
      [`${code}@fx-traffic.wifi`],
    );
    const report = (await o.api.get('/v1/reports/traffic')).json();
    expect(report.openSessions).toBe(1);
    expect(report.detectedRouters).toBe(1);
  });

  it('does not count another operator\'s sessions', async () => {
    const mine = await operator('fx-mine');
    const theirs = await operator('fx-theirs');
    const { payId } = await paidGuest(theirs, '0772800002', 'fx-t-2');
    const code = (await ctx.db.query<{ code: string }>('select code from vouchers where payment_id = $1', [payId])).rows[0]!.code;
    await ctx.db.query(
      `insert into radacct values ($1, '10.77.0.9', '10.10.0.9', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 1000, 2000)`,
      [`${code}@fx-theirs.wifi`],
    );
    expect((await mine.api.get('/v1/reports/traffic')).json().openSessions).toBe(0);
  });
});

describe('guest voucher SMS', () => {
  it('stops retrying a number after the limit and leaves a note for the operator', async () => {
    const o = await operator('fx-sms');
    const { payId } = await paidGuest(o, '0772800003', 'fx-s-1');
    let sends = 0;
    const broken = {
      async send(phone: string) {
        if (phone === '256772800003') sends++; // other tests' pending payments share this database
        throw new Error('SMS provider down');
      },
    };
    for (let i = 0; i < MAX_GUEST_SMS_ATTEMPTS + 5; i++) await retryGuestAccessSms(ctx.db, broken);
    expect(sends).toBe(MAX_GUEST_SMS_ATTEMPTS);
    const actions = (await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action);
    expect(actions).toContain('payment.guest_sms_gave_up');
    const row = (await ctx.db.query<{ n: number }>('select guest_access_sms_attempts as n from payments where id = $1', [payId])).rows[0]!;
    expect(row.n).toBe(MAX_GUEST_SMS_ATTEMPTS);
  });

  it('still delivers when the SMS provider recovers before the limit', async () => {
    const o = await operator('fx-sms-ok');
    await paidGuest(o, '0772800004', 'fx-s-2');
    let fails = 2;
    const flaky = {
      sent: 0,
      async send(phone: string) {
        if (phone !== '256772800004') throw new Error('not this test'); // keep other tests' payments out of the count
        if (fails-- > 0) throw new Error('blip');
        this.sent++;
      },
    };
    for (let i = 0; i < 4; i++) await retryGuestAccessSms(ctx.db, flaky);
    expect(flaky.sent).toBe(1);
  });
});

describe('payment prompts from visitors who are not signed in', () => {
  it('limits how many one operator can send per hour, without affecting other operators', async () => {
    const o = await operator('fx-spam');
    const other = await operator('fx-calm');
    for (const x of [o, other]) {
      const set = await x.api.fetch('PUT', '/v1/settings/payments/mtn_momo', {
        subscriptionKey: 'sub-key-123456',
        apiUser: 'api-user-1234',
        apiKey: 'api-key-secret-9876',
      });
      expect(set.statusCode).toBe(200);
    }
    const buy = (x: typeof o, phone: string) =>
      ctx.app.inject({
        method: 'POST',
        url: `/portal/${x.slug}/guest-purchase`,
        payload: { planId: x.planId, phone, provider: 'mtn_momo' },
      });
    for (const phone of ['0772810001', '0772810002', '0772810003']) expect((await buy(o, phone)).statusCode).toBe(202);
    const blocked = await buy(o, '0772810004');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('too_many_requests');
    expect((await buy(other, '0772810005')).statusCode).toBe(202);
  });
});
