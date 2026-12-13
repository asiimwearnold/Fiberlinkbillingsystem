import type { Queryable } from '../db.js';
import { decryptJson, encryptJson } from '../domain/secrets.js';
import { MtnMomoProvider, type MomoConfig } from './mtn-momo.js';
import type { PaymentProvider } from './provider.js';

export const MTN_MOMO = 'mtn_momo';

export async function saveProviderConfig(q: Queryable, key: Buffer, tenantId: string, provider: string, config: unknown) {
  await q.query(
    `insert into payment_provider_configs (tenant_id, provider, config_enc) values ($1, $2, $3)
     on conflict (tenant_id, provider) do update set config_enc = excluded.config_enc, updated_at = now()`,
    [tenantId, provider, encryptJson(key, config)],
  );
}

export async function readProviderConfig<T>(q: Queryable, key: Buffer, tenantId: string, provider: string): Promise<T | null> {
  const r = await q.query<{ config_enc: string }>(
    'select config_enc from payment_provider_configs where tenant_id = $1 and provider = $2',
    [tenantId, provider],
  );
  return r.rows[0] ? decryptJson<T>(key, r.rows[0].config_enc) : null;
}

export async function deleteProviderConfig(q: Queryable, tenantId: string, provider: string) {
  const r = await q.query('delete from payment_provider_configs where tenant_id = $1 and provider = $2 returning provider', [
    tenantId,
    provider,
  ]);
  return r.rowCount > 0;
}

export async function loadProvider(
  q: Queryable,
  key: Buffer,
  tenantId: string,
  fetchImpl?: typeof fetch,
  provider = MTN_MOMO,
): Promise<PaymentProvider | null> {
  if (provider !== MTN_MOMO) return null;
  const cfg = await readProviderConfig<MomoConfig>(q, key, tenantId, provider);
  return cfg ? new MtnMomoProvider(cfg, fetchImpl) : null;
}
