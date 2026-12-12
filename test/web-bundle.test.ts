import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createTestApp } from './helpers.js';

// Checks the REAL built dashboard (web/dist) against the real server, including the
// strict security policy. Skipped when the web app has not been built.
const webRoot = join(import.meta.dirname, '..', 'web', 'dist');
const built = existsSync(join(webRoot, 'index.html')) && existsSync(join(webRoot, 'admin.html'));

describe.skipIf(!built)('built web app', () => {
  let app: FastifyInstance;
  let db: Db;
  beforeAll(async () => {
    ({ app, db } = await createTestApp({ webRoot }));
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  for (const [path, label] of [
    ['/', 'welcome page'],
    ['/admin', 'dashboard'],
    ['/p/bakuli', 'portal'],
  ] as const) {
    it(`serves the ${label} and every file it needs, with nothing inline that the security policy would block`, async () => {
      const page = await app.inject({ url: path });
      expect(page.statusCode).toBe(200);
      const html = page.body;
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>[^<]/); // no inline scripts
      expect(html).not.toMatch(/<style/); // no inline style blocks
      expect(html).not.toMatch(/\sstyle=/); // no inline style attributes

      const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
      expect(refs.length).toBeGreaterThanOrEqual(2); // script and stylesheet
      for (const ref of refs) {
        const res = await app.inject({ url: ref });
        expect(res.statusCode, ref).toBe(200);
        expect(String(res.headers['cache-control'])).toContain('immutable');
      }
    });
  }

  it('keeps the customer portal small enough for slow mobile connections', async () => {
    const html = (await app.inject({ url: '/p/bakuli' })).body;
    const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
    let bytes = 0;
    for (const ref of refs) bytes += (await app.inject({ url: ref })).rawPayload.length;
    // Uncompressed JS and CSS for the portal. Roughly 80 KB when compressed in transit.
    expect(bytes).toBeLessThan(300_000);
  });
});
