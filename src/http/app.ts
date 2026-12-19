import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyRateLimit from '@fastify/rate-limit';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import { z, ZodError } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { audit } from '../domain/audit.js';
import {
  MAX_WALLET_ADJUSTMENT,
  adjustWallet,
  getWallet,
  listAgents,
} from '../domain/agents.js';
import { DEFAULT_COA, disconnectCustomerSessions, type CoaOptions } from '../domain/coa.js';
import {
  KEY_FORBIDDEN,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  createTenantWithOwner,
  generateApiKey,
  hashApiKey,
  hashPassword,
  verifyPassword,
  type Permission,
  type Role,
} from '../domain/auth.js';
import {
  findOrCreateCustomer,
  getCustomer,
  publicCustomer,
  resetHotspotPassword,
  setCustomerAccountId,
  type CustomerRow,
} from '../domain/customers.js';
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from '../domain/errors.js';
import { confirmPayment, type ConfirmResult } from '../domain/payment-confirm.js';
import {
  MANUAL_PAYMENT_METHODS,
  createPendingPayment,
  failPayment,
  recordManualPayment,
  resolveReviewPayment,
} from '../domain/payments.js';
import { sendGuestAccessToken } from '../domain/guest-delivery.js';
import { requestOtp, verifyOtp } from '../domain/portal.js';
import { maskSecret, parseSecretsKey } from '../domain/secrets.js';
import { radiusUsername } from '../domain/radius.js';
import { createPlan, listPlans, updatePlan } from '../domain/plans.js';
import {
  defaultCurrency,
  paymentsCsv,
  paymentsForExport,
  revenueByMethod,
  revenueByPlan,
  revenueDaily,
  summary,
} from '../domain/reports.js';
import {
  MAX_REMINDERS_PER_OPERATOR_PER_DAY,
  MIN_REMINDER_PLAN_MINUTES,
  REMINDER_HOUR_CHOICES,
  getReminderSettings,
  saveReminderSettings,
  setCustomerReminders,
} from '../domain/reminders.js';
import {
  RADIUS_SERVER_ADDRESS,
  createRouter,
  createSite,
  deleteRouter,
  deleteSite,
  listRouters,
  listSites,
  mikrotikCommands,
  requestRadiusReload,
  rotateRouterSecret,
} from '../domain/routers.js';
import { radiusTraffic } from '../domain/traffic.js';
import { customerUsage } from '../domain/usage.js';
import { listTenants, setTenantStatus } from '../domain/tenants.js';
import {
  SERVICE_REQUEST_STATUSES,
  createServiceRequest,
  listServiceRequests,
  setServiceRequestStatus,
} from '../domain/service-requests.js';
import { activatePlan, cancelSubscription } from '../domain/subscriptions.js';
import { createVoucherBatch, redeemPaymentVoucher, redeemVoucher, voidVoucher } from '../domain/vouchers.js';
import { normalizePhone, safeEqual } from '../domain/util.js';
import { MTN_MOMO, deleteProviderConfig, loadProvider, readProviderConfig, saveProviderConfig } from '../payments/providers.js';
import type { MomoConfig } from '../payments/mtn-momo.js';
import type { SmsSender } from '../sms.js';

export interface AuthContext {
  tenantId: string;
  tenantSlug: string;
  actorType: 'staff' | 'api_key';
  actorId: string;
  role: Role | null;
  permissions: Set<string>;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext;
  }
}

export interface BuildOptions {
  db: Db;
  config: Pick<Config, 'jwtSecret' | 'platformAdminToken' | 'secretsKey' | 'publicBaseUrl'>;
  sms: SmsSender;
  /** Used for calls to payment providers; replaced by a fake in tests. */
  fetchImpl?: typeof fetch;
  logger?: boolean;
  loginRateLimit?: number;
  portalRateLimit?: number;
  platformRateLimit?: number;
  healthRateLimit?: number;
  /** Reverse proxies trusted for visitor addresses. Defaults to loopback (Caddy on the same server). */
  trustProxy?: boolean | string;
  /** Most payment prompts per hour that visitors who are not signed in can trigger for one operator. */
  publicPaymentPromptsPerHour?: number;
  /** File the server writes to when routers change, so a small service can reload FreeRADIUS. */
  radiusReloadFile?: string;
  /** RADIUS CoA/Disconnect requests sent to routers. Off unless configured. */
  coa?: CoaOptions;
  /** Folder holding the built dashboard and portal (admin.html, portal.html, assets/). Omit to serve the API only. */
  webRoot?: string;
}

const phoneField = z.string().min(9).max(20);
const accountIdField = z.string().trim().min(4).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const ACCOUNT_PLAN_MINUTES = 30 * 24 * 60;
const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export async function buildApp(opts: BuildOptions): Promise<FastifyInstance> {
  const { db, config } = opts;
  const secretsKey = parseSecretsKey(config.secretsKey);
  const coa = opts.coa ?? DEFAULT_COA;
  // Behind Caddy every connection comes from 127.0.0.1; trusting loopback restores the visitor's real
  // address so the per-visitor rate limits stay per visitor. Other peers cannot spoof X-Forwarded-For.
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: opts.trustProxy ?? 'loopback' });

  await app.register(fastifyJwt, { secret: config.jwtSecret });
  await app.register(fastifyRateLimit, { global: false });
  app.decorateRequest('auth', null as unknown as AuthContext);

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  if (opts.webRoot) {
    const webRoot = opts.webRoot;
    await app.register(fastifyStatic, {
      root: join(webRoot, 'assets'),
      prefix: '/assets/',
      immutable: true,
      maxAge: '1y',
      decorateReply: false,
    });
    const pages = new Map<string, string>();
    const page = (file: string) => async (_req: FastifyRequest, reply: any) => {
      if (!pages.has(file)) pages.set(file, await readFile(join(webRoot, file), 'utf8'));
      return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(pages.get(file));
    };
    app.get('/', page('index.html'));
    app.get('/admin', page('admin.html'));
    app.get('/admin/*', page('admin.html'));
    app.get('/p/*', page('portal.html'));
    app.get('/favicon.svg', async (_req, reply) =>
      reply.header('cache-control', 'public, max-age=86400').type('image/svg+xml').send(await readFile(join(webRoot, 'favicon.svg'))),
    );
  }

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'validation_error',
          message: 'The request is not valid',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: 'bad_request', message: err.message } });
    }
    req.log.error(err);
    return reply.status(500).send({ error: { code: 'internal', message: 'Something went wrong' } });
  });

  // ------------------------------------------------------------ authentication

  async function authenticate(req: FastifyRequest): Promise<AuthContext> {
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey === 'string' && apiKey) {
      const r = await db.query<{
        id: string;
        tenant_id: string;
        scopes: string[];
        slug: string;
      }>(
        `select k.id, k.tenant_id, k.scopes, t.slug
           from api_keys k join tenants t on t.id = k.tenant_id
          where k.key_hash = $1 and k.revoked_at is null and t.status = 'active'`,
        [hashApiKey(apiKey)],
      );
      const k = r.rows[0];
      if (!k) throw unauthorized('Invalid API key');
      // At most one write per key per minute; otherwise every API call updates the same row.
      await db.query(
        `update api_keys set last_used_at = now()
          where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')`,
        [k.id],
      );
      return {
        tenantId: k.tenant_id,
        tenantSlug: k.slug,
        actorType: 'api_key',
        actorId: k.id,
        role: null,
        permissions: new Set(k.scopes.filter((s) => !KEY_FORBIDDEN.includes(s as Permission))),
      };
    }

    let payload: { kind?: string; sub?: string; tid?: string };
    try {
      payload = await req.jwtVerify<{ kind?: string; sub?: string; tid?: string }>();
    } catch {
      throw unauthorized();
    }
    if (payload.kind !== 'staff') throw unauthorized();
    const r = await db.query<{ id: string; tenant_id: string; role: Role; slug: string }>(
      `select s.id, s.tenant_id, s.role, t.slug
         from staff s join tenants t on t.id = s.tenant_id
        where s.id = $1 and s.tenant_id = $2 and s.active and t.status = 'active'`,
      [payload.sub ?? null, payload.tid ?? null],
    );
    const s = r.rows[0];
    if (!s) throw unauthorized('This account is no longer active');
    return {
      tenantId: s.tenant_id,
      tenantSlug: s.slug,
      actorType: 'staff',
      actorId: s.id,
      role: s.role,
      permissions: new Set(ROLE_PERMISSIONS[s.role]),
    };
  }

  /** preHandler that requires a login (or API key) holding the given permission. */
  const guard = (permission: Permission) => async (req: FastifyRequest) => {
    req.auth = await authenticate(req);
    if (!req.auth.permissions.has(permission)) throw forbidden();
  };

  const actor = (a: AuthContext) => ({
    tenantId: a.tenantId,
    actorType: a.actorType,
    actorId: a.actorId,
  });

  const requirePlatform = (req: FastifyRequest) => {
    const token = req.headers['x-platform-token'];
    if (typeof token !== 'string' || !safeEqual(token, config.platformAdminToken)) throw unauthorized();
  };

  // ------------------------------------------------------------------ public

  app.get(
    '/healthz',
    { config: { rateLimit: { max: opts.healthRateLimit ?? 120, timeWindow: '1 minute' } } },
    async () => {
      await db.query('select 1');
      return { ok: true };
    },
  );

  app.post(
    '/v1/auth/login',
    { config: { rateLimit: { max: opts.loginRateLimit ?? 10, timeWindow: '1 minute' } } },
    async (req) => {
      const body = z
        .object({ tenant: z.string().min(1), email: z.string().email(), password: z.string().min(1) })
        .parse(req.body);
      const r = await db.query<{ id: string; tenant_id: string; password_hash: string; role: Role; name: string }>(
        `select s.id, s.tenant_id, s.password_hash, s.role, s.name
           from staff s join tenants t on t.id = s.tenant_id
          where t.slug = $1 and t.status = 'active' and s.email = $2 and s.active`,
        [body.tenant.toLowerCase(), body.email.toLowerCase()],
      );
      const staff = r.rows[0];
      // Always run a password check so response time does not reveal whether the account exists.
      const hash = staff?.password_hash ?? '$2a$10$CwTycUXWue0Thq9StjUM0uJ8.4oYDYGZDq8FqVpDDW6dtyXWfXlFy';
      const ok = await verifyPassword(body.password, hash);
      if (!staff || !ok) throw unauthorized('Wrong tenant, email or password');
      const token = app.jwt.sign({ kind: 'staff', sub: staff.id, tid: staff.tenant_id }, { expiresIn: '12h' });
      return { token, role: staff.role, name: staff.name };
    },
  );

  app.post(
    '/v1/platform/tenants',
    { config: { rateLimit: { max: opts.platformRateLimit ?? 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      requirePlatform(req);
      const body = z
        .object({
          slug: z.string(),
          name: z.string().min(1).max(100),
          ownerEmail: z.string().email(),
          ownerName: z.string().min(1).max(100),
          ownerPassword: z.string(),
        })
        .parse(req.body);
      const out = await db.tx(async (q) => {
        const created = await createTenantWithOwner(q, body);
        await audit(q, {
          tenantId: created.tenantId,
          actorType: 'platform',
          action: 'tenant.create',
          entity: 'tenant',
          entityId: created.tenantId,
          meta: { slug: body.slug },
        });
        return created;
      });
      return reply.status(201).send({ tenantId: out.tenantId, slug: body.slug });
    },
  );

  app.get(
    '/v1/platform/tenants',
    { config: { rateLimit: { max: opts.platformRateLimit ?? 20, timeWindow: '1 minute' } } },
    async (req) => {
      requirePlatform(req);
      return { tenants: await listTenants(db) };
    },
  );

  const setTenantStatusRoute = (status: 'active' | 'suspended') =>
    app.post(
      `/v1/platform/tenants/:id/${status === 'suspended' ? 'suspend' : 'resume'}`,
      { config: { rateLimit: { max: opts.platformRateLimit ?? 20, timeWindow: '1 minute' } } },
      async (req) => {
        requirePlatform(req);
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        const target = await setTenantStatus(db, id, status);
        await audit(db, {
          tenantId: id,
          actorType: 'platform',
          action: status === 'suspended' ? 'tenant.suspend' : 'tenant.resume',
          entity: 'tenant',
          entityId: id,
          meta: { slug: target.slug },
        });
        return { id, status };
      },
    );
  setTenantStatusRoute('suspended');
  setTenantStatusRoute('active');

  app.get(
    '/v1/me',
    {
      preHandler: async (req: FastifyRequest) => {
        req.auth = await authenticate(req);
      },
    },
    async (req) => {
      const t = await db.query<{ name: string; slug: string }>('select name, slug from tenants where id = $1', [req.auth.tenantId]);
      return {
        tenant: t.rows[0],
        role: req.auth.role,
        actorType: req.auth.actorType,
        permissions: [...req.auth.permissions].sort(),
        publicBaseUrl: config.publicBaseUrl,
      };
    },
  );

  app.post(
    '/v1/auth/password',
    {
      preHandler: async (req: FastifyRequest) => {
        req.auth = await authenticate(req);
      },
    },
    async (req) => {
      if (req.auth.actorType !== 'staff') throw forbidden('Only a signed-in team member can change their password');
      const body = z
        .object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(10).max(200) })
        .parse(req.body);
      const current = await db.query<{ password_hash: string }>(
        'select password_hash from staff where id = $1 and tenant_id = $2 and active',
        [req.auth.actorId, req.auth.tenantId],
      );
      if (!current.rows[0]) throw unauthorized();
      if (!(await verifyPassword(body.currentPassword, current.rows[0].password_hash))) {
        throw badRequest('wrong_password', 'The current password is not right');
      }
      const hash = await hashPassword(body.newPassword);
      await db.tx(async (q) => {
        await q.query('update staff set password_hash = $3 where id = $1 and tenant_id = $2', [
          req.auth.actorId,
          req.auth.tenantId,
          hash,
        ]);
        await audit(q, { ...actor(req.auth), action: 'staff.password.change', entity: 'staff', entityId: req.auth.actorId });
      });
      return { changed: true };
    },
  );

  // --------------------------------------------------------------- hotspot QR link

  app.get('/v1/portal-link', { preHandler: guard('plans:read') }, async (req) => ({
    slug: req.auth.tenantSlug,
    portalPath: `/p/${req.auth.tenantSlug}`,
    suggestedBaseUrl: config.publicBaseUrl,
  }));

  app.get('/v1/portal-link/qr', { preHandler: guard('plans:read') }, async (req) => {
    const { base } = z.object({ base: z.string().max(300).optional() }).parse(req.query);
    const fallback = config.publicBaseUrl ?? `${req.protocol}://${req.headers.host ?? 'localhost'}`;
    let origin: string;
    try {
      const parsed = new URL((base?.trim() || fallback).replace(/\/+$/, ''));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
      origin = parsed.origin;
    } catch {
      throw badRequest('invalid_base_url', 'Enter a full address such as https://billing.example.com');
    }
    const url = `${origin}/p/${req.auth.tenantSlug}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', width: 512 });
    return { url, svg };
  });

  // ------------------------------------------------------------------- plans

  app.get('/v1/plans', { preHandler: guard('plans:read') }, async (req) => {
    const { all } = z.object({ all: z.enum(['true', 'false']).optional() }).parse(req.query);
    return { plans: await listPlans(db, req.auth.tenantId, all === 'true') };
  });

  app.post('/v1/plans', { preHandler: guard('plans:write') }, async (req, reply) => {
    const body = z
      .object({
        name: z.string().min(1).max(80),
        price: z.number().int().min(0),
        durationMinutes: z.number().int().min(1).max(525600),
        rateLimit: z.string().regex(/^[0-9]+[kKmM]?\/[0-9]+[kKmM]?$/).nullable().optional(),
        dataCapMb: z.number().int().min(1).max(1048576).nullable().optional(),
        throttleRate: z.string().regex(/^[0-9]+[kKmM]?\/[0-9]+[kKmM]?$/).nullable().optional(),
        graceMinutes: z.number().int().min(0).max(10080).optional(),
        agentPrice: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
        sharedUsers: z.number().int().min(1).max(10).optional(),
        maxFreePerCustomer: z.number().int().min(1).nullable().optional(),
      })
      .parse(req.body);
    const plan = await db.tx(async (q) => {
      const p = await createPlan(q, req.auth.tenantId, body);
      await audit(q, { ...actor(req.auth), action: 'plan.create', entity: 'plan', entityId: p.id, meta: body });
      return p;
    });
    return reply.status(201).send(plan);
  });

  app.patch('/v1/plans/:id', { preHandler: guard('plans:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        name: z.string().min(1).max(80).optional(),
        price: z.number().int().min(0).optional(),
        active: z.boolean().optional(),
        rateLimit: z.string().regex(/^[0-9]+[kKmM]?\/[0-9]+[kKmM]?$/).nullable().optional(),
        durationMinutes: z.number().int().min(1).max(525600).optional(),
        dataCapMb: z.number().int().min(1).max(1048576).nullable().optional(),
        throttleRate: z.string().regex(/^[0-9]+[kKmM]?\/[0-9]+[kKmM]?$/).nullable().optional(),
        graceMinutes: z.number().int().min(0).max(10080).optional(),
        agentPrice: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
        sharedUsers: z.number().int().min(1).max(10).optional(),
        maxFreePerCustomer: z.number().int().min(1).nullable().optional(),
      })
      .parse(req.body);
    return db.tx(async (q) => {
      const p = await updatePlan(q, req.auth.tenantId, id, body);
      await audit(q, { ...actor(req.auth), action: 'plan.update', entity: 'plan', entityId: id, meta: body });
      return p;
    });
  });

  // --------------------------------------------------------------- customers

  app.get('/v1/customers', { preHandler: guard('customers:read') }, async (req) => {
    const { limit, offset } = pagination.parse(req.query);
    const { q } = z.object({ q: z.string().max(40).optional() }).parse(req.query);
    // Phones are stored as 2567XXXXXXXX, but people type 07XX..., so drop a leading 0 before matching.
    const digits = (q ?? '').replace(/\D+/g, '').replace(/^0/, '');
    const r = await db.query(
      `select c.*,
              (select p.name from subscriptions s join plans p on p.id = s.plan_id
                where s.customer_id = c.id and s.status = 'active') as active_plan,
              (select s.expires_at from subscriptions s where s.customer_id = c.id and s.status = 'active') as active_until
         from customers c
        where c.tenant_id = $1 and ($5 = '' or ($2 <> '' and c.phone like '%' || $2 || '%')
          or lower(coalesce(c.name, '')) like '%' || lower($5) || '%'
          or lower(coalesce(c.account_id, '')) like '%' || lower($5) || '%')
        order by c.created_at desc limit $3 offset $4`,
      [req.auth.tenantId, digits, limit, offset, q ?? ''],
    );
    return {
      customers: r.rows.map((row: any) => ({ ...publicCustomer(row), activePlan: row.active_plan, activeUntil: row.active_until })),
    };
  });

  app.post('/v1/customers', { preHandler: guard('customers:write') }, async (req, reply) => {
    const body = z.object({
      phone: phoneField,
      name: z.string().max(100).optional(),
      accountId: accountIdField.optional(),
    }).parse(req.body);
    const out = await db.tx(async (q) => {
      const res = await findOrCreateCustomer(q, req.auth.tenantId, body.phone, body.name);
      if (body.accountId) {
        res.customer = await setCustomerAccountId(q, req.auth.tenantId, res.customer.id, body.accountId);
      }
      if (res.created) {
        await audit(q, { ...actor(req.auth), action: 'customer.create', entity: 'customer', entityId: res.customer.id });
      }
      return res;
    });
    return reply
      .status(out.created ? 201 : 200)
      .send({ ...publicCustomer(out.customer), hotspotPassword: out.customer.hotspot_password, created: out.created });
  });

  app.get('/v1/customers/:id', { preHandler: guard('customers:read') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const c = await getCustomer(db, req.auth.tenantId, id);
    const subs = await db.query(
      `select s.id, s.status, s.starts_at as "startsAt", s.expires_at as "expiresAt", s.grace_until as "graceUntil",
              s.source, p.name as plan
         from subscriptions s join plans p on p.id = s.plan_id
        where s.customer_id = $1 and s.tenant_id = $2 order by s.starts_at desc limit 20`,
      [id, req.auth.tenantId],
    );
    return { ...publicCustomer(c), remindersEnabled: c.reminders_enabled, subscriptions: subs.rows };
  });

  app.get('/v1/customers/:id/usage', { preHandler: guard('customers:read') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await getCustomer(db, req.auth.tenantId, id);
    return customerUsage(db, req.auth.tenantId, req.auth.tenantSlug, id);
  });

  app.put('/v1/customers/:id/reminders', { preHandler: guard('customers:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ enabled: z.boolean() }).parse(req.body);
    return db.tx(async (q) => {
      await setCustomerReminders(q, req.auth.tenantId, id, body.enabled);
      await audit(q, { ...actor(req.auth), action: 'customer.reminders.update', entity: 'customer', entityId: id, meta: { enabled: body.enabled } });
      return { enabled: body.enabled };
    });
  });

  app.patch('/v1/customers/:id', { preHandler: guard('customers:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ accountId: accountIdField.nullable() }).parse(req.body);
    return db.tx(async (q) => {
      const customer = await setCustomerAccountId(q, req.auth.tenantId, id, body.accountId);
      await audit(q, { ...actor(req.auth), action: 'customer.account_id.update', entity: 'customer', entityId: id });
      return publicCustomer(customer);
    });
  });

  app.post('/v1/customers/:id/reset-password', { preHandler: guard('customers:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const out = await db.tx(async (q) => {
      const hotspotPassword = await resetHotspotPassword(q, req.auth.tenantId, id);
      await audit(q, { ...actor(req.auth), action: 'customer.reset_password', entity: 'customer', entityId: id });
      return { hotspotPassword };
    });
    if (coa.enabled) {
      await disconnectCustomerSessions(db, req.auth.tenantId, req.auth.tenantSlug, id, coa).catch((err) => {
        req.log.warn({ err, customerId: id }, 'disconnect request after password reset failed');
      });
    }
    return out;
  });

  // Ends open sessions straight away when CoA is switched on. Without CoA the customer keeps
  // using their current session until it re-authenticates or expires.
  app.post('/v1/customers/:id/disconnect', { preHandler: guard('customers:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await getCustomer(db, req.auth.tenantId, id);
    const outcome = await disconnectCustomerSessions(db, req.auth.tenantId, req.auth.tenantSlug, id, coa);
    if (outcome.attempted > 0) {
      await audit(db, {
        ...actor(req.auth),
        action: 'customer.disconnect',
        entity: 'customer',
        entityId: id,
        meta: outcome,
      });
    }
    return outcome;
  });

  app.post('/v1/customers/:id/subscriptions', { preHandler: guard('subscriptions:write') }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ planId: z.string().uuid() }).parse(req.body);
    const sub = await db.tx(async (q) => {
      const s = await activatePlan(q, { id: req.auth.tenantId, slug: req.auth.tenantSlug }, id, body.planId, {
        source: 'admin',
      });
      await audit(q, {
        ...actor(req.auth),
        action: 'subscription.create',
        entity: 'subscription',
        entityId: s.id,
        meta: { customerId: id, planId: body.planId },
      });
      return s;
    });
    return reply.status(201).send({
      id: sub.id,
      status: sub.status,
      startsAt: sub.starts_at,
      expiresAt: sub.expires_at,
    });
  });

  app.post('/v1/subscriptions/:id/cancel', { preHandler: guard('subscriptions:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const sub = await db.tx(async (q) => {
      const s = await cancelSubscription(q, req.auth.tenantId, id);
      await audit(q, { ...actor(req.auth), action: 'subscription.cancel', entity: 'subscription', entityId: id });
      return s;
    });
    if (coa.enabled) {
      await disconnectCustomerSessions(db, req.auth.tenantId, req.auth.tenantSlug, sub.customer_id, coa).catch((err) => {
        req.log.warn({ err, customerId: sub.customer_id }, 'disconnect request after cancel failed');
      });
    }
    return { id: sub.id, status: 'cancelled' };
  });

  // ---------------------------------------------------------------- vouchers

  app.post('/v1/voucher-batches', { preHandler: guard('vouchers:write') }, async (req, reply) => {
    const body = z
      .object({ planId: z.string().uuid(), quantity: z.number().int().min(1).max(500), note: z.string().max(200).optional() })
      .parse(req.body);
    const createdBy = req.auth.actorType === 'staff' ? req.auth.actorId : null;
    const agentId = req.auth.role === 'agent' ? req.auth.actorId : null;
    const out = await db.tx(async (q) => {
      const b = await createVoucherBatch(q, req.auth.tenantId, body.planId, body.quantity, createdBy, body.note, { agentId });
      await audit(q, {
        ...actor(req.auth),
        action: 'voucher_batch.create',
        entity: 'voucher_batch',
        entityId: b.batchId,
        meta: { planId: body.planId, quantity: body.quantity },
      });
      return b;
    });
    return reply.status(201).send(out);
  });

  app.get('/v1/vouchers', { preHandler: guard('vouchers:read') }, async (req) => {
    const { limit, offset } = pagination.parse(req.query);
    const { status } = z.object({ status: z.enum(['unused', 'redeemed', 'void']).optional() }).parse(req.query);
    // Agents only see vouchers from batches they created.
    const ownOnly = req.auth.role === 'agent';
    const r = await db.query(
      `select v.code, v.status, p.name as plan, v.created_at as "createdAt", v.redeemed_at as "redeemedAt",
              case when v.payment_id is not null then 'guest_payment' else 'batch' end as source
         from vouchers v join plans p on p.id = v.plan_id
         left join voucher_batches b on b.id = v.batch_id
        where v.tenant_id = $1 and ($2::text is null or v.status = $2)
          and (not $3::boolean or b.created_by = $4::uuid)
        order by v.created_at desc limit $5 offset $6`,
      [req.auth.tenantId, status ?? null, ownOnly, ownOnly ? req.auth.actorId : null, limit, offset],
    );
    return { vouchers: r.rows };
  });

  app.post('/v1/vouchers/:code/void', { preHandler: guard('vouchers:write') }, async (req) => {
    const { code } = z.object({ code: z.string().trim().min(4).max(20) }).parse(req.params);
    // Agents can only cancel vouchers from batches they created themselves.
    const ownBatchOf = req.auth.role === 'agent' ? req.auth.actorId : null;
    return db.tx(async (q) => {
      const out = await voidVoucher(q, req.auth.tenantId, code, { ownBatchOf });
      await audit(q, { ...actor(req.auth), action: 'voucher.void', entity: 'voucher', entityId: out.code });
      return { code: out.code, status: 'void' };
    });
  });

  app.post('/v1/vouchers/redeem', { preHandler: guard('vouchers:write') }, async (req) => {
    const body = z
      .object({ code: z.string().min(4).max(20), phone: phoneField, name: z.string().max(100).optional() })
      .parse(req.body);
    return db.tx(async (q) => {
      const out = await redeemVoucher(q, { id: req.auth.tenantId, slug: req.auth.tenantSlug }, body.code, body.phone, body.name);
      await audit(q, {
        ...actor(req.auth),
        action: 'voucher.redeem',
        entity: 'customer',
        entityId: out.customerId,
        meta: { code: body.code.trim().toUpperCase() },
      });
      return {
        customerId: out.customerId,
        hotspotPassword: out.hotspotPassword,
        subscription: {
          id: out.subscription.id,
          status: out.subscription.status,
          startsAt: out.subscription.starts_at,
          expiresAt: out.subscription.expires_at,
        },
      };
    });
  });

  // ------------------------------------------------------------ agent wallets

  app.get('/v1/agents', { preHandler: guard('customers:read') }, async (req) => {
    const [currency, agents] = await Promise.all([
      defaultCurrency(db, req.auth.tenantId),
      listAgents(db, req.auth.tenantId),
    ]);
    return { currency, agents };
  });

  app.get('/v1/agents/:id/wallet', { preHandler: guard('customers:read') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return getWallet(db, req.auth.tenantId, id);
  });

  // Money an agent pays the operator (positive) or a correction (negative).
  app.post('/v1/agents/:id/wallet', { preHandler: guard('payments:record') }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        amount: z.number().int().min(-MAX_WALLET_ADJUSTMENT).max(MAX_WALLET_ADJUSTMENT),
        note: z.string().trim().max(200).optional(),
      })
      .parse(req.body);
    const out = await db.tx(async (q) => {
      const r = await adjustWallet(
        q,
        req.auth.tenantId,
        id,
        { amount: body.amount, note: body.note },
        req.auth.actorType === 'staff' ? req.auth.actorId : null,
      );
      await audit(q, {
        ...actor(req.auth),
        action: 'agent.wallet.adjust',
        entity: 'agent',
        entityId: id,
        meta: { amount: body.amount, note: body.note ?? null, balance: r.balance },
      });
      return r;
    });
    return reply.status(201).send({ staffId: id, ...out });
  });

  // An agent's own wallet (the Agents & wallets page uses this for agents).
  app.get('/v1/agent/wallet', { preHandler: guard('vouchers:write') }, async (req) => {
    if (req.auth.actorType !== 'staff' || req.auth.role !== 'agent') throw forbidden('Only agents have a wallet');
    return getWallet(db, req.auth.tenantId, req.auth.actorId);
  });

  // ----------------------------------------------------------------- reports

  app.get('/v1/reports/summary', { preHandler: guard('reports:read') }, async (req) => summary(db, req.auth.tenantId));

  app.get('/v1/reports/traffic', { preHandler: guard('traffic:read') }, async (req) =>
    radiusTraffic(db, req.auth.tenantId),
  );

  app.get('/v1/reports/revenue-daily', { preHandler: guard('reports:read') }, async (req) => {
    const { days } = z.object({ days: z.coerce.number().int().min(7).max(90).default(30) }).parse(req.query);
    const [currency, rows] = await Promise.all([
      defaultCurrency(db, req.auth.tenantId),
      revenueDaily(db, req.auth.tenantId, days),
    ]);
    return { currency, days: rows };
  });

  app.get('/v1/reports/revenue-by-plan', { preHandler: guard('reports:read') }, async (req) => {
    const { days } = z.object({ days: z.coerce.number().int().min(7).max(90).default(30) }).parse(req.query);
    const [currency, rows] = await Promise.all([
      defaultCurrency(db, req.auth.tenantId),
      revenueByPlan(db, req.auth.tenantId, days),
    ]);
    return { currency, rows };
  });

  app.get('/v1/reports/revenue-by-method', { preHandler: guard('reports:read') }, async (req) => {
    const { days } = z.object({ days: z.coerce.number().int().min(7).max(90).default(30) }).parse(req.query);
    const [currency, rows] = await Promise.all([
      defaultCurrency(db, req.auth.tenantId),
      revenueByMethod(db, req.auth.tenantId, days),
    ]);
    return { currency, rows };
  });

  // Contains customer phone numbers, so it needs customers:read rather than reports:read.
  app.get('/v1/reports/payments.csv', { preHandler: guard('customers:read') }, async (req, reply) => {
    const { days, status } = z
      .object({
        days: z.coerce.number().int().min(1).max(365).default(30),
        status: z.enum(['pending', 'succeeded', 'failed', 'review']).optional(),
      })
      .parse(req.query);
    const rows = await paymentsForExport(db, req.auth.tenantId, days, status ?? null);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="payments-${req.auth.tenantSlug}-${days}d.csv"`)
      .send(paymentsCsv(rows));
  });

  app.get('/v1/audit', { preHandler: guard('audit:read') }, async (req) => {
    const { limit, offset } = pagination.parse(req.query);
    const r = await db.query(
      `select a.id, a.actor_type as "actorType", a.actor_id as "actorId", s.name as "actorName",
              a.action, a.entity, a.entity_id as "entityId", a.meta, a.created_at as "createdAt"
         from audit_log a
         left join staff s on a.actor_type = 'staff' and s.id::text = a.actor_id
        where a.tenant_id = $1 order by a.id desc limit $2 offset $3`,
      [req.auth.tenantId, limit, offset],
    );
    return { entries: r.rows };
  });

  // ------------------------------------------------------------ sites & routers

  app.get('/v1/sites', { preHandler: guard('routers:manage') }, async (req) => ({ sites: await listSites(db, req.auth.tenantId) }));

  app.post('/v1/sites', { preHandler: guard('routers:manage') }, async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(1).max(80), notes: z.string().max(300).optional() }).parse(req.body);
    const id = await db.tx(async (q) => {
      const siteId = await createSite(q, req.auth.tenantId, body);
      await audit(q, { ...actor(req.auth), action: 'site.create', entity: 'site', entityId: siteId, meta: { name: body.name } });
      return siteId;
    });
    return reply.status(201).send({ id });
  });

  app.delete('/v1/sites/:id', { preHandler: guard('routers:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await db.tx(async (q) => {
      await deleteSite(q, req.auth.tenantId, id);
      await audit(q, { ...actor(req.auth), action: 'site.delete', entity: 'site', entityId: id });
    });
    return { id, deleted: true };
  });

  app.get('/v1/routers', { preHandler: guard('routers:manage') }, async (req) => ({
    routers: await listRouters(db, req.auth.tenantId),
    serverAddress: RADIUS_SERVER_ADDRESS,
    realm: `${req.auth.tenantSlug}.wifi`,
  }));

  app.post('/v1/routers', { preHandler: guard('routers:manage') }, async (req, reply) => {
    const body = z
      .object({ name: z.string().trim().min(1).max(60), nasIp: z.string().trim(), siteId: z.string().uuid().nullable().optional() })
      .parse(req.body);
    const tenant = { id: req.auth.tenantId, slug: req.auth.tenantSlug };
    const made = await db.tx(async (q) => {
      const r = await createRouter(q, tenant, body);
      await audit(q, { ...actor(req.auth), action: 'router.create', entity: 'router', entityId: r.id, meta: { name: body.name, nasIp: body.nasIp } });
      return r;
    });
    const reloadRequested = await requestRadiusReload(opts.radiusReloadFile);
    // The secret is shown only now. It is not stored anywhere the dashboard can read it back.
    return reply.status(201).send({
      id: made.id,
      secret: made.secret,
      radiusApplied: made.radiusApplied,
      reloadRequested,
      commands: mikrotikCommands({ slug: tenant.slug, nasIp: body.nasIp, secret: made.secret }),
    });
  });

  app.post('/v1/routers/:id/rotate-secret', { preHandler: guard('routers:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const tenant = { id: req.auth.tenantId, slug: req.auth.tenantSlug };
    const out = await db.tx(async (q) => {
      const r = await rotateRouterSecret(q, tenant, id);
      await audit(q, { ...actor(req.auth), action: 'router.rotate_secret', entity: 'router', entityId: id });
      return r;
    });
    const reloadRequested = await requestRadiusReload(opts.radiusReloadFile);
    return {
      secret: out.secret,
      radiusApplied: out.radiusApplied,
      reloadRequested,
      commands: mikrotikCommands({ slug: tenant.slug, nasIp: out.nasIp, secret: out.secret }),
    };
  });

  app.delete('/v1/routers/:id', { preHandler: guard('routers:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const tenant = { id: req.auth.tenantId, slug: req.auth.tenantSlug };
    await db.tx(async (q) => {
      await deleteRouter(q, tenant, id);
      await audit(q, { ...actor(req.auth), action: 'router.delete', entity: 'router', entityId: id });
    });
    await requestRadiusReload(opts.radiusReloadFile);
    return { id, deleted: true };
  });

  // ------------------------------------------------------------------- staff

  app.get('/v1/staff', { preHandler: guard('staff:manage') }, async (req) => {
    const r = await db.query(
      `select id, email, name, role, active, created_at as "createdAt" from staff where tenant_id = $1 order by created_at`,
      [req.auth.tenantId],
    );
    return { staff: r.rows };
  });

  app.post('/v1/staff', { preHandler: guard('staff:manage') }, async (req, reply) => {
    const body = z
      .object({
        email: z.string().email(),
        name: z.string().min(1).max(100),
        role: z.enum(['manager', 'support', 'agent', 'viewer']),
        password: z.string().min(10).max(200),
      })
      .parse(req.body);
    const hash = await hashPassword(body.password);
    try {
      const id = await db.tx(async (q) => {
        const r = await q.query<{ id: string }>(
          `insert into staff (tenant_id, email, name, role, password_hash) values ($1, $2, $3, $4, $5) returning id`,
          [req.auth.tenantId, body.email.toLowerCase(), body.name, body.role, hash],
        );
        await audit(q, {
          ...actor(req.auth),
          action: 'staff.create',
          entity: 'staff',
          entityId: r.rows[0]!.id,
          meta: { email: body.email, role: body.role },
        });
        return r.rows[0]!.id;
      });
      return reply.status(201).send({ id, email: body.email.toLowerCase(), role: body.role });
    } catch (err: any) {
      if (err?.code === '23505') throw conflict('email_taken', 'A team member with that email already exists');
      throw err;
    }
  });

  app.patch('/v1/staff/:id', { preHandler: guard('staff:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        role: z.enum(['manager', 'support', 'agent', 'viewer']).optional(),
        active: z.boolean().optional(),
      })
      .refine((b) => b.role !== undefined || b.active !== undefined, 'Provide a role or an active flag')
      .parse(req.body);
    return db.tx(async (q) => {
      const r = await q.query<{ id: string; role: string; active: boolean }>(
        `update staff set role = coalesce($3::text, role), active = coalesce($4::boolean, active)
          where id = $1 and tenant_id = $2 and role <> 'owner'
          returning id, role, active`,
        [id, req.auth.tenantId, body.role ?? null, body.active ?? null],
      );
      if (!r.rows[0]) throw notFound('Team member (the owner cannot be changed)');
      await audit(q, { ...actor(req.auth), action: 'staff.update', entity: 'staff', entityId: id, meta: body });
      return r.rows[0];
    });
  });

  app.post('/v1/staff/:id/deactivate', { preHandler: guard('staff:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      const r = await q.query(
        `update staff set active = false where id = $1 and tenant_id = $2 and role <> 'owner' returning id`,
        [id, req.auth.tenantId],
      );
      if (!r.rows[0]) throw notFound('Team member (the owner cannot be deactivated)');
      await audit(q, { ...actor(req.auth), action: 'staff.deactivate', entity: 'staff', entityId: id });
      return { id, active: false };
    });
  });

  // ---------------------------------------------------------------- API keys

  app.get('/v1/api-keys', { preHandler: guard('apikeys:manage') }, async (req) => {
    const r = await db.query(
      `select id, name, key_prefix as "prefix", scopes, created_at as "createdAt", last_used_at as "lastUsedAt",
              revoked_at as "revokedAt"
         from api_keys where tenant_id = $1 order by created_at desc`,
      [req.auth.tenantId],
    );
    return { keys: r.rows };
  });

  app.post('/v1/api-keys', { preHandler: guard('apikeys:manage') }, async (req, reply) => {
    const body = z
      .object({
        name: z.string().min(1).max(80),
        scopes: z
          .array(z.enum(PERMISSIONS.filter((p) => !KEY_FORBIDDEN.includes(p)) as [Permission, ...Permission[]]))
          .min(1),
      })
      .parse(req.body);
    const k = generateApiKey();
    const createdBy = req.auth.actorType === 'staff' ? req.auth.actorId : null;
    const id = await db.tx(async (q) => {
      const r = await q.query<{ id: string }>(
        `insert into api_keys (tenant_id, name, key_prefix, key_hash, scopes, created_by)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [req.auth.tenantId, body.name, k.prefix, k.hash, body.scopes, createdBy],
      );
      await audit(q, {
        ...actor(req.auth),
        action: 'api_key.create',
        entity: 'api_key',
        entityId: r.rows[0]!.id,
        meta: { name: body.name, scopes: body.scopes },
      });
      return r.rows[0]!.id;
    });
    // The full key is shown only now; only its hash is stored.
    return reply.status(201).send({ id, key: k.key, prefix: k.prefix, scopes: body.scopes });
  });

  app.delete('/v1/api-keys/:id', { preHandler: guard('apikeys:manage') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      const r = await q.query(
        `update api_keys set revoked_at = now() where id = $1 and tenant_id = $2 and revoked_at is null returning id`,
        [id, req.auth.tenantId],
      );
      if (!r.rows[0]) throw notFound('API key');
      await audit(q, { ...actor(req.auth), action: 'api_key.revoke', entity: 'api_key', entityId: id });
      return { id, revoked: true };
    });
  });

  // ------------------------------------------------------- payment settings

  const momoSettings = z.object({
    baseUrl: z.string().url().startsWith('https://').default('https://momoapi.momo.africa'),
    targetEnv: z.string().min(1).max(40).default('mtnuganda'),
    currency: z.string().length(3).default('UGX'),
    subscriptionKey: z.string().min(8).max(200),
    apiUser: z.string().min(4).max(200),
    apiKey: z.string().min(4).max(200),
    sendCallback: z.boolean().default(false),
  });

  app.get('/v1/settings/payments', { preHandler: guard('settings:manage') }, async (req) => {
    const cfg = await readProviderConfig<MomoConfig>(db, secretsKey, req.auth.tenantId, MTN_MOMO);
    return {
      mtn_momo: cfg
        ? {
            configured: true,
            baseUrl: cfg.baseUrl,
            targetEnv: cfg.targetEnv,
            currency: cfg.currency,
            apiUser: maskSecret(cfg.apiUser),
            subscriptionKey: maskSecret(cfg.subscriptionKey),
            callbackEnabled: Boolean(cfg.callbackUrl),
          }
        : { configured: false },
    };
  });

  app.put('/v1/settings/payments/mtn_momo', { preHandler: guard('settings:manage') }, async (req) => {
    const body = momoSettings.parse(req.body);
    let callbackUrl: string | undefined;
    if (body.sendCallback) {
      if (!config.publicBaseUrl) {
        throw badRequest('callback_unavailable', 'Set PUBLIC_BASE_URL on the server before enabling callbacks');
      }
      callbackUrl = `${config.publicBaseUrl}/v1/callbacks/mtn-momo/${req.auth.tenantSlug}`;
    }
    const { sendCallback: _unused, ...rest } = body;
    const cfg: MomoConfig = { ...rest, callbackUrl };
    await db.tx(async (q) => {
      await saveProviderConfig(q, secretsKey, req.auth.tenantId, MTN_MOMO, cfg);
      await audit(q, {
        ...actor(req.auth),
        action: 'settings.payments.update',
        entity: 'payment_provider',
        entityId: MTN_MOMO,
        meta: { baseUrl: cfg.baseUrl, targetEnv: cfg.targetEnv, currency: cfg.currency, callbackEnabled: Boolean(callbackUrl) },
      });
    });
    return { configured: true, callbackUrl: callbackUrl ?? null };
  });

  app.delete('/v1/settings/payments/mtn_momo', { preHandler: guard('settings:manage') }, async (req) => {
    return db.tx(async (q) => {
      const removed = await deleteProviderConfig(q, req.auth.tenantId, MTN_MOMO);
      if (!removed) throw notFound('Payment settings');
      await audit(q, { ...actor(req.auth), action: 'settings.payments.delete', entity: 'payment_provider', entityId: MTN_MOMO });
      return { configured: false };
    });
  });

  app.get('/v1/settings/reminders', { preHandler: guard('settings:manage') }, async (req) => ({
    ...(await getReminderSettings(db, req.auth.tenantId)),
    hourChoices: REMINDER_HOUR_CHOICES,
    minPlanDays: MIN_REMINDER_PLAN_MINUTES / 1440,
    dailyLimit: MAX_REMINDERS_PER_OPERATOR_PER_DAY,
  }));

  app.put('/v1/settings/reminders', { preHandler: guard('settings:manage') }, async (req) => {
    const body = z
      .object({ enabled: z.boolean(), hours: z.number().int().refine((h) => (REMINDER_HOUR_CHOICES as readonly number[]).includes(h), 'Choose 12, 24, 48 or 72 hours') })
      .parse(req.body);
    await db.tx(async (q) => {
      await saveReminderSettings(q, req.auth.tenantId, body);
      await audit(q, { ...actor(req.auth), action: 'settings.reminders.update', entity: 'settings', entityId: 'reminders', meta: body });
    });
    return body;
  });

  app.get('/v1/payments', { preHandler: guard('customers:read') }, async (req) => {
    const { limit, offset } = pagination.parse(req.query);
    const { status } = z.object({ status: z.enum(['pending', 'succeeded', 'failed', 'review']).optional() }).parse(req.query);
    const r = await db.query(
      `select p.id, p.status, p.amount, p.currency, p.provider, p.created_at as "createdAt",
              p.completed_at as "completedAt", p.raw as "providerResponse", p.receipt_no as "receiptNo",
              p.note, s.name as "recordedBy", c.phone, pl.name as plan
         from payments p
         join customers c on c.id = p.customer_id
         join plans pl on pl.id = p.plan_id
         left join staff s on s.id = p.recorded_by
        where p.tenant_id = $1 and ($2::text is null or p.status = $2)
        order by p.created_at desc limit $3 offset $4`,
      [req.auth.tenantId, status ?? null, limit, offset],
    );
    return { payments: r.rows };
  });

  // Money staff took themselves (cash at the counter, a bank transfer). Grants the plan at once.
  app.post('/v1/payments', { preHandler: guard('payments:record') }, async (req, reply) => {
    const body = z
      .object({
        customerId: z.string().uuid(),
        planId: z.string().uuid(),
        method: z.enum(MANUAL_PAYMENT_METHODS).default('cash'),
        note: z.string().trim().max(200).optional(),
        notify: z.boolean().default(true),
      })
      .parse(req.body);
    const recordedBy = req.auth.actorType === 'staff' ? req.auth.actorId : null;
    const out = await db.tx(async (q) => {
      const r = await recordManualPayment(q, req.auth.tenantId, {
        customerId: body.customerId,
        planId: body.planId,
        method: body.method,
        note: body.note,
        recordedBy,
      });
      await audit(q, {
        ...actor(req.auth),
        action: 'payment.manual',
        entity: 'payment',
        entityId: r.paymentId,
        meta: {
          customerId: body.customerId,
          planId: body.planId,
          method: body.method,
          amount: r.amount,
          currency: r.currency,
          receiptNo: r.receiptNo,
        },
      });
      return r;
    });
    if (body.notify) {
      const contact = await db.query<{ phone: string; tenant_name: string }>(
        `select c.phone, t.name as tenant_name
           from customers c join tenants t on t.id = c.tenant_id
          where c.id = $1 and c.tenant_id = $2`,
        [body.customerId, req.auth.tenantId],
      );
      const row = contact.rows[0];
      if (row) {
        await opts.sms
          .send(
            row.phone,
            `${row.tenant_name}: payment received ${out.currency} ${new Intl.NumberFormat('en-US').format(out.amount)} for ${out.planName}. Receipt ${out.receiptNo}.`,
          )
          .catch((err) => req.log.warn({ err }, 'receipt SMS failed'));
      }
    }
    return reply.status(201).send({
      id: out.paymentId,
      status: 'succeeded',
      receiptNo: out.receiptNo,
      amount: out.amount,
      currency: out.currency,
      subscription: {
        id: out.subscription.id,
        status: out.subscription.status,
        startsAt: out.subscription.starts_at,
        expiresAt: out.subscription.expires_at,
      },
    });
  });

  app.get('/v1/service-requests', { preHandler: guard('customers:read') }, async (req) => {
    const { limit, offset } = pagination.parse(req.query);
    const { status } = z.object({ status: z.enum(SERVICE_REQUEST_STATUSES).optional() }).parse(req.query);
    return { requests: await listServiceRequests(db, req.auth.tenantId, { status, limit, offset }) };
  });

  app.patch('/v1/service-requests/:id', { preHandler: guard('customers:write') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ status: z.enum(SERVICE_REQUEST_STATUSES) }).parse(req.body);
    return db.tx(async (q) => {
      const out = await setServiceRequestStatus(q, req.auth.tenantId, id, body.status);
      await audit(q, {
        ...actor(req.auth),
        action: 'service_request.status',
        entity: 'service_request',
        entityId: id,
        meta: { status: body.status },
      });
      return out;
    });
  });

  app.post('/v1/payments/:id/resolve', { preHandler: guard('payments:resolve') }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({ action: z.enum(['approve', 'reject']), note: z.string().trim().max(300).optional() })
      .parse(req.body);
    const out = await resolveReviewPayment(db, req.auth.tenantId, id, body.action);
    await audit(db, {
      ...actor(req.auth),
      action: `payment.resolve.${body.action}`,
      entity: 'payment',
      entityId: id,
      ...(body.note ? { meta: { note: body.note } } : {}),
    });
    if (out.status === 'succeeded') {
      // Guests get their voucher code by SMS; non-guest payments are ignored by this call.
      await sendGuestAccessToken(db, opts.sms, id).catch((err) => {
        req.log.error({ err, paymentId: id }, 'guest access SMS delivery failed; will retry');
      });
    }
    return { id, status: out.status };
  });

  // ---------------------------------------------------------- customer portal

  const portalLimit = (max: number) => ({ rateLimit: { max: opts.portalRateLimit ?? max, timeWindow: '1 minute' } });

  async function portalTenant(slug: string) {
    const r = await db.query<{ id: string; slug: string; name: string }>(
      `select id, slug, name from tenants where slug = $1 and status = 'active'`,
      [slug.toLowerCase()],
    );
    if (!r.rows[0]) throw notFound('Operator');
    return r.rows[0];
  }

  async function portalCustomer(req: FastifyRequest, tenantId: string): Promise<CustomerRow> {
    let payload: { kind?: string; sub?: string; tid?: string };
    try {
      payload = await req.jwtVerify<{ kind?: string; sub?: string; tid?: string }>();
    } catch {
      throw unauthorized();
    }
    if (payload.kind !== 'customer' || payload.tid !== tenantId) throw unauthorized();
    const c = await db.query<CustomerRow>('select * from customers where id = $1 and tenant_id = $2', [payload.sub ?? null, tenantId]);
    if (!c.rows[0]) throw unauthorized();
    return c.rows[0];
  }

  const slugParam = z.object({ slug: z.string().min(2).max(30) });

  // Guest and subscriber-account checkouts send a payment prompt to a phone nobody has verified,
  // so cap how many one operator can send per hour. This stops the system being used to spam
  // strangers' phones, and protects the operator's standing with the mobile money provider.
  async function checkPublicPromptBudget(tenantId: string) {
    const limit = opts.publicPaymentPromptsPerHour ?? 200;
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from payments
        where tenant_id = $1 and (guest_checkout or account_checkout) and created_at > now() - interval '1 hour'`,
      [tenantId],
    );
    if (r.rows[0]!.n >= limit) {
      throw new AppError(429, 'too_many_requests', 'Payments are very busy right now. Please try again in a few minutes.');
    }
  }

  // Portal pages poll every few seconds and two tabs may poll the same payment at once. Share one
  // provider check between overlapping requests so a burst of polls cannot multiply provider calls.
  const inFlightChecks = new Map<string, Promise<string>>();
  async function checkPendingPayment(
    req: FastifyRequest,
    tenantId: string,
    payment: { id: string; status: string; provider: string },
  ): Promise<string> {
    const existing = inFlightChecks.get(payment.id);
    if (existing) return existing.catch(() => payment.status);
    const check = (async () => {
      const provider = await loadProvider(db, secretsKey, tenantId, opts.fetchImpl, payment.provider);
      if (!provider) return payment.status;
      return confirmPayment(db, provider, payment.id);
    })();
    inFlightChecks.set(payment.id, check);
    try {
      return await check;
    } catch (err) {
      req.log.warn({ err, paymentId: payment.id }, 'payment check failed');
      return payment.status;
    } finally {
      inFlightChecks.delete(payment.id);
    }
  }

  app.get('/portal/:slug/plans', { config: portalLimit(60) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const plans = await listPlans(db, t.id);
    return {
      operator: t.name,
      plans: plans.map((p) => ({
        id: p.id,
        name: p.name,
        price: p.price,
        currency: p.currency,
        durationMinutes: p.durationMinutes,
        accountRequired: p.accountRequired,
        rateLimit: p.rateLimit,
        dataCapMb: p.dataCapMb,
      })),
    };
  });

  app.get('/portal/:slug/payment-methods', { config: portalLimit(60) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const provider = await loadProvider(db, secretsKey, t.id, opts.fetchImpl, MTN_MOMO);
    return {
      providers: provider ? [{ id: MTN_MOMO, name: 'MTN Mobile Money' }] : [],
    };
  });

  app.post('/portal/:slug/service-requests', { config: portalLimit(10) }, async (req, reply) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z
      .object({
        service: z.literal('fiber_installation').default('fiber_installation'),
        name: z.string().trim().max(100).optional(),
        phone: phoneField,
        location: z.string().trim().min(2).max(200),
        notes: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    const out = await db.tx(async (q) => {
      const made = await createServiceRequest(q, t.id, body);
      await audit(q, {
        tenantId: t.id,
        actorType: 'system',
        action: 'service_request.create',
        entity: 'service_request',
        entityId: made.id,
        meta: { service: body.service },
      });
      return made;
    });
    return reply.status(201).send(out);
  });

  app.post('/portal/:slug/otp/request', { config: portalLimit(10) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z.object({ phone: phoneField }).parse(req.body);
    await requestOtp(db, opts.sms, t, body.phone);
    return { sent: true };
  });

  app.post('/portal/:slug/otp/verify', { config: portalLimit(20) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z.object({ phone: phoneField, code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const { customer, created } = await verifyOtp(db, t, body.phone, body.code);
    if (created) {
      await audit(db, { tenantId: t.id, actorType: 'system', action: 'customer.register', entity: 'customer', entityId: customer.id });
    }
    const token = app.jwt.sign({ kind: 'customer', sub: customer.id, tid: t.id }, { expiresIn: '2h' });
    return { token, isNew: created, phone: customer.phone };
  });

  app.get('/portal/:slug/me', { config: portalLimit(60) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const c = await portalCustomer(req, t.id);
    const subs = await db.query(
      `select s.id, s.status, s.starts_at as "startsAt", s.expires_at as "expiresAt",
              s.grace_until as "graceUntil", p.name as plan
         from subscriptions s join plans p on p.id = s.plan_id
        where s.customer_id = $1 and s.status in ('active', 'queued', 'grace')
        order by s.starts_at`,
      [c.id],
    );
    const activeVoucher = await db.query<{ code: string }>(
      `select v.code from subscriptions s
         join vouchers v on v.id = s.voucher_id
        where s.customer_id = $1 and s.status in ('active', 'grace') and v.payment_id is not null
        order by case when s.status = 'active' then 0 else 1 end
        limit 1`,
      [c.id],
    );
    return {
      phone: c.phone,
      name: c.name,
      hotspot: activeVoucher.rows[0]
        ? { username: activeVoucher.rows[0].code, password: activeVoucher.rows[0].code }
        : { username: c.phone, password: c.hotspot_password, networkUser: radiusUsername(t.slug, c.phone) },
      reminders: c.reminders_enabled,
      subscriptions: subs.rows,
    };
  });

  app.get('/portal/:slug/me/payments', { config: portalLimit(60) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const c = await portalCustomer(req, t.id);
    const r = await db.query(
      `select p.id, p.receipt_no as "receiptNo", pl.name as plan, p.amount, p.currency,
              p.provider as method, p.status, coalesce(p.completed_at, p.created_at) as "paidAt"
         from payments p join plans pl on pl.id = p.plan_id
        where p.customer_id = $1 and p.tenant_id = $2 and p.status = 'succeeded'
        order by coalesce(p.completed_at, p.created_at) desc
        limit 20`,
      [c.id, t.id],
    );
    return { payments: r.rows };
  });

  app.get('/portal/:slug/me/usage', { config: portalLimit(60) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const c = await portalCustomer(req, t.id);
    return customerUsage(db, t.id, t.slug, c.id);
  });

  app.post('/portal/:slug/preferences', { config: portalLimit(30) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const c = await portalCustomer(req, t.id);
    const body = z.object({ reminders: z.boolean() }).parse(req.body);
    await setCustomerReminders(db, t.id, c.id, body.reminders);
    return { reminders: body.reminders };
  });

  app.post('/portal/:slug/purchase', { config: portalLimit(15) }, async (req, reply) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const customer = await portalCustomer(req, t.id);
    const body = z.object({ planId: z.string().uuid() }).parse(req.body);

    const planRes = await db.query<{ id: string; name: string; price: number; currency: string; active: boolean; duration_minutes: number }>(
      'select id, name, price, currency, active, duration_minutes from plans where id = $1 and tenant_id = $2',
      [body.planId, t.id],
    );
    const plan = planRes.rows[0];
    if (!plan || !plan.active) throw notFound('Plan');
    if (plan.price > 0 && plan.duration_minutes >= ACCOUNT_PLAN_MINUTES) {
      throw badRequest('subscriber_account_required', 'Enter the subscriber account ID to buy this plan');
    }

    if (plan.price === 0) {
      const sub = await db.tx(async (q) => {
        const s = await activatePlan(q, t, customer.id, plan.id, { source: 'free' });
        await audit(q, { tenantId: t.id, actorType: 'system', action: 'subscription.free', entity: 'subscription', entityId: s.id, meta: { customerId: customer.id } });
        return s;
      });
      return reply.status(201).send({ status: 'active', subscription: { id: sub.id, status: sub.status, startsAt: sub.starts_at, expiresAt: sub.expires_at } });
    }

    const provider = await loadProvider(db, secretsKey, t.id, opts.fetchImpl);
    if (!provider) throw new AppError(503, 'payments_unavailable', 'Mobile money payments are not available right now');

    const pending = await db.query<{ n: number }>(
      `select count(*)::int as n from payments where customer_id = $1 and status = 'pending' and created_at > now() - interval '10 minutes'`,
      [customer.id],
    );
    if (pending.rows[0]!.n >= 3) throw new AppError(429, 'too_many_requests', 'Please finish or wait for your earlier payment requests first');

    const reference = randomUUID();
    const paymentId = await createPendingPayment(db, t.id, customer.id, plan.id, MTN_MOMO, reference);
    try {
      await provider.requestPayment({
        reference,
        amount: plan.price,
        currency: plan.currency,
        phone: customer.phone,
        externalId: paymentId,
        message: `WiFi ${plan.name}`,
      });
    } catch (err) {
      req.log.warn({ err }, 'payment request failed');
      await failPayment(db, paymentId, { error: (err as Error).message });
      throw new AppError(502, 'payment_request_failed', 'Could not start the mobile money payment. Please try again.');
    }
    return reply.status(202).send({ paymentId, status: 'pending' });
  });

  app.post('/portal/:slug/guest-purchase', { config: portalLimit(10) }, async (req, reply) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z
      .object({ planId: z.string().uuid(), phone: phoneField, provider: z.literal(MTN_MOMO) })
      .parse(req.body);
    const phone = normalizePhone(body.phone);
    if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');

    const planRes = await db.query<{ id: string; name: string; price: number; currency: string; active: boolean; duration_minutes: number }>(
      'select id, name, price, currency, active, duration_minutes from plans where id = $1 and tenant_id = $2',
      [body.planId, t.id],
    );
    const plan = planRes.rows[0];
    if (!plan || !plan.active) throw notFound('Plan');
    if (plan.price === 0) throw badRequest('guest_paid_plan_required', 'Choose a paid plan for guest checkout');
    if (plan.duration_minutes >= ACCOUNT_PLAN_MINUTES) {
      throw badRequest('subscriber_account_required', 'Choose a subscriber-account plan and enter its account ID');
    }

    const provider = await loadProvider(db, secretsKey, t.id, opts.fetchImpl, body.provider);
    if (!provider) throw new AppError(503, 'payments_unavailable', 'Mobile money payments are not available right now');
    await checkPublicPromptBudget(t.id);

    const { customer, created } = await findOrCreateCustomer(db, t.id, phone);
    if (created) {
      await audit(db, { tenantId: t.id, actorType: 'system', action: 'customer.register', entity: 'customer', entityId: customer.id });
    }
    const pending = await db.query<{ n: number }>(
      `select count(*)::int as n from payments where customer_id = $1 and status = 'pending' and created_at > now() - interval '10 minutes'`,
      [customer.id],
    );
    if (pending.rows[0]!.n >= 3) {
      throw new AppError(429, 'too_many_requests', 'Please finish or wait for your earlier payment requests first');
    }
    const recent = await db.query<{ n: number }>(
      `select count(*)::int as n from payments
        where customer_id = $1 and guest_checkout and created_at > now() - interval '15 minutes'`,
      [customer.id],
    );
    if (recent.rows[0]!.n >= 5) {
      throw new AppError(429, 'too_many_requests', 'Too many payment prompts for this number. Please wait a few minutes.');
    }

    const reference = randomUUID();
    const paymentId = await createPendingPayment(db, t.id, customer.id, plan.id, body.provider, reference, true);
    try {
      await provider.requestPayment({
        reference,
        amount: plan.price,
        currency: plan.currency,
        phone,
        externalId: paymentId,
        message: `WiFi ${plan.name}`,
      });
    } catch (err) {
      req.log.warn({ err }, 'guest payment request failed');
      await failPayment(db, paymentId, { error: (err as Error).message });
      throw new AppError(502, 'payment_request_failed', 'Could not start the mobile money payment. Please try again.');
    }
    return reply.status(202).send({ paymentId, status: 'pending' });
  });

  app.post('/portal/:slug/account-purchase', { config: portalLimit(10) }, async (req, reply) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z
      .object({ planId: z.string().uuid(), accountId: accountIdField, phone: phoneField, provider: z.literal(MTN_MOMO) })
      .parse(req.body);
    const phone = normalizePhone(body.phone);
    if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');

    const planRes = await db.query<{ id: string; name: string; price: number; currency: string; active: boolean; duration_minutes: number }>(
      'select id, name, price, currency, active, duration_minutes from plans where id = $1 and tenant_id = $2',
      [body.planId, t.id],
    );
    const plan = planRes.rows[0];
    if (!plan || !plan.active) throw notFound('Plan');
    if (plan.price === 0 || plan.duration_minutes < ACCOUNT_PLAN_MINUTES) {
      throw badRequest('subscriber_plan_required', 'Choose a paid plan of at least 30 days');
    }

    const account = await db.query<CustomerRow>(
      'select * from customers where tenant_id = $1 and lower(account_id) = lower($2)',
      [t.id, body.accountId],
    );
    const customer = account.rows[0];
    if (!customer) throw notFound('Subscriber account');
    if (req.headers.authorization) {
      const signedInCustomer = await portalCustomer(req, t.id);
      if (signedInCustomer.id !== customer.id) {
        throw new AppError(403, 'account_mismatch', 'Sign in with the phone number linked to this subscriber account');
      }
    }

    const provider = await loadProvider(db, secretsKey, t.id, opts.fetchImpl, body.provider);
    if (!provider) throw new AppError(503, 'payments_unavailable', 'Mobile money payments are not available right now');
    await checkPublicPromptBudget(t.id);
    const pending = await db.query<{ n: number }>(
      `select count(*)::int as n from payments
        where customer_id = $1 and status = 'pending' and created_at > now() - interval '10 minutes'`,
      [customer.id],
    );
    if (pending.rows[0]!.n >= 3) {
      throw new AppError(429, 'too_many_requests', 'Please finish or wait for earlier payment requests for this account');
    }
    const recent = await db.query<{ n: number }>(
      `select count(*)::int as n from payments
        where customer_id = $1 and account_checkout and created_at > now() - interval '15 minutes'`,
      [customer.id],
    );
    if (recent.rows[0]!.n >= 5) {
      throw new AppError(429, 'too_many_requests', 'Too many payment prompts for this account. Please wait a few minutes.');
    }

    const reference = randomUUID();
    const paymentId = await createPendingPayment(db, t.id, customer.id, plan.id, body.provider, reference, false, true);
    try {
      await provider.requestPayment({
        reference,
        amount: plan.price,
        currency: plan.currency,
        phone,
        externalId: paymentId,
        message: `WiFi ${plan.name}`,
      });
    } catch (err) {
      req.log.warn({ err }, 'subscriber account payment request failed');
      await failPayment(db, paymentId, { error: (err as Error).message });
      throw new AppError(502, 'payment_request_failed', 'Could not start the mobile money payment. Please try again.');
    }
    return reply.status(202).send({ paymentId, status: 'pending' });
  });

  app.get('/portal/:slug/payments/:id', { config: portalLimit(60) }, async (req) => {
    const params = slugParam.extend({ id: z.string().uuid() }).parse(req.params);
    const t = await portalTenant(params.slug);
    const customer = await portalCustomer(req, t.id);
    const found = await db.query<{ status: string; provider: string; guest_checkout: boolean }>(
      'select status, provider, guest_checkout from payments where id = $1 and tenant_id = $2 and customer_id = $3',
      [params.id, t.id, customer.id],
    );
    if (!found.rows[0]) throw notFound('Payment');
    const row = found.rows[0];
    // The customer is signed in and actively checking, so ask the provider every time they poll.
    const status =
      row.status === 'pending'
        ? await checkPendingPayment(req, t.id, { id: params.id, status: row.status, provider: row.provider })
        : row.status;
    const accessSmsSent = found.rows[0].guest_checkout && status === 'succeeded'
      ? await sendGuestAccessToken(db, opts.sms, params.id).catch((err) => {
          req.log.error({ err, paymentId: params.id }, 'guest access SMS delivery failed');
          return false;
        })
      : undefined;
    return { id: params.id, status, ...(accessSmsSent === undefined ? {} : { accessSmsSent }) };
  });

  app.get('/portal/:slug/guest-payments/:id', { config: portalLimit(60) }, async (req) => {
    const params = slugParam.extend({ id: z.string().uuid() }).parse(req.params);
    const t = await portalTenant(params.slug);
    const found = await db.query<{ status: string; provider: string }>(
      `select status, provider from payments
        where id = $1 and tenant_id = $2 and guest_checkout`,
      [params.id, t.id],
    );
    if (!found.rows[0]) throw notFound('Payment');
    const row = found.rows[0];
    const status =
      row.status === 'pending'
        ? await checkPendingPayment(req, t.id, { id: params.id, status: row.status, provider: row.provider })
        : row.status;
    const accessSmsSent =
      status === 'succeeded'
        ? await sendGuestAccessToken(db, opts.sms, params.id).catch((err) => {
            req.log.error({ err, paymentId: params.id }, 'guest access SMS delivery failed');
            return false;
          })
        : false;
    return { id: params.id, status, accessSmsSent };
  });

  app.get('/portal/:slug/account-payments/:id', { config: portalLimit(60) }, async (req) => {
    const params = slugParam.extend({ id: z.string().uuid() }).parse(req.params);
    const t = await portalTenant(params.slug);
    const found = await db.query<{ status: string; provider: string }>(
      `select status, provider from payments
        where id = $1 and tenant_id = $2 and account_checkout`,
      [params.id, t.id],
    );
    if (!found.rows[0]) throw notFound('Payment');
    const row = found.rows[0];
    const status =
      row.status === 'pending'
        ? await checkPendingPayment(req, t.id, { id: params.id, status: row.status, provider: row.provider })
        : row.status;
    return { id: params.id, status };
  });

  app.post('/portal/:slug/guest-redeem', { config: portalLimit(10) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const body = z.object({ code: z.string().trim().min(4).max(20) }).parse(req.body);
    return db.tx(async (q) => {
      const out = await redeemPaymentVoucher(q, t, body.code);
      await audit(q, {
        tenantId: t.id,
        actorType: 'system',
        action: 'guest_voucher.redeem',
        entity: 'customer',
        entityId: out.customerId,
      });
      return {
        subscription: {
          id: out.subscription.id,
          status: out.subscription.status,
          startsAt: out.subscription.starts_at,
          expiresAt: out.subscription.expires_at,
        },
      };
    });
  });

  app.post('/portal/:slug/redeem', { config: portalLimit(10) }, async (req) => {
    const t = await portalTenant(slugParam.parse(req.params).slug);
    const customer = await portalCustomer(req, t.id);
    const body = z.object({ code: z.string().min(4).max(20) }).parse(req.body);
    return db.tx(async (q) => {
      const out = await redeemVoucher(q, t, body.code, customer.phone);
      await audit(q, { tenantId: t.id, actorType: 'system', action: 'voucher.redeem', entity: 'customer', entityId: customer.id, meta: { code: body.code.trim().toUpperCase() } });
      return { subscription: { id: out.subscription.id, status: out.subscription.status, startsAt: out.subscription.starts_at, expiresAt: out.subscription.expires_at } };
    });
  });

  // MTN calls this after the customer approves or declines. We only read the order id from the
  // body, then ask MTN directly what happened.
  app.route({
    method: ['POST', 'PUT'],
    url: '/v1/callbacks/mtn-momo/:slug',
    config: { rateLimit: { max: 300, timeWindow: '1 minute' } },
    handler: async (req) => {
      const t = await portalTenant(slugParam.parse(req.params).slug);
      const body = z.object({ externalId: z.string().uuid() }).passthrough().safeParse(req.body);
      if (!body.success) throw badRequest('invalid_callback', 'Missing or invalid externalId');
      const pay = await db.query<{ id: string; guest_checkout: boolean }>(
        `select id, guest_checkout from payments where id = $1 and tenant_id = $2 and provider = $3`,
        [body.data.externalId, t.id, MTN_MOMO],
      );
      if (!pay.rows[0]) throw notFound('Payment');
      const provider = await loadProvider(db, secretsKey, t.id, opts.fetchImpl);
      if (!provider) throw notFound('Payment settings');
      let status: ConfirmResult;
      try {
        status = await confirmPayment(db, provider, pay.rows[0].id);
      } catch (err) {
        req.log.warn({ err }, 'callback confirmation failed');
        return { ok: true };
      }
      if (status === 'succeeded' && pay.rows[0].guest_checkout) {
        try {
          await sendGuestAccessToken(db, opts.sms, pay.rows[0].id);
        } catch (err) {
          req.log.error({ err, paymentId: pay.rows[0].id }, 'guest access SMS delivery failed; will retry');
        }
      }
      return { ok: true };
    },
  });

  return app;
}
