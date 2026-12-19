import bcrypt from 'bcryptjs';
import type { Queryable } from '../db.js';
import { badRequest, conflict } from './errors.js';
import { randomToken, sha256 } from './util.js';

export const ROLES = ['owner', 'manager', 'support', 'agent', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'plans:read',
  'plans:write',
  'customers:read',
  'customers:write',
  'subscriptions:write',
  'payments:resolve',
  'payments:record',
  'vouchers:read',
  'vouchers:write',
  'reports:read',
  'traffic:read',
  'audit:read',
  'staff:manage',
  'apikeys:manage',
  'settings:manage',
  'routers:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL = [...PERMISSIONS] as Permission[];
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: ALL,
  manager: ALL.filter((p) => p !== 'staff:manage' && p !== 'apikeys:manage' && p !== 'settings:manage'),
  support: ['plans:read', 'customers:read', 'customers:write', 'subscriptions:write', 'payments:record', 'vouchers:read'],
  agent: ['plans:read', 'vouchers:read', 'vouchers:write'],
  viewer: ['reports:read'],
};

/** API keys may never hold these, so a leaked key cannot create more keys or staff. */
export const KEY_FORBIDDEN: Permission[] = [
  'staff:manage',
  'apikeys:manage',
  'settings:manage',
  'routers:manage',
  'payments:resolve',
  'payments:record',
];

export const hashPassword = (pw: string) => bcrypt.hash(pw, 10);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

export function generateApiKey() {
  const secret = randomToken(32);
  const key = `bk_live_${secret}`;
  return { key, prefix: key.slice(0, 12), hash: sha256(key) };
}

export const hashApiKey = (key: string) => sha256(key);

export interface NewTenantInput {
  slug: string;
  name: string;
  ownerEmail: string;
  ownerName: string;
  ownerPassword: string;
}

export async function createTenantWithOwner(q: Queryable, input: NewTenantInput) {
  if (!/^[a-z0-9][a-z0-9-]{1,29}$/.test(input.slug)) {
    throw badRequest('invalid_slug', 'Slug must be 2 to 30 characters: lowercase letters, digits and hyphens');
  }
  if (input.ownerPassword.length < 10) {
    throw badRequest('weak_password', 'Password must be at least 10 characters');
  }
  const existing = await q.query('select 1 from tenants where slug = $1', [input.slug]);
  if (existing.rowCount > 0) throw conflict('slug_taken', 'That slug is already in use');

  let t: { rows: Array<{ id: string }> };
  try {
    t = await q.query<{ id: string }>('insert into tenants (slug, name) values ($1, $2) returning id', [input.slug, input.name]);
  } catch (err: any) {
    if (err?.code === '23505') throw conflict('slug_taken', 'That slug is already in use');
    throw err;
  }
  const tenantId = t.rows[0]!.id;
  const hash = await hashPassword(input.ownerPassword);
  const s = await q.query<{ id: string }>(
    `insert into staff (tenant_id, email, name, role, password_hash) values ($1, $2, $3, 'owner', $4) returning id`,
    [tenantId, input.ownerEmail.toLowerCase(), input.ownerName, hash],
  );
  return { tenantId, ownerId: s.rows[0]!.id };
}
