import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => {
  ctx = await createTestApp({ loginRateLimit: 2, healthRateLimit: 2 });
});
afterAll(async () => {
  await ctx.app.close();
  await ctx.db.close();
});

const loginAttempt = (remoteAddress: string, forwardedFor: string) =>
  ctx.app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    remoteAddress,
    headers: { 'x-forwarded-for': forwardedFor },
    payload: { tenant: 'nobody', email: 'nobody@example.test', password: 'wrong-password' },
  });

describe('visitor addresses behind a reverse proxy', () => {
  it('keeps separate rate-limit buckets per visitor when a local proxy forwards them', async () => {
    expect((await loginAttempt('127.0.0.1', '198.51.100.1')).statusCode).toBe(401);
    expect((await loginAttempt('127.0.0.1', '198.51.100.1')).statusCode).toBe(401);
    expect((await loginAttempt('127.0.0.1', '198.51.100.1')).statusCode).toBe(429);
    // A different visitor behind the same proxy is not locked out.
    expect((await loginAttempt('127.0.0.1', '198.51.100.2')).statusCode).toBe(401);
  });

  it('ignores X-Forwarded-For when the request does not come from a trusted proxy', async () => {
    // Same direct peer, different forged headers: still one bucket.
    expect((await loginAttempt('203.0.113.9', '198.51.100.20')).statusCode).toBe(401);
    expect((await loginAttempt('203.0.113.9', '198.51.100.21')).statusCode).toBe(401);
    expect((await loginAttempt('203.0.113.9', '198.51.100.22')).statusCode).toBe(429);
  });

  it('rate limits the health check', async () => {
    const hit = () =>
      ctx.app.inject({
        method: 'GET',
        url: '/healthz',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.50' },
      });
    expect((await hit()).statusCode).toBe(200);
    expect((await hit()).statusCode).toBe(200);
    expect((await hit()).statusCode).toBe(429);
  });
});
