import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createPendingPayment, settlePayment } from '../src/domain/payments.js';
import { client, createTestApp, login, makeTenant } from './helpers.js';

let app: FastifyInstance;
let db: Db;
let webRoot: string;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), 'web-'));
  await mkdir(join(webRoot, 'assets'));
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>welcome</title>');
  await writeFile(join(webRoot, 'admin.html'), '<!doctype html><title>admin</title>');
  await writeFile(join(webRoot, 'portal.html'), '<!doctype html><title>portal</title>');
  await writeFile(join(webRoot, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(join(webRoot, 'assets', 'app-abc123.js'), 'console.log(1)');
  ({ app, db } = await createTestApp({ webRoot }));
});
afterAll(async () => {
  await app.close();
  await db.close();
});

async function owner(slug: string) {
  const t = await makeTenant(app, slug);
  return { ...t, slug, api: client(app, { token: await login(app, slug, t.email) }) };
}

describe('/v1/me', () => {
  it('tells the dashboard who is signed in and what they may do', async () => {
    const o = await owner('me-test');
    const me = (await o.api.get('/v1/me')).json();
    expect(me.role).toBe('owner');
    expect(me.tenant).toEqual({ name: 'me-test WiFi', slug: 'me-test' });
    expect(me.permissions).toContain('settings:manage');

    await o.api.post('/v1/staff', { email: 'v@me-test.test', name: 'V', role: 'viewer', password: 'a-long-password-1' });
    const viewer = client(app, { token: await login(app, 'me-test', 'v@me-test.test', 'a-long-password-1') });
    const vme = (await viewer.get('/v1/me')).json();
    expect(vme.role).toBe('viewer');
    expect(vme.permissions).toEqual(['reports:read']);

    expect((await app.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
  });
});

describe('customer list', () => {
  it('lets operators assign unique subscriber account IDs', async () => {
    const o = await owner('account-id');
    const customer = await o.api.post('/v1/customers', {
      phone: '0772400090',
      accountId: 'Fiber45723',
    });
    expect(customer.statusCode).toBe(201);
    expect(customer.json().accountId).toBe('fiber45723');

    const second = await o.api.post('/v1/customers', { phone: '0772400091' });
    const duplicate = await o.api.patch(`/v1/customers/${second.json().id}`, { accountId: 'FIBER45723' });
    expect(duplicate.statusCode).toBe(409);

    const changed = await o.api.patch(`/v1/customers/${second.json().id}`, { accountId: 'fiber45724' });
    expect(changed.json().accountId).toBe('fiber45724');
  });

  it('shows each customer\'s current plan and searches by phone or name', async () => {
    const o = await owner('cust-list');
    const planId = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json().id;
    const a = (await o.api.post('/v1/customers', { phone: '0772400001', name: 'Alice Nakato' })).json();
    await o.api.post('/v1/customers', { phone: '0772400002', name: 'Brian Okello' });
    await o.api.post(`/v1/customers/${a.id}/subscriptions`, { planId });

    const all = (await o.api.get('/v1/customers')).json().customers;
    expect(all).toHaveLength(2);
    const alice = all.find((c: any) => c.phone === '256772400001');
    expect(alice.activePlan).toBe('Daily');
    expect(alice.activeUntil).toBeTruthy();
    expect(all.find((c: any) => c.phone === '256772400002').activePlan).toBeNull();

    expect((await o.api.get('/v1/customers?q=brian')).json().customers.map((c: any) => c.phone)).toEqual(['256772400002']);
    expect((await o.api.get('/v1/customers?q=0772400001')).json().customers.map((c: any) => c.phone)).toEqual(['256772400001']);
    expect((await o.api.get('/v1/customers?q=nobody')).json().customers).toEqual([]);
  });
});

describe('daily revenue', () => {
  it('returns one row per day, with today\'s sales, and is readable by the investor view only within reports', async () => {
    const o = await owner('revenue');
    const planId = (await o.api.post('/v1/plans', { name: 'Weekly', price: 5000, durationMinutes: 10080 })).json().id;
    const c = (await o.api.post('/v1/customers', { phone: '0772400010' })).json();
    const pay = await createPendingPayment(db, o.tenantId, c.id, planId, 'mtn_momo', 'ref-rev-1');
    await settlePayment(db, pay, { providerRef: 'ref-rev-1' });

    const res = (await o.api.get('/v1/reports/revenue-daily?days=14')).json();
    expect(res.days).toHaveLength(14);
    expect(res.days.reduce((n: number, d: any) => n + d.amount, 0)).toBe(5000);
    expect(res.days[13].amount).toBe(5000); // today, in East Africa Time
    expect(res.days[0].date < res.days[13].date).toBe(true);

    await o.api.post('/v1/staff', { email: 'v@revenue.test', name: 'V', role: 'viewer', password: 'a-long-password-1' });
    await o.api.post('/v1/staff', { email: 'a@revenue.test', name: 'A', role: 'agent', password: 'a-long-password-1' });
    const viewer = client(app, { token: await login(app, 'revenue', 'v@revenue.test', 'a-long-password-1') });
    const agent = client(app, { token: await login(app, 'revenue', 'a@revenue.test', 'a-long-password-1') });
    expect((await viewer.get('/v1/reports/revenue-daily')).statusCode).toBe(200);
    expect((await agent.get('/v1/reports/revenue-daily')).statusCode).toBe(403);
    expect((await o.api.get('/v1/reports/revenue-daily?days=3')).statusCode).toBe(400);
  });
});

describe('FreeRADIUS traffic report', () => {
  it('waits for accounting, then scopes detected routers and usage to the tenant', async () => {
    const o = await owner('traffic-a');
    const initial = (await o.api.get('/v1/reports/traffic')).json();
    expect(initial.state).toBe('setup_required');
    expect(initial.detectedRouters).toBe(0);
    await o.api.post('/v1/customers', { phone: '0772000001' });
    await o.api.post('/v1/customers', { phone: '0772000002' });
    const other = await owner('traffic-b');
    await other.api.post('/v1/customers', { phone: '0772000003' });

    await db.exec(`create table radacct (
      username text not null,
      nasipaddress text,
      framedipaddress text,
      acctstarttime timestamptz not null,
      acctupdatetime timestamptz,
      acctstoptime timestamptz,
      acctsessiontime bigint,
      acctinputoctets bigint,
      acctoutputoctets bigint,
      acctinputgigawords bigint,
      acctoutputgigawords bigint
    )`);
    await db.query(
      `insert into radacct values
        ($1, $2, $3, now() - interval '5 minutes', now() - interval '1 minute', null, 300, 50, 100, 1, 0),
        ($4, $5, $6, now() - interval '1 day', now() - interval '23 hours', now() - interval '23 hours', 3600, 20, 30, 0, 0),
        ($7, $8, $9, now() - interval '2 minutes', now() - interval '1 minute', null, 60, 9000, 9000, 0, 0)`,
      [
        '256772000001@traffic-a.wifi',
        '10.10.0.1',
        '10.20.0.1',
        '256772000002@traffic-a.wifi',
        '10.10.0.2',
        '10.20.0.2',
        '256772000003@traffic-b.wifi',
        '10.10.0.99',
        '10.20.0.99',
      ],
    );

    const report = (await o.api.get('/v1/reports/traffic')).json();
    expect(report).toMatchObject({
      state: 'ready',
      openSessions: 1,
      sessions30d: 2,
      trafficBytes30d: 4_294_967_496,
      detectedRouters: 2,
    });
    expect(report.routers.map((r: any) => r.nasIp).sort()).toEqual(['10.10.0.1', '10.10.0.2']);
    expect(report.routers.find((r: any) => r.nasIp === '10.10.0.1').recentlySeen).toBe(true);
    expect(report.recentSessions.map((s: any) => s.username).sort()).toEqual([
      '256772000001@traffic-a.wifi',
      '256772000002@traffic-a.wifi',
    ]);

    await o.api.post('/v1/staff', { email: 'v@traffic-a.test', name: 'Viewer', role: 'viewer', password: 'a-long-password-1' });
    const viewer = client(app, { token: await login(app, 'traffic-a', 'v@traffic-a.test', 'a-long-password-1') });
    expect((await viewer.get('/v1/reports/traffic')).statusCode).toBe(403);
    await db.exec('drop table radacct');
  });

  it('reports an incomplete FreeRADIUS schema instead of failing the dashboard', async () => {
    const o = await owner('traffic-schema');
    await db.exec('create table radacct (username text)');
    const report = (await o.api.get('/v1/reports/traffic')).json();
    expect(report.state).toBe('schema_incomplete');
    expect(report.missingColumns).toContain('nasipaddress');
  });
});

describe('serving the dashboard and portal', () => {
  it('serves the right page for each area and caches assets', async () => {
    expect((await app.inject({ url: '/admin' })).body).toContain('<title>admin</title>');
    expect((await app.inject({ url: '/admin/customers' })).body).toContain('<title>admin</title>');
    expect((await app.inject({ url: '/p/bakuli' })).body).toContain('<title>portal</title>');
    expect((await app.inject({ url: '/p/bakuli/anything/else' })).body).toContain('<title>portal</title>');
    const page = await app.inject({ url: '/admin' });
    expect(page.headers['cache-control']).toBe('no-cache');

    const asset = await app.inject({ url: '/assets/app-abc123.js' });
    expect(asset.statusCode).toBe(200);
    expect(String(asset.headers['cache-control'])).toContain('immutable');

    const root = await app.inject({ url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain('<title>welcome</title>');
    expect(root.headers['cache-control']).toBe('no-cache');
    expect((await app.inject({ url: '/favicon.svg' })).statusCode).toBe(200);
  });

  it('still answers unknown API paths with JSON, and sends strict security headers', async () => {
    const missing = await app.inject({ url: '/v1/does-not-exist' });
    expect(missing.statusCode).toBe(404);
    const csp = String((await app.inject({ url: '/admin' })).headers['content-security-policy']);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
  });
});
