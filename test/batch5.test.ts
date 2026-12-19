import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

async function createPlan(o: Awaited<ReturnType<typeof operator>>, name = 'Daily', price = 1000, extra: Record<string, unknown> = {}) {
  const res = await o.api.post('/v1/plans', { name, price, durationMinutes: 1440, ...extra });
  if (res.statusCode !== 201) throw new Error(`plan create failed: ${res.statusCode} ${res.body}`);
  return res.json().id as string;
}

/** Signs a customer in through the portal's SMS code and returns their portal token. */
async function portalToken(slug: string, phoneLocal: string) {
  const digits = phoneLocal.replace(/\D/g, '').replace(/^0/, '');
  const phone = `256${digits}`;
  const asked = await ctx.app.inject({ method: 'POST', url: `/portal/${slug}/otp/request`, payload: { phone: phoneLocal } });
  expect(asked.statusCode).toBe(200);
  const code = ctx.sms.lastCode(phone);
  const verified = await ctx.app.inject({ method: 'POST', url: `/portal/${slug}/otp/verify`, payload: { phone: phoneLocal, code } });
  expect(verified.statusCode).toBe(200);
  return verified.json().token as string;
}

describe('recording a payment taken by staff', () => {
  it('records cash, grants the plan at once, numbers the receipt and tells the customer', async () => {
    const o = await operator('man-cash');
    const planId = await createPlan(o, 'Daily', 1000);
    const customer = (await o.api.post('/v1/customers', { phone: '0772700001' })).json();

    const made = await o.api.post('/v1/payments', {
      customerId: customer.id,
      planId,
      method: 'cash',
      note: ' receipt book no. 14 ',
    });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      status: 'succeeded',
      receiptNo: 'R-000001',
      amount: 1000,
      currency: 'UGX',
      subscription: { status: 'active' },
    });

    const stored = (
      await ctx.db.query<{
        provider: string;
        status: string;
        receipt_no: string;
        recorded_by: string | null;
        note: string;
        completed_at: Date | null;
      }>('select provider, status, receipt_no, recorded_by, note, completed_at from payments where id = $1', [made.json().id])
    ).rows[0]!;
    expect(stored.provider).toBe('cash');
    expect(stored.status).toBe('succeeded');
    expect(stored.receipt_no).toBe('R-000001');
    expect(stored.note).toBe('receipt book no. 14');
    expect(stored.completed_at).not.toBeNull();
    const owner = (await ctx.db.query<{ id: string }>('select id from staff where tenant_id = $1 and role = $2', [o.tenantId, 'owner'])).rows[0]!;
    expect(stored.recorded_by).toBe(owner.id);

    // The customer can log in to the hotspot straight away.
    const rad = await ctx.db.query('select 1 from radcheck where username = $1', ['256772700001@man-cash.wifi']);
    expect(rad.rowCount).toBeGreaterThan(0);
    expect((await ctx.db.query('select 1 from subscriptions where payment_id = $1', [made.json().id])).rowCount).toBe(1);

    // A receipt text went to the customer.
    const sms = ctx.sms.sent.filter((s) => s.phone === '256772700001' && s.message.includes('payment received'));
    expect(sms).toHaveLength(1);
    expect(sms[0]!.message).toBe('man-cash WiFi: payment received UGX 1,000 for Daily. Receipt R-000001.');

    expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('payment.manual');

    // Receipt numbers count up per operator and start again for the next one.
    const second = await o.api.post('/v1/payments', { customerId: customer.id, planId, method: 'manual', notify: false });
    expect(second.statusCode).toBe(201);
    expect(second.json().receiptNo).toBe('R-000002');

    const other = await operator('man-other');
    const otherPlan = await createPlan(other, 'Daily', 1000);
    const otherCustomer = (await other.api.post('/v1/customers', { phone: '0772700002' })).json();
    const first = await other.api.post('/v1/payments', { customerId: otherCustomer.id, planId: otherPlan, notify: false });
    expect(first.json().receiptNo).toBe('R-000001');

    // The payments list shows the method, receipt and who recorded it.
    const listed = (await o.api.get('/v1/payments')).json().payments as any[];
    expect(listed[0]).toMatchObject({ receiptNo: 'R-000002', provider: 'manual', recordedBy: 'Owner', plan: 'Daily' });
  });

  it('refuses free plans, bad ids, and staff without payments:record', async () => {
    const o = await operator('man-limits');
    const paid = await createPlan(o, 'Paid', 1000);
    const free = await createPlan(o, 'Starter', 0, { maxFreePerCustomer: 1 });
    const customer = (await o.api.post('/v1/customers', { phone: '0772700010' })).json();

    const freeAttempt = await o.api.post('/v1/payments', { customerId: customer.id, planId: free });
    expect(freeAttempt.statusCode).toBe(400);
    expect(freeAttempt.json().error.code).toBe('plan_free');
    expect((await o.api.post('/v1/payments', { customerId: customer.id, planId: paid, method: 'card' })).statusCode).toBe(400);
    expect((await o.api.post('/v1/payments', { customerId: customer.id, planId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);

    await o.api.post('/v1/staff', { email: 'ag@man-limits.test', name: 'Agent', role: 'agent', password: 'a-long-password-1' });
    await o.api.post('/v1/staff', { email: 'sup@man-limits.test', name: 'Support', role: 'support', password: 'a-long-password-1' });
    const agent = client(ctx.app, { token: await login(ctx.app, 'man-limits', 'ag@man-limits.test', 'a-long-password-1') });
    const support = client(ctx.app, { token: await login(ctx.app, 'man-limits', 'sup@man-limits.test', 'a-long-password-1') });
    expect((await agent.post('/v1/payments', { customerId: customer.id, planId: paid })).statusCode).toBe(403);
    expect((await support.post('/v1/payments', { customerId: customer.id, planId: paid, notify: false })).statusCode).toBe(201);

    // Payment recording is money handling, so an API key cannot be given it.
    const key = await o.api.post('/v1/api-keys', { name: 'Till', scopes: ['payments:record'] });
    expect(key.statusCode).toBe(400);
  });
});

describe('customer payment history', () => {
  it('shows paid payments with their receipts to the signed-in customer only', async () => {
    const o = await operator('hist-a');
    const planId = await createPlan(o, 'Daily', 1000);
    const customer = (await o.api.post('/v1/customers', { phone: '0772700020' })).json();
    const paid = await o.api.post('/v1/payments', { customerId: customer.id, planId, method: 'cash', notify: false });
    expect(paid.statusCode).toBe(201);

    const token = await portalToken(o.slug, '0772700020');
    const history = await ctx.app.inject({
      method: 'GET',
      url: `/portal/${o.slug}/me/payments`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().payments).toHaveLength(1);
    expect(history.json().payments[0]).toMatchObject({
      receiptNo: 'R-000001',
      plan: 'Daily',
      amount: 1000,
      currency: 'UGX',
      method: 'cash',
      status: 'succeeded',
    });

    // Another customer sees nothing of theirs.
    const otherCustomerToken = await portalToken(o.slug, '0772700021');
    const none = await ctx.app.inject({
      method: 'GET',
      url: `/portal/${o.slug}/me/payments`,
      headers: { authorization: `Bearer ${otherCustomerToken}` },
    });
    expect(none.json().payments).toHaveLength(0);

    expect((await ctx.app.inject({ method: 'GET', url: `/portal/${o.slug}/me/payments` })).statusCode).toBe(401);
  });
});

describe('customer usage from FreeRADIUS accounting', () => {
  it('waits for accounting, then reports bytes used on the plan and the open session', async () => {
    const o = await operator('usage-a');
    const planId = await createPlan(o, 'Daily 1GB', 1000, { dataCapMb: 1000 });
    const customer = (await o.api.post('/v1/customers', { phone: '0772700030' })).json();
    expect((await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId })).statusCode).toBe(201);
    // The plan started ten minutes ago, so the session below (five minutes ago) counts towards it.
    await ctx.db.query("update subscriptions set starts_at = now() - interval '10 minutes' where customer_id = $1", [customer.id]);
    expect((await o.api.post('/v1/customers', { phone: '0772700031' })).json().id).toBeTruthy();

    const waiting = (await o.api.get(`/v1/customers/${customer.id}/usage`)).json();
    expect(waiting).toMatchObject({
      state: 'setup_required',
      plan: { name: 'Daily 1GB', dataCapMb: 1000 },
      usedBytes: 0,
      limitBytes: 1000 * 1024 * 1024,
      openSession: null,
    });

    await ctx.db.exec(`create table if not exists radacct (
      username text not null,
      nasipaddress text,
      framedipaddress text,
      callingstationid text,
      acctstarttime timestamptz not null,
      acctupdatetime timestamptz,
      acctstoptime timestamptz,
      acctsessiontime bigint,
      acctinputoctets bigint,
      acctoutputoctets bigint
    )`);
    try {
      await ctx.db.query(
        `insert into radacct (username, nasipaddress, framedipaddress, callingstationid, acctstarttime, acctupdatetime, acctstoptime, acctsessiontime, acctinputoctets, acctoutputoctets) values
          ($1, '10.77.0.30', '10.20.0.30', 'AA:BB:CC:DD:EE:01', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 1000, 2000),
          ($1, '10.77.0.30', '10.20.0.31', 'AA:BB:CC:DD:EE:02', now() - interval '1 day', now() - interval '23 hours', now() - interval '23 hours', 3600, 5000, 6000),
          ($2, '10.77.0.30', '10.20.0.32', 'AA:BB:CC:DD:EE:03', now() - interval '2 minutes', now() - interval '1 minute', null, 120, 999999, 999999),
          ($3, '10.77.0.99', '10.20.0.33', 'AA:BB:CC:DD:EE:04', now() - interval '2 minutes', now() - interval '1 minute', null, 120, 123456, 123456)`,
        ['256772700030@usage-a.wifi', '256772700031@usage-a.wifi', '256772700030@other-tenant.wifi'],
      );

      const usage = (await o.api.get(`/v1/customers/${customer.id}/usage`)).json();
      expect(usage).toMatchObject({
        state: 'ready',
        plan: { name: 'Daily 1GB', dataCapMb: 1000 },
        usedBytes: 3000,
        usedBytes30d: 14000,
        limitBytes: 1000 * 1024 * 1024,
        openSession: {
          framedIp: '10.20.0.30',
          device: 'AA:BB:CC:DD:EE:01',
          sessionSeconds: 240,
          bytes: 3000,
        },
      });
      expect(usage.lastSeen).toBeTruthy();

      // The same information is available to the customer in the portal.
      const token = await portalToken(o.slug, '0772700030');
      const mine = await ctx.app.inject({
        method: 'GET',
        url: `/portal/${o.slug}/me/usage`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(mine.statusCode).toBe(200);
      expect(mine.json()).toMatchObject({ state: 'ready', usedBytes: 3000, usedBytes30d: 14000 });
      expect((await ctx.app.inject({ method: 'GET', url: `/portal/${o.slug}/me/usage` })).statusCode).toBe(401);
      expect(
        (await ctx.app.inject({ method: 'GET', url: `/portal/${o.slug}/me/usage`, headers: { authorization: 'Bearer nonsense' } })).statusCode,
      ).toBe(401);
    } finally {
      await ctx.db.exec('drop table radacct');
    }
  });
});

describe('reports by plan, method and CSV', () => {
  it('totals money per plan and per method, and exports payments as a spreadsheet for staff', async () => {
    const o = await operator('rep-a');
    const daily = await createPlan(o, 'Daily', 1000);
    const weekly = await createPlan(o, 'Weekly', 3000);
    const customer = (await o.api.post('/v1/customers', { phone: '0772700040' })).json();
    const cash = await o.api.post('/v1/payments', { customerId: customer.id, planId: daily, method: 'cash', notify: false, note: 'paid, at counter' });
    expect(cash.statusCode).toBe(201);
    expect((await o.api.post('/v1/payments', { customerId: customer.id, planId: weekly, method: 'manual', notify: false })).statusCode).toBe(201);

    // A pending mobile money payment is not revenue yet.
    await ctx.db.query(
      `insert into payments (tenant_id, customer_id, plan_id, provider, amount, currency)
       values ($1, $2, $3, 'mtn_momo', 1000, 'UGX')`,
      [o.tenantId, customer.id, daily],
    );
    const other = await operator('rep-b');
    const otherPlan = await createPlan(other, 'Daily', 1000);
    const otherCustomer = (await other.api.post('/v1/customers', { phone: '0772700041' })).json();
    await other.api.post('/v1/payments', { customerId: otherCustomer.id, planId: otherPlan, notify: false });

    const byPlan = (await o.api.get('/v1/reports/revenue-by-plan?days=30')).json();
    expect(byPlan.currency).toBe('UGX');
    expect(byPlan.rows).toEqual([
      { plan: 'Weekly', payments: 1, revenue: 3000 },
      { plan: 'Daily', payments: 1, revenue: 1000 },
    ]);

    const byMethod = (await o.api.get('/v1/reports/revenue-by-method?days=30')).json();
    expect(byMethod.rows).toEqual([
      { method: 'manual', payments: 1, revenue: 3000 },
      { method: 'cash', payments: 1, revenue: 1000 },
    ]);

    const csv = await o.api.get('/v1/reports/payments.csv?days=30&status=succeeded');
    expect(csv.statusCode).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(String(csv.headers['content-disposition'])).toContain('payments-rep-a-30d.csv');
    const lines = csv.body.split('\r\n');
    expect(lines[0]).toBe('Recorded at (EAT),Paid at (EAT),Receipt,Customer phone,Plan,Method,Status,Amount,Currency,Recorded by,Note');
    expect(lines).toHaveLength(4); // header, two payments, trailing newline
    expect(lines[1]).toContain('R-000002');
    expect(lines[1]).toContain('256772700040');
    expect(lines[1]).toContain('manual');
    expect(lines[1]).toContain('Owner');
    expect(lines[2]).toContain('R-000001');
    expect(lines[2]).toContain('"paid, at counter"');
    expect(csv.body).not.toContain('256772700041'); // another operator's customer

    expect((await o.api.get('/v1/reports/revenue-by-plan?days=3')).statusCode).toBe(400);

    // The investor (viewer) may see totals, but not the file with customer phone numbers.
    await o.api.post('/v1/staff', { email: 'inv@rep-a.test', name: 'Investor', role: 'viewer', password: 'a-long-password-1' });
    const viewer = client(ctx.app, { token: await login(ctx.app, 'rep-a', 'inv@rep-a.test', 'a-long-password-1') });
    expect((await viewer.get('/v1/reports/revenue-by-plan?days=30')).statusCode).toBe(200);
    expect((await viewer.get('/v1/reports/revenue-by-method?days=30')).statusCode).toBe(200);
    expect((await viewer.get('/v1/reports/payments.csv?days=30')).statusCode).toBe(403);
  });
});