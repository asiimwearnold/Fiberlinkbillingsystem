import { describe, expect, it } from 'vitest';
import { formatRadiusDate, normalizePhone, randomVoucherCode } from '../src/domain/util.js';
import { radiusUsername } from '../src/domain/radius.js';

describe('normalizePhone', () => {
  it('accepts common Uganda formats', () => {
    expect(normalizePhone('0772123456')).toBe('256772123456');
    expect(normalizePhone('+256 772 123 456')).toBe('256772123456');
    expect(normalizePhone('256772123456')).toBe('256772123456');
    expect(normalizePhone('772123456')).toBe('256772123456');
    expect(normalizePhone('00256772123456')).toBe('256772123456');
  });
  it('rejects things that are not Uganda mobile numbers', () => {
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('+254712345678')).toBeNull();
  });
});

describe('RADIUS helpers', () => {
  it('formats dates the way FreeRADIUS expects, in UTC', () => {
    expect(formatRadiusDate(new Date('2026-12-10T14:05:09Z'))).toBe('Dec 10 2026 14:05:09');
    expect(formatRadiusDate(new Date('2027-01-02T00:00:00Z'))).toBe('Jan 02 2027 00:00:00');
  });
  it('builds a username with a dotted realm', () => {
    expect(radiusUsername('bakuli', '256772123456')).toBe('256772123456@bakuli.wifi');
  });
});

describe('voucher codes', () => {
  it('are 8 characters without look-alike letters', () => {
    for (let i = 0; i < 200; i++) expect(randomVoucherCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });
});
