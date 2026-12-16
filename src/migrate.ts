import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db.js';

// Held while a migration is applied, so two servers starting at once (for example two
// serverless functions waking up together) take turns instead of colliding.
const MIGRATION_LOCK = 727_274;

/** Finds the migrations folder: next to the code first, then from the working directory. */
export function migrationsDir(): string {
  // import.meta.dirname is missing when the code is bundled into a single serverless file.
  const here = (import.meta as { dirname?: string }).dirname;
  const root = process.env.LAMBDA_TASK_ROOT ?? process.cwd();
  const candidates = [
    ...(here ? [join(here, '..', 'migrations')] : []),
    join(root, 'migrations'),
    join(root, '..', 'migrations'),
  ];
  const found = candidates.find((dir) => existsSync(dir));
  if (!found) throw new Error(`Could not find the migrations folder. Looked in: ${candidates.join(', ')}`);
  return found;
}

/**
 * Applies every .sql file that has not been applied yet, in name order. Each file runs in a
 * single transaction together with the note that it was applied, so a failure part-way leaves
 * nothing half-done and a crash can never leave a migration applied but unrecorded.
 */
export async function migrate(db: Db, dir: string = migrationsDir()): Promise<string[]> {
  await db.exec(`create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8');
    const ran = await db.tx(async (q) => {
      await q.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
      // Checked after taking the lock: another server may have applied it while we waited.
      const done = await q.query('select 1 from schema_migrations where name = $1', [file]);
      if (done.rowCount > 0) return false;
      await q.exec(sql);
      await q.query('insert into schema_migrations (name) values ($1)', [file]);
      return true;
    });
    if (ran) applied.push(file);
  }
  return applied;
}
