import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App as AdminApp } from '../src/admin/App.js';
import { OWNER_PASSWORD, client, goTo, login, makeTenant, startBackend } from './helpers.js';

let backend: Awaited<ReturnType<typeof startBackend>>;
beforeAll(async () => {
  backend = await startBackend();
});
afterAll(async () => {
  await backend.app.close();
  await backend.db.close();
});

async function signIn(user: ReturnType<typeof userEvent.setup>, slug: string, email: string, password = OWNER_PASSWORD) {
  goTo('/admin');
  render(<AdminApp fetchImpl={backend.fetchImpl} />);
  await user.type(await screen.findByLabelText('Operator name'), slug);
  await user.type(screen.getByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

async function operator(slug: string) {
  const t = await makeTenant(backend.app, slug);
  const api = client(backend.app, { token: await login(backend.app, slug, t.email) });
  return { ...t, slug, api };
}

describe('agents and wallets', () => {
  it('lets the operator top up an agent wallet and read a statement', async () => {
    const o = await operator('wagent-top');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, agentPrice: 700 });
    await o.api.post('/v1/staff', { email: 'ag@wagent-top.test', name: 'Alice Agent', role: 'agent', password: 'a-long-password-1' });
    const user = userEvent.setup();
    await signIn(user, o.slug, o.email);
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Agents & wallets' }));
    expect(await screen.findByRole('heading', { name: 'Agents & wallets' })).toBeInTheDocument();

    const row = (await screen.findByText('Alice Agent')).closest('tr')!;
    expect(within(row).getByText('ag@wagent-top.test')).toBeInTheDocument();
    expect(within(row).getByText('UGX 0')).toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: 'Top up' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Current wallet: UGX 0/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Amount'), '5000');
    await user.type(within(dialog).getByLabelText('Note (optional)'), 'cash at shop');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Wallet updated')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const updated = (await screen.findByText('Alice Agent')).closest('tr')!;
    await waitFor(() => expect(within(updated).getByText('UGX 5,000')).toBeInTheDocument());

    await user.click(within(updated).getByRole('button', { name: 'Statement' }));
    const statement = await screen.findByRole('dialog');
    expect(within(statement).getByText(/Balance: UGX 5,000/)).toBeInTheDocument();
    expect(await within(statement).findByText('Top-up')).toBeInTheDocument();
    expect(within(statement).getByText('cash at shop')).toBeInTheDocument();
    expect(within(statement).getByText(/\+UGX 5,000/)).toBeInTheDocument();
    await user.click(within(statement).getByRole('button', { name: 'Done' }));
  });

  it('lets an agent see their own wallet and charges a voucher batch to it', async () => {
    const o = await operator('wagent-self');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, agentPrice: 700 });
    expect(
      (await o.api.post('/v1/staff', { email: 'ag@wagent-self.test', name: 'Bob Agent', role: 'agent', password: 'a-long-password-1' }))
        .statusCode,
    ).toBe(201);
    const agentId = (
      await backend.db.query<{ id: string }>('select id from staff where tenant_id = $1 and email = $2', [o.tenantId, 'ag@wagent-self.test'])
    ).rows[0]!.id;
    await o.api.post(`/v1/agents/${agentId}/wallet`, { amount: 2000 });

    const user = userEvent.setup();
    await signIn(user, o.slug, 'ag@wagent-self.test', 'a-long-password-1');
    await user.click(await screen.findByRole('link', { name: 'Agents & wallets' }));
    expect(await screen.findByRole('heading', { name: 'My wallet' })).toBeInTheDocument();
    expect(await screen.findByText('UGX 2,000')).toBeInTheDocument();
    expect(await screen.findByText('Top-up')).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Vouchers' }));
    await screen.findByRole('heading', { name: 'Vouchers' });
    expect(await screen.findByText(/Wallet balance:/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create vouchers' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(await within(dialog).findByLabelText('Plan'), 'Daily');
    const qty = within(dialog).getByLabelText('How many');
    await user.clear(qty);
    await user.type(qty, '2');
    expect(await within(dialog).findByText('This batch costs UGX 1,400 from your wallet.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));

    expect(await screen.findByText('2 vouchers created')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('UGX 600')).toBeInTheDocument();
  });
});