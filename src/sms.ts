export interface SmsSender {
  send(phone: string, message: string): Promise<void>;
}

/** Development sender: prints the message instead of sending it. */
export class ConsoleSmsSender implements SmsSender {
  async send(phone: string, message: string): Promise<void> {
    console.log(`[SMS to ${phone}] ${message}`);
  }
}

export interface AfricasTalkingConfig {
  username: string;
  apiKey: string;
  senderId?: string;
  sandbox?: boolean;
}

export class AfricasTalkingSender implements SmsSender {
  constructor(
    private cfg: AfricasTalkingConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(phone: string, message: string): Promise<void> {
    const base = this.cfg.sandbox ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com';
    const body = new URLSearchParams({ username: this.cfg.username, to: `+${phone}`, message });
    if (this.cfg.senderId) body.set('from', this.cfg.senderId);
    const res = await this.fetchImpl(`${base}/version1/messaging`, {
      method: 'POST',
      headers: {
        apiKey: this.cfg.apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200 && res.status !== 201) throw new Error(`SMS provider returned HTTP ${res.status}`);
    const json: any = await res.json().catch(() => null);
    const recipients = json?.SMSMessageData?.Recipients;
    if (Array.isArray(recipients) && recipients.length > 0) {
      const ok = recipients.some((r: any) => r.status === 'Success' || [100, 101, 102].includes(Number(r.statusCode)));
      if (!ok) throw new Error('SMS provider did not accept the message');
    }
  }
}
