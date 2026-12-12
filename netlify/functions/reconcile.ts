import { loadConfig } from '../../dist/config.js';
import { createPgDb } from '../../dist/db.js';
import { reconcilePendingPayments } from '../../dist/domain/reconcile.js';
import { parseSecretsKey } from '../../dist/domain/secrets.js';
import { advanceSubscriptions } from '../../dist/domain/subscriptions.js';

export default async function reconcile() {
  const config = loadConfig();
  const db = createPgDb(config.databaseUrl);

  try {
    const subscriptions = await advanceSubscriptions(db);
    const payments = await reconcilePendingPayments(db, { secretsKey: parseSecretsKey(config.secretsKey) });
    console.log({ subscriptions, payments }, 'scheduled maintenance completed');
  } finally {
    await db.close();
  }
}
