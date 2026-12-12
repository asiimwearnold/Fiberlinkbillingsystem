import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function parseSecretsKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('SECRETS_KEY must be 32 random bytes, base64 encoded (openssl rand -base64 32)');
  return key;
}

/** AES-256-GCM. Output format: v1:<iv>:<tag>:<ciphertext>, all base64. */
export function encryptJson(key: Buffer, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decryptJson<T>(key: Buffer, encoded: string): T {
  const [version, iv, tag, ct] = encoded.split(':');
  if (version !== 'v1' || !iv || !tag || !ct) throw new Error('Unrecognised secret format');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8')) as T;
}

export const maskSecret = (s: string) => (s.length <= 4 ? '****' : `${'*'.repeat(Math.min(s.length - 4, 8))}${s.slice(-4)}`);
