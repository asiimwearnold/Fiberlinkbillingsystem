import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db, Queryable } from '../src/db.js';
import { migrate, migrationsDir } from '../src/migrate.js';

const toResult = (r: any) => ({ rows: r.rows, rowCount: r.rows.length > 0 ? r.rows.length : (r.affectedRows ?? 0) });

function bareDb(): Db {
  const pg = new PGlite();
  return {
    async query(text, params) {
      return toResult(await pg.query(text, params as any[]));
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    async tx(fn) {
      return pg.transaction(async (t) => {
        const q: Queryable = {
          async query(text, params) {
            return toResult(await t.query(text, params as any[]));
          },
          async exec(sql) {
            await t.exec(sql);
          },
        };
        return fn(q);
      });
    },
    async close() {
      await pg.close();
    },
  };
}

const dbs: Db[] = [];
afterEach(async () => {
  while (dbs.length) await dbs.pop()!.close();
});

async function folder(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'mig-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

describe('migrations', () => {
  it('applies the real migrations once and does nothing the second time', async () => {
    const db = bareDb();
    dbs.push(db);
    const first = await migrate(db);
    expect(first.length).toBeGreaterThanOrEqual(5);
    expect(await migrate(db)).toEqual([]);
  });

  it('finds the real migrations folder', () => {
    expect(migrationsDir()).toMatch(/migrations$/);
  });

  it('leaves nothing half-done when a migration fails part-way, and records nothing', async () => {
    const db = bareDb();
    dbs.push(db);
    const dir = await folder({
      '001_ok.sql': 'create table first_thing (id int);',
      '002_bad.sql': 'create table second_thing (id int); select * from table_that_does_not_exist;',
    });
    await expect(migrate(db, dir)).rejects.toThrow();
    const tables = (await db.query<{ t: string }>(`select table_name as t from information_schema.tables where table_schema = 'public'`)).rows.map((r) => r.t);
    expect(tables).toContain('first_thing'); // the good one stays applied
    expect(tables).not.toContain('second_thing'); // the failed one left no trace
    const recorded = (await db.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name);
    expect(recorded).toEqual(['001_ok.sql']);
  });

  it('can be re-run after a fix, picking up where it stopped', async () => {
    const db = bareDb();
    dbs.push(db);
    const dir = await folder({ '001_ok.sql': 'create table a (id int);', '002_bad.sql': 'select * from nope;' });
    await expect(migrate(db, dir)).rejects.toThrow();
    await writeFile(join(dir, '002_bad.sql'), 'create table b (id int);');
    expect(await migrate(db, dir)).toEqual(['002_bad.sql']);
  });
});
