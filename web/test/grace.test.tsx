import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App as AdminApp } from '../src/admin/App.js';
import { App as PortalApp } from '../src/portal/App.js';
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

describe('grace period and fair-use plans', () => {
  it('saves a grace period and a slow speed after the data cap from the plan form', async () => {
    const o = await operator('wgrace-plan');
    const user = userEvent.setup();
    await signIn(user, o.slug, o.email);
    await screen.findByRole('heading', { name: 'Overview' });

    await user.click(screen.getByRole('link', { name: 'Plans' }));
    await screen.findByRole('heading', { name: 'Plans' });
    await user.click(screen.getByRole('button', { name: 'New plan' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Plan name'), 'Big 5GB');
    await user.type(within(dialog).getByLabelText('Price (UGX)'), '5000');
    await user.type(within(dialog).getByLabelText('Data limit (MB)'), '5000');
    await user.selectOptions(within(dialog).getByLabelText('After data runs out'), '1M/1M');
    const grace = within(dialog).getByLabelText('Grace after the plan ends (minutes)');
    await user.clear(grace);
    await user.type(grace, '60');
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }));

    expect(await screen.findByText('Big 5GB')).toBeInTheDocument();
    expect(await screen.findByText('then 1 Mbps')).toBeInTheDocument();
    expect(await screen.findByText('then slow WiFi for 1 hour')).toBeInTheDocument();
    const stored = (
      await backend.db.query<{ throttle_rate: string | null; grace_minutes: number; data_cap_mb: number }>(
        'select throttle_rate, grace_minutes, data_cap_mb from plans where tenant_id = $1 and name = $2',
        [o.tenantId, 'Big 5GB'],
      )
    ).rows[0]!;
    expect(stored).toEqual({ throttle_rate: '1M/1M', grace_minutes: 60, data_cap_mb: 5000 });
  });

  it('tells the customer on the portal that slow WiFi stays on after their plan ended', async () => {
    const o = await operator('wgrace-portal');
    const plan = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, graceMinutes: 60 })).json();
    const customer = (await o.api.post('/v1/customers', { phone: '0772900001' })).json();
    await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id });
    await backend.db.query(
      `update subscriptions
          set status = 'grace', starts_at = now() - interval '2 days', expires_at = now() - interval '1 hour',
              grace_until = now() + interval '2 hours'
        where customer_id = $1`,
      [customer.id],
    );

    goTo(`/p/${o.slug}`);
    const user = userEvent.setup();
    render(<PortalApp slug={o.slug} fetchImpl={backend.fetchImpl} pollMs={25} />);
    await user.click(await screen.findByRole('button', { name: /Get started/ }));
    await user.type(await screen.findByLabelText('Mobile number'), '0772900001');
    await user.click(screen.getByRole('button', { name: 'Send me a code' }));
    const code = await waitFor(() => backend.sms.lastCode('256772900001'));
    await user.type(await screen.findByLabelText('Code'), code);
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText(/Your plan ended/)).toBeInTheDocument();
    expect(screen.getByText(/Slow WiFi stays on/)).toBeInTheDocument();
    expect(screen.getByText(/buy a plan below to get full speed again/)).toBeInTheDocument();
  });

  it('tells staff when instant disconnect is switched off on the server', async () => {
    const o = await operator('wgrace-coa');
    const plan = (await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 })).json();
    const customer = (await o.api.post('/v1/customers', { phone: '0772900002', name: 'Bob' })).json();
    await o.api.post(`/v1/customers/${customer.id}/subscriptions`, { planId: plan.id });

    const user = userEvent.setup();
    await signIn(user, o.slug, o.email);
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Customers' }));
    await screen.findByRole('heading', { name: 'Customers' });
    await user.click(await screen.findByRole('button', { name: 'Open 0772 900 002' }));
    const detail = await screen.findByRole('dialog');
    await user.click(await within(detail).findByRole('button', { name: 'Disconnect WiFi now' }));
    expect(await screen.findByText(/Instant disconnect is off on this server/)).toBeInTheDocument();
  });
});