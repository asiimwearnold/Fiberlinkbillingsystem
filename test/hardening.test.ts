import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findOrCreateCustomer } from '../src/domain/customers.js';
import { client, createTestApp, login, makeTenant } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

async function operator(slug: string) {
  const t = await makeTenant(ctx.app, slug);
  const api = client(ctx.app, { token: await login(ctx.app, slug, t.email) });
  return { ...t, slug, api };
}

describe('reports', () => {
  it('uses the operator currency and handles revenue above the 32-bit integer limit', async () => {
    const o = await operator('rep-currency');
    const plan = (await o.api.post('/v1/plans', { name: 'Monthly', price: 1000, durationMinutes: 43200 })).json();
    expect(plan.currency).toBe('UGX');
    const customer = (await o.api.post('/v1/customers', { phone: '0772500001' })).json();
    for (const [i, amount] of [1_500_000_000, 1_500_000_000].entries()) {
      await ctx.db.query(
        `insert into payments (tenant_id, customer_id, plan_id, provider, provider_ref, amount, currency, status, completed_at)
         values ($1, $2, $3, 'mtn_momo', $4, $5, 'UGX', 'succeeded', now())`,
        [o.tenantId, customer.id, plan.id, `rep-big-${i}-${o.slug}`, amount],
      );
    }

    const summary = (await o.api.get('/v1/reports/summary')).json();
    expect(summary.currency).toBe('UGX');
    expect(summary.revenue30d).toBe(3_000_000_000);
    const daily = (await o.api.get('/v1/reports/revenue-daily?days=7')).json();
    expect(daily.currency).toBe('UGX');
    expect(daily.days[6].amount).toBe(3_000_000_000);

    await ctx.db.query(`update plans set currency = 'EUR' where id = $1`, [plan.id]);
    expect((await o.api.get('/v1/reports/summary')).json().currency).toBe('EUR');
    expect((await o.api.get('/v1/reports/revenue-daily?days=7')).json().currency).toBe('EUR');
  });
});

describe('customer creation', () => {
  it('reuses one customer when two requests create the same phone at once', async () => {
    const o = await operator('cust-race');
    const [a, b] = await Promise.all([
      findOrCreateCustomer(ctx.db, o.tenantId, '0772500002', 'A'),
      findOrCreateCustomer(ctx.db, o.tenantId, '0772500002', 'A'),
    ]);
    expect(a.customer.id).toBe(b.customer.id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    const count = await ctx.db.query<{ n: number }>(
      'select count(*)::int as n from customers where tenant_id = $1 and phone = $2',
      [o.tenantId, '256772500002'],
    );
    expect(count.rows[0]!.n).toBe(1);
  });
});

describe('portal OTP limits', () => {
  it('caps codes per phone per day separately from the 15-minute limit', async () => {
    const o = await operator('otp-cap');
    await ctx.db.query(
      `insert into otp_codes (tenant_id, phone, code_hash, expires_at, created_at)
       select $1, '256772500003', 'x', now() + interval '10 minutes', now() - interval '1 hour'
         from generate_series(1, 10)`,
      [o.tenantId],
    );
    const blocked = await ctx.app.inject({
      method: 'POST',
      url: '/portal/otp-cap/otp/request',
      payload: { phone: '0772500003' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('too_many_requests');

    const allowed = await ctx.app.inject({
      method: 'POST',
      url: '/portal/otp-cap/otp/request',
      payload: { phone: '0772500004' },
    });
    expect(allowed.statusCode).toBe(200);
  });
});

describe('payment status polling', () => {
  it('shares one provider check between overlapping polls of the same payment', async () => {
    const o = await operator('poll-dedupe');
    const set = await o.api.fetch('PUT', '/v1/settings/payments/mtn_momo', {
      subscriptionKey: 'sub-key-123456',
      apiUser: 'api-user-1234',
      apiKey: 'api-key-secret-9876',
    });
    expect(set.statusCode).toBe(200);
    const planId = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json().id;
    const purchase = await ctx.app.inject({
      method: 'POST',
      url: '/portal/poll-dedupe/guest-purchase',
      payload: { planId, phone: '0772500005', provider: 'mtn_momo' },
    });
    expect(purchase.statusCode).toBe(202);
    const { paymentId } = purchase.json();
    const statusCalls = () =>
      ctx.momo.calls.filter((c) => c.method === 'GET' && /\/requesttopay\//.test(c.url)).length;

    const poll = () => ctx.app.inject({ method: 'GET', url: `/portal/poll-dedupe/guest-payments/${paymentId}` });
    const [first, second] = await Promise.all([poll(), poll()]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.json().status).toBe('pending');
    expect(second.json().status).toBe('pending');
    expect(statusCalls()).toBe(1);
  });
});
