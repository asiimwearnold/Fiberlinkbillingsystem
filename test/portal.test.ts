import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { reconcilePendingPayments } from '../src/domain/reconcile.js';
import { advanceSubscriptions } from '../src/domain/subscriptions.js';
import { parseSecretsKey, decryptJson, encryptJson } from '../src/domain/secrets.js';
import { OWNER_PASSWORD, TEST_CONFIG, client, createTestApp, login, makeTenant } from './helpers.js';

let app: FastifyInstance;
let db: Db;
let sms: Awaited<ReturnType<typeof createTestApp>>['sms'];
let momo: Awaited<ReturnType<typeof createTestApp>>['momo'];

beforeAll(async () => {
  ({ app, db, sms, momo } = await createTestApp());
});
afterAll(async () => {
  await app.close();
  await db.close();
});

const MOMO_SETTINGS = {
  subscriptionKey: 'sub-key-123456',
  apiUser: 'api-user-1234',
  apiKey: 'api-key-secret-9876',
  currency: 'UGX',
  targetEnv: 'mtnuganda',
};

async function operator(slug: string, withMomo = true) {
  const t = await makeTenant(app, slug);
  const api = client(app, { token: await login(app, slug, t.email) });
  if (withMomo) {
    const res = await api.fetch('PUT', '/v1/settings/payments/mtn_momo', MOMO_SETTINGS);
    expect(res.statusCode).toBe(200);
  }
  return { ...t, slug, api };
}

/** Phone verification the way a customer does it. */
async function customerLogin(slug: string, phone: string) {
  const req = await app.inject({ method: 'POST', url: `/portal/${slug}/otp/request`, payload: { phone } });
  expect(req.statusCode).toBe(200);
  const normalized = '256' + phone.replace(/^0/, '');
  const code = sms.lastCode(normalized);
  const ver = await app.inject({ method: 'POST', url: `/portal/${slug}/otp/verify`, payload: { phone, code } });
  expect(ver.statusCode).toBe(200);
  const token = ver.json().token as string;
  const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  const post = (url: string, payload: unknown = {}) =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });
  return { token, get, post, isNew: ver.json().isNew as boolean };
}

async function plan(api: ReturnType<typeof client>, body: Record<string, unknown>) {
  const res = await api.post('/v1/plans', body);
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

const radcheck = async (username: string) =>
  Object.fromEntries(
    (await db.query<{ attribute: string; value: string }>('select attribute, value from radcheck where username = $1', [username])).rows.map(
      (r) => [r.attribute, r.value],
    ),
  );

describe('secrets', () => {
  it('encrypts and decrypts, and detects tampering', () => {
    const key = parseSecretsKey(TEST_CONFIG.secretsKey);
    const enc = encryptJson(key, { apiKey: 'abc' });
    expect(enc).not.toContain('abc');
    expect(decryptJson<{ apiKey: string }>(key, enc)).toEqual({ apiKey: 'abc' });
    const tampered = enc.slice(0, -4) + 'AAAA';
    expect(() => decryptJson(key, tampered)).toThrow();
  });
});

describe('phone verification', () => {
  it('registers a customer with a one-time code and shows their hotspot login', async () => {
    const o = await operator('otp-ok', false);
    const c = await customerLogin(o.slug, '0772300001');
    expect(c.isNew).toBe(true);
    const me = (await c.get(`/portal/${o.slug}/me`)).json();
    expect(me.phone).toBe('256772300001');
    expect(me.hotspot.username).toBe('256772300001');
    expect(me.hotspot.password).toMatch(/^\d{6}$/);
    expect(me.hotspot.networkUser).toBe('256772300001@otp-ok.wifi');

    // The same code cannot be used twice.
    const code = sms.lastCode('256772300001');
    const again = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/verify`, payload: { phone: '0772300001', code } });
    expect(again.statusCode).toBe(400);
  });

  it('rejects wrong codes and locks the code after five tries', async () => {
    const o = await operator('otp-bad', false);
    await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/request`, payload: { phone: '0772300002' } });
    const right = sms.lastCode('256772300002');
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/verify`, payload: { phone: '0772300002', code: wrong } });
      expect(r.statusCode).toBe(400);
    }
    // Now even the right code is refused: the code is used up.
    const locked = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/verify`, payload: { phone: '0772300002', code: right } });
    expect(locked.statusCode).toBe(400);
  });

  it('limits how many codes one number can request', async () => {
    const o = await operator('otp-rate', false);
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/request`, payload: { phone: '0772300003' } });
      expect(r.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/request`, payload: { phone: '0772300003' } });
    expect(blocked.statusCode).toBe(429);
  });

  it('stops sending codes for an operator after a daily cap, to protect the SMS bill', async () => {
    const o = await operator('otp-cap', false);
    await db.query(
      `insert into otp_codes (tenant_id, phone, code_hash, expires_at)
       select $1, '2567000' || lpad(g::text, 5, '0'), 'x', now() + interval '10 minutes' from generate_series(1, 1000) g`,
      [o.tenantId],
    );
    const res = await app.inject({ method: 'POST', url: `/portal/${o.slug}/otp/request`, payload: { phone: '0772399999' } });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('sms_limit_reached');
  });

  it('keeps portal sessions and staff sessions apart', async () => {
    const a = await operator('sess-a', false);
    const b = await operator('sess-b', false);
    const cust = await customerLogin(a.slug, '0772300004');
    // A customer token is no use as a staff token...
    const asStaff = await app.inject({ method: 'GET', url: '/v1/plans', headers: { authorization: `Bearer ${cust.token}` } });
    expect(asStaff.statusCode).toBe(401);
    // ...and cannot be replayed on another operator's portal.
    expect((await cust.get(`/portal/${b.slug}/me`)).statusCode).toBe(401);
    // A staff token is no use as a customer token.
    const staffToken = await login(app, a.slug, a.email);
    const asCustomer = await app.inject({ method: 'GET', url: `/portal/${a.slug}/me`, headers: { authorization: `Bearer ${staffToken}` } });
    expect(asCustomer.statusCode).toBe(401);
  });
});

describe('free plans through the portal', () => {
  it('activates a free trial once and gives network access', async () => {
    const o = await operator('free-trial', false);
    const planId = await plan(o.api, { name: 'Free Starter', price: 0, durationMinutes: 30, rateLimit: '1M/1M', maxFreePerCustomer: 1 });
    const c = await customerLogin(o.slug, '0772300005');
    const first = await c.post(`/portal/${o.slug}/purchase`, { planId });
    expect(first.statusCode).toBe(201);
    expect(first.json().status).toBe('active');
    expect((await radcheck('256772300005@free-trial.wifi'))['Cleartext-Password']).toBeDefined();
    const second = await c.post(`/portal/${o.slug}/purchase`, { planId });
    expect(second.statusCode).toBe(409);
  });

  it('lists only active plans, without internal fields', async () => {
    const o = await operator('plan-list', false);
    await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const hidden = await plan(o.api, { name: 'Old', price: 500, durationMinutes: 60 });
    await o.api.patch(`/v1/plans/${hidden}`, { active: false });
    const res = await app.inject({ method: 'GET', url: `/portal/${o.slug}/plans` });
    expect(res.statusCode).toBe(200);
    expect(res.json().plans.map((p: any) => p.name)).toEqual(['Daily']);
  });
});

describe('MTN MoMo payments through the portal', () => {
  it('requests payment, stays pending until approved, then activates exactly once', async () => {
    const o = await operator('pay-ok');
    const planId = await plan(o.api, { name: 'Weekly', price: 5000, durationMinutes: 10080, rateLimit: '3M/3M' });
    const c = await customerLogin(o.slug, '0772300010');

    const buy = await c.post(`/portal/${o.slug}/purchase`, { planId });
    expect(buy.statusCode).toBe(202);
    const paymentId = buy.json().paymentId as string;

    // MTN was asked for the right amount, phone, order id and a unique reference.
    const call = momo.calls.find((x) => x.method === 'POST' && x.url.endsWith('/requesttopay'))!;
    expect(call.body).toMatchObject({ amount: '5000', currency: 'UGX', externalId: paymentId, payer: { partyIdType: 'MSISDN', partyId: '256772300010' } });
    expect(call.headers['x-reference-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(call.headers['x-target-environment']).toBe('mtnuganda');
    expect(call.headers['authorization']).toBe('Bearer test-token');

    // Customer has not approved yet.
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('pending');
    expect(Object.keys(await radcheck('256772300010@pay-ok.wifi'))).toHaveLength(0);

    // Approved.
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('succeeded');
    expect((await radcheck('256772300010@pay-ok.wifi'))['Expiration']).toBeDefined();

    // Checking again does not grant a second plan.
    await c.get(`/portal/${o.slug}/payments/${paymentId}`);
    const subs = await db.query('select 1 from subscriptions s join customers c on c.id = s.customer_id where c.phone = $1', ['256772300010']);
    expect(subs.rowCount).toBe(1);
    const report = (await o.api.get('/v1/reports/summary')).json();
    expect(report.revenue30d).toBe(5000);
  });

  it('issues a one-time voucher after payment and enables hotspot access after redemption', async () => {
    const o = await operator('guest-checkout');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const methods = await app.inject({ method: 'GET', url: `/portal/${o.slug}/payment-methods` });
    expect(methods.json().providers).toEqual([{ id: 'mtn_momo', name: 'MTN Mobile Money' }]);
    const sentBeforePayment = sms.sent.length;

    const buy = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-purchase`,
      payload: { planId, phone: '0772300099', provider: 'mtn_momo' },
    });
    expect(buy.statusCode).toBe(202);
    const paymentId = buy.json().paymentId as string;
    expect(sms.sent).toHaveLength(sentBeforePayment);

    const pending = await app.inject({ method: 'GET', url: `/portal/${o.slug}/guest-payments/${paymentId}` });
    expect(pending.json()).toMatchObject({ status: 'pending', accessSmsSent: false });
    expect((await radcheck('256772300099@guest-checkout.wifi'))).toEqual({});

    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    const callback = await app.inject({
      method: 'PUT',
      url: `/v1/callbacks/mtn-momo/${o.slug}`,
      payload: { externalId: paymentId },
    });
    expect(callback.statusCode).toBe(200);
    const succeeded = await app.inject({ method: 'GET', url: `/portal/${o.slug}/guest-payments/${paymentId}` });
    expect(succeeded.json()).toEqual({ id: paymentId, status: 'succeeded', accessSmsSent: true });
    expect(sms.sent).toHaveLength(sentBeforePayment + 1);
    expect(sms.sent[sms.sent.length - 1]!.phone).toBe('256772300099');
    const message = sms.sent[sms.sent.length - 1]!.message;
    const code = /Voucher: ([A-HJ-NP-Z2-9]{12})/.exec(message)?.[1];
    expect(code).toBeDefined();
    expect(message).toContain('Enter this code on the billing page');
    expect(succeeded.json()).not.toHaveProperty('code');
    expect((await radcheck('256772300099@guest-checkout.wifi'))).toEqual({});
    const issued = await db.query<{ status: string }>('select status from vouchers where payment_id = $1', [paymentId]);
    expect(issued.rows[0]?.status).toBe('unused');

    const redeemed = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-redeem`,
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);
    expect(redeemed.json().subscription.status).toBe('active');
    const access = await radcheck(`${code}@guest-checkout.wifi`);
    expect(access['Cleartext-Password']).toBe(code);
    expect(access['Expiration']).toBeDefined();
    const repeat = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-redeem`,
      payload: { code },
    });
    expect(repeat.statusCode).toBe(409);

    await app.inject({ method: 'GET', url: `/portal/${o.slug}/guest-payments/${paymentId}` });
    expect(sms.sent).toHaveLength(sentBeforePayment + 1);
    expect((await db.query('select 1 from vouchers where payment_id = $1', [paymentId])).rowCount).toBe(1);
    await db.query(
      `update subscriptions
          set starts_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
        where voucher_id = (select id from vouchers where payment_id = $1)`,
      [paymentId],
    );
    await advanceSubscriptions(db);
    expect(await radcheck(`${code}@guest-checkout.wifi`)).toEqual({});
  });

  it('sends a guest voucher from background reconciliation when the guest leaves', async () => {
    const o = await operator('guest-background');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const buy = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-purchase`,
      payload: { planId, phone: '0772300100', provider: 'mtn_momo' },
    });
    const paymentId = buy.json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    await db.query(`update payments set created_at = now() - interval '2 minutes' where id = $1`, [paymentId]);

    const result = await reconcilePendingPayments(db, {
      secretsKey: parseSecretsKey(TEST_CONFIG.secretsKey),
      fetchImpl: momo.fetchImpl,
      sms,
    });
    expect(result.settled).toBeGreaterThanOrEqual(1);
    expect(result.guestSmsSent).toBeGreaterThanOrEqual(1);
    expect(sms.sent[sms.sent.length - 1]!.phone).toBe('256772300100');
    const code = /Voucher: ([A-HJ-NP-Z2-9]{12})/.exec(sms.sent[sms.sent.length - 1]!.message)?.[1];
    expect(code).toBeDefined();
    expect((await radcheck(`${code}@guest-background.wifi`))).toEqual({});
    const redeemed = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-redeem`,
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);
    expect((await radcheck(`${code}@guest-background.wifi`))['Expiration']).toBeDefined();
  });

  it('retries guest voucher SMS delivery without issuing duplicate vouchers', async () => {
    const o = await operator('guest-sms-retry');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const buy = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-purchase`,
      payload: { planId, phone: '0772300101', provider: 'mtn_momo' },
    });
    const paymentId = buy.json().paymentId as string;
    const sentBeforePayment = sms.sent.length;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    const send = sms.send;
    sms.send = async () => {
      throw new Error('temporary SMS outage');
    };
    try {
      const firstCheck = await app.inject({ method: 'GET', url: `/portal/${o.slug}/guest-payments/${paymentId}` });
      expect(firstCheck.json()).toEqual({ id: paymentId, status: 'succeeded', accessSmsSent: false });
    } finally {
      sms.send = send;
    }

    const retry = await app.inject({ method: 'GET', url: `/portal/${o.slug}/guest-payments/${paymentId}` });
    expect(retry.json().accessSmsSent).toBe(true);
    expect(sms.sent).toHaveLength(sentBeforePayment + 1);
    const subs = await db.query(
      'select 1 from subscriptions where payment_id = $1',
      [paymentId],
    );
    expect(subs.rowCount).toBe(0);
    const vouchers = await db.query(
      'select 1 from vouchers where payment_id = $1',
      [paymentId],
    );
    expect(vouchers.rowCount).toBe(1);
  });

  it('sends a 30-day subscriber plan prompt to the payer number and activates the identified account', async () => {
    const o = await operator('account-purchase');
    const planId = await plan(o.api, { name: 'Monthly', price: 25000, durationMinutes: 30 * 24 * 60 });
    const customer = await o.api.post('/v1/customers', {
      phone: '0772300200',
      accountId: 'Fiber45723',
    });
    expect(customer.statusCode).toBe(201);
    expect(customer.json().accountId).toBe('fiber45723');

    const wrongCustomer = await customerLogin(o.slug, '0772300202');
    const mismatched = await wrongCustomer.post(`/portal/${o.slug}/account-purchase`, {
      planId,
      accountId: 'fiber45723',
      phone: '0772300201',
      provider: 'mtn_momo',
    });
    expect(mismatched.statusCode).toBe(403);

    const guestMonthly = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/guest-purchase`,
      payload: { planId, phone: '0772300201', provider: 'mtn_momo' },
    });
    expect(guestMonthly.statusCode).toBe(400);

    const purchase = await app.inject({
      method: 'POST',
      url: `/portal/${o.slug}/account-purchase`,
      payload: { planId, accountId: 'FIBER45723', phone: '0772300201', provider: 'mtn_momo' },
    });
    expect(purchase.statusCode).toBe(202);
    const paymentId = purchase.json().paymentId as string;
    const request = momo.calls.filter((call) => call.url.endsWith('/collection/v1_0/requesttopay')).at(-1);
    expect(request?.body.payer.partyId).toBe('256772300201');

    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    const status = await app.inject({ method: 'GET', url: `/portal/${o.slug}/account-payments/${paymentId}` });
    expect(status.json()).toEqual({ id: paymentId, status: 'succeeded' });
    const subscription = await db.query(
      'select 1 from subscriptions where payment_id = $1 and customer_id = $2',
      [paymentId, customer.json().id],
    );
    expect(subscription.rowCount).toBe(1);
    expect((await radcheck('256772300200@account-purchase.wifi'))['Expiration']).toBeDefined();
    expect((await db.query('select 1 from vouchers where payment_id = $1', [paymentId])).rowCount).toBe(0);
  });

  it('marks a declined payment as failed and grants nothing', async () => {
    const o = await operator('pay-declined');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300011');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'FAILED' });
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('failed');
    expect(Object.keys(await radcheck('256772300011@pay-declined.wifi'))).toHaveLength(0);
  });

  it('holds a payment for review when MTN reports a different amount, and grants nothing', async () => {
    const o = await operator('pay-mismatch');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300012');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL', amount: '100' });
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('review');
    expect(Object.keys(await radcheck('256772300012@pay-mismatch.wifi'))).toHaveLength(0);
    const flagged = (await o.api.get('/v1/payments?status=review')).json().payments;
    expect(flagged).toHaveLength(1);
    expect(flagged[0].id).toBe(paymentId);
    const audit = (await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action);
    expect(audit).toContain('payment.needs_review');
  });

  it('holds an overpayment for review and grants nothing', async () => {
    const o = await operator('pay-overpayment');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300015');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL', amount: '1500' });
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('review');
    expect(Object.keys(await radcheck('256772300015@pay-overpayment.wifi'))).toHaveLength(0);
  });

  it('refuses a payment whose order id does not match', async () => {
    const o = await operator('pay-wrongorder');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300013');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL', externalId: '00000000-0000-4000-8000-000000000000' });
    expect((await c.get(`/portal/${o.slug}/payments/${paymentId}`)).json().status).toBe('review');
  });

  it('settles from the provider callback without trusting the callback body', async () => {
    const o = await operator('pay-callback');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300014');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;

    // A forged "success" while MTN still says pending changes nothing.
    const forged = await app.inject({
      method: 'PUT',
      url: `/v1/callbacks/mtn-momo/${o.slug}`,
      payload: { externalId: paymentId, status: 'SUCCESSFUL' },
    });
    expect(forged.statusCode).toBe(200);
    expect(Object.keys(await radcheck('256772300014@pay-callback.wifi'))).toHaveLength(0);

    // Once MTN itself reports success, the callback settles it.
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    await app.inject({ method: 'PUT', url: `/v1/callbacks/mtn-momo/${o.slug}`, payload: { externalId: paymentId } });
    expect((await radcheck('256772300014@pay-callback.wifi'))['Expiration']).toBeDefined();

    // Another operator's callback URL cannot touch it.
    const other = await operator('pay-callback-2');
    const wrong = await app.inject({ method: 'PUT', url: `/v1/callbacks/mtn-momo/${other.slug}`, payload: { externalId: paymentId } });
    expect(wrong.statusCode).toBe(404);
  });

  it('settles approved payments in the background even if the customer left', async () => {
    const o = await operator('pay-bg');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300015');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    momo.update(momo.lastReference(), { status: 'SUCCESSFUL' });
    await db.query(`update payments set created_at = now() - interval '2 minutes' where id = $1`, [paymentId]);

    const deps = { secretsKey: parseSecretsKey(TEST_CONFIG.secretsKey), fetchImpl: momo.fetchImpl, sms };
    const r = await reconcilePendingPayments(db, deps);
    expect(r.settled).toBeGreaterThanOrEqual(1);
    expect((await radcheck('256772300015@pay-bg.wifi'))['Expiration']).toBeDefined();
  });

  it('gives up on payments left pending for a day', async () => {
    const o = await operator('pay-old');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300016');
    const paymentId = (await c.post(`/portal/${o.slug}/purchase`, { planId })).json().paymentId as string;
    await db.query(`update payments set created_at = now() - interval '25 hours' where id = $1`, [paymentId]);
    const r = await reconcilePendingPayments(db, { secretsKey: parseSecretsKey(TEST_CONFIG.secretsKey), fetchImpl: momo.fetchImpl, sms });
    expect(r.expired).toBeGreaterThanOrEqual(1);
    expect((await db.query<{ status: string }>('select status from payments where id = $1', [paymentId])).rows[0]!.status).toBe('failed');
  });

  it('fails cleanly when MTN refuses the request', async () => {
    const o = await operator('pay-down');
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300017');
    momo.setRejectRequests(true);
    const res = await c.post(`/portal/${o.slug}/purchase`, { planId });
    momo.setRejectRequests(false);
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('payment_request_failed');
    const rows = await db.query<{ status: string }>(`select status from payments where plan_id = $1`, [planId]);
    expect(rows.rows.map((r) => r.status)).toEqual(['failed']);
  });

  it('says payments are unavailable when the operator has not configured MoMo', async () => {
    const o = await operator('pay-none', false);
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await customerLogin(o.slug, '0772300018');
    const res = await c.post(`/portal/${o.slug}/purchase`, { planId });
    expect(res.statusCode).toBe(503);
  });

  it('lets a customer redeem a voucher from the portal', async () => {
    const o = await operator('portal-voucher', false);
    const planId = await plan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const code = (await o.api.post('/v1/voucher-batches', { planId, quantity: 1 })).json().codes[0] as string;
    const c = await customerLogin(o.slug, '0772300019');
    const res = await c.post(`/portal/${o.slug}/redeem`, { code });
    expect(res.statusCode).toBe(200);
    expect(res.json().subscription.status).toBe('active');
    expect((await c.post(`/portal/${o.slug}/redeem`, { code })).statusCode).toBe(409);
  });
});

describe('payment settings', () => {
  it('is owner-only, masks secrets, and stores them encrypted', async () => {
    const o = await operator('settings', false);
    await o.api.post('/v1/staff', { email: 'm@settings.test', name: 'M', role: 'manager', password: 'a-long-password-1' });
    const manager = client(app, { token: await login(app, 'settings', 'm@settings.test', 'a-long-password-1') });
    expect((await manager.get('/v1/settings/payments')).statusCode).toBe(403);
    expect((await manager.fetch('PUT', '/v1/settings/payments/mtn_momo', MOMO_SETTINGS)).statusCode).toBe(403);

    expect((await o.api.get('/v1/settings/payments')).json().mtn_momo.configured).toBe(false);
    expect((await o.api.fetch('PUT', '/v1/settings/payments/mtn_momo', MOMO_SETTINGS)).statusCode).toBe(200);

    const shown = (await o.api.get('/v1/settings/payments')).json();
    expect(JSON.stringify(shown)).not.toContain(MOMO_SETTINGS.apiKey);
    expect(JSON.stringify(shown)).not.toContain(MOMO_SETTINGS.subscriptionKey);
    expect(shown.mtn_momo.configured).toBe(true);

    const stored = await db.query<{ config_enc: string }>('select config_enc from payment_provider_configs where tenant_id = $1', [o.tenantId]);
    expect(stored.rows[0]!.config_enc).not.toContain(MOMO_SETTINGS.apiKey);

    // API keys can never be given settings access.
    const bad = await o.api.post('/v1/api-keys', { name: 'x', scopes: ['settings:manage'] });
    expect(bad.statusCode).toBe(400);
  });

  it('builds the callback URL for the operator when asked', async () => {
    const o = await operator('settings-cb', false);
    const res = await o.api.fetch('PUT', '/v1/settings/payments/mtn_momo', { ...MOMO_SETTINGS, sendCallback: true });
    expect(res.json().callbackUrl).toBe('https://billing.example.test/v1/callbacks/mtn-momo/settings-cb');
  });

  it('refuses plain http provider addresses', async () => {
    const o = await operator('settings-http', false);
    const res = await o.api.fetch('PUT', '/v1/settings/payments/mtn_momo', { ...MOMO_SETTINGS, baseUrl: 'http://insecure.example' });
    expect(res.statusCode).toBe(400);
  });
});

void OWNER_PASSWORD;
