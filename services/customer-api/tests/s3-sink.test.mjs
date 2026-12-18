// O19: the S3-compatible backup sink. Signing is pinned to the published AWS SigV4 test vector
// (get-vanilla). Everything else runs over real HTTP against a FAKE object store
// (tests/fakes/s3.mjs); no MinIO or S3 service was run for these tests.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ConfigurationError, directorySink, shipBackup, verifyRecovery } from '../src/production.mjs';
import { RecoveryError } from '../src/recovery.mjs';
import { createService } from '../src/server.mjs';
import { s3CredentialsFromFile, s3Sink, signRequest, SinkError } from '../src/s3-sink.mjs';
import { fakeS3 } from './fakes/s3.mjs';
import { world } from './helpers.mjs';

const roots = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 's3-')); roots.push(dir); return dir; };
after(() => roots.forEach(dir => rmSync(dir, { recursive: true, force: true })));

test('requests are signed exactly as the published SigV4 test vector says', () => {
  const headers = signRequest({ method: 'GET', url: 'http://example.amazonaws.com/', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1', service: 'service', date: new Date('2015-08-30T12:36:00Z'), payloadHeader: false });
  assert.equal(headers.Authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, '
    + 'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

const KEY = Buffer.alloc(32, 7);
async function setup(options = {}) {
  const store = await fakeS3(options);
  after(() => store.close());
  const sink = (extra = {}) => s3Sink({ endpoint: store.endpoint, bucket: 'synthetic-backups', prefix: 'tokenscope/', region: store.region,
    accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey, development: true, ...extra });
  return { store, sink };
}

test('backups go to an object store sealed, are read back, listed, trimmed and restored', async () => {
  const { store, sink } = await setup({ pageSize: 2 });
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  const target = sink();
  const shipped = await shipBackup({ service: w.service, key: KEY, sink: target, at: 1000 });
  assert.equal(shipped.name, 'backup-1000.bin');
  // The object store holds only the sealed backup: no synthetic name or record is readable in it.
  const stored = store.objects.get('synthetic-backups/tokenscope/backup-1000.bin');
  assert.ok(!stored.toString('latin1').includes('tenant'));
  assert.ok(!stored.toString('latin1').includes('evidence'));
  for (const at of [2000, 3000, 4000]) await shipBackup({ service: w.service, key: KEY, sink: target, at, keep: 3, maxAgeMs: 1e9 });
  // Listing pages through every object; retention removed the oldest.
  assert.deepEqual((await target.list()).sort(), ['backup-2000.bin', 'backup-3000.bin', 'backup-4000.bin']);
  // A name is written once.
  await assert.rejects(target.put('backup-4000.bin', Buffer.from('x')), /already exists/);
  // The newest is restored into a scratch service and checked.
  const report = await verifyRecovery({ sink: target, key: KEY, auditKeys: { key: Buffer.alloc(32, 1) }, createService });
  assert.equal(report.backup, 'backup-4000.bin');
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.ok(report.files >= 1);
});

test('a corrupted, truncated, lost or foreign backup is rejected, never restored', async () => {
  const { store, sink } = await setup();
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  const target = sink();
  await shipBackup({ service: w.service, key: KEY, sink: target, at: 1000 });
  await shipBackup({ service: w.service, key: KEY, sink: target, at: 2000 });
  const audit = { key: Buffer.alloc(32, 1) };
  store.corrupt('synthetic-backups', 'tokenscope/backup-2000.bin');
  await assert.rejects(verifyRecovery({ sink: target, key: KEY, auditKeys: audit, createService }), RecoveryError);
  // The older, intact backup is still there to name.
  assert.equal((await verifyRecovery({ sink: target, name: 'backup-1000.bin', key: KEY, auditKeys: audit, createService })).ok, true);
  store.truncate('synthetic-backups', 'tokenscope/backup-1000.bin');
  await assert.rejects(verifyRecovery({ sink: target, name: 'backup-1000.bin', key: KEY, auditKeys: audit, createService }), RecoveryError);
  // A store that returns other bytes than were written is caught before older backups are trimmed.
  const lossy = { ...target, get: async name => { const b = Buffer.from(await target.get(name)); b[40] ^= 1; return b; } };
  await assert.rejects(shipBackup({ service: w.service, key: KEY, sink: lossy, at: 3000 }), /different bytes/);
  // Another key opens nothing.
  await assert.rejects(verifyRecovery({ sink: target, name: 'backup-2000.bin', key: Buffer.alloc(32, 9), auditKeys: audit, createService }), RecoveryError);
  store.lose('synthetic-backups', 'tokenscope/backup-2000.bin');
  await assert.rejects(target.get('backup-2000.bin'), /status 404/);
});

test('signatures, credentials, outages and endpoints are checked', async () => {
  const { store, sink } = await setup();
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  // Wrong secret: the store refuses and nothing is written.
  await assert.rejects(shipBackup({ service: w.service, key: KEY, sink: sink({ secretAccessKey: 'another-secret' }), at: 1 }), /status 403/);
  assert.equal(store.objects.size, 0);
  store.down();
  await assert.rejects(sink().list(), error => error instanceof SinkError && error.message === 'the object store could not be reached');
  store.up();
  assert.deepEqual(await sink().list(), []);
  // Only backup names, whatever else is in the bucket.
  store.objects.set('synthetic-backups/tokenscope/notes.txt', Buffer.from('x'));
  assert.deepEqual(await sink().list(), []);
  await assert.rejects(sink().get('../other'), ConfigurationError);

  const base = { bucket: 'synthetic-backups', accessKeyId: 'a', secretAccessKey: 'b' };
  assert.throws(() => s3Sink({ ...base, endpoint: 'http://s3.example.test' }), /must be https/);
  assert.throws(() => s3Sink({ ...base, endpoint: 'http://127.0.0.1:9000' }), /must be https/);
  assert.throws(() => s3Sink({ ...base, endpoint: 'https://s3.example.test/path' }), /origin only/);
  assert.throws(() => s3Sink({ ...base, endpoint: 'https://s3.example.test', bucket: 'X' }), /bucket/);
  assert.throws(() => s3Sink({ ...base, endpoint: 'https://s3.example.test', prefix: '../x/' }), /prefix/);
  assert.throws(() => s3Sink({ ...base, endpoint: 'https://s3.example.test', secretAccessKey: '' }), /credentials/);
  assert.doesNotThrow(() => s3Sink({ ...base, endpoint: 'https://s3.example.test' }));

  const dir = scratch();
  const file = join(dir, 'creds.json');
  writeFileSync(file, JSON.stringify({ access_key_id: 'id', secret_access_key: 'secret' }), { mode: 0o600 });
  assert.deepEqual(s3CredentialsFromFile(file, [join(dir, 'data')]), { accessKeyId: 'id', secretAccessKey: 'secret' });
  writeFileSync(file, '{}', { mode: 0o600 });
  assert.throws(() => s3CredentialsFromFile(file, []), /access_key_id/);
});

test('the directory sink still satisfies the same interface', async () => {
  const sink = directorySink(join(scratch(), 'backups'));
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  assert.equal((await shipBackup({ service: w.service, key: KEY, sink, at: 5 })).name, 'backup-5.bin');
});
