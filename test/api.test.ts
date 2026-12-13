import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createPendingPayment, settlePayment } from '../src/domain/payments.js';
import { advanceSubscriptions } from '../src/domain/subscriptions.js';
import { OWNER_PASSWORD, client, createTestApp, login, makeTenant } from './helpers.js';

let app: FastifyInstance;
let db: Db;

beforeAll(async () => {
  ({ app, db } = await createTestApp());
});
afterAll(async () => {
  await app.close();
  await db.close();
});

async function owner(slug: string) {
  const t = await makeTenant(app, slug);
  const token = await login(app, slug, t.email);
  return { ...t, slug, api: client(app, { token }) };
}

async function newPlan(api: ReturnType<typeof client>, body: Record<string, unknown>) {
  const res = await api.post('/v1/plans', body);
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function newCustomer(api: ReturnType<typeof client>, phone = '0772123456') {
  const res = await api.post('/v1/customers', { phone });
  expect([200, 201]).toContain(res.statusCode);
  return res.json() as { id: string; phone: string; hotspotPassword: string };
}

const radcheck = async (username: string, d: Db = db) =>
  Object.fromEntries(
    (await d.query<{ attribute: string; value: string }>('select attribute, value from radcheck where username = $1', [username])).rows.map(
      (r) => [r.attribute, r.value],
    ),
  );
const radreply = async (username: string, d: Db = db) =>
  Object.fromEntries(
    (await d.query<{ attribute: string; value: string }>('select attribute, value from radreply where username = $1', [username])).rows.map(
      (r) => [r.attribute, r.value],
    ),
  );

describe('authentication', () => {
  it('lets an owner log in and rejects a wrong password', async () => {
    const t = await makeTenant(app, 'auth-test');
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { tenant: 'auth-test', email: t.email, password: 'wrong-password' },
    });
    expect(bad.statusCode).toBe(401);
    const token = await login(app, 'auth-test', t.email);
    expect((await client(app, { token }).get('/v1/plans')).statusCode).toBe(200);
  });

  it('rejects requests with no credentials', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/plans' })).statusCode).toBe(401);
  });

  it('refuses tenant creation without the platform token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/platform/tenants',
      payload: { slug: 'nope', name: 'x', ownerEmail: 'a@b.co', ownerName: 'a', ownerPassword: OWNER_PASSWORD },
    });
    expect(res.statusCode).toBe(401);
  });

  it('stops a deactivated team member immediately', async () => {
    const o = await owner('deact');
    const created = await o.api.post('/v1/staff', {
      email: 'help@deact.test',
      name: 'Helper',
      role: 'support',
      password: 'a-long-password-1',
    });
    expect(created.statusCode).toBe(201);
    const helperToken = await login(app, 'deact', 'help@deact.test', 'a-long-password-1');
    const helper = client(app, { token: helperToken });
    expect((await helper.get('/v1/plans')).statusCode).toBe(200);
    expect((await o.api.post(`/v1/staff/${created.json().id}/deactivate`)).statusCode).toBe(200);
    expect((await helper.get('/v1/plans')).statusCode).toBe(401);
  });
});

describe('roles', () => {
  it('gives each role only its own permissions', async () => {
    const o = await owner('roles');
    const planId = await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    await newCustomer(o.api);
    const make = async (role: string) => {
      const email = `${role}@roles.test`;
      expect(
        (await o.api.post('/v1/staff', { email, name: role, role, password: 'a-long-password-1' })).statusCode,
      ).toBe(201);
      return client(app, { token: await login(app, 'roles', email, 'a-long-password-1') });
    };
    const viewer = await make('viewer');
    const manager = await make('manager');
    const agent = await make('agent');

    // The investor view: totals only, no customers.
    expect((await viewer.get('/v1/reports/summary')).statusCode).toBe(200);
    expect((await viewer.get('/v1/customers')).statusCode).toBe(403);
    expect((await viewer.get('/v1/plans')).statusCode).toBe(403);

    // Managers run the business but cannot manage team or keys.
    expect((await manager.get('/v1/customers')).statusCode).toBe(200);
    expect((await manager.get('/v1/staff')).statusCode).toBe(403);
    expect((await manager.post('/v1/api-keys', { name: 'x', scopes: ['plans:read'] })).statusCode).toBe(403);

    // Agents sell vouchers but cannot touch plans or customers.
    expect((await agent.post('/v1/voucher-batches', { planId, quantity: 2 })).statusCode).toBe(201);
    expect((await agent.post('/v1/plans', { name: 'X', price: 1, durationMinutes: 5 })).statusCode).toBe(403);
    expect((await agent.get('/v1/customers')).statusCode).toBe(403);
  });

  it('shows an agent only their own vouchers', async () => {
    const o = await owner('agent-view');
    const planId = await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const mk = async (email: string) => {
      await o.api.post('/v1/staff', { email, name: email, role: 'agent', password: 'a-long-password-1' });
      return client(app, { token: await login(app, 'agent-view', email, 'a-long-password-1') });
    };
    const a1 = await mk('a1@agent-view.test');
    const a2 = await mk('a2@agent-view.test');
    await a1.post('/v1/voucher-batches', { planId, quantity: 3 });
    await a2.post('/v1/voucher-batches', { planId, quantity: 2 });
    expect((await a1.get('/v1/vouchers')).json().vouchers).toHaveLength(3);
    expect((await a2.get('/v1/vouchers')).json().vouchers).toHaveLength(2);
    expect((await o.api.get('/v1/vouchers')).json().vouchers).toHaveLength(5);
  });
});

describe('plans and access', () => {
  it('writes the right RADIUS rows when a free plan is activated, and limits repeat use', async () => {
    const o = await owner('bakuli');
    const planId = await newPlan(o.api, {
      name: 'Free Starter',
      price: 0,
      durationMinutes: 30,
      rateLimit: '1M/1M',
      dataCapMb: 100,
      maxFreePerCustomer: 1,
    });
    const c = await newCustomer(o.api, '0772123456');
    expect(c.phone).toBe('256772123456');

    const sub = await o.api.post(`/v1/customers/${c.id}/subscriptions`, { planId });
    expect(sub.statusCode).toBe(201);
    expect(sub.json().status).toBe('active');

    const user = '256772123456@bakuli.wifi';
    const check = await radcheck(user);
    expect(check['Cleartext-Password']).toBe(c.hotspotPassword);
    expect(check['Expiration']).toMatch(/^[A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2}$/);
    expect(check['Billing-Data-Cap']).toBe(String(100 * 1024 * 1024));
    expect(check['Simultaneous-Use']).toBe('1');
    expect((await radreply(user))['Mikrotik-Rate-Limit']).toBe('1M/1M');
    expect((await db.query('select 1 from app_radius_windows where username = $1', [user])).rowCount).toBe(1);

    const again = await o.api.post(`/v1/customers/${c.id}/subscriptions`, { planId });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('free_limit_reached');
  });

  it('rejects an invalid phone number and a malformed rate limit', async () => {
    const o = await owner('validation');
    expect((await o.api.post('/v1/customers', { phone: '12345678901234' })).statusCode).toBe(400);
    expect((await o.api.post('/v1/plans', { name: 'Bad', price: 1, durationMinutes: 5, rateLimit: 'fast' })).statusCode).toBe(400);
  });

  it('queues a second plan, then expiry starts it and finally removes access', async () => {
    // Uses its own database: the expiry job is global, so other tests' subscriptions must not interfere.
    const ctx = await createTestApp();
    try {
      const t = await makeTenant(ctx.app, 'queueing');
      const api = client(ctx.app, { token: await login(ctx.app, 'queueing', t.email) });
      const planId = await newPlan(api, { name: 'Hourly', price: 500, durationMinutes: 60, rateLimit: '2M/2M' });
      const c = await newCustomer(api, '0701000001');
      const user = '256701000001@queueing.wifi';

      const first = (await api.post(`/v1/customers/${c.id}/subscriptions`, { planId })).json();
      const second = (await api.post(`/v1/customers/${c.id}/subscriptions`, { planId })).json();
      expect(first.status).toBe('active');
      expect(second.status).toBe('queued');
      expect(second.startsAt).toBe(first.expiresAt);
      const firstExpiry = (await radcheck(user, ctx.db))['Expiration'];

      // Nothing changes before the first period ends.
      const early = await advanceSubscriptions(ctx.db, new Date(new Date(first.expiresAt).getTime() - 60_000));
      expect(early).toEqual({ expired: 0, promoted: 0 });

      // Just after the first ends, the second starts and RADIUS moves to its end time.
      const t1 = new Date(new Date(first.expiresAt).getTime() + 60_000);
      expect(await advanceSubscriptions(ctx.db, t1)).toEqual({ expired: 1, promoted: 1 });
      const secondExpiry = (await radcheck(user, ctx.db))['Expiration'];
      expect(secondExpiry).toBeDefined();
      expect(secondExpiry).not.toBe(firstExpiry);

      // After the second ends, access is removed entirely.
      const t2 = new Date(new Date(second.expiresAt).getTime() + 60_000);
      expect(await advanceSubscriptions(ctx.db, t2)).toEqual({ expired: 1, promoted: 0 });
      expect(await radcheck(user, ctx.db)).toEqual({});
      expect(await radreply(user, ctx.db)).toEqual({});
    } finally {
      await ctx.app.close();
      await ctx.db.close();
    }
  });

  it('removes access when the active subscription is cancelled', async () => {
    const o = await owner('cancelling');
    const planId = await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await newCustomer(o.api, '0701000002');
    const sub = (await o.api.post(`/v1/customers/${c.id}/subscriptions`, { planId })).json();
    const user = '256701000002@cancelling.wifi';
    expect(Object.keys(await radcheck(user)).length).toBeGreaterThan(0);
    expect((await o.api.post(`/v1/subscriptions/${sub.id}/cancel`)).statusCode).toBe(200);
    expect(await radcheck(user)).toEqual({});
    expect((await o.api.post(`/v1/subscriptions/${sub.id}/cancel`)).statusCode).toBe(404);
  });

  it('gives a new password to FreeRADIUS when it is reset', async () => {
    const o = await owner('resetting');
    const planId = await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const c = await newCustomer(o.api, '0701000003');
    await o.api.post(`/v1/customers/${c.id}/subscriptions`, { planId });
    const r = await o.api.post(`/v1/customers/${c.id}/reset-password`);
    const fresh = r.json().hotspotPassword as string;
    expect(fresh).toMatch(/^\d{6}$/);
    expect((await radcheck('256701000003@resetting.wifi'))['Cleartext-Password']).toBe(fresh);
  });

  it('never returns the hotspot password from read endpoints', async () => {
    const o = await owner('privacy');
    const c = await newCustomer(o.api, '0701000004');
    const one = await o.api.get(`/v1/customers/${c.id}`);
    const list = await o.api.get('/v1/customers');
    expect(one.body).not.toContain(c.hotspotPassword + '"');
    expect(JSON.stringify(one.json())).not.toContain('hotspot');
    expect(JSON.stringify(list.json())).not.toContain('hotspot');
  });
});

describe('vouchers', () => {
  it('creates unique codes, redeems once, and keeps tenants apart', async () => {
    const a = await owner('v-alpha');
    const b = await owner('v-beta');
    const planId = await newPlan(a.api, { name: 'Daily', price: 1000, durationMinutes: 1440, rateLimit: '2M/2M' });
    await newPlan(b.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });

    const batch = await a.api.post('/v1/voucher-batches', { planId, quantity: 5, note: 'launch' });
    expect(batch.statusCode).toBe(201);
    const codes = batch.json().codes as string[];
    expect(new Set(codes).size).toBe(5);

    // Another operator cannot redeem it.
    const wrongTenant = await b.api.post('/v1/vouchers/redeem', { code: codes[0], phone: '0772000001' });
    expect(wrongTenant.statusCode).toBe(404);

    const ok = await a.api.post('/v1/vouchers/redeem', { code: codes[0]!.toLowerCase(), phone: '0772000001' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().subscription.status).toBe('active');
    expect(ok.json().hotspotPassword).toMatch(/^\d{6}$/);
    expect((await radcheck('256772000001@v-alpha.wifi'))['Cleartext-Password']).toBe(ok.json().hotspotPassword);

    const twice = await a.api.post('/v1/vouchers/redeem', { code: codes[0], phone: '0772000002' });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('voucher_used');

    const unused = (await a.api.get('/v1/vouchers?status=unused')).json().vouchers;
    expect(unused).toHaveLength(4);
  });
});

describe('tenant isolation', () => {
  it('never shows one operator the data of another', async () => {
    const a = await owner('iso-a');
    const b = await owner('iso-b');
    const planA = await newPlan(a.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const custA = await newCustomer(a.api, '0701000010');

    expect((await b.api.get(`/v1/customers/${custA.id}`)).statusCode).toBe(404);
    expect((await b.api.get('/v1/customers')).json().customers).toEqual([]);
    expect((await b.api.get('/v1/plans')).json().plans).toEqual([]);

    // B cannot grant A's customer or A's plan.
    const custB = await newCustomer(b.api, '0701000011');
    expect((await b.api.post(`/v1/customers/${custA.id}/subscriptions`, { planId: planA })).statusCode).toBe(404);
    expect((await b.api.post(`/v1/customers/${custB.id}/subscriptions`, { planId: planA })).statusCode).toBe(404);
    expect((await b.api.patch(`/v1/plans/${planA}`, { price: 1 })).statusCode).toBe(404);
  });

  it('keeps the same phone number separate across operators', async () => {
    const a = await owner('same-a');
    const b = await owner('same-b');
    const pa = await newPlan(a.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const pb = await newPlan(b.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const ca = await newCustomer(a.api, '0701000020');
    const cb = await newCustomer(b.api, '0701000020');
    await a.api.post(`/v1/customers/${ca.id}/subscriptions`, { planId: pa });
    await b.api.post(`/v1/customers/${cb.id}/subscriptions`, { planId: pb });
    expect(Object.keys(await radcheck('256701000020@same-a.wifi')).length).toBeGreaterThan(0);
    expect(Object.keys(await radcheck('256701000020@same-b.wifi')).length).toBeGreaterThan(0);
  });
});

describe('payments', () => {
  it('settles a payment exactly once even if confirmed twice', async () => {
    const o = await owner('paying');
    const planId = await newPlan(o.api, { name: 'Weekly', price: 5000, durationMinutes: 10080, rateLimit: '3M/3M' });
    const c = await newCustomer(o.api, '0701000030');

    const paymentId = await createPendingPayment(db, o.tenantId, c.id, planId, 'mtn_momo');
    const first = await settlePayment(db, paymentId, { providerRef: 'ref-1', raw: { status: 'SUCCESSFUL' } });
    const second = await settlePayment(db, paymentId);
    expect(second?.id).toBe(first?.id);

    const subs = await db.query('select 1 from subscriptions where customer_id = $1', [c.id]);
    expect(subs.rowCount).toBe(1);
    const pay = await db.query<{ status: string; provider_ref: string }>('select status, provider_ref from payments where id = $1', [paymentId]);
    expect(pay.rows[0]).toMatchObject({ status: 'succeeded', provider_ref: 'ref-1' });

    const report = (await o.api.get('/v1/reports/summary')).json();
    expect(report.revenue30d).toBe(5000);
    expect(report.activeSubscriptions).toBe(1);
    expect(report.customers).toBe(1);
  });
});

describe('API keys', () => {
  it('works within its scopes, cannot exceed them, and can be revoked', async () => {
    const o = await owner('keys');
    await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });

    const bad = await o.api.post('/v1/api-keys', { name: 'sneaky', scopes: ['staff:manage'] });
    expect(bad.statusCode).toBe(400);

    const made = await o.api.post('/v1/api-keys', { name: 'read plans', scopes: ['plans:read'] });
    expect(made.statusCode).toBe(201);
    const { key, id } = made.json();
    expect(key).toMatch(/^bk_live_/);

    const k = client(app, { apiKey: key });
    expect((await k.get('/v1/plans')).statusCode).toBe(200);
    expect((await k.post('/v1/plans', { name: 'X', price: 1, durationMinutes: 5 })).statusCode).toBe(403);
    expect((await k.get('/v1/customers')).statusCode).toBe(403);

    // Only a hash is stored, never the key itself.
    const stored = await db.query<{ key_hash: string }>('select key_hash from api_keys where id = $1', [id]);
    expect(stored.rows[0]!.key_hash).not.toContain(key);

    expect((await o.api.del(`/v1/api-keys/${id}`)).statusCode).toBe(200);
    expect((await k.get('/v1/plans')).statusCode).toBe(401);
  });
});

describe('audit log', () => {
  it('records who changed what', async () => {
    const o = await owner('auditing');
    await newPlan(o.api, { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const entries = (await o.api.get('/v1/audit')).json().entries as Array<{ action: string }>;
    const actions = entries.map((e) => e.action);
    expect(actions).toContain('plan.create');
    expect(actions).toContain('tenant.create');
  });
});
