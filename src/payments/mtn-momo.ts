import { PaymentProvider, PaymentRequest, PaymentStatus, ProviderError } from './provider.js';

export interface MomoConfig {
  baseUrl: string;
  targetEnv: string;
  currency: string;
  subscriptionKey: string;
  apiUser: string;
  apiKey: string;
  /** Optional https callback MTN will call after the customer approves or declines. */
  callbackUrl?: string;
}

// MTN rejects special characters in free-text fields.
const clean = (s: string, max = 40) => s.replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, max);

/** MTN Mobile Money "Collections" API: Request to Pay. */
export class MtnMomoProvider implements PaymentProvider {
  readonly name = 'mtn_momo';

  private cachedToken: { value: string; expiresAt: number } | null = null;

  constructor(
    private cfg: MomoConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string) {
    return this.cfg.baseUrl.replace(/\/+$/, '') + path;
  }

  private async token(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) return this.cachedToken.value;
    const basic = Buffer.from(`${this.cfg.apiUser}:${this.cfg.apiKey}`).toString('base64');
    let lastStatus = 0;
    // MTN's documentation shows this path both with and without a trailing slash.
    for (const path of ['/collection/token', '/collection/token/']) {
      const res = await this.fetchImpl(this.url(path), {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Ocp-Apim-Subscription-Key': this.cfg.subscriptionKey,
          'X-Target-Environment': this.cfg.targetEnv,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20_000),
      });
      lastStatus = res.status;
      if (res.ok) {
        const json: any = await res.json().catch(() => null);
        if (json?.access_token) {
          // Tokens are valid for about an hour; renew a minute early so calls never use a stale one.
          const ttlSeconds = Number(json.expires_in);
          const ttlMs = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds * 1000 : 5 * 60_000;
          this.cachedToken = { value: json.access_token as string, expiresAt: Date.now() + Math.max(ttlMs - 60_000, 30_000) };
          return this.cachedToken.value;
        }
      }
    }
    throw new ProviderError(`MTN MoMo token request failed (HTTP ${lastStatus})`);
  }

  async requestPayment(req: PaymentRequest): Promise<void> {
    const token = await this.token();
    const amount = req.currency.toUpperCase() === 'UGX' ? String(Math.round(req.amount)) : req.amount.toFixed(2);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Ocp-Apim-Subscription-Key': this.cfg.subscriptionKey,
      'X-Reference-Id': req.reference,
      'X-Target-Environment': this.cfg.targetEnv,
    };
    if (this.cfg.callbackUrl) headers['X-Callback-Url'] = this.cfg.callbackUrl;
    const res = await this.fetchImpl(this.url('/collection/v1_0/requesttopay'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        amount,
        currency: req.currency,
        externalId: req.externalId,
        payer: { partyIdType: 'MSISDN', partyId: req.phone },
        payerMessage: clean(req.message),
        payeeNote: clean(`Order ${req.externalId.slice(0, 8)}`),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status !== 202) throw new ProviderError(`MTN MoMo rejected the payment request (HTTP ${res.status})`);
  }

  async getStatus(reference: string): Promise<PaymentStatus> {
    const token = await this.token();
    const res = await this.fetchImpl(this.url(`/collection/v1_0/requesttopay/${encodeURIComponent(reference)}`), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Ocp-Apim-Subscription-Key': this.cfg.subscriptionKey,
        'X-Target-Environment': this.cfg.targetEnv,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status !== 200) throw new ProviderError(`MTN MoMo status check failed (HTTP ${res.status})`);
    const j: any = await res.json().catch(() => null);
    if (!j || typeof j.status !== 'string') throw new ProviderError('MTN MoMo returned an unreadable status');
    const status = j.status.toUpperCase();
    const state = status === 'SUCCESSFUL' ? 'succeeded' : status === 'FAILED' ? 'failed' : 'pending';
    const amount = j.amount !== undefined ? Number(j.amount) : null;
    return {
      state,
      amount: amount !== null && Number.isFinite(amount) ? amount : null,
      currency: typeof j.currency === 'string' ? j.currency : null,
      externalId: j.externalId !== undefined ? String(j.externalId) : null,
      raw: j,
    };
  }
}
