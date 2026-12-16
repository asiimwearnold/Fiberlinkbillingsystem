import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App as AdminApp } from '../src/admin/App';
import { App as PortalApp } from '../src/portal/App';
import { OWNER_PASSWORD, client, goTo, login, makeTenant, startBackend } from './helpers';

let backend: Awaited<ReturnType<typeof startBackend>>;
beforeAll(async () => {
  backend = await startBackend();
});
afterAll(async () => {
  await backend.app.close();
  await backend.db.close();
});

async function adminSignIn(user: ReturnType<typeof userEvent.setup>, slug: string, email: string, password = OWNER_PASSWORD) {
  goTo('/admin');
  render(<AdminApp fetchImpl={backend.fetchImpl} />);
  await user.type(await screen.findByLabelText('Operator name'), slug);
  await user.type(screen.getByLabelText('Email'), email);
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('renewal reminders in the dashboard', () => {
  it('lets the owner turn reminders on and choose the lead time', async () => {
    const t = await makeTenant(backend.app, 'ui-rem-settings');
    const api = client(backend.app, { token: await login(backend.app, 'ui-rem-settings', t.email) });
    const user = userEvent.setup();
    await adminSignIn(user, 'ui-rem-settings', t.email);
    await user.click(await screen.findByRole('link', { name: 'Settings' }));
    expect(await screen.findByText('Renewal reminders')).toBeInTheDocument();
    expect(screen.getByText(/at most 500 are sent a day/)).toBeInTheDocument();

    const select = await screen.findByLabelText('How long before the plan ends');
    expect(select).toBeDisabled(); // off by default
    await user.click(screen.getByLabelText('Text customers before their plan ends'));
    expect(select).toBeEnabled();
    await user.selectOptions(select, '48');
    const card = screen.getByText('Renewal reminders').closest('section')!;
    await user.click(within(card).getByRole('button', { name: 'Save reminders' }));
    await waitFor(async () => expect((await api.get('/v1/settings/reminders')).json()).toMatchObject({ enabled: true, hours: 48 }));
  });

  it('lets staff switch reminders off for one customer', async () => {
    const t = await makeTenant(backend.app, 'ui-rem-cust');
    const api = client(backend.app, { token: await login(backend.app, 'ui-rem-cust', t.email) });
    const customer = (await api.post('/v1/customers', { phone: '0772400555', name: 'Opt Out' })).json();
    const user = userEvent.setup();
    await adminSignIn(user, 'ui-rem-cust', t.email);
    await user.click(await screen.findByRole('link', { name: 'Customers' }));
    await user.click(await screen.findByRole('button', { name: 'Open 0772 400 555' }));
    const dialog = await screen.findByRole('dialog');
    const box = await within(dialog).findByLabelText('Text this customer before their plan ends');
    expect(box).toBeChecked();
    await user.click(box);
    await waitFor(async () => expect((await api.get(`/v1/customers/${customer.id}`)).json().remindersEnabled).toBe(false));
    expect(box).not.toBeChecked();
  });
});

describe('renewal reminders in the customer portal', () => {
  it('lets a customer stop reminders', async () => {
    const t = await makeTenant(backend.app, 'ui-rem-portal');
    const user = userEvent.setup();
    goTo('/p/ui-rem-portal');
    render(<PortalApp slug="ui-rem-portal" fetchImpl={backend.fetchImpl} pollMs={25} />);
    await user.click(await screen.findByRole('button', { name: /Get started/ }));
    await user.type(await screen.findByLabelText('Mobile number'), '0772400556');
    await user.click(screen.getByRole('button', { name: 'Send me a code' }));
    const code = await waitFor(() => backend.sms.lastCode('256772400556'));
    await user.type(await screen.findByLabelText('Code'), code);
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    const box = await screen.findByLabelText('Text me before my plan ends');
    expect(box).toBeChecked();
    await user.click(box);
    expect(await screen.findByText('No more reminders')).toBeInTheDocument();
    expect(box).not.toBeChecked();
    void t;
  });
});
