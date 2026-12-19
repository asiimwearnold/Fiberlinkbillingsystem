import { createHmac } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildCoaRateLimitRequest, buildDisconnectRequest, sendRadiusRequest } from '../src/domain/coa.js';
import { enforceDataCaps } from '../src/domain/fup.js';
import { advanceSubscriptions } from '../src/domain/subscriptions.js';
import { client, createTestApp, login, makeTenant } from './helpers.js';

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

async function operator(ctx: Ctx, slug: string) {
  const t = await makeTenant(ctx.app, slug);
  const api = client(ctx.app, { token: await login(ctx.app, slug, t.email) });
  return { ...t, slug, api };
}

const radcheck = async (ctx: Ctx, username: string) =>
  Object.fromEntries(
    (await ctx.db.query<{ attribute: string; value: string }>('select attribute, value from radcheck where username = $1', [username])).rows.map(
      (r) => [r.attribute, r.value],
    ),
  );

const radreply = async (ctx: Ctx, username: string) =>
  Object.fromEntries(
    (await ctx.db.query<{ attribute: string; value: string }>('select attribute, value from radreply where username = $1', [username])).rows.map(
      (r) => [r.attribute, r.value],
    ),
  );

/** Signs a customer in through the portal's SMS code and returns their portal token. */
async function portalToken(ctx: Ctx, slug: string, phoneLocal: string) {
  const phone = `256${phoneLocal.replace(/\D/g, '').replace(/^0/, '')}`;
  expect((await ctx.app.inject({ method: 'POST', url: `/portal/${slug}/otp/request`, payload: { phone: phoneLocal } })).statusCode).toBe(200);
  const code = ctx.sms.lastCode(phone);
  const verified = await ctx.app.inject({ method: 'POST', url: `/portal/${slug}/otp/verify`, payload: { phone: phoneLocal, code } });
  expect(verified.statusCode).toBe(200);
  return verified.json().token as string;
}

async function withApp(fn: (ctx: Ctx) => Promise<void>) {
  const ctx = await createTestApp();
  try {
    await fn(ctx);
  } finally {
    await ctx.app.close();
    await ctx.db.close();
  }
}

const RADACCT = `create table radacct (
  username text not null,
  nasipaddress text,
  framedipaddress text,
  callingstationid text,
  acctsessionid text,
  acctstarttime timestamptz not null,
  acctupdatetime timestamptz,
  acctstoptime timestamptz,
  acctsessiontime bigint,
  acctinputoctets bigint,
  acctoutputoctets bigint
)`;

const nextPort = (server: ReturnType<typeof createSocket>) =>
  new Promise<number>((resolve) => {
    server.bind(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });

describe('Session-Timeout and the grace window', () => {
  it('writes the paid time so FreeRADIUS can send Session-Timeout and reject when it is used up', async () => {
    await withApp(async (ctx) => {
      const o = await operator(ctx, 'sess-cap');
      const plan = (await o.api.post('/v1/plans', { name: 'Hourly', price: 500, durationMinutes: 60, rateLimit: '2M/2M' })).json();
      expect(plan).toMatchObject({ graceMinutes: 0, throttleRate: null });
      const customer = (await o.api.post('/v1/customers', { phone: '0772600001' })).json();
      expect((await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id })).statusCode).toBe(201);
      const check = await radcheck(ctx, '256772600001@sess-cap.wifi');
      expect(check['Billing-Session-Cap']).toBe('3600');
      expect(check['Expiration']).toBeDefined();
      expect((await radreply(ctx, '256772600001@sess-cap.wifi'))['Mikrotik-Rate-Limit']).toBe('2M/2M');
    });
  });

  it('keeps slow WiFi after a plan ends, lets a new plan end grace, and cuts access when grace runs out', async () => {
    await withApp(async (ctx) => {
      const o = await operator(ctx, 'grace-a');
      const plan = (
        await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 60, rateLimit: '2M/2M', graceMinutes: 60 })
      ).json();
      const customer = (await o.api.post('/v1/customers', { phone: '0772600002' })).json();
      const sub = (await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id })).json();
      const user = '256772600002@grace-a.wifi';

      const justAfter = new Date(new Date(sub.expiresAt).getTime() + 60_000);
      expect(await advanceSubscriptions(ctx.db, justAfter)).toEqual({ expired: 1, promoted: 0 });
      const inGrace = (
        await ctx.db.query<{ status: string; grace_until: Date }>('select status, grace_until from subscriptions where id = $1', [sub.id])
      ).rows[0]!;
      expect(inGrace.status).toBe('grace');
      expect(new Date(inGrace.grace_until).getTime()).toBe(new Date(sub.expiresAt).getTime() + 60 * 60_000);

      const graceCheck = await radcheck(ctx, user);
      expect(graceCheck['Cleartext-Password']).toBeDefined();
      expect(graceCheck['Billing-Session-Cap']).toBeUndefined();
      expect(graceCheck['Billing-Data-Cap']).toBeUndefined();
      expect((await radreply(ctx, user))['Mikrotik-Rate-Limit']).toBe('256k/256k');

      // The customer sees the grace window on the portal.
      const token = await portalToken(ctx, o.slug, '0772600002');
      const me = await ctx.app.inject({
        method: 'GET',
        url: `/portal/${o.slug}/me`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.json().subscriptions).toMatchObject([{ id: sub.id, status: 'grace', plan: 'Daily' }]);
      expect(me.json().subscriptions[0].graceUntil).toBeTruthy();

      // Buying again ends grace and restores full speed.
      const again = await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id });
      expect(again.statusCode).toBe(201);
      expect((await ctx.db.query<{ status: string }>('select status from subscriptions where id = $1', [sub.id])).rows[0]!.status).toBe(
        'expired',
      );
      expect((await radreply(ctx, user))['Mikrotik-Rate-Limit']).toBe('2M/2M');
      expect((await radcheck(ctx, user))['Billing-Session-Cap']).toBe('3600');

      // When that plan's own grace window also runs out, access is removed completely.
      const afterGrace = new Date(new Date(again.json().expiresAt).getTime() + 61 * 60_000);
      expect(await advanceSubscriptions(ctx.db, afterGrace)).toEqual({ expired: 1, promoted: 0 });
      expect(await radcheck(ctx, user)).toEqual({});
      expect(await radreply(ctx, user)).toEqual({});
    });
  });

  it('expires a grace window that runs out, and lets a queued plan take over instead of grace', async () => {
    await withApp(async (ctx) => {
      const o = await operator(ctx, 'grace-b');
      const gracePlan = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 60, graceMinutes: 30 })).json();
      const plainPlan = (await o.api.post('/v1/plans', { name: 'Evening', price: 500, durationMinutes: 60, rateLimit: '3M/3M' })).json();

      const lone = (await o.api.post('/v1/customers', { phone: '0772600003' })).json();
      const loneSub = (await o.api.post(`/v1/customers/${lone.id}/subscriptions`, { planId: gracePlan.id })).json();
      const t1 = new Date(new Date(loneSub.expiresAt).getTime() + 60_000);
      expect(await advanceSubscriptions(ctx.db, t1)).toEqual({ expired: 1, promoted: 0 });
      expect((await radcheck(ctx, '256772600003@grace-b.wifi'))['Cleartext-Password']).toBeDefined();
      const t2 = new Date(new Date(loneSub.expiresAt).getTime() + 31 * 60_000);
      expect(await advanceSubscriptions(ctx.db, t2)).toEqual({ expired: 1, promoted: 0 });
      expect(await radcheck(ctx, '256772600003@grace-b.wifi')).toEqual({});

      // A queued plan starts when the first one ends: no grace window for the first plan.
      const queued = (await o.api.post('/v1/customers', { phone: '0772600004' })).json();
      const first = (await o.api.post(`/v1/customers/${queued.id}/subscriptions`, { planId: gracePlan.id })).json();
      const second = (await o.api.post(`/v1/customers/${queued.id}/subscriptions`, { planId: plainPlan.id })).json();
      expect(second.status).toBe('queued');
      const t3 = new Date(new Date(first.expiresAt).getTime() + 60_000);
      expect(await advanceSubscriptions(ctx.db, t3)).toEqual({ expired: 1, promoted: 1 });
      const rows = (
        await ctx.db.query<{ id: string; status: string }>('select id, status from subscriptions where customer_id = $1 order by starts_at', [
          queued.id,
        ])
      ).rows;
      expect(rows.map((r) => r.status)).toEqual(['expired', 'active']);
      expect((await radreply(ctx, '256772600004@grace-b.wifi'))['Mikrotik-Rate-Limit']).toBe('3M/3M');
    });
  });
});

describe('fair-use throttling after a data cap', () => {
  it('requires a slow speed above 4000 MB, counts those plans in the app, and lowers the speed once reached', async () => {
    await withApp(async (ctx) => {
      const o = await operator(ctx, 'fup-a');
      expect((await o.api.post('/v1/plans', { name: 'Too big', price: 1000, durationMinutes: 60, dataCapMb: 5000 })).statusCode).toBe(400);
      expect(
        (await o.api.post('/v1/plans', { name: 'Bad speed', price: 1000, durationMinutes: 60, dataCapMb: 5000, throttleRate: 'fast' })).statusCode,
      ).toBe(400);
      const plan = await o.api.post('/v1/plans', {
        name: 'Big 5GB',
        price: 5000,
        durationMinutes: 60,
        rateLimit: '5M/5M',
        dataCapMb: 5000,
        throttleRate: '1M/1M',
      });
      expect(plan.statusCode).toBe(201);
      expect(plan.json()).toMatchObject({ dataCapMb: 5000, throttleRate: '1M/1M' });

      const small = (
        await o.api.post('/v1/plans', { name: 'Small 100MB', price: 500, durationMinutes: 60, rateLimit: '3M/3M', dataCapMb: 100 })
      ).json();
      const customer = (await o.api.post('/v1/customers', { phone: '0772600010' })).json();
      const sub = (await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.json().id })).json();
      const smallCustomer = (await o.api.post('/v1/customers', { phone: '0772600011' })).json();
      await o.api.post(`/v1/customers/${smallCustomer.id}/subscriptions`, { planId: small.id });

      const user = '256772600010@fup-a.wifi';
      // A plan with a slow speed is counted by the app, so the router's 32-bit counter is not used.
      const start = await radcheck(ctx, user);
      expect(start['Billing-Data-Cap']).toBeUndefined();
      expect(start['Billing-Session-Cap']).toBe('3600');
      expect((await radreply(ctx, user))['Mikrotik-Rate-Limit']).toBe('5M/5M');
      // Plans without a slow speed keep the router's own counter.
      expect((await radcheck(ctx, '256772600011@fup-a.wifi'))['Billing-Data-Cap']).toBe(String(100 * 1024 * 1024));

      // Move the plan ten minutes into the past so the session below counts towards it.
      await ctx.db.query(
        "update subscriptions set starts_at = starts_at - interval '10 minutes', expires_at = expires_at - interval '10 minutes' where id = $1",
        [sub.id],
      );
      await ctx.db.exec(RADACCT);
      try {
        await ctx.db.query(
          `insert into radacct (username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime, acctsessiontime, acctinputoctets, acctoutputoctets)
           values ($1, '10.77.0.10', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 500000000, 100000000)`,
          [user],
        );
        expect(await enforceDataCaps(ctx.db)).toMatchObject({ throttled: 0 });

        // Push the customer past 5000 MB.
        await ctx.db.query('update radacct set acctinputoctets = 1000000000, acctoutputoctets = 4500000000 where username = $1', [user]);
        const first = await enforceDataCaps(ctx.db);
        expect(first.throttled).toBe(1);
        const applied = (
          await ctx.db.query<{ data_cap_applied_at: Date | null }>('select data_cap_applied_at from subscriptions where id = $1', [sub.id])
        ).rows[0]!;
        expect(applied.data_cap_applied_at).not.toBeNull();
        expect((await radreply(ctx, user))['Mikrotik-Rate-Limit']).toBe('1M/1M');
        expect((await radcheck(ctx, user))['Billing-Session-Cap']).toBe('3600');
        const audits = await ctx.db.query<{ n: number }>(
          "select count(*)::int as n from audit_log where tenant_id = $1 and action = 'subscription.throttled'",
          [o.tenantId],
        );
        expect(audits.rows[0]!.n).toBe(1);

        // Running it again does nothing; the limit is applied once per plan period.
        expect(await enforceDataCaps(ctx.db)).toMatchObject({ throttled: 0 });
      } finally {
        await ctx.db.exec('drop table radacct');
      }
    });
  });
});

describe('RADIUS CoA packets and requests', () => {
  it('builds Disconnect and CoA packets with a valid Message-Authenticator', () => {
    const secret = 'shared-secret';
    const packet = buildDisconnectRequest(
      7,
      { userName: '256772600020@coa-a.wifi', acctSessionId: 'sess-1', callingStationId: 'AA:BB:CC:DD:EE:01' },
      secret,
    );
    expect(packet.readUInt8(0)).toBe(40);
    expect(packet.readUInt8(1)).toBe(7);
    expect(packet.readUInt16BE(2)).toBe(packet.length);
    expect(packet.subarray(4, 20).equals(Buffer.alloc(16))).toBe(false);
    // Attributes start with User-Name (type 1).
    expect(packet.readUInt8(20)).toBe(1);
    expect(packet.subarray(22, 22 + packet.readUInt8(21) - 2).toString()).toBe('256772600020@coa-a.wifi');
    // Message-Authenticator is the last attribute and is an HMAC-MD5 of the packet with it zeroed.
    const maStart = packet.length - 18;
    expect(packet.readUInt8(maStart)).toBe(80);
    expect(packet.readUInt8(maStart + 1)).toBe(18);
    const given = packet.subarray(maStart + 2, maStart + 18);
    const zeroed = Buffer.from(packet);
    zeroed.fill(0, maStart + 2, maStart + 18);
    expect(given.equals(createHmac('md5', secret).update(zeroed).digest())).toBe(true);

    const coa = buildCoaRateLimitRequest(9, { userName: 'u@x.wifi', acctSessionId: 's2' }, '1M/1M', secret);
    expect(coa.readUInt8(0)).toBe(43);
    // Vendor-Specific attribute (26) with vendor 14988 (MikroTik), type 8, value "1M/1M".
    const vsa = coa.indexOf(Buffer.from([26, 13, 0, 0, 0x3a, 0x8c, 8, 7]), 20);
    expect(vsa).toBeGreaterThan(0);
    expect(coa.subarray(vsa + 8, vsa + 13).toString()).toBe('1M/1M');
  });

  it('sends a request over UDP and treats an ACK as success, a NAK or silence as failure', async () => {
    const server = createSocket('udp4');
    let mode: 'ack' | 'nak' | 'silent' = 'ack';
    const received: Buffer[] = [];
    server.on('message', (msg, rinfo) => {
      received.push(msg);
      if (mode === 'silent') return;
      const reply = Buffer.alloc(20);
      reply.writeUInt8(mode === 'ack' ? 41 : 42, 0);
      reply.writeUInt8(msg.readUInt8(1), 1);
      reply.writeUInt16BE(20, 2);
      server.send(reply, 0, reply.length, rinfo.port, rinfo.address);
    });
    const port = await nextPort(server);
    try {
      const ack = await sendRadiusRequest({
        host: '127.0.0.1',
        port,
        packet: buildDisconnectRequest(3, { userName: 'u@x.wifi' }, 'secret'),
        timeoutMs: 800,
        expectCodes: [41],
      });
      expect(ack).toEqual({ ok: true, code: 41 });
      expect(received).toHaveLength(1);
      expect(received[0]!.readUInt8(0)).toBe(40);

      mode = 'nak';
      const nak = await sendRadiusRequest({
        host: '127.0.0.1',
        port,
        packet: buildDisconnectRequest(4, { userName: 'u@x.wifi' }, 'secret'),
        timeoutMs: 800,
        expectCodes: [41],
      });
      expect(nak).toMatchObject({ ok: false, code: 42, reason: 'rejected' });

      mode = 'silent';
      const silent = await sendRadiusRequest({
        host: '127.0.0.1',
        port,
        packet: buildDisconnectRequest(5, { userName: 'u@x.wifi' }, 'secret'),
        timeoutMs: 150,
        expectCodes: [41],
      });
      expect(silent).toEqual({ ok: false, reason: 'timeout' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('disconnect endpoint with CoA switched on', () => {
  it('cuts the customer session now, and after a cancel, through a mock router', async () => {
    const server = createSocket('udp4');
    const received: Buffer[] = [];
    server.on('message', (msg, rinfo) => {
      received.push(msg);
      const reply = Buffer.alloc(20);
      reply.writeUInt8(41, 0);
      reply.writeUInt8(msg.readUInt8(1), 1);
      reply.writeUInt16BE(20, 2);
      server.send(reply, 0, reply.length, rinfo.port, rinfo.address);
    });
    const port = await nextPort(server);
    let ctx: Ctx | null = null;
    try {
      ctx = await createTestApp({ coa: { enabled: true, port, timeoutMs: 800 } });
      const o = await operator(ctx, 'coa-a');
      const plan = (await o.api.post('/v1/plans', { name: 'Hourly', price: 500, durationMinutes: 60 })).json();
      const customer = (await o.api.post('/v1/customers', { phone: '0772600020' })).json();
      const sub = (await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id })).json();
      await ctx.db.exec(`create table nas (nasname text primary key, shortname text, type text, secret text, description text)`);
      await ctx.db.exec(RADACCT);
      await ctx.db.query(`insert into nas values ('127.0.0.1', 'test-nas', 'other', 'router-secret', 'tenant:coa-a')`);
      await ctx.db.query(
        `insert into radacct (username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime, acctsessiontime,
                              acctinputoctets, acctoutputoctets, acctsessionid, callingstationid)
         values ('256772600020@coa-a.wifi', '127.0.0.1', now() - interval '5 minutes', now() - interval '1 minute', null,
                 240, 0, 0, 'sess-9', 'AA:BB:CC:DD:EE:09')`,
      );

      const res = await o.api.post(`/v1/customers/${customer.id}/disconnect`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ attempted: 1, acknowledged: 1, failed: 0, skipped: null });
      expect(received).toHaveLength(1);
      expect(received[0]!.readUInt8(0)).toBe(40);
      expect(received[0]!.includes(Buffer.from('256772600020@coa-a.wifi'))).toBe(true);
      expect(received[0]!.includes(Buffer.from('sess-9'))).toBe(true);
      expect(received[0]!.includes(Buffer.from('AA:BB:CC:DD:EE:09'))).toBe(true);
      expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('customer.disconnect');

      // Cancelling the plan also asks the router to cut the session.
      expect((await o.api.post(`/v1/subscriptions/${sub.id}/cancel`)).statusCode).toBe(200);
      expect(received).toHaveLength(2);
      expect(received[1]!.readUInt8(0)).toBe(40);
    } finally {
      if (ctx) {
        await ctx.app.close();
        await ctx.db.close();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // With instant disconnect switched off the endpoint says so instead of failing.
    const plain = await createTestApp();
    try {
      const o = await operator(plain, 'coa-off');
      await o.api.post('/v1/plans', { name: 'Hourly', price: 500, durationMinutes: 60 });
      const customer = (await o.api.post('/v1/customers', { phone: '0772600021' })).json();
      const res = await o.api.post(`/v1/customers/${customer.id}/disconnect`);
      expect(res.json()).toEqual({ attempted: 0, acknowledged: 0, failed: 0, skipped: 'disabled' });
    } finally {
      await plain.app.close();
      await plain.db.close();
    }
  });
});

describe('CoA configuration', () => {
  const base = {
    DATABASE_URL: 'postgres://example',
    JWT_SECRET: 'j'.repeat(40),
    PLATFORM_ADMIN_TOKEN: 'p'.repeat(30),
    SECRETS_KEY: Buffer.alloc(32, 5).toString('base64'),
  };

  it('is off by default and can be switched on with environment variables', () => {
    expect(loadConfig(base).coa).toEqual({ enabled: false, port: 3799, timeoutMs: 1500 });
    expect(loadConfig({ ...base, RADIUS_COA_ENABLED: 'true', RADIUS_COA_PORT: '3799', RADIUS_COA_TIMEOUT_MS: '900' }).coa).toEqual({
      enabled: true,
      port: 3799,
      timeoutMs: 900,
    });
    expect(() => loadConfig({ ...base, RADIUS_COA_PORT: 'not-a-port' })).toThrow(/RADIUS_COA_PORT/);
    expect(() => loadConfig({ ...base, RADIUS_COA_TIMEOUT_MS: '5' })).toThrow(/RADIUS_COA_TIMEOUT_MS/);
  });
});