import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUDIT_RETENTION_DAYS, OTP_RETENTION_HOURS, cleanupExpiredData } from '../src/domain/cleanup.js';
import { createPendingPayment, settlePayment } from '../src/domain/payments.js';
import { MtnMomoProvider } from '../src/payments/mtn-momo.js';
import { OWNER_PASSWORD, TEST_CONFIG, client, createMomoMock, createTestApp, login, makeTenant } from './helpers.js';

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

async function createPlan(o: Awaited<ReturnType<typeof operator>>, name = 'Daily', price = 1000, durationMinutes = 1440) {
  return (await o.api.post('/v1/plans', { name, price, durationMinutes })).json().id as string;
}

describe('payment settlement after plan changes', () => {
  it('still grants a paid plan that was deactivated or made free while the payment was pending', async () => {
    const o = await operator('settle-plan-change');
    const planId = await createPlan(o, 'Monthly', 5000, 43200);
    const customer = (await o.api.post('/v1/customers', { phone: '0772600101' })).json();
    const paymentId = await createPendingPayment(ctx.db, o.tenantId, customer.id, planId, 'mtn_momo', 'ref-settle-1');

    await ctx.db.query(`update plans set active = false, price = 0, max_free_per_customer = 1 where id = $1`, [planId]);
    await ctx.db.query(
      `insert into subscriptions (tenant_id, customer_id, plan_id, starts_at, expires_at, status, source)
       values ($1, $2, $3, now() - interval '2 days', now() - interval '1 day', 'expired', 'admin')`,
      [o.tenantId, customer.id, planId],
    );

    const subscription = await settlePayment(ctx.db, paymentId, { providerRef: 'ref-settle-1' });
    expect(subscription?.status).toBe('active');
    const payment = (await ctx.db.query<{ status: string }>('select status from payments where id = $1', [paymentId])).rows[0]!;
    expect(payment.status).toBe('succeeded');
    const rad = await ctx.db.query('select 1 from radcheck where username = $1', [`${customer.phone}@settle-plan-change.wifi`]);
    expect(rad.rowCount).toBeGreaterThan(0);
  });
});

describe('payments held for review', () => {
  async function markForReview(o: Awaited<ReturnType<typeof operator>>, phone: string, ref: string, guest = false) {
    const planId = await createPlan(o, `Plan ${ref}`);
    const customer = (await o.api.post('/v1/customers', { phone })).json();
    const paymentId = await createPendingPayment(ctx.db, o.tenantId, customer.id, planId, 'mtn_momo', ref, guest, false);
    await ctx.db.query(`update payments set status = 'review', raw = $2::jsonb where id = $1`, [
      paymentId,
      JSON.stringify({ status: 'SUCCESSFUL', amount: '10', currency: 'UGX', externalId: paymentId }),
    ]);
    return { paymentId, customerId: customer.id as string };
  }

  it('requires payments:resolve, shows provider details, and lets a manager approve to grant access', async () => {
    const o = await operator('rev-approve');
    const { paymentId } = await markForReview(o, '0772600102', 'ref-rev-1');

    const listed = (await o.api.get('/v1/payments?status=review')).json().payments as any[];
    const row = listed.find((p) => p.id === paymentId);
    expect(row?.providerResponse).toMatchObject({ amount: '10', currency: 'UGX', externalId: paymentId });

    await o.api.post('/v1/staff', { email: 'sup@rev-approve.test', name: 'Sup', role: 'support', password: 'a-long-password-1' });
    const support = client(ctx.app, { token: await login(ctx.app, 'rev-approve', 'sup@rev-approve.test', 'a-long-password-1') });
    expect((await support.post(`/v1/payments/${paymentId}/resolve`, { action: 'approve' })).statusCode).toBe(403);

    await expect(settlePayment(ctx.db, paymentId)).rejects.toThrow('waiting for a person');

    await o.api.post('/v1/staff', { email: 'man@rev-approve.test', name: 'Man', role: 'manager', password: 'a-long-password-1' });
    const manager = client(ctx.app, { token: await login(ctx.app, 'rev-approve', 'man@rev-approve.test', 'a-long-password-1') });
    const approved = await manager.post(`/v1/payments/${paymentId}/resolve`, { action: 'approve', note: 'checked statement' });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toEqual({ id: paymentId, status: 'succeeded' });
    expect((await ctx.db.query('select 1 from subscriptions where payment_id = $1', [paymentId])).rowCount).toBe(1);
    expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('payment.resolve.approve');

    expect((await o.api.post(`/v1/payments/${paymentId}/resolve`, { action: 'reject' })).statusCode).toBe(409);
  });

  it('lets an owner reject a reviewed payment, and approving a guest payment issues its voucher', async () => {
    const o = await operator('rev-guest');
    const rejected = await markForReview(o, '0772600103', 'ref-rev-g1');
    const rej = await o.api.post(`/v1/payments/${rejected.paymentId}/resolve`, { action: 'reject' });
    expect(rej.statusCode).toBe(200);
    expect(rej.json().status).toBe('failed');
    expect((await ctx.db.query('select 1 from subscriptions where payment_id = $1', [rejected.paymentId])).rowCount).toBe(0);

    const guest = await markForReview(o, '0772600104', 'ref-rev-g2', true);
    expect((await o.api.post(`/v1/payments/${guest.paymentId}/resolve`, { action: 'approve' })).statusCode).toBe(200);
    expect((await ctx.db.query('select 1 from vouchers where payment_id = $1', [guest.paymentId])).rowCount).toBe(1);
    expect((await ctx.db.query('select 1 from subscriptions where payment_id = $1', [guest.paymentId])).rowCount).toBe(0);
  });
});

describe('voucher management', () => {
  it('lists guest-payment vouchers with their source and cancels unused batch vouchers', async () => {
    const o = await operator('vouch-ops');
    const planId = await createPlan(o);
    const codes = (await o.api.post('/v1/voucher-batches', { planId, quantity: 2 })).json().codes as string[];
    const customer = (await o.api.post('/v1/customers', { phone: '0772600105' })).json();
    const paymentId = await createPendingPayment(ctx.db, o.tenantId, customer.id, planId, 'mtn_momo', 'ref-vouch', true, false);
    await settlePayment(ctx.db, paymentId, { providerRef: 'ref-vouch' });
    const guestCode = (await ctx.db.query<{ code: string }>('select code from vouchers where payment_id = $1', [paymentId])).rows[0]!.code;

    const list = (await o.api.get('/v1/vouchers')).json().vouchers as any[];
    expect(list.find((v) => v.code === guestCode)?.source).toBe('guest_payment');
    expect(list.find((v) => v.code === codes[0])?.source).toBe('batch');

    expect((await o.api.post(`/v1/vouchers/${codes[0]}/void`)).statusCode).toBe(200);
    expect((await o.api.get('/v1/vouchers?status=void')).json().vouchers.map((v: any) => v.code)).toEqual([codes[0]]);
    expect((await o.api.post(`/v1/vouchers/${codes[0]}/void`)).statusCode).toBe(409);

    const guestVoid = await o.api.post(`/v1/vouchers/${guestCode}/void`);
    expect(guestVoid.statusCode).toBe(400);
    expect(guestVoid.json().error.code).toBe('payment_voucher');
  });

  it('lets an agent cancel only their own batch vouchers, and support cannot cancel', async () => {
    const o = await operator('vouch-agent');
    const planId = await createPlan(o);
    await o.api.post('/v1/staff', { email: 'ag@vouch-agent.test', name: 'Ag', role: 'agent', password: 'a-long-password-1' });
    await o.api.post('/v1/staff', { email: 'sup@vouch-agent.test', name: 'Sup', role: 'support', password: 'a-long-password-1' });
    const agent = client(ctx.app, { token: await login(ctx.app, 'vouch-agent', 'ag@vouch-agent.test', 'a-long-password-1') });
    const support = client(ctx.app, { token: await login(ctx.app, 'vouch-agent', 'sup@vouch-agent.test', 'a-long-password-1') });

    const agentCode = (await agent.post('/v1/voucher-batches', { planId, quantity: 1 })).json().codes[0] as string;
    const ownerCode = (await o.api.post('/v1/voucher-batches', { planId, quantity: 1 })).json().codes[0] as string;

    expect((await agent.post(`/v1/vouchers/${ownerCode}/void`)).statusCode).toBe(404);
    expect((await agent.post(`/v1/vouchers/${agentCode}/void`)).statusCode).toBe(200);
    expect((await support.post(`/v1/vouchers/${ownerCode}/void`)).statusCode).toBe(403);
  });
});

describe('data cleanup', () => {
  it('deletes old verification codes and audit entries while keeping recent ones', async () => {
    const o = await operator('cleanup');
    await ctx.db.query(
      `insert into otp_codes (tenant_id, phone, code_hash, expires_at, created_at) values
        ($1, '256772600200', 'old', now(), now() - interval '${OTP_RETENTION_HOURS + 1} hours'),
        ($1, '256772600200', 'new', now(), now())`,
      [o.tenantId],
    );
    await ctx.db.query(
      `insert into audit_log (tenant_id, actor_type, action, created_at) values
        ($1, 'system', 'old.action', now() - interval '${AUDIT_RETENTION_DAYS + 1} days'),
        ($1, 'system', 'new.action', now())`,
      [o.tenantId],
    );

    const out = await cleanupExpiredData(ctx.db);
    expect(out.otpDeleted).toBeGreaterThanOrEqual(1);
    expect(out.auditDeleted).toBeGreaterThanOrEqual(1);
    expect((await ctx.db.query('select 1 from otp_codes where tenant_id = $1 and code_hash = $2', [o.tenantId, 'old'])).rowCount).toBe(0);
    expect((await ctx.db.query('select 1 from otp_codes where tenant_id = $1 and code_hash = $2', [o.tenantId, 'new'])).rowCount).toBe(1);
    expect((await ctx.db.query(`select 1 from audit_log where tenant_id = $1 and action = 'old.action'`, [o.tenantId])).rowCount).toBe(0);
    expect((await ctx.db.query(`select 1 from audit_log where tenant_id = $1 and action = 'new.action'`, [o.tenantId])).rowCount).toBe(1);
  });
});

describe('platform tenant suspension', () => {
  it('lists tenants, and suspending removes access and logins until resumed', async () => {
    const o = await operator('ten-suspend');
    const planId = await createPlan(o);
    const customer = (await o.api.post('/v1/customers', { phone: '0772600106' })).json();
    await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId });
    const username = '256772600106@ten-suspend.wifi';
    expect((await ctx.db.query('select 1 from radcheck where username = $1', [username])).rowCount).toBeGreaterThan(0);

    const platform = (method: 'GET' | 'POST', url: string) =>
      ctx.app.inject({ method, url, headers: { 'x-platform-token': TEST_CONFIG.platformAdminToken } });
    const loginAttempt = () =>
      ctx.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { tenant: 'ten-suspend', email: o.email, password: OWNER_PASSWORD },
      });

    const list = await platform('GET', '/v1/platform/tenants');
    expect(list.statusCode).toBe(200);
    expect(list.json().tenants.map((t: any) => t.slug)).toContain('ten-suspend');
    expect((await ctx.app.inject({ method: 'GET', url: '/v1/platform/tenants' })).statusCode).toBe(401);

    expect((await platform('POST', `/v1/platform/tenants/${o.tenantId}/suspend`)).json().status).toBe('suspended');
    expect((await ctx.db.query('select 1 from radcheck where username = $1', [username])).rowCount).toBe(0);
    expect((await ctx.app.inject({ method: 'GET', url: '/portal/ten-suspend/plans' })).statusCode).toBe(404);
    expect((await loginAttempt()).statusCode).toBe(401);

    expect((await platform('POST', `/v1/platform/tenants/${o.tenantId}/resume`)).json().status).toBe('active');
    expect((await ctx.db.query('select 1 from radcheck where username = $1', [username])).rowCount).toBeGreaterThan(0);
    expect((await loginAttempt()).statusCode).toBe(200);
  });
});

describe('staff account controls', () => {
  it('lets a member change their own password, and the owner change roles and reactivate', async () => {
    const o = await operator('staff-ctl');
    await o.api.post('/v1/staff', { email: 'help@staff-ctl.test', name: 'Help', role: 'support', password: 'a-long-password-1' });
    const token = await login(ctx.app, 'staff-ctl', 'help@staff-ctl.test', 'a-long-password-1');
    const help = client(ctx.app, { token });

    expect(
      (await help.post('/v1/auth/password', { currentPassword: 'wrong-password', newPassword: 'a-new-long-password' })).statusCode,
    ).toBe(400);
    expect(
      (await help.post('/v1/auth/password', { currentPassword: 'a-long-password-1', newPassword: 'a-new-long-password' })).statusCode,
    ).toBe(200);
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          payload: { tenant: 'staff-ctl', email: 'help@staff-ctl.test', password: 'a-long-password-1' },
        })
      ).statusCode,
    ).toBe(401);
    expect((await login(ctx.app, 'staff-ctl', 'help@staff-ctl.test', 'a-new-long-password')).length).toBeGreaterThan(10);

    const staff = (await o.api.get('/v1/staff')).json().staff as any[];
    const row = staff.find((s) => s.email === 'help@staff-ctl.test');
    const promoted = await o.api.patch(`/v1/staff/${row.id}`, { role: 'manager' });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().role).toBe('manager');
    expect((await o.api.patch(`/v1/staff/${row.id}`, { active: false })).json().active).toBe(false);
    expect((await help.get('/v1/plans')).statusCode).toBe(401);
    expect((await o.api.patch(`/v1/staff/${row.id}`, { active: true })).json().active).toBe(true);
    expect((await help.get('/v1/plans')).statusCode).toBe(200);

    const ownerRow = staff.find((s) => s.role === 'owner');
    expect((await o.api.patch(`/v1/staff/${ownerRow.id}`, { role: 'viewer' })).statusCode).toBe(404);
  });
});

describe('MTN token caching', () => {
  it('requests one access token for several provider calls', async () => {
    const momo = createMomoMock();
    const provider = new MtnMomoProvider(
      {
        baseUrl: 'https://momo.test',
        targetEnv: 'mtnuganda',
        currency: 'UGX',
        subscriptionKey: 'sub-key-123456',
        apiUser: 'api-user',
        apiKey: 'api-key',
      },
      momo.fetchImpl,
    );
    await provider.requestPayment({
      reference: 'ref-cache-1',
      amount: 1000,
      currency: 'UGX',
      phone: '256772600300',
      externalId: 'ext-cache-1',
      message: 'WiFi Daily',
    });
    await provider.getStatus('ref-cache-1');
    await provider.getStatus('ref-cache-1');

    expect(momo.calls.filter((c) => /\/collection\/token\/?$/.test(c.url))).toHaveLength(1);
    expect(momo.calls.filter((c) => c.method === 'GET' && /\/requesttopay\//.test(c.url))).toHaveLength(2);
  });
});
