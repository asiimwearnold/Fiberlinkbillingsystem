import type { Db } from '../db.js';

/** Verification codes older than a day and activity entries older than a year are removed. */
export const OTP_RETENTION_HOURS = 24;
export const AUDIT_RETENTION_DAYS = 365;

/** Deletes old bookkeeping rows so OTP and audit tables do not grow forever. */
export async function cleanupExpiredData(db: Db): Promise<{ otpDeleted: number; auditDeleted: number }> {
  const otp = await db.query(`delete from otp_codes where created_at < now() - interval '${OTP_RETENTION_HOURS} hours'`);
  const audit = await db.query(`delete from audit_log where created_at < now() - interval '${AUDIT_RETENTION_DAYS} days'`);
  return { otpDeleted: otp.rowCount, auditDeleted: audit.rowCount };
}
