import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../src/admin/App';
import { OWNER_PASSWORD, client, goTo, login, makeTenant, startBackend } from './helpers';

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

describe('routers page', () => {
  it('adds a site and a router, shows the commands once, then lists the router without the secret', async () => {
    const t = await makeTenant(backend.app, 'ui-routers');
    const user = userEvent.setup();
    await signIn(user, 'ui-routers', t.email);
    await user.click(await screen.findByRole('link', { name: 'Routers' }));
    expect(await screen.findByText('No routers yet')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add site' }));
    const siteDialog = await screen.findByRole('dialog');
    await user.type(within(siteDialog).getByLabelText('Site name'), 'Bakuli hub');
    await user.click(within(siteDialog).getByRole('button', { name: 'Add site' }));
    expect(await screen.findByText('Bakuli hub')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add router' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Router name'), 'Bakuli main');
    await user.type(within(dialog).getByLabelText('Router address'), '10.77.0.2');
    await user.selectOptions(within(dialog).getByLabelText('Site (optional)'), 'Bakuli hub');
    await user.click(within(dialog).getByRole('button', { name: 'Add router' }));

    const reveal = await screen.findByRole('dialog');
    expect(within(reveal).getByText('Bakuli main added')).toBeInTheDocument();
    const commands = within(reveal).getByText(/radius add/).textContent ?? '';
    const secret = /secret="([^"]+)"/.exec(commands)?.[1];
    expect(secret).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(commands).toContain('radius-default-domain=ui-routers.wifi');
    expect(within(reveal).getByText(/FreeRADIUS is not installed on this server/)).toBeInTheDocument();
    await user.click(within(reveal).getByRole('button', { name: 'I have saved it' }));

    // Back on the list: the router is there, the secret is gone.
    expect(await screen.findByText('Bakuli main')).toBeInTheDocument();
    expect(screen.getByText('10.77.0.2')).toBeInTheDocument();
    expect(screen.getByText('Waiting for first report')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret!);
  });

  it('shows a clear message when the address is already taken', async () => {
    const a = await makeTenant(backend.app, 'ui-rt-a');
    const b = await makeTenant(backend.app, 'ui-rt-b');
    const apiA = client(backend.app, { token: await login(backend.app, 'ui-rt-a', a.email) });
    await apiA.post('/v1/routers', { name: 'First', nasIp: '10.77.0.9' });

    const user = userEvent.setup();
    await signIn(user, 'ui-rt-b', b.email);
    await user.click(await screen.findByRole('link', { name: 'Routers' }));
    await user.click(await screen.findByRole('button', { name: 'Add router' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Router name'), 'Mine');
    await user.type(within(dialog).getByLabelText('Router address'), '10.77.0.9');
    await user.click(within(dialog).getByRole('button', { name: 'Add router' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already used/i);
  });

  it('makes a new secret after confirmation', async () => {
    const t = await makeTenant(backend.app, 'ui-rt-rotate');
    const api = client(backend.app, { token: await login(backend.app, 'ui-rt-rotate', t.email) });
    const first = (await api.post('/v1/routers', { name: 'R1', nasIp: '10.77.0.15' })).json();
    const user = userEvent.setup();
    await signIn(user, 'ui-rt-rotate', t.email);
    await user.click(await screen.findByRole('link', { name: 'Routers' }));
    await user.click(await screen.findByRole('button', { name: 'New secret' }));
    await user.click(await screen.findByRole('button', { name: /Yes, the router will need updating/ }));
    const dialog = await screen.findByRole('dialog');
    const commands = within(dialog).getByText(/radius add/).textContent ?? '';
    expect(commands).not.toContain(first.secret);
    expect(within(dialog).getByText(/old secret has stopped working/)).toBeInTheDocument();
  });

  it('is hidden from roles that cannot manage routers', async () => {
    const t = await makeTenant(backend.app, 'ui-rt-roles');
    const api = client(backend.app, { token: await login(backend.app, 'ui-rt-roles', t.email) });
    await api.post('/v1/staff', { email: 'sup@ui-rt-roles.test', name: 'Sup', role: 'support', password: 'a-long-password-1' });
    const user = userEvent.setup();
    await signIn(user, 'ui-rt-roles', 'sup@ui-rt-roles.test', 'a-long-password-1');
    expect(await screen.findByRole('link', { name: 'Customers' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Routers' })).not.toBeInTheDocument();
  });
});
