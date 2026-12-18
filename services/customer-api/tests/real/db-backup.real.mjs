// On-demand checks of the database backup against REAL PostgreSQL, MinIO (the S3-compatible sink) and OpenBao (the
// key service): a backup is sealed and written to MinIO, the database is destroyed, and a new one is restored from
// the backup alone, then read back through the store. Run with `npm run test:real`; skipped when a binary is absent.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { dumpDatabase, openDatabaseBackup, restoreDatabase, shipDatabaseBackup, verifyDatabaseBackup } from '../../src/db-backup.mjs';
import { openBaoTransit } from '../../src/key-service.mjs';
import { connect } from '../../src/postgres.mjs';
import { postgresRecordStore } from '../../src/record-store.mjs';
import { openBackup, RecoveryError } from '../../src/recovery.mjs';
import { s3Sink } from '../../src/s3-sink.mjs';
import { world } from '../helpers.mjs';
import { consistent } from './consistency.mjs';
import { createHarness, find } from './services-harness.mjs';

const missing = ['postgres', 'initdb', 'bao', 'minio'].filter(n => !find(n));
const skip = missing.length ? `${missing.join(', ')} not installed` : false;
const harness = createHarness();
after(() => harness.stopAll());
const KEY = Buffer.alloc(32, 7);
const AUDIT = { key: Buffer.alloc(32, 1) };
let pg;
let bao;
let minio;
before(async () => {
  if (skip) return;
  [pg, bao, minio] = [await harness.startPostgres(), await harness.startBao(), await harness.startMinio()];
});
const transit = () => openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: bao.transitKey });
const sink = (prefix = 'database/') => s3Sink({ endpoint: minio.endpoint, bucket: minio.bucket, prefix, accessKeyId: minio.user, secretAccessKey: minio.password, development: true });
let n = 0;
async function newDatabase() {
  const name = `b${(n += 1)}_${harness.hex(3)}`;
  const admin = await connect({ ...pg.options, database: 'postgres' });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  return () => connect({ ...pg.options, database: name });
}

test('a database is backed up to MinIO under the backup key, destroyed, and restored from the backup alone', { skip }, async () => {
  const source = await newDatabase();
  const dataDir = harness.tmp('data-');
  const store = postgresRecordStore({ connect: source, keyService: transit() });
  const w = world({ dataDir, audit: AUDIT, recordStore: store });
  await w.service.loadRecords();
  const all = await w.twoTenants();
  const before = openBackup(w.service.backup(KEY), KEY);

  const shipped = await shipDatabaseBackup({ connect: source, key: KEY, sink: sink(), at: 1000 });
  assert.equal(shipped.name, 'backup-1000.bin');
  assert.ok(shipped.records >= 25, `${shipped.records} rows`);
  // What is in the bucket opens only under the backup key, and holds no content in the clear.
  const stored = await sink().get(shipped.name);
  for (const secret of ['alpha engagement', 'synthetic fix', 'owner@tenant.test']) assert.ok(!stored.includes(secret), `${secret} is not in the object`);
  assert.throws(() => openDatabaseBackup(stored, Buffer.alloc(32, 8)), RecoveryError);
  // A backup of the service is not a database backup, and the other way round.
  assert.throws(() => openDatabaseBackup(w.service.backup(KEY), KEY), /not a database backup/);

  // The database is gone. A new, empty one is restored from the object alone.
  const target = await newDatabase();
  const report = await verifyDatabaseBackup({ sink: sink(), key: KEY, keyService: transit(), scratch: await newDatabase() });
  assert.deepEqual(report, { ok: true, backup: 'backup-1000.bin', records: shipped.records, checks: { opens: true, restores: true, every_record_opens: true, counts_match: true } });
  const restored = await restoreDatabase({ connect: target, snapshot: openDatabaseBackup(await sink().get('backup-1000.bin'), KEY) });
  assert.equal(restored.records, shipped.records);
  // A restore never merges into a database that already holds records.
  await assert.rejects(restoreDatabase({ connect: target, snapshot: openDatabaseBackup(await sink().get('backup-1000.bin'), KEY) }), /not empty/);

  // A service started on the restored database, with the directory that survived, has the same records, consistently.
  const second = world({ dataDir, audit: AUDIT, recordStore: postgresRecordStore({ connect: target, keyService: transit() }), startAt: w.now() + 1000 });
  const loaded = await second.service.loadRecords();
  assert.equal(loaded.quarantined, false);
  const after = openBackup(second.service.backup(KEY), KEY);
  assert.deepEqual({ o: after.organizations, a: after.accounts, d: after.deletions }, { o: before.organizations, a: before.accounts, d: before.deletions });
  assert.deepEqual(consistent(after), []);
  await second.signIn(all.a.owner);
  assert.equal((await second.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items.length, 1);
  // The restored database keeps being written, and its position counter continues past the restored rows.
  const added = await second.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'after restore', authorization_reference: 'synthetic-auth-3',
    target_program_id: '44444444444444444444444444444444', not_before: second.now() - 1000, not_after: second.now() + 86_400_000 });
  const third = world({ dataDir, audit: AUDIT, recordStore: postgresRecordStore({ connect: target, keyService: transit() }), startAt: second.now() + 1000 });
  await third.service.loadRecords();
  await third.signIn(all.a.owner);
  assert.ok((await third.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items.some(e => e.id === added.id));
});

test('a damaged, foreign or unreadable database backup is refused, and the old backups are kept until the new one is read back', { skip }, async () => {
  const source = await newDatabase();
  const store = postgresRecordStore({ connect: source, keyService: transit() });
  await store.open();
  await store.load();
  await store.save({ upserts: [{ organization_id: 'org_0000000000000001', kind: 'organization', id: 'org_0000000000000001', value: { id: 'org_0000000000000001' } }], ledger_position: 0, saved_at: 1 });
  const pool = sink('retention/');
  for (const at of [1, 2, 3]) await shipDatabaseBackup({ connect: source, key: KEY, sink: pool, at, keep: 2, maxAgeMs: 10 });
  assert.deepEqual((await pool.list()).sort(), ['backup-2.bin', 'backup-3.bin'], 'retention trims behind a verified write, never to fewer than the newest');
  const bytes = await pool.get('backup-3.bin');
  const flipped = Buffer.from(bytes);
  flipped[flipped.length - 20] ^= 1;
  assert.throws(() => openDatabaseBackup(flipped, KEY), RecoveryError);
  // A backup whose keys belong to another key service cannot be read back: the check fails, it does not pass quietly.
  const other = await harness.startBao({ transitKey: 'other' });
  const wrongService = openBaoTransit({ address: other.address, token: other.token, development: true, keyName: 'other' });
  const report = await verifyDatabaseBackup({ sink: pool, key: KEY, keyService: wrongService, scratch: await newDatabase() }).catch(error => ({ ok: false, error: error.message }));
  assert.equal(report.ok, false);
  // The same name is never overwritten in the sink.
  await assert.rejects(shipDatabaseBackup({ connect: source, key: KEY, sink: pool, at: 3 }), /already exists/);
});
