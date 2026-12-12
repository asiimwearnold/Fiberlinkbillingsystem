import type { FastifyInstance } from 'fastify';
import { createTestApp, login, makeTenant, client } from '../../test/helpers';

export { client, login, makeTenant };

/** A fetch that talks straight to the real API (with a real in-memory PostgreSQL), no network. */
export function fetchVia(app: FastifyInstance): typeof fetch {
  return (async (input: any, init?: any) => {
    const res = await app.inject({
      method: (init?.method ?? 'GET') as any,
      url: String(input),
      headers: init?.headers,
      payload: init?.body,
    });
    return new Response(res.body || null, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

export async function startBackend() {
  const ctx = await createTestApp();
  return { ...ctx, fetchImpl: fetchVia(ctx.app) };
}

export function goTo(path: string) {
  window.history.pushState({}, '', path);
}

export const OWNER_PASSWORD = 'correct-horse-battery';
