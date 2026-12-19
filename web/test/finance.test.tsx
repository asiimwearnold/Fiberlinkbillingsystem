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

describe('recording a cash payment in the dashboard', () => {
  it('records it from the customer, shows the receipt, and totals it in reports', async () => {
    const o = await operator('wpay');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, rateLimit: '2M/2M' });
    await o.api.post('/v1/customers', { phone: '0772800001', name: 'Alice' });
    const user = userEvent.setup();
    await signIn(user, 'wpay', o.email);
    await screen.findByRole('heading', { name: 'Overview' });

    await user.click(screen.getByRole('link', { name: 'Customers' }));
    await screen.findByRole('heading', { name: 'Customers' });
    await user.click(await screen.findByRole('button', { name: 'Open 0772 800 001' }));
    const detail = await screen.findByRole('dialog');
    await within(detail).findByText('Usage appears here once FreeRADIUS accounting is connected.');

    await user.selectOptions(await within(detail).findByLabelText('Plan paid for'), 'Daily — UGX 1,000');
    await user.type(within(detail).getByLabelText('Note (optional)'), 'receipt book no. 7');
    await user.click(within(detail).getByRole('button', { name: 'Record payment' }));
    expect(await screen.findByText('Payment recorded. Receipt R-000001')).toBeInTheDocument();
    expect(await within(detail).findByText('active')).toBeInTheDocument();

    await user.click(within(detail).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('link', { name: 'Payments' }));
    await screen.findByRole('heading', { name: 'Payments' });
    const row = (await screen.findByRole('button', { name: 'View receipt R-000001' })).closest('tr')!;
    expect(within(row).getByText('Cash')).toBeInTheDocument();
    expect(within(row).getByText('UGX 1,000')).toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: 'View receipt R-000001' }));
    const receipt = await screen.findByRole('dialog');
    expect(within(receipt).getByText('Payment receipt')).toBeInTheDocument();
    expect(within(receipt).getByText('R-000001')).toBeInTheDocument();
    expect(within(receipt).getByText('0772 800 001')).toBeInTheDocument();
    expect(within(receipt).getByText(/recorded by Owner/)).toBeInTheDocument();
    expect(within(receipt).getByText(/Note: receipt book no\. 7/)).toBeInTheDocument();
    await user.click(within(receipt).getByRole('button', { name: 'Done' }));

    await user.click(screen.getByRole('link', { name: 'Reports' }));
    expect(await screen.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    const planCard = (await screen.findByText('Revenue by plan')).closest('section')!;
    expect(await within(planCard).findByText('Daily')).toBeInTheDocument();
    expect(within(planCard).getByText('UGX 1,000')).toBeInTheDocument();
    const methodCard = screen.getByText('Revenue by payment method').closest('section')!;
    expect(await within(methodCard).findByText('Cash')).toBeInTheDocument();
    expect(within(methodCard).getByText('UGX 1,000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument();

    // The activity log gives recorded payments a plain-English label.
    await user.click(screen.getByRole('link', { name: 'Activity log' }));
    expect(await screen.findByText('Payment recorded')).toBeInTheDocument();
  });
});

describe('customer portal payment history and usage', () => {
  it('shows receipts and the data used on the plan', async () => {
    const o = await operator('wportal');
    const plan = (await o.api.post('/v1/plans', { name: 'Daily 1GB', price: 1000, durationMinutes: 1440, dataCapMb: 1000 })).json();
    const customer = (await o.api.post('/v1/customers', { phone: '0772800002' })).json();
    const paid = await o.api.post('/v1/payments', { customerId: customer.id, planId: plan.id, method: 'cash', notify: false });
    expect(paid.statusCode).toBe(201);
    // The plan started ten minutes ago, so the session below (five minutes ago) counts towards it.
    await backend.db.query("update subscriptions set starts_at = now() - interval '10 minutes' where customer_id = $1", [customer.id]);
    await backend.db.exec(`create table radacct (
      username text not null,
      nasipaddress text,
      framedipaddress text,
      acctstarttime timestamptz not null,
      acctupdatetime timestamptz,
      acctstoptime timestamptz,
      acctsessiontime bigint,
      acctinputoctets bigint,
      acctoutputoctets bigint
    )`);
    try {
      await backend.db.query(
        `insert into radacct values ($1, '10.77.0.31', '10.20.0.40', now() - interval '5 minutes', now() - interval '1 minute', null, 240, 1000, 2000)`,
        ['256772800002@wportal.wifi'],
      );
      goTo('/p/wportal');
      const user = userEvent.setup();
      render(<PortalApp slug="wportal" fetchImpl={backend.fetchImpl} pollMs={25} />);
      await user.click(await screen.findByRole('button', { name: /Get started/ }));
      await user.type(await screen.findByLabelText('Mobile number'), '0772800002');
      await user.click(screen.getByRole('button', { name: 'Send me a code' }));
      const code = await waitFor(() => backend.sms.lastCode('256772800002'));
      await user.type(await screen.findByLabelText('Code'), code);
      await user.click(screen.getByRole('button', { name: 'Continue' }));

      expect(await screen.findByText('Your WiFi login')).toBeInTheDocument();
      expect(await screen.findByText('Payment history')).toBeInTheDocument();
      // Choosing a plan stays above the payment history so the main action is not pushed down.
      const planTitle = screen.getByText('Choose a plan');
      const historyTitle = screen.getByText('Payment history');
      expect(planTitle.compareDocumentPosition(historyTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(await screen.findByText('Receipt R-000001')).toBeInTheDocument();
      expect(await screen.findByText('Your usage')).toBeInTheDocument();
      expect(screen.getByText(/of 1 GB used on this plan/)).toBeInTheDocument();
      expect(screen.getByText(/Connected now since/)).toBeInTheDocument();
    } finally {
      await backend.db.exec('drop table radacct');
    }
  });
});

describe('reports for the read-only investor', () => {
  it('shows totals and hides the download that contains customer details', async () => {
    const o = await operator('wview');
    await o.api.post('/v1/staff', { email: 'inv@wview.test', name: 'Investor', role: 'viewer', password: 'a-long-password-1' });
    const user = userEvent.setup();
    await signIn(user, 'wview', 'inv@wview.test', 'a-long-password-1');
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(await screen.findByRole('link', { name: 'Reports' }));
    expect(await screen.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(await screen.findByText('Revenue by plan')).toBeInTheDocument();
    expect(screen.getByText('Revenue by payment method')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download CSV' })).not.toBeInTheDocument();
    expect(await screen.findByText(/Ask an owner, manager or support person/i)).toBeInTheDocument();
  });
});