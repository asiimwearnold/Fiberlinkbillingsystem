import { loadConfig } from '../../dist/config.js';
import { createPgDb } from '../../dist/db.js';
import { cleanupExpiredData } from '../../dist/domain/cleanup.js';
import { enforceDataCaps } from '../../dist/domain/fup.js';
import { reconcilePendingPayments } from '../../dist/domain/reconcile.js';
import { sendExpiryReminders } from '../../dist/domain/reminders.js';
import { parseSecretsKey } from '../../dist/domain/secrets.js';
import { advanceSubscriptions } from '../../dist/domain/subscriptions.js';
import { AfricasTalkingSender, ConsoleSmsSender } from '../../dist/sms.js';

export async function handler() {
  const config = loadConfig();
  const db = createPgDb(config.databaseUrl);
  const sms =
    config.sms.provider === 'africastalking'
      ? new AfricasTalkingSender({
          username: config.sms.username!,
          apiKey: config.sms.apiKey!,
          senderId: config.sms.senderId,
          sandbox: config.sms.sandbox,
        })
      : new ConsoleSmsSender();

  try {
    const subscriptions = await advanceSubscriptions(db, new Date(), { coa: config.coa });
    const dataCaps = await enforceDataCaps(db, { coa: config.coa });
    const payments = await reconcilePendingPayments(db, { secretsKey: parseSecretsKey(config.secretsKey), sms });
    const reminders = await sendExpiryReminders(db, sms, { publicBaseUrl: config.publicBaseUrl });
    const cleanup = await cleanupExpiredData(db);
    console.log({ subscriptions, dataCaps, payments, reminders, cleanup }, 'scheduled maintenance completed');
    return { statusCode: 200, body: 'Maintenance completed' };
  } finally {
    await db.close();
  }
}
