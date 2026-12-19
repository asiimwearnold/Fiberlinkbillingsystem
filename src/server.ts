import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { createPgDb } from './db.js';
import { cleanupExpiredData } from './domain/cleanup.js';
import { enforceDataCaps } from './domain/fup.js';
import { reconcilePendingPayments } from './domain/reconcile.js';
import { sendExpiryReminders } from './domain/reminders.js';
import { parseSecretsKey } from './domain/secrets.js';
import { advanceSubscriptions } from './domain/subscriptions.js';
import { buildApp } from './http/app.js';
import { migrate } from './migrate.js';
import { AfricasTalkingSender, ConsoleSmsSender, type SmsSender } from './sms.js';

export interface CreateAppRuntimeOptions {
  serveWeb?: boolean;
}

export interface StartServerOptions extends CreateAppRuntimeOptions {
  runMaintenanceLoop?: boolean;
}

export function resolveWebRoot(configuredRoot: string | undefined, defaultRoot: string): string | undefined {
  const candidate = configuredRoot?.trim() || defaultRoot;
  return existsSync(join(candidate, 'admin.html')) ? candidate : undefined;
}

export async function createAppRuntime(options: CreateAppRuntimeOptions = {}) {
  const config = loadConfig();
  const db = createPgDb(config.databaseUrl);

  const applied = await migrate(db);
  if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);

  let sms: SmsSender;
  if (config.sms.provider === 'africastalking') {
    sms = new AfricasTalkingSender({
      username: config.sms.username!,
      apiKey: config.sms.apiKey!,
      senderId: config.sms.senderId,
      sandbox: config.sms.sandbox,
    });
  } else {
    console.warn('SMS_PROVIDER=console: verification codes are printed to the log, not sent. Do not use this in production.');
    sms = new ConsoleSmsSender();
  }

  let webRoot: string | undefined;
  if (options.serveWeb !== false) {
    const defaultRoot = join(import.meta.dirname, '..', 'web', 'dist');
    const candidate = process.env.WEB_ROOT?.trim() || defaultRoot;
    webRoot = resolveWebRoot(process.env.WEB_ROOT, defaultRoot);
    if (!webRoot) {
      console.warn(`Dashboard files not found in ${candidate}: serving the API only.`);
    }
  }

  const app = await buildApp({
    db,
    config,
    sms,
    logger: true,
    webRoot,
    trustProxy: config.trustProxy,
    radiusReloadFile: config.radiusReloadFile,
    coa: config.coa,
  });
  return { app, db, config, sms };
}

export async function startServer(options: StartServerOptions = {}) {
  const { app, db, config, sms } = await createAppRuntime(options);
  let timer: NodeJS.Timeout | undefined;
  if (options.runMaintenanceLoop !== false) {
    const secretsKey = parseSecretsKey(config.secretsKey);
    let running = false;
    timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const subs = await advanceSubscriptions(db, new Date(), { coa: config.coa });
        if (subs.expired || subs.promoted) app.log.info(subs, 'subscriptions advanced');
        const fup = await enforceDataCaps(db, { coa: config.coa });
        if (fup.throttled) app.log.info(fup, 'data caps reached; customers slowed');
        const pays = await reconcilePendingPayments(db, { secretsKey, sms });
        if (pays.settled || pays.expired || pays.guestSmsSent) {
          app.log.info(
            { checked: pays.checked, settled: pays.settled, expired: pays.expired, guestSmsSent: pays.guestSmsSent },
            'payments reconciled',
          );
        }
        const reminders = await sendExpiryReminders(db, sms, { publicBaseUrl: config.publicBaseUrl });
        if (reminders.sent || reminders.failed || reminders.capped) app.log.info(reminders, 'renewal reminders');
        const cleaned = await cleanupExpiredData(db);
        if (cleaned.otpDeleted || cleaned.auditDeleted) app.log.info(cleaned, 'expired records cleaned');
        for (const failure of pays.guestSmsFailures) {
          app.log.error(
            {
              paymentId: failure.paymentId,
              error: failure.error instanceof Error ? failure.error.message : 'SMS delivery failed',
            },
            'guest access SMS delivery failed; will retry',
          );
        }
      } catch (err) {
        app.log.error(err, 'scheduled job failed');
      } finally {
        running = false;
      }
    }, 60_000);
  }

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) clearInterval(timer);
    await app.close();
    await db.close();
  }
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  await app.listen({ port: config.port, host: process.env.HOST || '0.0.0.0' });
  return app;
}
