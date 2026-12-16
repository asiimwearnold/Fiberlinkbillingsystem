import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../src/db.js';
import { buildApp, type BuildOptions } from '../src/http/app.js';
import { migrate } from '../src/migrate.js';

const toResult = (r: any) => ({
  rows: r.rows,
  rowCount: r.rows.length > 0 ? r.rows.length : (r.affectedRows ?? 0),
});

/** A real PostgreSQL (PGlite, in memory) behind the same interface the app uses in production. */
export async function createTestDb(): Promise<Db> {
  const pg = new PGlite({ parsers: { 20: (v: string) => Number(v) } });
  const db: Db = {
    async query(text, params) {
      return toResult(await pg.query(text, params as any[]));
    },
    async tx(fn) {
      return pg.transaction(async (t) => {
        const q: Queryable = {
          async query(text, params) {
            return toResult(await t.query(text, params as any[]));
          },
          async exec(sql) {
            await t.exec(sql);
          },
        };
        return fn(q);
      });
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
    },
  };
  await migrate(db);
  return db;
}

export const TEST_CONFIG = {
  jwtSecret: 'j'.repeat(40),
  platformAdminToken: 'p'.repeat(30),
  secretsKey: Buffer.alloc(32, 7).toString('base64'),
  publicBaseUrl: 'https://billing.example.test' as string | null,
};

/** Captures SMS messages instead of sending them. */
export function createFakeSms() {
  const sent: Array<{ phone: string; message: string }> = [];
  return {
    sent,
    async send(phone: string, message: string) {
      sent.push({ phone, message });
    },
    lastCode(phone: string): string {
      const m = [...sent].reverse().find((x) => x.phone === phone);
      if (!m) throw new Error(`no SMS sent to ${phone}`);
      return m.message.slice(0, 6);
    },
  };
}

type MomoStatus = 'PENDING' | 'SUCCESSFUL' | 'FAILED';

/** A stand-in for MTN's Collections API, so tests never touch the network. */
export function createMomoMock() {
  const payments = new Map<string, { status: MomoStatus; amount: string; currency: string; externalId: string }>();
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: any }> = [];
  let rejectRequests = false;

  const reply = (status: number, obj?: unknown) =>
    new Response(obj === undefined ? null : JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, headers, body });

    if (/\/collection\/token\/?$/.test(url)) return reply(200, { access_token: 'test-token', token_type: 'access_token', expires_in: 3600 });
    if (/\/collection\/v1_0\/requesttopay$/.test(url) && method === 'POST') {
      if (rejectRequests) return reply(500, { message: 'down' });
      payments.set(headers['x-reference-id']!, {
        status: 'PENDING',
        amount: body.amount,
        currency: body.currency,
        externalId: body.externalId,
      });
      return reply(202);
    }
    const m = url.match(/\/requesttopay\/([^/?]+)$/);
    if (m && method === 'GET') {
      const p = payments.get(decodeURIComponent(m[1]!));
      if (!p) return reply(404, { message: 'not found' });
      return reply(200, { ...p, financialTransactionId: '999', payer: { partyIdType: 'MSISDN', partyId: '256772000000' } });
    }
    return reply(404, {});
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    calls,
    payments,
    setRejectRequests(v: boolean) {
      rejectRequests = v;
    },
    /** The reference of the most recent payment request. */
    lastReference(): string {
      const refs = [...payments.keys()];
      return refs[refs.length - 1]!;
    },
    update(reference: string, patch: Partial<{ status: MomoStatus; amount: string; currency: string; externalId: string }>) {
      const p = payments.get(reference);
      if (!p) throw new Error('unknown reference');
      Object.assign(p, patch);
    },
  };
}

export async function createTestApp(extra: Partial<BuildOptions> = {}) {
  const db = await createTestDb();
  const sms = createFakeSms();
  const momo = createMomoMock();
  const app = await buildApp({
    db,
    config: TEST_CONFIG,
    sms,
    fetchImpl: momo.fetchImpl,
    loginRateLimit: 1000,
    portalRateLimit: 1000,
    platformRateLimit: 1000,
    ...extra,
  });
  return { app, db, sms, momo };
}

export const OWNER_PASSWORD = 'correct-horse-battery';

export async function makeTenant(app: FastifyInstance, slug: string, email = `owner@${slug}.test`) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/platform/tenants',
    headers: { 'x-platform-token': TEST_CONFIG.platformAdminToken },
    payload: { slug, name: `${slug} WiFi`, ownerEmail: email, ownerName: 'Owner', ownerPassword: OWNER_PASSWORD },
  });
  if (res.statusCode !== 201) throw new Error(`tenant create failed: ${res.statusCode} ${res.body}`);
  return { email, tenantId: res.json().tenantId as string };
}

export async function login(app: FastifyInstance, tenant: string, email: string, password = OWNER_PASSWORD) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant, email, password } });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return res.json().token as string;
}

/** Small request helper bound to one bearer token or API key. */
export function client(app: FastifyInstance, auth: { token?: string; apiKey?: string }) {
  const headers: Record<string, string> = {};
  if (auth.token) headers.authorization = `Bearer ${auth.token}`;
  if (auth.apiKey) headers['x-api-key'] = auth.apiKey;
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers, payload: payload as any });
  return {
    fetch: call,
    get: (url: string) => call('GET', url),
    post: (url: string, body?: unknown) => call('POST', url, body ?? {}),
    patch: (url: string, body: unknown) => call('PATCH', url, body),
    del: (url: string) => call('DELETE', url),
  };
}
