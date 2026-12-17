import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { App } from '../src/admin/App';
import { OWNER_PASSWORD, goTo, makeTenant, startBackend } from './helpers';

let backend: Awaited<ReturnType<typeof startBackend>>;
beforeAll(async () => {
  backend = await startBackend();
});
afterAll(async () => {
  await backend.app.close();
  await backend.db.close();
});

it('stops browsers filling the MTN fields with the saved dashboard login', async () => {
  const t = await makeTenant(backend.app, 'ui-autofill');
  const user = userEvent.setup();
  goTo('/admin');
  render(<App fetchImpl={backend.fetchImpl} />);
  await user.type(await screen.findByLabelText('Operator name'), 'ui-autofill');
  await user.type(screen.getByLabelText('Email'), t.email);
  await user.type(screen.getByLabelText('Password'), OWNER_PASSWORD);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  await user.click(await screen.findByRole('link', { name: 'Settings' }));

  const key = await screen.findByLabelText('Subscription key');
  const apiKey = screen.getByLabelText('API key');
  const apiUser = screen.getByLabelText('API user');
  // "new-password" tells the browser these are new secrets, not the saved login.
  expect(key).toHaveAttribute('autocomplete', 'new-password');
  expect(apiKey).toHaveAttribute('autocomplete', 'new-password');
  expect(apiUser).toHaveAttribute('autocomplete', 'off');
  // They start empty and are not named like login fields.
  for (const el of [key, apiKey, apiUser]) {
    expect(el).toHaveValue('');
    expect(el.getAttribute('name')).toMatch(/^mtn-/);
  }
});
