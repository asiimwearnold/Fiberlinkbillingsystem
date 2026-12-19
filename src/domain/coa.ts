import { createHmac, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import type { Queryable } from '../db.js';
import { customerUsernames } from './usage.js';

/**
 * RADIUS Change of Authorization (RFC 5176): ask a router to cut a session now (Disconnect-Request)
 * or change its speed (CoA-Request). Off unless RADIUS_COA_ENABLED=true, because it has not been
 * tried against a real router yet. The shared secret is the router's entry in FreeRADIUS's `nas`.
 */

export interface CoaOptions {
  enabled: boolean;
  port: number;
  timeoutMs: number;
}

export const DEFAULT_COA: CoaOptions = { enabled: false, port: 3799, timeoutMs: 1500 };

const DISCONNECT_REQUEST = 40;
const DISCONNECT_ACK = 41;
const COA_REQUEST = 43;
const COA_ACK = 44;

const ATTR_USER_NAME = 1;
const ATTR_VENDOR_SPECIFIC = 26;
const ATTR_CALLING_STATION_ID = 31;
const ATTR_ACCT_SESSION_ID = 44;
const ATTR_MESSAGE_AUTHENTICATOR = 80;
const MIKROTIK_VENDOR_ID = 14988;
const MIKROTIK_RATE_LIMIT_TYPE = 8;

function attribute(type: number, value: Buffer): Buffer {
  if (value.length > 253) throw new Error('RADIUS attribute value is too long');
  return Buffer.concat([Buffer.from([type, value.length + 2]), value]);
}

const stringAttribute = (type: number, value: string) => attribute(type, Buffer.from(value, 'utf8'));

/** MikroTik's vendor-specific attribute for a bandwidth limit (radius attribute Mikrotik-Rate-Limit). */
function mikrotikRateLimit(rateLimit: string): Buffer {
  const value = Buffer.from(rateLimit, 'utf8');
  const head = Buffer.alloc(6);
  head.writeUInt32BE(MIKROTIK_VENDOR_ID, 0);
  head.writeUInt8(MIKROTIK_RATE_LIMIT_TYPE, 4);
  head.writeUInt8(value.length + 2, 5);
  return attribute(ATTR_VENDOR_SPECIFIC, Buffer.concat([head, value]));
}

/**
 * Builds a CoA or Disconnect packet. The Request Authenticator is random (unlike an Access-Request)
 * and Message-Authenticator is an HMAC-MD5 of the whole packet with that field zeroed (RFC 3579).
 */
function buildRequest(code: number, id: number, attributes: Buffer[], secret: string): Buffer {
  const body = Buffer.concat(attributes);
  const packet = Buffer.alloc(20 + body.length + 18);
  packet.writeUInt8(code, 0);
  packet.writeUInt8(id, 1);
  packet.writeUInt16BE(packet.length, 2);
  randomBytes(16).copy(packet, 4);
  body.copy(packet, 20);
  packet.writeUInt8(ATTR_MESSAGE_AUTHENTICATOR, 20 + body.length);
  packet.writeUInt8(18, 21 + body.length);
  const hmac = createHmac('md5', secret).update(packet).digest();
  hmac.copy(packet, 22 + body.length);
  return packet;
}

export interface DisconnectTarget {
  userName: string;
  acctSessionId?: string | null;
  callingStationId?: string | null;
}

export function buildDisconnectRequest(id: number, target: DisconnectTarget, secret: string): Buffer {
  const attrs = [stringAttribute(ATTR_USER_NAME, target.userName)];
  if (target.acctSessionId) attrs.push(stringAttribute(ATTR_ACCT_SESSION_ID, target.acctSessionId));
  if (target.callingStationId) attrs.push(stringAttribute(ATTR_CALLING_STATION_ID, target.callingStationId));
  return buildRequest(DISCONNECT_REQUEST, id, attrs, secret);
}

export function buildCoaRateLimitRequest(
  id: number,
  target: { userName: string; acctSessionId?: string | null },
  rateLimit: string,
  secret: string,
): Buffer {
  const attrs = [stringAttribute(ATTR_USER_NAME, target.userName)];
  if (target.acctSessionId) attrs.push(stringAttribute(ATTR_ACCT_SESSION_ID, target.acctSessionId));
  attrs.push(mikrotikRateLimit(rateLimit));
  return buildRequest(COA_REQUEST, id, attrs, secret);
}

/** Sends one CoA packet and waits for the router's reply. */
export function sendRadiusRequest(opts: {
  host: string;
  port: number;
  packet: Buffer;
  timeoutMs: number;
  expectCodes: number[];
}): Promise<{ ok: boolean; code?: number; reason?: string }> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let done = false;
    const finish = (result: { ok: boolean; code?: number; reason?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), opts.timeoutMs);
    socket.on('error', (err) => finish({ ok: false, reason: err.message }));
    socket.on('message', (msg) => {
      if (msg.length < 20 || msg.readUInt8(1) !== opts.packet.readUInt8(1)) return;
      if (msg.readUInt16BE(2) > msg.length) return;
      const code = msg.readUInt8(0);
      if (opts.expectCodes.includes(code)) finish({ ok: true, code });
      else finish({ ok: false, code, reason: 'rejected' });
    });
    socket.send(opts.packet, 0, opts.packet.length, opts.port, opts.host, (err) => {
      if (err) finish({ ok: false, reason: err.message });
    });
  });
}

interface OpenSession {
  username: string;
  nasIp: string;
  secret: string;
  acctSessionId: string | null;
  callingStationId: string | null;
}

async function openSessions(q: Queryable, usernames: string[]): Promise<OpenSession[]> {
  if (usernames.length === 0) return [];
  const rad = await q.query<{ ok: boolean }>("select to_regclass('radacct') is not null as ok");
  const nas = await q.query<{ ok: boolean }>("select to_regclass('nas') is not null as ok");
  if (!rad.rows[0]?.ok || !nas.rows[0]?.ok) return [];
  const columnRows = await q.query<{ column_name: string }>(
    `select column_name
       from information_schema.columns
      where table_name = 'radacct'
        and table_schema = any(current_schemas(false))`,
  );
  const cols = new Set(columnRows.rows.map((row) => row.column_name));
  if (!cols.has('username') || !cols.has('nasipaddress') || !cols.has('acctstoptime')) return [];
  const sessionId = cols.has('acctsessionid') ? 'r.acctsessionid::text' : 'null::text';
  const stationId = cols.has('callingstationid') ? 'r.callingstationid::text' : 'null::text';
  const r = await q.query<any>(
    `select r.username, r.nasipaddress::text as nas_ip, ${sessionId} as acct_session_id,
            ${stationId} as calling_station_id, n.secret as secret
       from radacct r join nas n on n.nasname::text = r.nasipaddress::text
      where r.acctstoptime is null and r.username = any($1::text[])
      order by r.acctstarttime desc
      limit 25`,
    [usernames],
  );
  return r.rows.map((row) => ({
    username: row.username,
    nasIp: row.nas_ip,
    secret: row.secret,
    acctSessionId: row.acct_session_id,
    callingStationId: row.calling_station_id,
  }));
}

export interface CoaOutcome {
  attempted: number;
  acknowledged: number;
  failed: number;
  skipped: 'disabled' | 'no_sessions' | null;
}

const NOTHING = { attempted: 0, acknowledged: 0, failed: 0 };

async function run(
  q: Queryable,
  usernames: string[],
  coa: CoaOptions,
  build: (id: number, session: OpenSession) => Buffer,
  expect: number[],
): Promise<CoaOutcome> {
  if (!coa.enabled) return { ...NOTHING, skipped: 'disabled' };
  const sessions = await openSessions(q, usernames);
  if (sessions.length === 0) return { ...NOTHING, skipped: 'no_sessions' };
  let attempted = 0;
  let acknowledged = 0;
  let failed = 0;
  let id = Math.floor(Math.random() * 256);
  for (const session of sessions.slice(0, 10)) {
    attempted++;
    const result = await sendRadiusRequest({
      host: session.nasIp,
      port: coa.port,
      packet: build(id, session),
      timeoutMs: coa.timeoutMs,
      expectCodes: expect,
    });
    if (result.ok) acknowledged++;
    else failed++;
    id = (id + 1) % 256;
  }
  return { attempted, acknowledged, failed, skipped: null };
}

/** Cuts this customer's open sessions now (after access was removed or changed). */
export async function disconnectCustomerSessions(
  db: Queryable,
  tenantId: string,
  tenantSlug: string,
  customerId: string,
  coa: CoaOptions,
): Promise<CoaOutcome> {
  if (!coa.enabled) return { ...NOTHING, skipped: 'disabled' };
  const usernames = await customerUsernames(db, tenantId, tenantSlug, customerId);
  return run(
    db,
    usernames,
    coa,
    (id, session) =>
      buildDisconnectRequest(
        id,
        { userName: session.username, acctSessionId: session.acctSessionId, callingStationId: session.callingStationId },
        session.secret,
      ),
    [DISCONNECT_ACK],
  );
}

/** Changes the speed of this customer's open sessions now (grace window or data cap reached). */
export async function throttleCustomerSessions(
  db: Queryable,
  tenantId: string,
  tenantSlug: string,
  customerId: string,
  rateLimit: string,
  coa: CoaOptions,
): Promise<CoaOutcome> {
  if (!coa.enabled) return { ...NOTHING, skipped: 'disabled' };
  const usernames = await customerUsernames(db, tenantId, tenantSlug, customerId);
  return run(
    db,
    usernames,
    coa,
    (id, session) =>
      buildCoaRateLimitRequest(id, { userName: session.username, acctSessionId: session.acctSessionId }, rateLimit, session.secret),
    [COA_ACK],
  );
}