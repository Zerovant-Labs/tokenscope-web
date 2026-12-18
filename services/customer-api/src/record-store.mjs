// Where customer records live between restarts. The service keeps its working copy in memory either way; a record
// store is what that copy is written through to and read back from.
//
//   open()                      prepare the store (the PostgreSQL one migrates its schema and loads its keys)
//   load()                      -> null when empty, else { rows: [{ organization_id, kind, id, value }], ledger_position, saved_at }
//   save({ upserts, removals, ledger_position, saved_at })
//                               one atomic change: every row in it lands, or none does
//   close()
//
// A row is addressed by (organization_id, kind, id); organization_id is '' for rows of the whole service (accounts,
// deletions). Values are JSON. The default is no store at all: the service then behaves exactly as it always has,
// and nothing outlives the process. memoryRecordStore() is the same interface held in memory, for tests and as the
// reference the PostgreSQL store is held to.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { migrate } from './migrate.mjs';

export class RecordStoreError extends Error {}

const coordinates = row => `${row.organization_id}\n${row.kind}\n${row.id}`;

export function memoryRecordStore() {
  const rows = new Map();
  let state = null;
  return {
    async open() {},
    async load() {
      return state && { rows: [...rows.values()].map(r => structuredClone(r)), ledger_position: state.ledger_position, saved_at: state.saved_at };
    },
    async save({ upserts = [], removals = [], ledger_position, saved_at }) {
      for (const row of upserts) rows.set(coordinates(row), structuredClone(row));
      for (const row of removals) rows.delete(coordinates(row));
      state = { ledger_position, saved_at };
    },
    async close() {},
  };
}

const MAGIC = 'tokenscope-record-v1';
const aad = (row, revision, keyVersion) => Buffer.from(`${MAGIC}\n${coordinates(row)}\n${revision}\n${keyVersion}`);

function seal(key, row, revision, keyVersion) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(row, revision, keyVersion));
  const body = Buffer.concat([cipher.update(JSON.stringify(row.value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
function unseal(key, row, revision, keyVersion, sealed) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(aad(row, revision, keyVersion));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    throw new RecordStoreError(`a stored ${row.kind} record is damaged, moved or sealed under another key`);
  }
}

/*
 * PostgreSQL. `connect` returns a client (src/postgres.mjs); it is called again when a connection is lost.
 * `keyService` is { wrap(bytes) -> string, unwrap(string) -> bytes }, the OpenBao Transit adapter: the data key that
 * seals the rows is stored only in its wrapped form, so the database alone opens nothing.
 *
 * One writer: every save moves a generation counter, and a save made against an older generation is refused, so a
 * second service pointed at the same database fails loudly instead of overwriting the first.
 */
export function postgresRecordStore({ connect, keyService, migrations }) {
  if (typeof connect !== 'function' || !keyService?.wrap || !keyService?.unwrap) throw new RecordStoreError('a connection and a key service are required');
  let client = null;
  const keys = new Map(); // version -> 32-byte key
  const revisions = new Map(); // coordinates -> revision this store last wrote or read
  let generation = null;
  let lastToken = null;

  async function db() {
    if (!client?.usable) client = await connect();
    return client;
  }
  async function loadKeys(c) {
    keys.clear();
    for (const { version, wrapped } of (await c.query('SELECT version, wrapped FROM data_keys ORDER BY version')).rows) {
      const key = await keyService.unwrap(wrapped);
      if (key.length !== 32) throw new RecordStoreError('a stored data key is not 32 bytes');
      keys.set(version, key);
    }
  }
  const newest = () => Math.max(...keys.keys());
  async function addKey(c) {
    const key = randomBytes(32);
    const version = keys.size ? newest() + 1 : 1;
    const wrapped = await keyService.wrap(key);
    // A second starter that lost the race for this version reads the winner's key instead.
    const inserted = await c.query('INSERT INTO data_keys (version, wrapped) VALUES ($1, $2) ON CONFLICT DO NOTHING', [version, wrapped]);
    if (inserted.count === 0) await loadKeys(c); else keys.set(version, key);
  }

  return {
    async open() {
      const c = await db();
      const applied = await migrate(c, migrations);
      await loadKeys(c);
      if (!keys.size) await addKey(c);
      return { migrated: applied };
    },

    async load() {
      const c = await db();
      await loadKeys(c);
      const state = (await c.query('SELECT generation, save_token, ledger_position, saved_at FROM store_state')).rows[0];
      generation = state.generation;
      lastToken = state.save_token;
      const found = (await c.query('SELECT organization_id, kind, id, revision, key_version, sealed FROM records ORDER BY position')).rows;
      revisions.clear();
      const rows = found.map(r => {
        const key = keys.get(r.key_version);
        if (!key) throw new RecordStoreError(`a stored record needs data key ${r.key_version}, which is not in this database`);
        revisions.set(coordinates(r), r.revision);
        return { organization_id: r.organization_id, kind: r.kind, id: r.id, value: unseal(key, r, r.revision, r.key_version, r.sealed) };
      });
      return generation === 0 && !rows.length ? null : { rows, ledger_position: state.ledger_position, saved_at: state.saved_at };
    },

    async save({ upserts = [], removals = [], ledger_position, saved_at }) {
      const c = await db();
      if (generation === null) throw new RecordStoreError('the store was not loaded before it was written to');
      const version = newest();
      const token = randomBytes(8).toString('hex');
      const sealed = upserts.map(row => {
        const revision = (revisions.get(coordinates(row)) ?? 0) + 1;
        return { row, revision, bytes: seal(keys.get(version), row, revision, version) };
      });
      try {
        await c.transaction(async tx => {
          const moved = await tx.query('UPDATE store_state SET generation = generation + 1, save_token = $2, ledger_position = $3, saved_at = $4 WHERE generation = $1',
            [generation, token, ledger_position, saved_at]);
          if (moved.count !== 1) throw new RecordStoreError('another writer has changed this database');
          for (const { row, revision, bytes } of sealed) {
            await tx.query(`INSERT INTO records (organization_id, kind, id, revision, key_version, sealed) VALUES ($1, $2, $3, $4, $5, $6)
              ON CONFLICT (organization_id, kind, id) DO UPDATE SET revision = EXCLUDED.revision, key_version = EXCLUDED.key_version,
              sealed = EXCLUDED.sealed, updated_at = now()`, [row.organization_id, row.kind, row.id, revision, version, bytes]);
          }
          for (const row of removals) await tx.query('DELETE FROM records WHERE organization_id = $1 AND kind = $2 AND id = $3', [row.organization_id, row.kind, row.id]);
        });
      } catch (error) {
        // A lost connection after COMMIT leaves it unknown whether this save landed. The token tells.
        if (!(error instanceof RecordStoreError)) await this.resync(token).catch(() => {});
        throw error;
      }
      generation += 1;
      lastToken = token;
      for (const { row, revision } of sealed) revisions.set(coordinates(row), revision);
      for (const row of removals) revisions.delete(coordinates(row));
    },

    // After a failure that may have committed: if the database shows this save's token, the save happened.
    async resync(token) {
      const c = await db();
      const state = (await c.query('SELECT generation, save_token FROM store_state')).rows[0];
      if (state.save_token === token && state.generation === generation + 1) {
        // It landed. Take the revisions from the database; the service will send nothing it need not.
        const found = (await c.query('SELECT organization_id, kind, id, revision FROM records')).rows;
        revisions.clear();
        for (const r of found) revisions.set(coordinates(r), r.revision);
        generation = state.generation;
        lastToken = token;
      }
    },

    // A new data key for everything written from now on, and every row sealed again under it, in one transaction.
    async rotateKey() {
      const c = await db();
      await addKey(c);
      const version = newest();
      await c.transaction(async tx => {
        const found = (await tx.query('SELECT organization_id, kind, id, revision, key_version, sealed FROM records')).rows;
        for (const r of found) {
          const value = unseal(keys.get(r.key_version), r, r.revision, r.key_version, r.sealed);
          const revision = r.revision + 1;
          await tx.query('UPDATE records SET revision = $4, key_version = $5, sealed = $6 WHERE organization_id = $1 AND kind = $2 AND id = $3',
            [r.organization_id, r.kind, r.id, revision, version, seal(keys.get(version), { ...r, value }, revision, version)]);
          revisions.set(coordinates(r), revision);
        }
      });
      return { version };
    },

    // Reachable and writable: a primary that accepts writes (not a replica, not read-only). Used by the readiness probe.
    async check() {
      const c = await db();
      const { ro, recovery } = (await c.query("SELECT current_setting('transaction_read_only') AS ro, pg_is_in_recovery() AS recovery")).rows[0];
      return ro === 'off' && recovery === false;
    },
    get lastToken() { return lastToken; },
    async close() { await client?.close(); client = null; },
  };
}
