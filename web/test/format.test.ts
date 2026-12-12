import { describe, expect, it } from 'vitest';
import { dataLabel, displayPhone, formatBytes, formatDuration, formatMoney, speedLabel, timeLeft } from '../src/shared/format';

describe('formatting', () => {
  it('shows money with thousands separators', () => {
    expect(formatMoney(5000)).toBe('UGX 5,000');
    expect(formatMoney(1250000)).toBe('UGX 1,250,000');
  });
  it('formats RADIUS traffic totals', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1_500_000)).toBe('1.5 MB');
    expect(formatBytes(-1)).toBe('-');
  });
  it('describes durations the way people say them', () => {
    expect(formatDuration(1)).toBe('1 minute');
    expect(formatDuration(30)).toBe('30 minutes');
    expect(formatDuration(60)).toBe('1 hour');
    expect(formatDuration(90)).toBe('1 hour 30 min');
    expect(formatDuration(1440)).toBe('1 day');
    expect(formatDuration(10080)).toBe('7 days');
    expect(formatDuration(2160)).toBe('1 day 12 hours');
  });
  it('shows time left', () => {
    const now = new Date('2026-12-11T10:00:00Z');
    expect(timeLeft('2026-12-11T09:59:00Z', now)).toBe('Expired');
    expect(timeLeft('2026-12-11T10:00:30Z', now)).toBe('Less than a minute left');
    expect(timeLeft('2026-12-11T10:25:00Z', now)).toBe('25 min left');
    expect(timeLeft('2026-12-11T12:05:00Z', now)).toBe('2h 5m left');
    expect(timeLeft('2026-12-13T13:00:00Z', now)).toBe('2d 3h left');
  });
  it('shows phone numbers in the local style', () => {
    expect(displayPhone('256772123456')).toBe('0772 123 456');
    expect(displayPhone('not a phone')).toBe('not a phone');
  });
  it('labels speeds and data', () => {
    expect(speedLabel('2M/2M')).toBe('2 Mbps');
    expect(speedLabel('512k/512k')).toBe('512 Kbps');
    expect(speedLabel(null)).toBeNull();
    expect(dataLabel(null)).toBe('Unlimited data');
    expect(dataLabel(500)).toBe('500 MB');
    expect(dataLabel(2000)).toBe('2 GB');
  });
});
