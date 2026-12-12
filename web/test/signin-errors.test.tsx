import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/admin/App';

describe('sign-in error diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs the failed endpoint, exact response, and request id without logging credentials', async () => {
    const responseBody = 'TypeError: Invalid URL';
    const password = 'DoNotLogThisPassword123!';
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(responseBody, {
        status: 502,
        headers: {
          'content-type': 'text/plain',
          'x-nf-request-id': 'netlify-request-123',
        },
      }),
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    render(<App fetchImpl={fetchImpl} />);
    await user.type(await screen.findByLabelText('Operator name'), 'preview');
    await user.type(screen.getByLabelText('Email'), 'owner@example.test');
    await user.type(screen.getByLabelText('Password'), password);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong (502)');
    expect(consoleError).toHaveBeenCalledWith(
      '[sign-in] API request failed',
      expect.objectContaining({
        method: 'POST',
        url: '/v1/auth/login',
        status: 502,
        code: 'error',
        message: 'Something went wrong (502)',
        responseBody,
        requestId: 'netlify-request-123',
      }),
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(password);
  });
});
