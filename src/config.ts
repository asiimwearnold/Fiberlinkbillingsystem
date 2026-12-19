import { parseSecretsKey } from './domain/secrets.js';

export interface SmsConfig {
  provider: 'console' | 'africastalking';
  username?: string;
  apiKey?: string;
  senderId?: string;
  sandbox?: boolean;
}

export interface Config {
  databaseUrl: string;
  jwtSecret: string;
  platformAdminToken: string;
  /** Base64 of 32 random bytes; encrypts payment provider credentials stored in the database. */
  secretsKey: string;
  /** Public https address of this API, used to build payment callback URLs. */
  publicBaseUrl: string | null;
  /** Which reverse proxies are trusted for visitor addresses. Defaults to loopback (Caddy on this server). */
  trustProxy: boolean | string;
  /** Written to when routers change, so a system service can reload FreeRADIUS. Optional. */
  radiusReloadFile?: string;
  /** RADIUS CoA/Disconnect requests sent to routers (off by default; needs a pilot check first). */
  coa: { enabled: boolean; port: number; timeoutMs: number };
  sms: SmsConfig;
  port: number;
}

/** TRUST_PROXY is a boolean or a comma-separated list of proxy addresses; empty means loopback only. */
function parseTrustProxy(value: string | undefined): boolean | string {
  const v = value?.trim();
  if (!v) return 'loopback';
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const databaseUrl = env.DATABASE_URL ?? '';
  const jwtSecret = env.JWT_SECRET ?? '';
  const platformAdminToken = env.PLATFORM_ADMIN_TOKEN ?? '';
  const secretsKey = env.SECRETS_KEY ?? '';
  if (!databaseUrl) problems.push('DATABASE_URL is required');
  if (jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
  if (platformAdminToken.length < 24) problems.push('PLATFORM_ADMIN_TOKEN must be at least 24 characters');
  try {
    parseSecretsKey(secretsKey);
  } catch (e) {
    problems.push((e as Error).message);
  }

  const provider = (env.SMS_PROVIDER ?? 'console') as SmsConfig['provider'];
  if (provider !== 'console' && provider !== 'africastalking') problems.push('SMS_PROVIDER must be console or africastalking');
  if (provider === 'africastalking' && (!env.AT_USERNAME || !env.AT_API_KEY)) {
    problems.push('AT_USERNAME and AT_API_KEY are required when SMS_PROVIDER=africastalking');
  }
  const publicBaseUrl = env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/+$/, '') : null;
  if (publicBaseUrl && !publicBaseUrl.startsWith('https://')) problems.push('PUBLIC_BASE_URL must start with https://');

  const coaEnabled = env.RADIUS_COA_ENABLED === 'true' || env.RADIUS_COA_ENABLED === '1';
  const coaPort = Number(env.RADIUS_COA_PORT ?? 3799);
  if (!Number.isInteger(coaPort) || coaPort < 1 || coaPort > 65535) problems.push('RADIUS_COA_PORT must be a port number');
  const coaTimeout = Number(env.RADIUS_COA_TIMEOUT_MS ?? 1500);
  if (!Number.isFinite(coaTimeout) || coaTimeout < 100) problems.push('RADIUS_COA_TIMEOUT_MS must be at least 100');

  if (problems.length) throw new Error('Invalid configuration: ' + problems.join('; '));
  return {
    databaseUrl,
    jwtSecret,
    platformAdminToken,
    secretsKey,
    publicBaseUrl,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    radiusReloadFile: env.RADIUS_RELOAD_FILE || undefined,
    coa: { enabled: coaEnabled, port: coaPort, timeoutMs: coaTimeout },
    sms: {
      provider,
      username: env.AT_USERNAME,
      apiKey: env.AT_API_KEY,
      senderId: env.AT_SENDER_ID,
      sandbox: env.AT_SANDBOX === 'true',
    },
    port: Number(env.PORT ?? 3000),
  };
}
