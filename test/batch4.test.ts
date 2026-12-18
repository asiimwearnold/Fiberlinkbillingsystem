import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_CONFIG, client, createTestApp, login, makeTenant } from './helpers.js';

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

describe('hotspot QR link', () => {
  it('returns the portal link and renders a QR code for the chosen public address', async () => {
    const o = await operator('qr-link');
    const link = await o.api.get('/v1/portal-link');
    expect(link.statusCode).toBe(200);
    expect(link.json()).toMatchObject({
      slug: 'qr-link',
      portalPath: '/p/qr-link',
      suggestedBaseUrl: TEST_CONFIG.publicBaseUrl,
    });

    const qr = await o.api.get('/v1/portal-link/qr');
    expect(qr.statusCode).toBe(200);
    expect(qr.json().url).toBe('https://billing.example.test/p/qr-link');
    expect(qr.json().svg).toContain('<svg');

    const custom = await o.api.get(`/v1/portal-link/qr?base=${encodeURIComponent('https://wifi.example.com/')}`);
    expect(custom.statusCode).toBe(200);
    expect(custom.json().url).toBe('https://wifi.example.com/p/qr-link');
    expect((await o.api.get('/v1/portal-link/qr?base=not-a-url')).statusCode).toBe(400);

    await o.api.post('/v1/staff', { email: 'viewer@qr-link.test', name: 'Viewer', role: 'viewer', password: 'a-long-password-1' });
    const viewer = client(ctx.app, { token: await login(ctx.app, 'qr-link', 'viewer@qr-link.test', 'a-long-password-1') });
    expect((await viewer.get('/v1/portal-link')).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: 'GET', url: '/v1/portal-link' })).statusCode).toBe(401);
  });
});

describe('fiber installation requests', () => {
  it('accepts a request from the public page, lists it for staff and tracks status', async () => {
    const o = await operator('fiber-req');
    const other = await operator('fiber-other');
    const make = (payload: Record<string, unknown>) =>
      ctx.app.inject({ method: 'POST', url: '/portal/fiber-req/service-requests', payload });

    const made = await make({ phone: '0772800101', location: 'Bakuli, near the market', name: 'Alice', notes: '3 rooms' });
    expect(made.statusCode).toBe(201);
    expect(made.json().status).toBe('new');
    const stored = (
      await ctx.db.query<{ phone: string; name: string; location: string; notes: string; service: string }>(
        'select phone, name, location, notes, service from service_requests where id = $1',
        [made.json().id],
      )
    ).rows[0];
    expect(stored).toEqual({
      phone: '256772800101',
      name: 'Alice',
      location: 'Bakuli, near the market',
      notes: '3 rooms',
      service: 'fiber_installation',
    });

    const list = await o.api.get('/v1/service-requests');
    expect(list.statusCode).toBe(200);
    expect(list.json().requests).toHaveLength(1);
    expect(list.json().requests[0]).toMatchObject({ phone: '256772800101', status: 'new' });
    expect((await other.api.get('/v1/service-requests')).json().requests).toHaveLength(0);

    const updated = await o.api.patch(`/v1/service-requests/${made.json().id}`, { status: 'contacted' });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().status).toBe('contacted');
    expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('service_request.status');

    expect((await make({ phone: '0772800102', location: '' })).statusCode).toBe(400);
    expect((await make({ phone: 'not-a-phone', location: 'Bakuli' })).statusCode).toBe(400);
  });

  it('limits requests per phone per day and restricts staff endpoints by role', async () => {
    const o = await operator('fiber-limits');
    const make = (phone: string) =>
      ctx.app.inject({ method: 'POST', url: '/portal/fiber-limits/service-requests', payload: { phone, location: 'Area' } });
    for (let i = 0; i < 3; i++) expect((await make('0772800199')).statusCode).toBe(201);
    expect((await make('0772800199')).statusCode).toBe(429);
    expect((await make('0772800198')).statusCode).toBe(201);

    await o.api.post('/v1/staff', { email: 'ag@fiber-limits.test', name: 'Ag', role: 'agent', password: 'a-long-password-1' });
    await o.api.post('/v1/staff', { email: 'sup@fiber-limits.test', name: 'Sup', role: 'support', password: 'a-long-password-1' });
    const agent = client(ctx.app, { token: await login(ctx.app, 'fiber-limits', 'ag@fiber-limits.test', 'a-long-password-1') });
    const support = client(ctx.app, { token: await login(ctx.app, 'fiber-limits', 'sup@fiber-limits.test', 'a-long-password-1') });
    expect((await agent.get('/v1/service-requests')).statusCode).toBe(403);

    const id = (await support.get('/v1/service-requests')).json().requests[0].id;
    expect((await support.patch(`/v1/service-requests/${id}`, { status: 'closed' })).statusCode).toBe(200);
    expect((await support.patch(`/v1/service-requests/${id}`, { status: 'nonsense' })).statusCode).toBe(400);
  });
});
