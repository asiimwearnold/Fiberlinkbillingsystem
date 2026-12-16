import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { client, createTestApp, login, makeTenant } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let reloadFile: string;

beforeAll(async () => {
  reloadFile = join(await mkdtemp(join(tmpdir(), 'reload-')), 'state', 'radius-reload');
  ctx = await createTestApp({ radiusReloadFile: reloadFile });
  // FreeRADIUS's own client table, as the installer creates it.
  await ctx.db.exec(`create table nas (id serial primary key, nasname text not null, shortname text, type text default 'other',
    ports int, secret text not null, server text, community text, description text)`);
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

async function operator(slug: string) {
  const t = await makeTenant(ctx.app, slug);
  return { ...t, slug, api: client(ctx.app, { token: await login(ctx.app, slug, t.email) }) };
}

describe('sites and routers', () => {
  it('registers a router: secret shown once, FreeRADIUS told, reload requested, commands ready to paste', async () => {
    const o = await operator('rt-basic');
    const site = (await o.api.post('/v1/sites', { name: 'Bakuli hub', notes: 'Roof of the plaza' })).json();
    const res = await o.api.post('/v1/routers', { name: 'Bakuli main', nasIp: '10.77.0.2', siteId: site.id });
    expect(res.statusCode).toBe(201);
    const made = res.json();
    expect(made.secret).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(made.radiusApplied).toBe(true);
    expect(made.reloadRequested).toBe(true);
    expect(made.commands).toContain(`secret="${made.secret}"`);
    expect(made.commands).toContain('address=10.77.0.1');
    expect(made.commands).toContain('src-address=10.77.0.2');
    expect(made.commands).toContain('radius-default-domain=rt-basic.wifi');

    const nas = (await ctx.db.query<any>(`select * from nas where nasname = '10.77.0.2'`)).rows;
    expect(nas).toHaveLength(1);
    expect(nas[0].secret).toBe(made.secret);
    expect(nas[0].description).toBe('tenant:rt-basic');
    expect(await readFile(reloadFile, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const list = (await o.api.get('/v1/routers')).json();
    expect(list.routers).toHaveLength(1);
    expect(list.routers[0]).toMatchObject({ name: 'Bakuli main', nasIp: '10.77.0.2', site: 'Bakuli hub' });
    expect(JSON.stringify(list)).not.toContain(made.secret); // never readable again
    expect(list.realm).toBe('rt-basic.wifi');
  });

  it('keeps one router address from being claimed twice, even by another operator', async () => {
    const a = await operator('rt-a');
    const b = await operator('rt-b');
    expect((await a.api.post('/v1/routers', { name: 'R1', nasIp: '10.77.0.20' })).statusCode).toBe(201);
    const dup = await b.api.post('/v1/routers', { name: 'R1', nasIp: '10.77.0.20' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('router_ip_taken');
    const sameName = await a.api.post('/v1/routers', { name: 'R1', nasIp: '10.77.0.21' });
    expect(sameName.statusCode).toBe(409);
    expect(sameName.json().error.code).toBe('router_name_taken');
  });

  it('rejects addresses that cannot be a router', async () => {
    const o = await operator('rt-bad');
    for (const nasIp of ['not-an-ip', '127.0.0.1', '0.0.0.0', '224.0.0.1', '10.77.0.999', '']) {
      const r = await o.api.post('/v1/routers', { name: 'X', nasIp });
      expect(r.statusCode, nasIp).toBe(400);
    }
  });

  it('cannot attach a router to another operator\'s site', async () => {
    const a = await operator('rt-site-a');
    const b = await operator('rt-site-b');
    const site = (await a.api.post('/v1/sites', { name: 'Private' })).json();
    const r = await b.api.post('/v1/routers', { name: 'Sneaky', nasIp: '10.77.0.30', siteId: site.id });
    expect(r.statusCode).toBe(404);
  });

  it('rotates a secret, and removing a router removes only its own FreeRADIUS entry', async () => {
    const o = await operator('rt-rotate');
    const other = await operator('rt-other');
    const mine = (await o.api.post('/v1/routers', { name: 'Mine', nasIp: '10.77.0.40' })).json();
    await other.api.post('/v1/routers', { name: 'Theirs', nasIp: '10.77.0.41' });
    const id = (await o.api.get('/v1/routers')).json().routers[0].id;

    const rotated = (await o.api.post(`/v1/routers/${id}/rotate-secret`)).json();
    expect(rotated.secret).not.toBe(mine.secret);
    expect((await ctx.db.query<any>(`select secret from nas where nasname = '10.77.0.40'`)).rows[0].secret).toBe(rotated.secret);

    // Someone else cannot touch it.
    expect((await other.api.del(`/v1/routers/${id}`)).statusCode).toBe(404);
    expect((await other.api.post(`/v1/routers/${id}/rotate-secret`)).statusCode).toBe(404);

    expect((await o.api.del(`/v1/routers/${id}`)).statusCode).toBe(200);
    expect((await ctx.db.query(`select 1 from nas where nasname = '10.77.0.40'`)).rowCount).toBe(0);
    expect((await ctx.db.query(`select 1 from nas where nasname = '10.77.0.41'`)).rowCount).toBe(1);
    expect((await o.api.get('/v1/routers')).json().routers).toEqual([]);
  });

  it('deleting a site keeps its routers', async () => {
    const o = await operator('rt-delsite');
    const site = (await o.api.post('/v1/sites', { name: 'Old' })).json();
    await o.api.post('/v1/routers', { name: 'R', nasIp: '10.77.0.50', siteId: site.id });
    expect((await o.api.del(`/v1/sites/${site.id}`)).statusCode).toBe(200);
    const routers = (await o.api.get('/v1/routers')).json().routers;
    expect(routers).toHaveLength(1);
    expect(routers[0].site).toBeNull();
  });

  it('is for owners and managers only, and never for API keys', async () => {
    const o = await operator('rt-roles');
    for (const role of ['manager', 'support', 'agent', 'viewer']) {
      await o.api.post('/v1/staff', { email: `${role}@rt-roles.test`, name: role, role, password: 'a-long-password-1' });
    }
    const as = async (role: string) => client(ctx.app, { token: await login(ctx.app, 'rt-roles', `${role}@rt-roles.test`, 'a-long-password-1') });
    expect((await (await as('manager')).get('/v1/routers')).statusCode).toBe(200);
    for (const role of ['support', 'agent', 'viewer']) expect((await (await as(role)).get('/v1/routers')).statusCode, role).toBe(403);
    expect((await o.api.post('/v1/api-keys', { name: 'k', scopes: ['routers:manage'] })).statusCode).toBe(400);
  });

  it('records who did what, without recording the secret', async () => {
    const o = await operator('rt-audit');
    const made = (await o.api.post('/v1/routers', { name: 'Audited', nasIp: '10.77.0.60' })).json();
    const entries = (await o.api.get('/v1/audit')).json().entries;
    expect(entries.map((e: any) => e.action)).toContain('router.create');
    expect(JSON.stringify(entries)).not.toContain(made.secret);
  });

  it('puts registered router names on the Traffic report', async () => {
    const o = await operator('rt-traffic');
    const site = (await o.api.post('/v1/sites', { name: 'Hub' })).json();
    await o.api.post('/v1/routers', { name: 'Hub router', nasIp: '10.77.0.70', siteId: site.id });
    const cust = (await o.api.post('/v1/customers', { phone: '0772900001' })).json();
    await ctx.db.exec(`create table if not exists radacct (username text, nasipaddress text, framedipaddress text,
      acctstarttime timestamptz, acctupdatetime timestamptz, acctstoptime timestamptz, acctsessiontime bigint,
      acctinputoctets bigint, acctoutputoctets bigint)`);
    await ctx.db.query(
      `insert into radacct values ($1, '10.77.0.70', '10.10.0.9', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 1000, 2000)`,
      [`${cust.phone}@rt-traffic.wifi`],
    );
    const report = (await o.api.get('/v1/reports/traffic')).json();
    expect(report.routers[0]).toMatchObject({ nasIp: '10.77.0.70', name: 'Hub router', site: 'Hub' });
    // The list shows when the router last reported.
    const list = (await o.api.get('/v1/routers')).json().routers;
    expect(list[0].lastSeen).toBeTruthy();
  });
});
