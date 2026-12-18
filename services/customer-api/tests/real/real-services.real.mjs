// On-demand checks of the OpenBao and S3 adapters against REAL servers: `bao server -dev` and
// `minio server`, started here on loopback with random throwaway credentials and a throwaway data
// directory, and stopped and deleted afterwards. Run with `npm run test:real`. Skipped, not failed,
// when a binary is absent, and not picked up by `node --test` (the file name is not *.test.mjs).
// Only processes started here are stopped. Synthetic data only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { createArtifactStore } from '../../src/artifact-access.mjs';
import { openBaoKeyProvider, openBaoTransit } from '../../src/key-service.mjs';
import { recoverFromSink, resolveKeys, shipBackup, verifyRecovery } from '../../src/production.mjs';
import { openBackup, RecoveryError } from '../../src/recovery.mjs';
import { s3Sink, signRequest } from '../../src/s3-sink.mjs';
import { createService } from '../../src/server.mjs';
import { contentOf, sha256, world } from '../helpers.mjs';

// BAO_BIN=none or MINIO_BIN=none behaves as if the binary were absent.
const find = name => process.env[`${name.toUpperCase()}_BIN`] === 'none' ? undefined : [process.env[`${name.toUpperCase()}_BIN`], ...[...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin'].map(d => join(d, name))]
  .find(p => p && existsSync(p));
const BAO = find('bao');
const MINIO = find('minio');
const hex = n => randomBytes(n).toString('hex');
const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});
const started = [];
const scratch = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'real-')); scratch.push(d); return d; };
async function until(check, what) {
  for (let i = 0; i < 100; i += 1) {
    try { if (await check()) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`${what} did not start`);
}
function launch(bin, args, env) {
  const child = spawn(bin, args, { env: { ...process.env, ...env }, stdio: 'ignore' });
  started.push(child);
  return child;
}
after(async () => {
  for (const child of started) {
    child.kill('SIGTERM');
    await new Promise(r => { child.once('exit', r); setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000); });
  }
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const KEYS = { audit: { keys: { k1: hex(32) }, current: 'k1' }, backup: hex(32) };
const bao = { token: hex(16), address: null };
const minio = { user: `u${hex(6)}`, password: hex(16), endpoint: null, bucket: 'synthetic-backups' };

before(async () => {
  if (BAO) {
    const port = await freePort();
    bao.address = `http://127.0.0.1:${port}`;
    launch(BAO, ['server', '-dev', `-dev-root-token-id=${bao.token}`, `-dev-listen-address=127.0.0.1:${port}`], {});
    await until(async () => (await fetch(`${bao.address}/v1/sys/health`)).status === 200, 'bao');
    const call = (path, body) => fetch(`${bao.address}/v1/${path}`, { method: 'POST', headers: { 'X-Vault-Token': bao.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok((await call('sys/mounts/transit', { type: 'transit' })).ok);
    assert.ok((await call('transit/keys/artifacts', {})).ok);
    assert.ok((await call('secret/data/tokenscope/keys', { data: KEYS })).ok);
  }
  if (MINIO) {
    const [port, console] = [await freePort(), await freePort()];
    minio.endpoint = `http://127.0.0.1:${port}`;
    launch(MINIO, ['server', tmp(), '--address', `127.0.0.1:${port}`, '--console-address', `127.0.0.1:${console}`, '--quiet'],
      { MINIO_ROOT_USER: minio.user, MINIO_ROOT_PASSWORD: minio.password });
    await until(async () => (await fetch(`${minio.endpoint}/minio/health/live`)).ok, 'minio');
    const url = `${minio.endpoint}/${minio.bucket}`;
    const headers = signRequest({ method: 'PUT', url, accessKeyId: minio.user, secretAccessKey: minio.password, region: 'us-east-1', date: new Date() });
    assert.equal((await fetch(url, { method: 'PUT', headers })).status, 200, 'the bucket was created with a signed request');
  }
});

const keyService = () => openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: 'artifacts' });
const sink = (prefix = '') => s3Sink({ endpoint: minio.endpoint, bucket: minio.bucket, prefix, accessKeyId: minio.user, secretAccessKey: minio.password, development: true });

test('OpenBao KV keys load and validate; a wrong token and a missing path are refused', { skip: !BAO && 'bao is not installed' }, async () => {
  const keys = await resolveKeys(openBaoKeyProvider({ address: bao.address, token: bao.token, development: true, path: 'tokenscope/keys' }));
  assert.equal(keys.audit.current, 'k1');
  assert.equal(keys.backup.toString('hex'), KEYS.backup);
  await assert.rejects(openBaoKeyProvider({ address: bao.address, token: hex(16), development: true, path: 'tokenscope/keys' }).load(), /status 403/);
  await assert.rejects(openBaoKeyProvider({ address: bao.address, token: bao.token, development: true, path: 'tokenscope/absent' }).load(), /status 404/);
});

test('OpenBao Transit wraps and unwraps; a changed or foreign ciphertext does not', { skip: !BAO && 'bao is not installed' }, async () => {
  const transit = keyService();
  const wrapped = await transit.wrap(Buffer.from('synthetic data key'));
  assert.match(wrapped, /^vault:v1:/);
  assert.equal((await transit.unwrap(wrapped)).toString(), 'synthetic data key');
  await assert.rejects(transit.unwrap(`${wrapped.slice(0, -6)}AAAAA=`), /refused/);
  // verify() reads the key without creating it: the real server creates a missing key on encrypt.
  assert.equal(await transit.verify(), true);
  await assert.rejects(openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: 'absent' }).verify(), /status 404/);
});

test('a stored file’s key is wrapped by the real key service and read again by a fresh store', { skip: !BAO && 'bao is not installed' }, async () => {
  const dir = tmp();
  const bytes = Buffer.from('synthetic artifact bytes');
  const evidence = { id: 'evd_0123456789abcdef', organization_id: 'org_0123456789abcdef', artifact_sha256: sha256(bytes), size_bytes: bytes.length };
  const first = createArtifactStore({ dir, now: () => 1, keyService: keyService() });
  first.put(evidence, bytes);
  await first.commit(evidence.id);
  assert.equal(first.rotate(evidence), 2);
  await first.commit(evidence.id);
  const second = createArtifactStore({ dir, now: () => 2, keyService: keyService() });
  assert.deepEqual(await second.reload(), { restored: [evidence.id], failed: [] });
  assert.deepEqual(second.get(evidence), bytes);
  assert.equal(second.versionOf(evidence.id), 2);
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.bin')).length, 1);
});

test('MinIO takes sealed backups once, lists, reads back, trims and refuses a bad signature', { skip: !MINIO && 'minio is not installed' }, async () => {
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  const target = sink('plain/');
  const KEY = Buffer.alloc(32, 7);
  for (const at of [1000, 2000, 3000]) await shipBackup({ service: w.service, key: KEY, sink: target, at, keep: 2, maxAgeMs: 1e9 });
  assert.deepEqual((await target.list()).sort(), ['backup-2000.bin', 'backup-3000.bin']);
  await assert.rejects(target.put('backup-3000.bin', Buffer.from('x')), /already exists/);
  const stored = await target.get('backup-3000.bin');
  assert.ok(!stored.toString('latin1').includes('tenant'));
  await assert.rejects(s3Sink({ endpoint: minio.endpoint, bucket: minio.bucket, accessKeyId: minio.user, secretAccessKey: hex(16), development: true }).list(), /status 403/);
  await assert.rejects(s3Sink({ endpoint: minio.endpoint, bucket: 'absent-bucket', accessKeyId: minio.user, secretAccessKey: minio.password, development: true }).list(), /status 404/);
  const report = await verifyRecovery({ sink: target, key: KEY, auditKeys: { key: Buffer.alloc(32, 1) }, createService });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
});

test('a backup altered in MinIO is rejected, not restored', { skip: !MINIO && 'minio is not installed' }, async () => {
  const w = world({ audit: { key: Buffer.alloc(32, 1) } });
  await w.twoTenants();
  const target = sink('altered/');
  const KEY = Buffer.alloc(32, 7);
  await shipBackup({ service: w.service, key: KEY, sink: target, at: 1000 });
  const bytes = Buffer.from(await target.get('backup-1000.bin'));
  bytes[bytes.length - 1] ^= 1;
  // The store itself replaces the object (a signed write with no precondition), as damage or tampering would.
  const url = `${minio.endpoint}/${minio.bucket}/altered/backup-1000.bin`;
  const headers = signRequest({ method: 'PUT', url, body: bytes, accessKeyId: minio.user, secretAccessKey: minio.password, region: 'us-east-1', date: new Date() });
  assert.equal((await fetch(url, { method: 'PUT', headers, body: bytes })).status, 200);
  await assert.rejects(verifyRecovery({ sink: target, key: KEY, auditKeys: { key: Buffer.alloc(32, 1) }, createService }), RecoveryError);
  await assert.rejects(recoverFromSink({ sink: target, key: KEY, createService, options: { dataDir: tmp(), audit: { key: Buffer.alloc(32, 1) }, deliver: () => {} }, acceptWithoutLedger: true }), RecoveryError);
});

test('records, accounts and files recover from MinIO with files read again through the OpenBao keys', { skip: (!BAO || !MINIO) && 'bao and minio are both needed' }, async () => {
  const AUDIT = { key: Buffer.alloc(32, 1) };
  const KEY = Buffer.alloc(32, 7);
  const w = world({ audit: AUDIT, keyService: keyService() });
  const { a, b } = await w.twoTenants();
  const target = sink('recover/');
  await shipBackup({ service: w.service, key: KEY, sink: target, at: 1000 });
  const taken = openBackup(w.service.backup(KEY), KEY);
  await w.ok('DELETE', `${a.base}/evidence/${a.records.evidence.id}/content`, a.owner.token);
  const options = { dataDir: tmp(), audit: AUDIT, keyService: keyService(), deliver: () => {}, now: w.now };
  const { service, report } = await recoverFromSink({ sink: target, key: KEY, createService, options, survivingDataDir: w.service.dataDir });
  after(() => service.close());
  assert.equal(report.organizations, 2);
  const back = openBackup(service.backup(KEY), KEY);
  const ids = s => s.organizations.flatMap(o => Object.entries(o.records).flatMap(([t, list]) => t === 'grant' ? [] : list.map(i => `${t}:${i.id}`))).sort();
  assert.deepEqual(ids(back), ids(taken));
  assert.deepEqual(back.contents.map(c => c.evidence_id), [b.records.evidence.id]);
  const evidence = back.organizations.find(o => o.organization.id === b.id).records.evidence[0];
  const reopened = createArtifactStore({ dir: join(service.dataDir, 'artifacts'), now: () => 0, keyService: keyService() });
  assert.deepEqual(await reopened.reload(), { restored: [evidence.id], failed: [] });
  assert.deepEqual(reopened.get(evidence), contentOf(b.name));
});
