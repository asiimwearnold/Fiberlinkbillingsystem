import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../src/admin/App.js';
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
  render(<App fetchImpl={backend.fetchImpl} />);
  await user.type(await screen.findByLabelText('Operator name'), slug);
  await user.type(screen.getByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('dashboard sign-in', () => {
  it('shows an error for a wrong password and lets the owner in with the right one', async () => {
    const t = await makeTenant(backend.app, 'ui-login');
    const user = userEvent.setup();
    await signIn(user, 'ui-login', t.email, 'wrong-password-here');
    expect(await screen.findByRole('alert')).toHaveTextContent(/wrong/i);

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), OWNER_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getAllByText('ui-login WiFi')).toHaveLength(2);

    for (const name of ['Customers', 'Traffic', 'Plans', 'Vouchers', 'Payments', 'Team', 'API keys', 'Settings', 'Activity log']) {
      expect(screen.getByRole('link', { name })).toBeInTheDocument();
    }

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('shows the FreeRADIUS setup state on the traffic page before a router reports', async () => {
    const t = await makeTenant(backend.app, 'ui-traffic');
    const user = userEvent.setup();
    await signIn(user, 'ui-traffic', t.email);
    await user.click(await screen.findByRole('link', { name: 'Traffic' }));
    expect(await screen.findByRole('heading', { name: 'Traffic & routers' })).toBeInTheDocument();
    expect(await screen.findByText('Waiting for FreeRADIUS accounting')).toBeInTheDocument();
    expect(screen.getByText(/appears here automatically after its first customer accounting record/i)).toBeInTheDocument();
  });

  it('shows a role-aware first-run checklist for a new operator', async () => {
    const t = await makeTenant(backend.app, 'ui-start');
    const user = userEvent.setup();
    await signIn(user, 'ui-start', t.email);

    expect(await screen.findByRole('heading', { name: 'Get started' })).toBeInTheDocument();
    expect(await screen.findByText('Create your first plan')).toBeInTheDocument();
    expect(await screen.findByText('Add your first customer')).toBeInTheDocument();
    expect(await screen.findByText('Connect FreeRADIUS accounting')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open plans' })).toHaveAttribute('href', '/admin/plans');
  });
});

describe('running the business from the dashboard', () => {
  it('offers 30, 90, and 365-day terms when creating a plan', async () => {
    const t = await makeTenant(backend.app, 'ui-duration');
    const user = userEvent.setup();
    await signIn(user, 'ui-duration', t.email);
    await user.click(await screen.findByRole('link', { name: 'Plans' }));
    await screen.findByRole('heading', { name: 'Plans' });
    await user.click(screen.getByRole('button', { name: 'New plan' }));
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText('Lasts');
    const unit = within(dialog).getByLabelText('Unit');

    for (const [label, days] of [
      ['1 month · 30 days', 30],
      ['3 months · 90 days', 90],
      ['1 year · 365 days', 365],
    ] as Array<[string, number]>) {
      await user.click(within(dialog).getByRole('button', { name: label }));
      expect(amount).toHaveValue(days);
      expect(unit).toHaveValue('days');
    }

    await user.type(within(dialog).getByLabelText('Plan name'), 'Annual');
    await user.type(within(dialog).getByLabelText('Price (UGX)'), '120000');
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }));
    const stored = await backend.db.query<{ duration_minutes: number }>(
      'select duration_minutes from plans where tenant_id = $1 and name = $2',
      [t.tenantId, 'Annual'],
    );
    expect(stored.rows[0]?.duration_minutes).toBe(365 * 24 * 60);
  });

  it('creates a plan, adds a customer, gives them the plan, and shows it in the list', async () => {
    const t = await makeTenant(backend.app, 'ui-biz');
    const user = userEvent.setup();
    await signIn(user, 'ui-biz', t.email);
    await screen.findByRole('heading', { name: 'Overview' });

    // Plans
    await user.click(screen.getByRole('link', { name: 'Plans' }));
    await screen.findByRole('heading', { name: 'Plans' });
    await user.click(screen.getByRole('button', { name: 'New plan' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Plan name'), 'Daily 2 Mbps');
    await user.type(within(dialog).getByLabelText('Price (UGX)'), '1000');
    await user.type(within(dialog).getByLabelText('Speed (Mbps)'), '2');
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }));
    expect(await screen.findByText('Daily 2 Mbps')).toBeInTheDocument();
    expect(screen.getByText('UGX 1,000')).toBeInTheDocument();
    expect(screen.getByText('1 day')).toBeInTheDocument();
    expect(screen.getByText('2 Mbps')).toBeInTheDocument();

    // Customers
    await user.click(screen.getByRole('link', { name: 'Customers' }));
    await screen.findByRole('heading', { name: 'Customers' });
    await user.click(screen.getByRole('button', { name: 'Add customer' }));
    const add = await screen.findByRole('dialog');
    await user.type(within(add).getByLabelText('Phone number'), '0772 500 001');
    await user.type(within(add).getByLabelText('Name (optional)'), 'Alice');
    await user.click(within(add).getByRole('button', { name: 'Add customer' }));
    expect(await within(add).findByText('Customer added')).toBeInTheDocument();
    expect(within(add).getByText('0772 500 001')).toBeInTheDocument();
    expect(within(add).getByText(/^\d{6}$/)).toBeInTheDocument();
    await user.click(within(add).getByRole('button', { name: 'Done' }));

    const row = await screen.findByRole('button', { name: 'Open 0772 500 001' });
    await user.click(row);
    const detail = await screen.findByRole('dialog');
    await within(detail).findByText('Give a plan');
    await user.type(within(detail).getByLabelText('Account ID'), 'fiber500001');
    await user.click(within(detail).getByRole('button', { name: 'Save account ID' }));
    await waitFor(() => expect(within(detail).getByLabelText('Account ID')).toHaveValue('fiber500001'));
    await user.selectOptions(await within(detail).findByLabelText('Plan'), 'Daily 2 Mbps');
    await user.click(within(detail).getByRole('button', { name: 'Give plan' }));
    expect(await within(detail).findByText('active')).toBeInTheDocument();

    // Closing the detail refreshes the list, which now shows their plan.
    await user.click(within(detail).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.getByText('Daily 2 Mbps')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('fiber500001')).toBeInTheDocument());

    // The overview reflects it.
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await screen.findByRole('heading', { name: 'Overview' });
    expect(await screen.findByText('Active subscriptions')).toBeInTheDocument();
  });

  it('creates vouchers and shows the codes', async () => {
    const t = await makeTenant(backend.app, 'ui-vouch');
    const api = client(backend.app, { token: await login(backend.app, 'ui-vouch', t.email) });
    await api.post('/v1/plans', { name: 'Hourly', price: 500, durationMinutes: 60 });
    const user = userEvent.setup();
    await signIn(user, 'ui-vouch', t.email);
    await user.click(await screen.findByRole('link', { name: 'Vouchers' }));
    await user.click(await screen.findByRole('button', { name: 'Create vouchers' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(await within(dialog).findByLabelText('Plan'), 'Hourly');
    await user.clear(within(dialog).getByLabelText('How many'));
    await user.type(within(dialog).getByLabelText('How many'), '3');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('3 vouchers created')).toBeInTheDocument();
    const codes = screen.getAllByText(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(codes.length).toBeGreaterThanOrEqual(3);
  });

  it('saves MTN credentials without ever showing the secrets again', async () => {
    const t = await makeTenant(backend.app, 'ui-settings');
    const user = userEvent.setup();
    await signIn(user, 'ui-settings', t.email);
    await user.click(await screen.findByRole('link', { name: 'Settings' }));
    expect(await screen.findByText(/Not connected yet/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Subscription key'), 'sub-key-123456');
    await user.type(screen.getByLabelText('API user'), 'api-user-1234');
    await user.type(screen.getByLabelText('API key'), 'super-secret-api-key');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('super-secret-api-key');
    expect(document.body.textContent).not.toContain('sub-key-123456');
  });
});

describe('different roles see different things', () => {
  it('gives the investor (viewer) role only the totals, with no customer pages', async () => {
    const t = await makeTenant(backend.app, 'ui-viewer');
    const api = client(backend.app, { token: await login(backend.app, 'ui-viewer', t.email) });
    await api.post('/v1/staff', { email: 'inv@ui-viewer.test', name: 'Investor', role: 'viewer', password: 'a-long-password-1' });
    await api.post('/v1/customers', { phone: '0772500099', name: 'Secret Person' });

    const user = userEvent.setup();
    await signIn(user, 'ui-viewer', 'inv@ui-viewer.test', 'a-long-password-1');
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(await screen.findByText('Total subscribers')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Customers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Team' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Get started' })).not.toBeInTheDocument();
    expect(screen.getByText('Read-only view')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Secret Person');
    expect(document.body.textContent).not.toContain('0772 500 099');
    // No permission errors and no dead links on the investor's first page.
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    expect(screen.queryByText('Hotspot activity')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View traffic' })).not.toBeInTheDocument();
  });

  it('shows owners the hotspot activity card', async () => {
    const t = await makeTenant(backend.app, 'ui-owner-activity');
    const user = userEvent.setup();
    await signIn(user, 'ui-owner-activity', t.email);
    expect(await screen.findByText('Hotspot activity')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View traffic' })).toBeInTheDocument();
  });

  it('lets an agent sell vouchers but not see customers', async () => {
    const t = await makeTenant(backend.app, 'ui-agent');
    const api = client(backend.app, { token: await login(backend.app, 'ui-agent', t.email) });
    await api.post('/v1/staff', { email: 'ag@ui-agent.test', name: 'Agent', role: 'agent', password: 'a-long-password-1' });
    const user = userEvent.setup();
    await signIn(user, 'ui-agent', 'ag@ui-agent.test', 'a-long-password-1');
    expect(await screen.findByRole('link', { name: 'Vouchers' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Customers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Payments' })).not.toBeInTheDocument();
    // Agents can read plans but not change them.
    await user.click(screen.getByRole('link', { name: 'Plans' }));
    await screen.findByRole('heading', { name: 'Plans' });
    expect(screen.queryByRole('button', { name: 'New plan' })).not.toBeInTheDocument();
  });
});

describe('batch 3.0 controls', () => {
  it('lets the owner edit a plan length and limits', async () => {
    const t = await makeTenant(backend.app, 'ui-plan-edit');
    const user = userEvent.setup();
    await signIn(user, 'ui-plan-edit', t.email);
    await user.click(await screen.findByRole('link', { name: 'Plans' }));
    await screen.findByRole('heading', { name: 'Plans' });
    await user.click(screen.getByRole('button', { name: 'New plan' }));
    const create = await screen.findByRole('dialog');
    await user.type(within(create).getByLabelText('Plan name'), 'Flexible');
    await user.type(within(create).getByLabelText('Price (UGX)'), '1000');
    await user.click(within(create).getByRole('button', { name: 'Create plan' }));

    const row = (await screen.findByText('Flexible')).closest('tr')!;
    expect(within(row).getByText('1 day')).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Edit' }));
    const edit = await screen.findByRole('dialog');
    expect(within(edit).getByLabelText('Lasts')).toHaveValue(1);
    expect(within(edit).getByLabelText('Unit')).toHaveValue('days');
    await user.clear(within(edit).getByLabelText('Lasts'));
    await user.type(within(edit).getByLabelText('Lasts'), '2');
    await user.type(within(edit).getByLabelText('Data limit (MB)'), '200');
    await user.clear(within(edit).getByLabelText('Devices at the same time'));
    await user.type(within(edit).getByLabelText('Devices at the same time'), '3');
    await user.click(within(edit).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('2 days')).toBeInTheDocument());
    expect(screen.getByText('200 MB')).toBeInTheDocument();
  });

  it('lets the owner change their own password from the top bar', async () => {
    const t = await makeTenant(backend.app, 'ui-password');
    const user = userEvent.setup();
    await signIn(user, 'ui-password', t.email);
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Current password'), OWNER_PASSWORD);
    await user.type(within(dialog).getByLabelText('New password'), 'a-new-long-password');
    await user.type(within(dialog).getByLabelText('Repeat new password'), 'a-new-long-password');
    await user.click(within(dialog).getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await user.type(await screen.findByLabelText('Email'), t.email);
    await user.type(screen.getByLabelText('Password'), 'a-new-long-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
  });

  it('shows a QR poster linking to the hotspot page', async () => {
    const t = await makeTenant(backend.app, 'ui-poster');
    const user = userEvent.setup();
    await signIn(user, 'ui-poster', t.email);
    await user.click(await screen.findByRole('link', { name: 'Hotspot QR' }));
    expect(await screen.findByRole('heading', { name: 'Hotspot QR poster' })).toBeInTheDocument();
    const img = await screen.findByRole('img', {
      name: /QR code for https:\/\/billing\.example\.test\/p\/ui-poster/,
    });
    expect(img.getAttribute('src')).toContain('data:image/svg+xml');
  });
});
