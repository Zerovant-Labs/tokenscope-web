// Applies migrations/NNN_name.sql in order, once each, under an advisory lock. An applied migration whose file has
// since changed is refused rather than skipped: the schema is whatever the recorded files built.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url));
const LOCK = 7_423_001; // arbitrary, fixed: one migrator at a time
export class MigrationError extends Error {}

export function readMigrations(dir = MIGRATIONS) {
  return readdirSync(dir).filter(f => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort().map(file => {
    const sql = readFileSync(join(dir, file), 'utf8');
    return { version: Number(file.slice(0, 3)), name: file.slice(4, -4), sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

export async function migrate(client, dir = MIGRATIONS) {
  const files = readMigrations(dir);
  files.forEach((m, i) => { if (m.version !== i + 1) throw new MigrationError(`migration ${m.version} is out of sequence`); });
  const applied = [];
  await client.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL,
      checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await tx.query('SELECT version, checksum FROM schema_migrations')).rows.map(r => [r.version, r.checksum]));
    for (const version of done.keys()) if (!files.some(m => m.version === version)) throw new MigrationError(`the database has migration ${version}, which this build does not know`);
    for (const m of files) {
      if (done.has(m.version)) {
        if (done.get(m.version) !== m.checksum) throw new MigrationError(`migration ${m.version} (${m.name}) was changed after it was applied`);
        continue;
      }
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [m.version, m.name, m.checksum]);
      applied.push(m.version);
    }
  });
  return applied;
}
