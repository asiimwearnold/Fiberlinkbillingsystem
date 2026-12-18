import type { Db } from '../db.js';
import type { SmsSender } from '../sms.js';
import { findOrCreateCustomer } from './customers.js';
import { AppError, badRequest } from './errors.js';
import { normalizePhone, randomDigits, safeEqual, sha256 } from './util.js';

const OTP_TTL_MINUTES = 10;
const OTP_MAX_PER_WINDOW = 3; // codes per phone number per 15 minutes
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_PER_PHONE_PER_DAY = 10; // stops one number being used to burn the operator's daily allowance
const OTP_MAX_PER_TENANT_PER_DAY = 1000; // protects the SMS bill from being drained with made-up numbers

const hashOtp = (tenantId: string, phone: string, code: string) => sha256(`${tenantId}:${phone}:${code}`);

/** Sends a verification code by SMS. Always looks the same to the caller whether or not the number is known. */
export async function requestOtp(db: Db, sms: SmsSender, tenant: { id: string; name: string }, phoneInput: string) {
  const phone = normalizePhone(phoneInput);
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');

  const recent = await db.query<{ n: number }>(
    `select count(*)::int as n from otp_codes where tenant_id = $1 and phone = $2 and created_at > now() - interval '15 minutes'`,
    [tenant.id, phone],
  );
  if (recent.rows[0]!.n >= OTP_MAX_PER_WINDOW) {
    throw new AppError(429, 'too_many_requests', 'Too many codes requested. Please wait a few minutes and try again.');
  }

  const phoneToday = await db.query<{ n: number }>(
    `select count(*)::int as n from otp_codes where tenant_id = $1 and phone = $2 and created_at > now() - interval '24 hours'`,
    [tenant.id, phone],
  );
  if (phoneToday.rows[0]!.n >= OTP_MAX_PER_PHONE_PER_DAY) {
    throw new AppError(429, 'too_many_requests', 'Too many codes requested for this number today. Please try again tomorrow.');
  }

  const today = await db.query<{ n: number }>(
    `select count(*)::int as n from otp_codes where tenant_id = $1 and created_at > now() - interval '24 hours'`,
    [tenant.id],
  );
  if (today.rows[0]!.n >= OTP_MAX_PER_TENANT_PER_DAY) {
    throw new AppError(429, 'sms_limit_reached', 'Verification codes are temporarily unavailable. Please try again later.');
  }

  const code = randomDigits(6);
  await db.query(
    `insert into otp_codes (tenant_id, phone, code_hash, expires_at)
     values ($1, $2, $3, now() + ($4 || ' minutes')::interval)`,
    [tenant.id, phone, hashOtp(tenant.id, phone, code), String(OTP_TTL_MINUTES)],
  );
  await sms.send(phone, `${code} is your ${tenant.name} WiFi code. It expires in ${OTP_TTL_MINUTES} minutes. Do not share it.`);
}

/** Checks a code and, if right, returns the customer (creating them the first time). Codes work once. */
export async function verifyOtp(db: Db, tenant: { id: string }, phoneInput: string, code: string) {
  const phone = normalizePhone(phoneInput);
  if (!phone) throw badRequest('invalid_phone', 'Enter a valid Uganda mobile number');
  const invalid = () => badRequest('invalid_code', 'That code is wrong or has expired');

  return db.tx(async (q) => {
    const r = await q.query<{ id: number; code_hash: string; attempts: number }>(
      `select id, code_hash, attempts from otp_codes
        where tenant_id = $1 and phone = $2 and consumed_at is null and expires_at > now()
        order by created_at desc limit 1 for update`,
      [tenant.id, phone],
    );
    const otp = r.rows[0];
    if (!otp || otp.attempts >= OTP_MAX_ATTEMPTS) throw invalid();

    if (!safeEqual(otp.code_hash, hashOtp(tenant.id, phone, code.trim()))) {
      await q.query('update otp_codes set attempts = attempts + 1 where id = $1', [otp.id]);
      // Throwing would roll back the attempt counter, so signal failure after committing it.
      return { ok: false as const };
    }
    await q.query('update otp_codes set consumed_at = now() where id = $1', [otp.id]);
    const { customer, created } = await findOrCreateCustomer(q, tenant.id, phone);
    return { ok: true as const, customer, created };
  }).then((res) => {
    if (!res.ok) throw invalid();
    return res;
  });
}
