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

type Operator = Awaited<ReturnType<typeof operator>>;

async function makeStaff(o: Operator, role: string, email: string, name = role[0]!.toUpperCase() + role.slice(1)) {
  const created = await o.api.post('/v1/staff', { email, name, role, password: 'a-long-password-1' });
  expect(created.statusCode).toBe(201);
  const row = (await ctx.db.query<{ id: string }>('select id from staff where tenant_id = $1 and email = $2', [o.tenantId, email])).rows[0]!;
  return {
    id: row.id,
    email,
    api: client(ctx.app, { token: await login(ctx.app, o.slug, email, 'a-long-password-1') }),
  };
}

describe('agent wallets and voucher pricing', () => {
  it('charges batch costs to the agent wallet, refunds a cancelled voucher, and keeps a statement', async () => {
    const o = await operator('agents-a');
    expect(
      (await o.api.post('/v1/plans', { name: 'Bad price', price: 500, durationMinutes: 60, agentPrice: 800 })).statusCode,
    ).toBe(400);
    const plan = (
      await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, agentPrice: 700 })
    ).json();
    expect(plan).toMatchObject({ price: 1000, agentPrice: 700 });

    const agent = await makeStaff(o, 'agent', 'ag@agents-a.test', 'Alice Agent');
    expect((await agent.api.get('/v1/agent/wallet')).json()).toMatchObject({
      staffId: agent.id,
      balance: 0,
      currency: 'UGX',
      entries: [],
      summary: { batches: 0, issued: 0, redeemed: 0, spent: 0, toppedUp: 0, redeemedValue: 0 },
    });

    // Without money in the wallet the batch is refused and nothing is created.
    const short = await agent.api.post('/v1/voucher-batches', { planId: plan.id, quantity: 2 });
    expect(short.statusCode).toBe(409);
    expect(short.json().error.code).toBe('insufficient_balance');
    expect(short.json().error.message).toContain('UGX 1400');
    expect((await o.api.get('/v1/vouchers')).json().vouchers).toHaveLength(0);

    // The owner tops up the wallet and sees the agent in the list.
    const topUp = await o.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 5000, note: 'cash at shop' });
    expect(topUp.statusCode).toBe(201);
    expect(topUp.json()).toMatchObject({
      staffId: agent.id,
      balance: 5000,
      entry: { kind: 'top_up', amount: 5000, note: 'cash at shop' },
    });
    const listed = (await o.api.get('/v1/agents')).json();
    expect(listed.currency).toBe('UGX');
    expect(listed.agents).toMatchObject([{ id: agent.id, name: 'Alice Agent', balance: 5000, vouchers: 0, active: true }]);
    expect((await o.api.get('/v1/audit')).json().entries.map((e: any) => e.action)).toContain('agent.wallet.adjust');

    // The agent creates a batch: 2 x 700 is taken from the wallet.
    const batch = await agent.api.post('/v1/voucher-batches', { planId: plan.id, quantity: 2 });
    expect(batch.statusCode).toBe(201);
    expect(batch.json()).toMatchObject({ unitCost: 700, totalCost: 1400, walletBalance: 3600 });
    const codes = batch.json().codes as string[];
    expect(codes).toHaveLength(2);
    const batchRow = (
      await ctx.db.query<{ unit_cost: number }>('select unit_cost from voucher_batches where id = $1', [batch.json().batchId])
    ).rows[0]!;
    expect(batchRow.unit_cost).toBe(700);

    let wallet = (await agent.api.get('/v1/agent/wallet')).json();
    expect(wallet).toMatchObject({ balance: 3600, summary: { batches: 1, issued: 2, redeemed: 0, spent: 1400, toppedUp: 5000 } });
    expect(wallet.entries[0]).toMatchObject({ kind: 'voucher_batch', amount: -1400, note: '2 x Daily' });

    // Cancelling one voucher puts its cost back in the wallet.
    expect((await agent.api.post(`/v1/vouchers/${codes[0]}/void`)).statusCode).toBe(200);
    wallet = (await agent.api.get('/v1/agent/wallet')).json();
    expect(wallet.balance).toBe(4300);
    expect(wallet.entries[0]).toMatchObject({ kind: 'adjustment', amount: 700, note: `Voucher ${codes[0]} cancelled` });

    // Correcting the wallet down, then redeeming the remaining voucher.
    const correction = await o.api.post(`/v1/agents/${agent.id}/wallet`, { amount: -300, note: 'correction' });
    expect(correction.json()).toMatchObject({ balance: 4000, entry: { kind: 'adjustment', amount: -300 } });
    expect((await o.api.post('/v1/vouchers/redeem', { code: codes[1], phone: '0772000101' })).statusCode).toBe(200);
    wallet = (await agent.api.get('/v1/agent/wallet')).json();
    expect(wallet.summary).toMatchObject({ batches: 1, issued: 2, redeemed: 1, spent: 1400, toppedUp: 5000, redeemedValue: 1000 });
    expect((await o.api.get('/v1/agents')).json().agents[0]).toMatchObject({ balance: 4000, vouchers: 2 });

    // The agent price cannot end up above the plan price, and clearing it turns wallet charging off.
    expect((await o.api.patch(`/v1/plans/${plan.id}`, { price: 500 })).statusCode).toBe(400);
    const cleared = await o.api.patch(`/v1/plans/${plan.id}`, { agentPrice: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ agentPrice: null });
    const free = await agent.api.post('/v1/voucher-batches', { planId: plan.id, quantity: 1 });
    expect(free.statusCode).toBe(201);
    expect(free.json().unitCost).toBeUndefined();
    expect((await agent.api.get('/v1/agent/wallet')).json().balance).toBe(4000);
  });

  it('keeps existing agent batches free of wallet charges and enforces permissions', async () => {
    const o = await operator('agents-b');
    const plan = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json();
    const agent = await makeStaff(o, 'agent', 'ag@agents-b.test');
    const batch = await agent.api.post('/v1/voucher-batches', { planId: plan.id, quantity: 2 });
    expect(batch.statusCode).toBe(201);
    expect(batch.json().unitCost).toBeUndefined();
    expect((await agent.api.get('/v1/agent/wallet')).json()).toMatchObject({ balance: 0, entries: [] });
    const batchRow = (
      await ctx.db.query<{ unit_cost: number | null }>('select unit_cost from voucher_batches where id = $1', [batch.json().batchId])
    ).rows[0]!;
    expect(batchRow.unit_cost).toBeNull();

    // Agents cannot see other agents or move money; owners cannot use the agent-only endpoint.
    expect((await agent.api.get('/v1/agents')).statusCode).toBe(403);
    expect((await agent.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 500 })).statusCode).toBe(403);
    expect((await agent.api.get(`/v1/agents/${agent.id}/wallet`)).statusCode).toBe(403);
    expect((await o.api.get('/v1/agent/wallet')).statusCode).toBe(403);

    // Support can top up (they record payments), viewers cannot.
    const support = await makeStaff(o, 'support', 'sup@agents-b.test');
    const viewer = await makeStaff(o, 'viewer', 'view@agents-b.test');
    expect((await support.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 1500 })).statusCode).toBe(201);
    expect((await viewer.api.get('/v1/agents')).statusCode).toBe(403);
    expect((await viewer.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 100 })).statusCode).toBe(403);

    // Only real agents of this operator have a wallet here.
    const other = await operator('agents-c');
    expect((await other.api.get(`/v1/agents/${agent.id}/wallet`)).statusCode).toBe(404);
    expect((await other.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 100 })).statusCode).toBe(404);
    expect((await o.api.post(`/v1/agents/${support.id}/wallet`, { amount: 100 })).statusCode).toBe(404);
    expect((await o.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 0 })).statusCode).toBe(400);
    expect((await o.api.post(`/v1/agents/${agent.id}/wallet`, { amount: 20_000_000 })).statusCode).toBe(400);
  });
});