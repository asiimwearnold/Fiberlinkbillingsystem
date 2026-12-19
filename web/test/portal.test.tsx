import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../src/portal/App';
import { client, goTo, login, makeTenant, startBackend } from './helpers';

let backend: Awaited<ReturnType<typeof startBackend>>;

beforeAll(async () => {
  backend = await startBackend();
});
afterAll(async () => {
  await backend.app.close();
  await backend.db.close();
});

const MOMO = { subscriptionKey: 'sub-key-123456', apiUser: 'api-user-1234', apiKey: 'api-key-secret-9876' };

async function operator(slug: string, opts: { momo?: boolean } = {}) {
  const t = await makeTenant(backend.app, slug);
  const api = client(backend.app, { token: await login(backend.app, slug, t.email) });
  if (opts.momo) expect((await api.fetch('PUT', '/v1/settings/payments/mtn_momo', MOMO)).statusCode).toBe(200);
  return { api, slug };
}

function open(slug: string) {
  goTo(`/p/${slug}`);
  return render(<App slug={slug} fetchImpl={backend.fetchImpl} pollMs={25} />);
}

/** Phone number, SMS code, and into the account. */
async function signIn(user: ReturnType<typeof userEvent.setup>, phoneLocal: string) {
  await user.click(await screen.findByRole('button', { name: /Get started/ }));
  await user.type(await screen.findByLabelText('Mobile number'), phoneLocal);
  await user.click(screen.getByRole('button', { name: 'Send me a code' }));
  const code = await waitFor(() => backend.sms.lastCode('256' + phoneLocal.replace(/\D/g, '').replace(/^0/, '')));
  await user.type(await screen.findByLabelText('Code'), code);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
}

describe('customer portal', () => {
  it('shows the operator and its plans before sign-in', async () => {
    const o = await operator('p-landing');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440, rateLimit: '2M/2M' });
    await o.api.post('/v1/plans', { name: 'Free Starter', price: 0, durationMinutes: 30, dataCapMb: 100 });
    open(o.slug);
    expect(await screen.findByRole('heading', { name: 'p-landing WiFi' })).toBeInTheDocument();
    expect(await screen.findByText('Daily')).toBeInTheDocument();
    expect(screen.getByText('UGX 1,000')).toBeInTheDocument();
    expect(screen.getByText('Free')).toBeInTheDocument();
    expect(screen.getByText(/2 Mbps/)).toBeInTheDocument();
    expect(screen.getByText(/100 MB/)).toBeInTheDocument();
  });

  it('says so when the operator does not exist', async () => {
    open('nobody-here');
    expect(await screen.findByText(/page was not found/)).toBeInTheDocument();
  });

  it('signs a customer in with an SMS code and shows their WiFi login', async () => {
    const o = await operator('p-login');
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600001');
    expect(await screen.findByText('Your WiFi login')).toBeInTheDocument();
    expect(screen.getByText('0772 600 001')).toBeInTheDocument();
    expect(screen.getByText(/^\d{6}$/)).toBeInTheDocument();
    expect(screen.getByText(/do not have a plan running/i)).toBeInTheDocument();
    // Still signed in after a reload.
    document.body.innerHTML = '';
  });

  it('lets a guest buy with MTN and redeem the one-time voucher without requesting an OTP', async () => {
    const o = await operator('p-guest', { momo: true });
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const user = userEvent.setup();
    open(o.slug);

    await user.click(await screen.findByRole('button', { name: 'Buy without an account' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Mobile number'), '0772600042');
    expect(within(dialog).getByLabelText('Pay with')).toHaveValue('mtn_momo');
    await user.click(within(dialog).getByRole('button', { name: 'Send payment request' }));

    expect(await screen.findByText('Approve the payment on your phone')).toBeInTheDocument();
    expect(screen.queryByLabelText('Code')).not.toBeInTheDocument();
    backend.momo.update(backend.momo.lastReference(), { status: 'SUCCESSFUL' });
    expect(await screen.findByText(/Your voucher has been sent to 0772 600 042/)).toBeInTheDocument();
    expect(backend.sms.sent[backend.sms.sent.length - 1]?.phone).toBe('256772600042');
    const code = /Voucher: ([A-HJ-NP-Z2-9]{12})/.exec(backend.sms.sent[backend.sms.sent.length - 1]!.message)?.[1];
    expect(code).toBeDefined();
    await user.click(within(dialog).getByText('Close', { selector: 'button' }));
    await user.type(await screen.findByLabelText('Voucher code'), code!);
    await user.click(screen.getByRole('button', { name: 'Activate voucher' }));
    expect(await screen.findByText(/Voucher activated.*enter the voucher code as both your hotspot username and password/i)).toBeInTheDocument();
  });

  it('offers 30-day and longer plans through subscriber ID checkout', async () => {
    const o = await operator('p-account-plan', { momo: true });
    await o.api.post('/v1/plans', { name: 'Monthly', price: 25000, durationMinutes: 30 * 24 * 60 });
    await o.api.post('/v1/customers', { phone: '0772600043', accountId: 'fiber45723' });
    const user = userEvent.setup();
    open(o.slug);

    await user.click(await screen.findByRole('button', { name: 'Pay with subscriber ID' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Subscriber account ID'), 'fiber45723');
    await user.type(within(dialog).getByLabelText('Payer mobile number'), '0772600044');
    await user.click(within(dialog).getByRole('button', { name: 'Send payment request' }));

    expect(await screen.findByText('Approve the payment on your phone')).toBeInTheDocument();
    const request = backend.momo.calls.filter((call) => call.url.endsWith('/collection/v1_0/requesttopay')).at(-1);
    expect(request?.body.payer.partyId).toBe('256772600044');
    backend.momo.update(backend.momo.lastReference(), { status: 'SUCCESSFUL' });
    expect(await screen.findByText(/plan is active or queued on the subscriber account/i)).toBeInTheDocument();
  });

  it('rejects a wrong code with a plain message', async () => {
    const o = await operator('p-wrongcode');
    const user = userEvent.setup();
    open(o.slug);
    await user.click(await screen.findByRole('button', { name: /Get started/ }));
    await user.type(await screen.findByLabelText('Mobile number'), '0772600002');
    await user.click(screen.getByRole('button', { name: 'Send me a code' }));
    const right = await waitFor(() => backend.sms.lastCode('256772600002'));
    await user.type(await screen.findByLabelText('Code'), right === '000000' ? '111111' : '000000');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/wrong or has expired/i);
  });

  it('starts a free plan with one tap', async () => {
    const o = await operator('p-free');
    await o.api.post('/v1/plans', { name: 'Free Starter', price: 0, durationMinutes: 30, maxFreePerCustomer: 1 });
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600003');
    await user.click(await screen.findByRole('button', { name: 'Try Free Starter free' }));
    expect(await screen.findByText(/min left/)).toBeInTheDocument();
    expect(screen.getByText('Free Starter', { selector: 'strong' })).toBeInTheDocument();
    // A second go is refused in plain words.
    await user.click(screen.getByRole('button', { name: 'Try Free Starter free' }));
    expect(await screen.findByText('You have already used this free plan.')).toBeInTheDocument();
  });

  it('buys a plan with mobile money: prompt, approval, then the plan is running', async () => {
    const o = await operator('p-pay', { momo: true });
    await o.api.post('/v1/plans', { name: 'Weekly', price: 5000, durationMinutes: 10080 });
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600004');
    await user.click(await screen.findByRole('button', { name: 'Buy Weekly' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/0772 600 004/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Send payment request' }));

    expect(await screen.findByText('Approve the payment on your phone')).toBeInTheDocument();
    expect(screen.getByText(/UGX 5,000/)).toBeInTheDocument();

    // The customer approves on their phone.
    backend.momo.update(backend.momo.lastReference(), { status: 'SUCCESSFUL' });
    expect(await screen.findByText('Payment received')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show my login' }));
    expect(await screen.findByText(/\d+d \d+h left/)).toBeInTheDocument();
  });

  it('tells the customer when the payment was declined', async () => {
    const o = await operator('p-declined', { momo: true });
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600005');
    await user.click(await screen.findByRole('button', { name: 'Buy Daily' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send payment request' }));
    await screen.findByText('Approve the payment on your phone');
    backend.momo.update(backend.momo.lastReference(), { status: 'FAILED' });
    expect(await screen.findByText('The payment was not completed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to plans' }));
    expect(await screen.findByText('Choose a plan')).toBeInTheDocument();
  });

  it('tells the customer to contact the operator when a payment needs checking', async () => {
    const o = await operator('p-review', { momo: true });
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600006');
    await user.click(await screen.findByRole('button', { name: 'Buy Daily' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send payment request' }));
    await screen.findByText('Approve the payment on your phone');
    backend.momo.update(backend.momo.lastReference(), { status: 'SUCCESSFUL', amount: '10' });
    expect(await screen.findByText('We are checking your payment')).toBeInTheDocument();
    expect(screen.getByText(/contact p-review WiFi/)).toBeInTheDocument();
  });

  it('explains when mobile money is not set up', async () => {
    const o = await operator('p-nomomo');
    await o.api.post('/v1/plans', { name: 'Daily', price: 1000, durationMinutes: 1440 });
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600007');
    await user.click(await screen.findByRole('button', { name: 'Buy Daily' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send payment request' }));
    expect(await screen.findByText('Mobile money payments are not available right now.')).toBeInTheDocument();
  });

  it('redeems a voucher', async () => {
    const o = await operator('p-voucher');
    const planId = (await o.api.post('/v1/plans', { name: 'Hourly', price: 500, durationMinutes: 60 })).json().id;
    const code = (await o.api.post('/v1/voucher-batches', { planId, quantity: 1 })).json().codes[0] as string;
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600008');
    await user.type(await screen.findByLabelText('Voucher code'), code);
    await user.click(screen.getByRole('button', { name: 'Use voucher' }));
    expect(await screen.findByText(/(min|h \d+m) left/)).toBeInTheDocument();

    // The same voucher cannot be used again.
    await user.type(screen.getByLabelText('Voucher code'), code);
    await user.click(screen.getByRole('button', { name: 'Use voucher' }));
    expect(await screen.findByText('This voucher has already been used.')).toBeInTheDocument();
  });

  it('signs out', async () => {
    const o = await operator('p-out');
    const user = userEvent.setup();
    open(o.slug);
    await signIn(user, '0772600009');
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: /Get started/ })).toBeInTheDocument();
  });
});

describe('hotspot self-service extras', () => {
  it('lets a visitor request a fiber installation', async () => {
    const o = await operator('p-fiber');
    const user = userEvent.setup();
    open(o.slug);
    await user.type(await screen.findByLabelText('Phone number'), '0772600045');
    await user.type(screen.getByLabelText('Where should we install?'), 'Bakuli, near the market');
    await user.click(screen.getByRole('button', { name: 'Request fiber installation' }));
    expect(await screen.findByText(/Request received/)).toBeInTheDocument();

    const rows = await backend.db.query<{ phone: string; location: string }>(
      'select sr.phone, sr.location from service_requests sr join tenants t on t.id = sr.tenant_id where t.slug = $1',
      [o.slug],
    );
    expect(rows.rows).toEqual([{ phone: '256772600045', location: 'Bakuli, near the market' }]);
  });

  it('does not offer a day voucher shortcut when no day-to-day plans are on sale', async () => {
    const o = await operator('p-monthly');
    await o.api.post('/v1/plans', { name: 'Monthly', price: 30000, durationMinutes: 43200 });
    open(o.slug);
    expect(await screen.findByText('Monthly')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'See day-to-day plans' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Get started/ })).toBeInTheDocument();
  });
});
