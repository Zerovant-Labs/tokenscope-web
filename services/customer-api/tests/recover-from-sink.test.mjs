// O19: recovery of records, accounts, files and the audit trail together from an off-host sink,
// then a second restart that reads the files again through their wrapped keys. The sink is a FAKE
// S3-compatible store and the key service a FAKE OpenBao (tests/fakes); neither real service was run.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createArtifactStore } from '../src/artifact-access.mjs';
import { openBaoTransit } from '../src/key-service.mjs';
import { recoverFromSink, shipBackup, validateConfiguration } from '../src/production.mjs';
import { openBackup, RecoveryError, RESTORE_MARKER } from '../src/recovery.mjs';
import { s3Sink } from '../src/s3-sink.mjs';
import { createService } from '../src/server.mjs';
import { contentOf, world } from './helpers.mjs';
import { fakeOpenBao } from './fakes/openbao.mjs';
import { fakeS3 } from './fakes/s3.mjs';

const roots = [];
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), 'recover-')); roots.push(dir); return dir; };
after(() => roots.forEach(dir => rmSync(dir, { recursive: true, force: true })));

const KEY = Buffer.alloc(32, 7);
const AUDIT = { key: Buffer.alloc(32, 1) };

async function setup() {
  const bao = await fakeOpenBao();
  const store = await fakeS3();
  after(() => Promise.all([bao.close(), store.close()]));
  const keyService = openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: 'artifacts' });
  const sink = s3Sink({ endpoint: store.endpoint, bucket: 'synthetic-backups', region: store.region, accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey, development: true });
  const w = world({ audit: AUDIT, keyService });
  const all = await w.twoTenants();
  const options = () => ({ dataDir: fresh(), audit: AUDIT, keyService, deliver: () => {}, now: w.now });
  return { w, bao, store, keyService, sink, options, ...all };
}

test('after losing the process, records, accounts and files come back together from the sink, minus what was withdrawn since', async () => {
  const { w, keyService, sink, options, a, b } = await setup();
  await shipBackup({ service: w.service, key: KEY, sink, at: 1000 });
  const taken = openBackup(w.service.backup(KEY), KEY);
  // After the last backup: a file is deleted and a membership is revoked.
  await w.ok('DELETE', `${a.base}/evidence/${a.records.evidence.id}/content`, a.owner.token);
  const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
  await w.ok('PATCH', `${a.base}/memberships/${members.find(m => m.account_id === a.writer.id).id}`, a.owner.token, { status: 'revoked' });

  // The process is gone. A new one starts from the sink, with the old directory's ledger alongside.
  const { service, report } = await recoverFromSink({ sink, key: KEY, createService, options: options(), survivingDataDir: w.service.dataDir });
  after(() => service.close());
  assert.equal(report.backup, 'backup-1000.bin');
  assert.equal(report.organizations, 2);
  assert.equal(report.files, 2);
  assert.equal(report.accounts_awaiting, 0, 'with the ledger nobody needs reauthorizing');
  const back = openBackup(service.backup(KEY), KEY);
  const ids = s => s.organizations.map(o => [o.organization.id, ...Object.entries(o.records).flatMap(([t, list]) => t === 'grant' ? [] : list.map(i => `${t}:${i.id}`))]).flat().sort();
  assert.deepEqual(ids(back), ids(taken), 'every record of both organizations');
  assert.deepEqual(back.contents.map(c => c.evidence_id), [b.records.evidence.id], 'the file deleted after the backup is not brought back');
  assert.deepEqual(Buffer.from(back.contents[0].content, 'base64'), contentOf(b.name));
  const revoked = back.organizations.find(o => o.organization.id === a.id).records.membership.find(m => m.account_id === a.writer.id);
  assert.equal(revoked.status, 'revoked', 'the withdrawal replayed');
  // The audit trail came with them, and the replayed revocation is in it.
  assert.deepEqual(Object.keys(back.trail.chains).sort(), Object.keys(taken.trail.chains).sort());
  assert.ok(back.trail.chains[a.id].text.length >= taken.trail.chains[a.id].text.length);

  // The next restart: the files are read again through their wrapped keys, not from any backup.
  const dir = join(service.dataDir, 'artifacts');
  assert.ok(readdirSync(dir).some(n => n.endsWith('.key')));
  const evidence = back.organizations.find(o => o.organization.id === b.id).records.evidence[0];
  const reopened = createArtifactStore({ dir, now: () => 0, keyService });
  assert.deepEqual(await reopened.reload(), { restored: [evidence.id], failed: [] });
  assert.deepEqual(reopened.get(evidence), contentOf(b.name));
});

test('without the old ledger recovery is refused unless asked for, and then every account waits', async () => {
  const { w, sink, options, keyService } = await setup();
  await shipBackup({ service: w.service, key: KEY, sink, at: 1000 });
  const refusing = options();
  await assert.rejects(recoverFromSink({ sink, key: KEY, createService, options: refusing }), /without the old ledger/);
  // The failed attempt left its directory marked, so it cannot be mistaken for a service.
  assert.ok(existsSync(join(refusing.dataDir, RESTORE_MARKER)));
  const { service, report } = await recoverFromSink({ sink, key: KEY, createService, options: options(), acceptWithoutLedger: true });
  after(() => service.close());
  assert.ok(report.accounts_awaiting >= 4);
  assert.ok(keyService);
});

test('a damaged, missing or foreign backup never reaches a service', async () => {
  const { w, store, sink, options } = await setup();
  await assert.rejects(recoverFromSink({ sink, key: KEY, createService, options: options(), acceptWithoutLedger: true }), /holds no backup/);
  await shipBackup({ service: w.service, key: KEY, sink, at: 1000 });
  await shipBackup({ service: w.service, key: KEY, sink, at: 2000 });
  store.corrupt('synthetic-backups', 'backup-2000.bin');
  const target = options();
  await assert.rejects(recoverFromSink({ sink, key: KEY, createService, options: target, survivingDataDir: w.service.dataDir }), RecoveryError);
  assert.deepEqual(existsSync(join(target.dataDir, 'audit')) ? readdirSync(join(target.dataDir, 'audit')) : [], [], 'nothing was written for it');
  await assert.rejects(recoverFromSink({ sink, name: 'backup-1000.bin', key: Buffer.alloc(32, 9), createService, options: options(), survivingDataDir: w.service.dataDir }), RecoveryError);
  // The older, intact backup can still be named.
  const { service } = await recoverFromSink({ sink, name: 'backup-1000.bin', key: KEY, createService, options: options(), survivingDataDir: w.service.dataDir });
  service.close();
  // An audit trail under other keys than the service holds does not verify and is not restored.
  await assert.rejects(recoverFromSink({ sink, name: 'backup-1000.bin', key: KEY, createService, options: { ...options(), audit: { key: Buffer.alloc(32, 5) } }, survivingDataDir: w.service.dataDir }));
});

test('a key service that is down stops recovery rather than leaving files unreadable at the next restart', async () => {
  const { w, bao, sink, options } = await setup();
  await shipBackup({ service: w.service, key: KEY, sink, at: 1000 });
  bao.down();
  await assert.rejects(recoverFromSink({ sink, key: KEY, createService, options: options(), survivingDataDir: w.service.dataDir }), /file keys could not be wrapped/);
  bao.up();
});

test('recovery configuration names its sink and its ledger, and stands alone', () => {
  const base = { CUSTOMER_API_RECOVER: 'latest', CUSTOMER_API_BACKUP_SINK: '/mnt/offhost', CUSTOMER_API_DATA_DIR: '/srv/new', CUSTOMER_API_KEY_FILE: '/etc/k.json', CUSTOMER_API_SURVIVING_DATA_DIR: '/srv/old' };
  assert.deepEqual(validateConfiguration(base), []);
  const bad = (change, pattern) => assert.ok(validateConfiguration({ ...base, ...change }).some(p => pattern.test(p)), JSON.stringify(change));
  bad({ CUSTOMER_API_RECOVER: 'oldest' }, /is latest/);
  bad({ CUSTOMER_API_BACKUP_SINK: '' }, /needs a backup sink/);
  bad({ CUSTOMER_API_SURVIVING_DATA_DIR: '' }, /needs the old data directory/);
  bad({ CUSTOMER_API_RECOVER_WITHOUT_LEDGER: '1' }, /alternatives/);
  bad({ CUSTOMER_API_SURVIVING_DATA_DIR: '/srv/new' }, /empty data directory/);
  assert.deepEqual(validateConfiguration({ ...base, CUSTOMER_API_SURVIVING_DATA_DIR: '', CUSTOMER_API_RECOVER_WITHOUT_LEDGER: '1' }), []);
  assert.ok(validateConfiguration({ CUSTOMER_API_SURVIVING_DATA_DIR: '/srv/old' }).some(p => /CUSTOMER_API_RECOVER is needed/.test(p)));
});
