const TZ = 'Africa/Kampala'; // UTC+3, no daylight saving

export function formatMoney(amount: number, currency = 'UGX'): string {
  return `${currency} ${new Intl.NumberFormat('en-US').format(amount)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: unit === 0 ? 0 : 1 }).format(value)} ${units[unit]}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function formatDuration(minutes: number): string {
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 1440) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? plural(h, 'hour') : `${plural(h, 'hour')} ${m} min`;
  }
  if (minutes % 1440 === 0) return plural(minutes / 1440, 'day');
  const d = Math.floor(minutes / 1440);
  const h = Math.round((minutes % 1440) / 60);
  return `${plural(d, 'day')} ${plural(h, 'hour')}`;
}

export function formatDateTime(iso: string | Date, withYear = false): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}

export function formatDay(isoDate: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(new Date(`${isoDate}T00:00:00Z`));
}

export function timeLeft(expiresAt: string | Date, now = new Date()): string {
  const ms = new Date(expiresAt).getTime() - now.getTime();
  if (ms <= 0) return 'Expired';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'Less than a minute left';
  if (mins < 60) return `${mins} min left`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m left`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h left`;
}

/** 256772123456 -> 0772 123 456 */
export function displayPhone(phone: string): string {
  const m = /^256(\d{3})(\d{3})(\d{3})$/.exec(phone);
  return m ? `0${m[1]} ${m[2]} ${m[3]}` : phone;
}

export function speedLabel(rateLimit: string | null): string | null {
  if (!rateLimit) return null;
  const [down] = rateLimit.split('/');
  const m = /^(\d+)([kKmM]?)$/.exec(down ?? '');
  if (!m) return rateLimit;
  const unit = m[2]!.toLowerCase();
  return `${m[1]} ${unit === 'k' ? 'Kbps' : unit === 'm' ? 'Mbps' : 'bps'}`;
}

export function dataLabel(mb: number | null): string {
  if (mb === null) return 'Unlimited data';
  return mb >= 1000 ? `${mb / 1000} GB` : `${mb} MB`;
}

/** How a payment was made, in words operators and customers recognise. */
export function paymentMethodLabel(method: string): string {
  if (method === 'mtn_momo') return 'MTN MoMo';
  if (method === 'cash') return 'Cash';
  if (method === 'manual') return 'Other (manual)';
  return method;
}
