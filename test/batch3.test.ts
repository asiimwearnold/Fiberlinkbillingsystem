import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPendingPayment } from '../src/domain/payments.js';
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

describe('plan editing', () => {
  it('updates length, limits, devices, free allowance and speed', async () => {
    const o = await operator('plan-edit');
    const plan = (
      await o.api.post('/v1/plans', {
        name: 'Free Trial',
        price: 0,
        durationMinutes: 30,
        maxFreePerCustomer: 1,
        dataCapMb: 100,
        sharedUsers: 1,
      })
    ).json();

    const patch = await o.api.patch(`/v1/plans/${plan.id}`, {
      name: 'Trial Plus',
      price: 0,
      durationMinutes: 2880,
      rateLimit: '3M/3M',
      dataCapMb: 500,
      sharedUsers: 2,
      maxFreePerCustomer: 3,
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({
      name: 'Trial Plus',
      price: 0,
      durationMinutes: 2880,
      rateLimit: '3M/3M',
      dataCapMb: 500,
      sharedUsers: 2,
      maxFreePerCustomer: 3,
    });

    const paid = await o.api.patch(`/v1/plans/${plan.id}`, { price: 2000, dataCapMb: null });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({ price: 2000, dataCapMb: null, maxFreePerCustomer: null });
    expect((await o.api.patch(`/v1/plans/${plan.id}`, { dataCapMb: 5000 })).statusCode).toBe(400);
  });
});

describe('dashboard overview data', () => {
  it('counts payments waiting for review', async () => {
    const o = await operator('overview-review');
    const plan = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json();
    const customer = (await o.api.post('/v1/customers', { phone: '0772700001' })).json();
    const paymentId = await createPendingPayment(ctx.db, o.tenantId, customer.id, plan.id, 'mtn_momo', 'ref-b3-review');
    await ctx.db.query(`update payments set status = 'review' where id = $1`, [paymentId]);

    const summary = (await o.api.get('/v1/reports/summary')).json();
    expect(summary.paymentsNeedingReview).toBe(1);
  });
});

describe('activity log actors', () => {
  it('includes the staff name for actions taken in the dashboard', async () => {
    const o = await operator('audit-names');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const entries = (await o.api.get('/v1/audit')).json().entries as any[];
    const entry = entries.find((e) => e.action === 'plan.create');
    expect(entry?.actorName).toBe('Owner');
  });
});
