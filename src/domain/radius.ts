import type { Queryable } from '../db.js';
import { formatRadiusDate } from './util.js';

/** Realm appended to every hotspot username so operators never collide. Must contain a dot. */
export const radiusRealm = (tenantSlug: string) => `${tenantSlug}.wifi`;
export const radiusUsername = (tenantSlug: string, phone: string) => `${phone}@${radiusRealm(tenantSlug)}`;
export const radiusVoucherUsername = (tenantSlug: string, code: string) => `${code}@${radiusRealm(tenantSlug)}`;

/** Speed a customer drops to during the grace window after their plan ends. */
export const GRACE_RATE_LIMIT = '256k/256k';

export interface RadiusAccess {
  username: string;
  password: string;
  startsAt: Date;
  expiresAt: Date;
  rateLimit: string | null;
  dataCapMb: number | null;
  sharedUsers: number;
  /**
   * Paid seconds in this plan. FreeRADIUS counts time used and sends Session-Timeout with what
   * is left, so a session cannot outlive the plan. Null during a grace window.
   */
  sessionCapSeconds: number | null;
}

/** Replaces everything FreeRADIUS knows about this user with the given access. */
export async function writeRadiusAccess(q: Queryable, a: RadiusAccess): Promise<void> {
  await removeRadiusAccess(q, a.username);

  const check: Array<[string, string]> = [
    ['Cleartext-Password', a.password],
    ['Expiration', formatRadiusDate(a.expiresAt)],
    ['Simultaneous-Use', String(a.sharedUsers)],
  ];
  if (a.dataCapMb) check.push(['Billing-Data-Cap', String(a.dataCapMb * 1024 * 1024)]);
  if (a.sessionCapSeconds != null) check.push(['Billing-Session-Cap', String(a.sessionCapSeconds)]);
  for (const [attribute, value] of check) {
    await q.query(`insert into radcheck (username, attribute, op, value) values ($1, $2, ':=', $3)`, [
      a.username,
      attribute,
      value,
    ]);
  }
  if (a.rateLimit) {
    await q.query(`insert into radreply (username, attribute, op, value) values ($1, 'Mikrotik-Rate-Limit', '=', $2)`, [
      a.username,
      a.rateLimit,
    ]);
  }
  await q.query(`insert into app_radius_windows (username, starts_at) values ($1, $2::timestamptz)`, [
    a.username,
    a.startsAt.toISOString(),
  ]);
}

export async function removeRadiusAccess(q: Queryable, username: string): Promise<void> {
  await q.query('delete from radcheck where username = $1', [username]);
  await q.query('delete from radreply where username = $1', [username]);
  await q.query('delete from app_radius_windows where username = $1', [username]);
}
