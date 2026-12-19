import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isIPv4 } from 'node:net';
import type { Queryable } from '../db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { randomToken } from './util.js';

export interface SiteRow {
  id: string;
  name: string;
  notes: string | null;
  createdAt: Date;
  routers: number;
}

export interface RouterRow {
  id: string;
  name: string;
  nasIp: string;
  siteId: string | null;
  site: string | null;
  createdAt: Date;
  lastSeen: Date | null;
}

/** The address of the billing server inside the private tunnel (see setup-wireguard.sh). */
export const RADIUS_SERVER_ADDRESS = '10.77.0.1';

const isUsableRouterIp = (ip: string) =>
  isIPv4(ip) && !ip.startsWith('127.') && !ip.startsWith('0.') && !ip.startsWith('255.') && Number(ip.split('.')[0]) < 224;

// ---------------------------------------------------------------------- sites

export async function listSites(q: Queryable, tenantId: string): Promise<SiteRow[]> {
  const r = await q.query<any>(
    `select s.id, s.name, s.notes, s.created_at, (select count(*)::int from routers x where x.site_id = s.id) as routers
       from sites s where s.tenant_id = $1 order by s.name`,
    [tenantId],
  );
  return r.rows.map((s) => ({ id: s.id, name: s.name, notes: s.notes, createdAt: s.created_at, routers: s.routers }));
}

export async function createSite(q: Queryable, tenantId: string, input: { name: string; notes?: string | null }) {
  try {
    const r = await q.query<{ id: string }>(
      'insert into sites (tenant_id, name, notes) values ($1, $2, $3) returning id',
      [tenantId, input.name, input.notes ?? null],
    );
    return r.rows[0]!.id;
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('site_exists', 'You already have a site with that name');
    throw err;
  }
}

export async function deleteSite(q: Queryable, tenantId: string, id: string) {
  // Routers at the site stay; they just lose the site label (on delete set null).
  const r = await q.query('delete from sites where id = $1 and tenant_id = $2 returning id', [id, tenantId]);
  if (r.rowCount === 0) throw notFound('Site');
}

// -------------------------------------------------------------------- routers

export async function listRouters(q: Queryable, tenantId: string): Promise<RouterRow[]> {
  const r = await q.query<any>(
    `select r.id, r.name, r.nas_ip, r.site_id, s.name as site, r.created_at
       from routers r left join sites s on s.id = r.site_id
      where r.tenant_id = $1 order by s.name nulls last, r.name`,
    [tenantId],
  );
  const seen = new Map<string, Date>();
  const hasAccounting = (await q.query<{ t: string | null }>(`select to_regclass('radacct') as t`)).rows[0]?.t;
  if (hasAccounting && r.rows.length > 0) {
    // Router addresses are unique across operators, so looking them up by address is safe.
    const ips = r.rows.map((x) => x.nas_ip);
    const last = await q.query<{ ip: string; last_seen: Date }>(
      `select nasipaddress::text as ip, max(coalesce(acctupdatetime, acctstarttime)) as last_seen
         from radacct where nasipaddress::text = any($1::text[]) group by 1`,
      [ips],
    );
    for (const row of last.rows) seen.set(row.ip, row.last_seen);
  }
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    nasIp: x.nas_ip,
    siteId: x.site_id,
    site: x.site,
    createdAt: x.created_at,
    lastSeen: seen.get(x.nas_ip) ?? null,
  }));
}

export const newRouterSecret = () => randomToken(18); // 24 characters, letters, digits, - and _

/** Tells FreeRADIUS about the router, if FreeRADIUS's own client table exists on this server. */
async function writeRadiusClient(q: Queryable, tenantSlug: string, name: string, nasIp: string, secret: string): Promise<boolean> {
  const has = (await q.query<{ t: string | null }>(`select to_regclass('nas') as t`)).rows[0]?.t;
  if (!has) return false;
  await q.query('delete from nas where nasname = $1', [nasIp]);
  await q.query(
    `insert into nas (nasname, shortname, type, secret, description) values ($1, $2, 'other', $3, $4)`,
    [nasIp, name.slice(0, 32), secret, `tenant:${tenantSlug}`],
  );
  return true;
}

async function removeRadiusClient(q: Queryable, tenantSlug: string, nasIp: string) {
  const has = (await q.query<{ t: string | null }>(`select to_regclass('nas') as t`)).rows[0]?.t;
  if (!has) return;
  // Only remove rows this operator created, never someone else's.
  await q.query('delete from nas where nasname = $1 and description = $2', [nasIp, `tenant:${tenantSlug}`]);
}

export async function createRouter(
  q: Queryable,
  tenant: { id: string; slug: string },
  input: { name: string; nasIp: string; siteId?: string | null },
) {
  if (!isUsableRouterIp(input.nasIp)) {
    throw badRequest('invalid_router_ip', 'Enter the router\'s address inside the private tunnel, for example 10.77.0.2');
  }
  if (input.siteId) {
    const site = await q.query('select 1 from sites where id = $1 and tenant_id = $2', [input.siteId, tenant.id]);
    if (site.rowCount === 0) throw notFound('Site');
  }
  const secret = newRouterSecret();
  let id: string;
  try {
    const r = await q.query<{ id: string }>(
      'insert into routers (tenant_id, site_id, name, nas_ip) values ($1, $2, $3, $4) returning id',
      [tenant.id, input.siteId ?? null, input.name, input.nasIp],
    );
    id = r.rows[0]!.id;
  } catch (err: any) {
    if (err?.code === '23505') {
      const nameTaken = String(err?.constraint ?? err?.message ?? '').includes('tenant_id_name');
      throw nameTaken
        ? conflict('router_name_taken', 'You already have a router with that name')
        : conflict('router_ip_taken', 'That address is already used by a router');
    }
    throw err;
  }
  const radiusApplied = await writeRadiusClient(q, tenant.slug, input.name, input.nasIp, secret);
  return { id, secret, radiusApplied };
}

export async function rotateRouterSecret(q: Queryable, tenant: { id: string; slug: string }, id: string) {
  const r = await q.query<{ name: string; nas_ip: string }>('select name, nas_ip from routers where id = $1 and tenant_id = $2', [id, tenant.id]);
  const router = r.rows[0];
  if (!router) throw notFound('Router');
  const secret = newRouterSecret();
  const radiusApplied = await writeRadiusClient(q, tenant.slug, router.name, router.nas_ip, secret);
  return { secret, radiusApplied, nasIp: router.nas_ip };
}

export async function deleteRouter(q: Queryable, tenant: { id: string; slug: string }, id: string) {
  const r = await q.query<{ nas_ip: string }>('delete from routers where id = $1 and tenant_id = $2 returning nas_ip', [id, tenant.id]);
  const router = r.rows[0];
  if (!router) throw notFound('Router');
  await removeRadiusClient(q, tenant.slug, router.nas_ip);
}

/** The commands to paste into a MikroTik, with this router's own secret filled in. */
export function mikrotikCommands(opts: { slug: string; nasIp: string; secret: string; serverAddress?: string }) {
  const server = opts.serverAddress ?? RADIUS_SERVER_ADDRESS;
  return [
    `/radius add service=hotspot address=${server} src-address=${opts.nasIp} secret="${opts.secret}" timeout=3s comment="billing"`,
    `/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=5m radius-default-domain=${opts.slug}.wifi`,
    // Lets the server cut or slow a live session (CoA). Harmless when CoA is off on the server.
    '/radius incoming set accept=yes port=3799',
  ].join('\n');
}

/**
 * FreeRADIUS reads its list of routers only when it starts. When a restart-trigger file is
 * configured, we write to it; a small system service watches that file and restarts FreeRADIUS.
 */
export async function requestRadiusReload(file: string | undefined): Promise<boolean> {
  if (!file) return false;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${new Date().toISOString()}\n`);
    return true;
  } catch {
    return false;
  }
}
