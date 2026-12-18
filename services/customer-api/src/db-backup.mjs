// An encrypted backup of the record database, independent of the running service: the rows exactly as stored
// (already sealed under the data key, whose wrapped form is part of the backup), read in one consistent snapshot,
// then the whole archive sealed again under the backup key (AES-256-GCM, src/recovery.mjs) and written to a sink
// (the S3-compatible adapter, under its own prefix). Restoring needs the backup key and, to read the records, the
// same key service that wrapped the data key; a backup alone opens nothing.
//
// This is not a replacement for the service backup (src/production.mjs shipBackup), which also carries the audit
// trail and the stored files. It is what lets the database be rebuilt without a running service.
import { createHash } from 'node:crypto';
import { migrate, readMigrations } from './migrate.mjs';
import { postgresRecordStore } from './record-store.mjs';
import { expired } from './production.mjs';
import { openBackup, RecoveryError, sealBackup } from './recovery.mjs';

const KIND = 'tokenscope-database';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Everything in the store in one repeatable-read, read-only transaction: a single point in time, whatever is being written.
export async function dumpDatabase(connect, { at = Date.now() } = {}) {
  const client = await connect();
  try {
    return await client.transaction(async tx => {
      await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const migrations = (await tx.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).rows;
      const dataKeys = (await tx.query('SELECT version, wrapped FROM data_keys ORDER BY version')).rows;
      const state = (await tx.query('SELECT generation, save_token, ledger_position, saved_at FROM store_state')).rows[0];
      const records = (await tx.query('SELECT position, organization_id, kind, id, revision, key_version, sealed FROM records ORDER BY position')).rows
        .map(r => ({ ...r, sealed: r.sealed.toString('base64') }));
      return { kind: KIND, version: 1, taken_at: at, migrations, data_keys: dataKeys, state, records };
    });
  } finally {
    await client.close();
  }
}

export const sealDatabaseBackup = (snapshot, key) => sealBackup(snapshot, key);
export function openDatabaseBackup(bytes, key) {
  const snapshot = openBackup(bytes, key);
  if (snapshot?.kind !== KIND || snapshot.version !== 1) throw new RecoveryError('this is not a database backup');
  return snapshot;
}

// Dump, seal, write, read back and open what was written, and only then apply retention (as shipBackup does).
export async function shipDatabaseBackup({ connect, key, sink, at, keep, maxAgeMs }) {
  const snapshot = await dumpDatabase(connect, { at });
  const sealed = sealDatabaseBackup(snapshot, key);
  const name = `backup-${at}.bin`;
  await sink.put(name, sealed);
  const back = await sink.get(name);
  if (sha256(back) !== sha256(sealed)) throw new RecoveryError('the sink returned different bytes from those written');
  openDatabaseBackup(back, key);
  const dropped = expired(await sink.list(), at, keep, maxAgeMs);
  for (const old of dropped) await sink.remove(old);
  return { name, bytes: sealed.length, sha256: sha256(sealed), records: snapshot.records.length, dropped };
}

// Writes a backup into an EMPTY database (migrated here if it is new). It never merges into one that holds records.
export async function restoreDatabase({ connect, snapshot }) {
  if (snapshot?.kind !== KIND) throw new RecoveryError('this is not a database backup');
  const known = readMigrations();
  for (const m of snapshot.migrations) {
    const file = known.find(k => k.version === m.version);
    if (!file || file.checksum !== m.checksum) throw new RecoveryError(`the backup was made under migration ${m.version}, which this build does not have as it was`);
  }
  const client = await connect();
  try {
    await migrate(client);
    await client.transaction(async tx => {
      const [{ n: rows }, { n: keys }, { generation }] = [
        (await tx.query('SELECT count(*)::int AS n FROM records')).rows[0],
        (await tx.query('SELECT count(*)::int AS n FROM data_keys')).rows[0],
        (await tx.query('SELECT generation FROM store_state')).rows[0]];
      if (rows || keys || generation !== 0) throw new RecoveryError('the database is not empty; restore into a new one');
      for (const k of snapshot.data_keys) await tx.query('INSERT INTO data_keys (version, wrapped) VALUES ($1, $2)', [k.version, k.wrapped]);
      for (const r of snapshot.records) {
        await tx.query(`INSERT INTO records (position, organization_id, kind, id, revision, key_version, sealed) OVERRIDING SYSTEM VALUE
          VALUES ($1, $2, $3, $4, $5, $6, $7)`, [r.position, r.organization_id, r.kind, r.id, r.revision, r.key_version, Buffer.from(r.sealed, 'base64')]);
      }
      await tx.query("SELECT setval(pg_get_serial_sequence('records', 'position'), $1, true)", [Math.max(1, ...snapshot.records.map(r => Number(r.position)))]);
      const s = snapshot.state;
      await tx.query('UPDATE store_state SET generation = $1, save_token = $2, ledger_position = $3, saved_at = $4', [s.generation, s.save_token, s.ledger_position, s.saved_at]);
    });
    return { records: snapshot.records.length, ledger_position: snapshot.state.ledger_position };
  } finally {
    await client.close();
  }
}

// Restores the newest (or the named) backup into a scratch database and reads every record back through the store, which
// opens each seal: a backup that cannot be read is found here, not during an incident. `scratch` connects to an empty database.
export async function verifyDatabaseBackup({ sink, name, key, keyService, scratch }) {
  const chosen = name ?? (await sink.list()).sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4))).at(-1);
  if (!chosen) return { ok: false, backup: null, checks: { found: false } };
  const snapshot = openDatabaseBackup(await sink.get(chosen), key);
  const checks = { opens: true, restores: false, every_record_opens: false, counts_match: false };
  const restored = await restoreDatabase({ connect: scratch, snapshot });
  checks.restores = true;
  const store = postgresRecordStore({ connect: scratch, keyService });
  try {
    await store.open();
    const loaded = await store.load();
    checks.every_record_opens = true;
    checks.counts_match = (loaded?.rows.length ?? 0) === snapshot.records.length && (loaded?.ledger_position ?? 0) === snapshot.state.ledger_position;
  } catch {
    // reported as a failed check, with no detail that could carry content
  } finally {
    await store.close();
  }
  return { ok: Object.values(checks).every(Boolean), backup: chosen, records: restored.records, checks };
}
