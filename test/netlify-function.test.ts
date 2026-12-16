import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNetlifyHandler } from '../src/netlify-function.js';

describe('Netlify function adapter', () => {
  let app: FastifyInstance;
  let handler: ReturnType<typeof createNetlifyHandler>;

  beforeEach(() => {
    app = Fastify();
    app.get('/v1/echo', async (request) => ({ url: request.url }));
    app.get('/v1/whoami', async (request) => ({ ip: request.ip }));
    app.post('/portal/:slug/echo', async (request) => ({
      slug: (request.params as { slug: string }).slug,
      body: request.body,
    }));
    handler = createNetlifyHandler(app);
  });

  afterEach(async () => {
    await app.close();
  });

  it('strips the internal function path and preserves the query string', async () => {
    const response = await handler({
      httpMethod: 'GET',
      path: '/.netlify/functions/api/v1/echo',
      rawUrl: 'https://demo.netlify.app/.netlify/functions/api/v1/echo?term=router',
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ url: '/v1/echo?term=router' });
  });

  it('forwards the original API path and JSON request body', async () => {
    const response = await handler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/portal/demo/echo',
      rawUrl: 'https://demo.netlify.app/portal/demo/echo',
      headers: { 'content-type': 'application/json' },
      body: '{"active":true}',
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ slug: 'demo', body: { active: true } });
  });

  it('passes each visitor\'s real address through, so per-visitor limits stay per visitor', async () => {
    const ask = async (headers: Record<string, string>) =>
      JSON.parse((await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/v1/whoami', headers })).body).ip;
    expect(await ask({ 'x-nf-client-connection-ip': '41.210.1.5' })).toBe('41.210.1.5');
    expect(await ask({ 'X-NF-Client-Connection-IP': '102.88.9.9' })).toBe('102.88.9.9');
    expect(await ask({ 'x-nf-client-connection-ip': '2001:db8::7' })).toBe('2001:db8::7');
  });

  it('ignores addresses a visitor could have made up', async () => {
    const ask = async (headers: Record<string, string>) =>
      JSON.parse((await handler({ httpMethod: 'GET', path: '/.netlify/functions/api/v1/whoami', headers })).body).ip;
    expect(await ask({ 'x-forwarded-for': '1.2.3.4' })).toBe('127.0.0.1');
    expect(await ask({ 'x-nf-client-connection-ip': 'not-an-ip' })).toBe('127.0.0.1');
  });
});
