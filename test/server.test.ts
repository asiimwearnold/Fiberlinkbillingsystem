import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveWebRoot } from '../src/server.js';

describe('resolveWebRoot', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'billing-web-root-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('uses the default web root when WEB_ROOT is empty', async () => {
    const defaultRoot = join(root, 'dist');
    await mkdir(defaultRoot);
    await writeFile(join(defaultRoot, 'admin.html'), '<!doctype html>');

    expect(resolveWebRoot('', defaultRoot)).toBe(defaultRoot);
  });

  it('uses a configured web root when it contains the dashboard', async () => {
    const configuredRoot = join(root, 'custom');
    await mkdir(configuredRoot);
    await writeFile(join(configuredRoot, 'admin.html'), '<!doctype html>');

    expect(resolveWebRoot(configuredRoot, join(root, 'default'))).toBe(configuredRoot);
  });
});
