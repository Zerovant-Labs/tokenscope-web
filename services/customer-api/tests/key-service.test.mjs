// O15/O19: the key service adapters, exercised over real HTTP against a FAKE OpenBao
// (tests/fakes/openbao.mjs). No real OpenBao instance was run for these tests.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ConfigurationError, resolveKeys } from '../src/production.mjs';
import { KeyServiceError, openBaoKeyProvider, openBaoTransit, tokenFromFile } from '../src/key-service.mjs';
import { createArtifactStore } from '../src/artifact-access.mjs';
import { sha256, world } from './helpers.mjs';
import { fakeOpenBao } from './fakes/openbao.mjs';

const roots = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'keysvc-')); roots.push(dir); return dir; };
after(() => roots.forEach(dir => rmSync(dir, { recursive: true, force: true })));

const KEYS = { audit: { keys: { k1: 'a1'.repeat(32) }, current: 'k1' }, backup: 'b2'.repeat(32) };
const connect = bao => ({ address: bao.address, token: bao.token, development: true });

test('audit and backup keys come from the key service and are validated like a key file', async () => {
  const bao = await fakeOpenBao({ secrets: { 'secret/tokenscope/keys': KEYS } });
  after(() => bao.close());
  const provider = openBaoKeyProvider({ ...connect(bao), path: 'tokenscope/keys' });
  const keys = await resolveKeys(provider);
  assert.equal(keys.source, 'openbao-kv');
  assert.equal(keys.audit.current, 'k1');
  assert.equal(keys.backup.toString('hex'), KEYS.backup);
  assert.equal(bao.seen[0].token, bao.token);
  // A secret that holds a weak or repeated key is refused by the same checks as a file.
  const bad = await fakeOpenBao({ secrets: { 'secret/k': { audit: { keys: { k1: 'a1'.repeat(32) } }, backup: 'a1'.repeat(32) } } });
  after(() => bad.close());
  await assert.rejects(resolveKeys(openBaoKeyProvider({ ...connect(bad), path: 'k' })), /must differ/);
  // No secret, a wrong token and an outage each refuse; none leaks the token or the address.
  await assert.rejects(openBaoKeyProvider({ ...connect(bao), path: 'missing' }).load(), /status 404/);
  await assert.rejects(openBaoKeyProvider({ ...connect(bao), token: 'wrong-token-value', path: 'tokenscope/keys' }).load(), /status 403/);
  bao.down();
  await assert.rejects(provider.load(), error => error instanceof KeyServiceError && error.message === 'the key service could not be reached');
  bao.up();
});

test('a key service is reached only over https, or loopback http when development is declared', () => {
  const base = { token: 'synthetic-dev-token', path: 'k' };
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'http://vault.example.test:8200' }), ConfigurationError);
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'http://127.0.0.1:8200' }), /must be https/);
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'http://vault.example.test:8200', development: true }), /must be https/);
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'https://user:pw@vault.example.test' }), /no credentials/);
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'https://vault.example.test', path: '../sys' }), /malformed/);
  assert.throws(() => openBaoKeyProvider({ ...base, address: 'https://vault.example.test', token: 'short' }), /token/);
  assert.doesNotThrow(() => openBaoKeyProvider({ ...base, address: 'https://vault.example.test:8200' }));
  const dir = scratch();
  const file = join(dir, 'token');
  writeFileSync(file, 'synthetic-dev-token\n', { mode: 0o600 });
  assert.equal(tokenFromFile(file, [join(dir, 'data')]), 'synthetic-dev-token');
  chmodSync(file, 0o644);
  assert.throws(() => tokenFromFile(file, []), /readable by others/);
});

test('an artifact key survives a restart wrapped, is bound to its file, and goes when the file does', async () => {
  const bao = await fakeOpenBao();
  after(() => bao.close());
  const keyService = openBaoTransit({ ...connect(bao), keyName: 'artifacts' });
  const wrapped = await keyService.wrap(Buffer.from('secret data key'));
  assert.match(wrapped, /^vault:v1:/);
  assert.equal((await keyService.unwrap(wrapped)).toString(), 'secret data key');
  await assert.rejects(keyService.unwrap('vault:v1:AAAA'), KeyServiceError);
  // A missing key is caught by verify(); wrapping under it would create it, as the real server does.
  assert.equal(await keyService.verify(), true);
  await assert.rejects(openBaoTransit({ ...connect(bao), keyName: 'absent' }).verify(), /status 404/);

  const dir = scratch();
  const bytes = Buffer.from('synthetic artifact bytes');
  const evidence = { id: 'evd_0123456789abcdef', organization_id: 'org_0123456789abcdef', artifact_sha256: sha256(bytes), size_bytes: bytes.length };
  const first = createArtifactStore({ dir, now: () => 1, keyService });
  first.put(evidence, bytes);
  assert.equal(await first.commit(evidence.id), true);
  // Nothing in the sidecar is the data key in the clear.
  const side = readFileSync(join(dir, `${evidence.id}.key`), 'utf8');
  assert.ok(!side.includes(first.get(evidence).toString('hex')));
  // The memory is lost; the files and the key service remain.
  const second = createArtifactStore({ dir, now: () => 2, keyService });
  assert.equal(second.has(evidence.id), false);
  assert.deepEqual(await second.reload(), { restored: [evidence.id], failed: [] });
  assert.deepEqual(second.get(evidence), bytes);
  assert.equal(second.storedAt(evidence.id), 1);

  // Rotation keeps the old file until the new key is wrapped, and survives a restart too.
  assert.equal(second.rotate(evidence), 2);
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.bin')).length, 2);
  await second.commit(evidence.id);
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.bin')).length, 1);
  const third = createArtifactStore({ dir, now: () => 3, keyService });
  await third.reload();
  assert.deepEqual(third.get(evidence), bytes);
  assert.equal(third.versionOf(evidence.id), 2);

  // A rotation whose key cannot be wrapped is undone; the file is as it was.
  third.rotate(evidence);
  bao.down();
  await assert.rejects(third.commit(evidence.id), KeyServiceError);
  bao.up();
  assert.equal(third.rollback(evidence.id), true);
  assert.deepEqual(third.get(evidence), bytes);
  assert.equal(third.versionOf(evidence.id), 2);

  // With the key service gone, a reload restores nothing and says so, rather than guessing.
  bao.down();
  const fourth = createArtifactStore({ dir, now: () => 4, keyService });
  assert.deepEqual(await fourth.reload(), { restored: [], failed: [evidence.id] });
  assert.equal(fourth.has(evidence.id), false);
  bao.up();

  // A sidecar moved onto another evidence id does not open: the wrapped key names its own.
  writeFileSync(join(dir, 'evd_fedcba9876543210.key'), side);
  const fifth = createArtifactStore({ dir, now: () => 5, keyService });
  const out = await fifth.reload();
  assert.deepEqual(out, { restored: [evidence.id], failed: ['evd_fedcba9876543210'] });

  // Destroying the content removes the wrapped key, so nothing can bring the file back.
  assert.equal(fifth.destroy(evidence.id), true);
  assert.deepEqual(readdirSync(dir).filter(n => n.includes(evidence.id)), []);
});

test('the service stores nothing the key service could not wrap, and rotates keys without losing a file', async () => {
  const bao = await fakeOpenBao();
  after(() => bao.close());
  const keyService = openBaoTransit({ ...connect(bao), keyName: 'artifacts' });
  const w = world({ keyService });
  const { a, b } = await w.twoTenants();
  const dir = join(w.service.dataDir, 'artifacts');
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.key')).length, 2, 'both tenants’ file keys were wrapped as they were stored');
  assert.ok(!readdirSync(dir).some(n => n.endsWith('.tmp')));

  // An upload while the key service is down is refused whole: no file, no half state, and it works once the service is back.
  const bytes = Buffer.from('second synthetic artifact');
  const record = await w.ok('POST', `${a.base}/evidence`, a.writer.token, { engagement_id: a.records.engagements.id, revision_id: a.records.revisions.id,
    profile_record_id: a.records.profiles.id, kind: 'report', artifact_sha256: sha256(bytes), size_bytes: bytes.length });
  bao.down();
  assert.deepEqual(await w.call('PUT', `${a.base}/evidence/${record.id}/content`, a.writer.token, bytes), [503, { error: 'the key service is unavailable; nothing was stored' }]);
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.bin')).length, 2);
  bao.up();
  assert.equal((await w.call('PUT', `${a.base}/evidence/${record.id}/content`, a.writer.token, bytes))[0], 201);
  const audit = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.ok(audit.some(e => e.action === 'upload' && e.outcome === 'rejected'));

  // Rotation wraps each new key before the old file goes; with the service down it is undone and every file still reads.
  const before = w.service.artifactKeyVersion(a.records.evidence.id);
  bao.down();
  const failed = await w.service.rotateArtifactKeysDurable();
  assert.equal(failed.rotated, 0);
  assert.equal(failed.failed.length, 3);
  assert.equal(w.service.artifactKeyVersion(a.records.evidence.id), before);
  bao.up();
  const exported = await w.ok('GET', `${a.base}/export`, a.owner.token);
  assert.ok(exported.artifacts.length === 2 && exported.artifacts.every(x => !x.error));
  const done = await w.service.rotateArtifactKeysDurable();
  assert.deepEqual([done.rotated, done.failed], [3, []]);
  assert.equal(w.service.artifactKeyVersion(a.records.evidence.id), before + 1);
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.bin')).length, 3, 'old files went once the new keys were wrapped');
  assert.ok((await w.ok('GET', `${b.base}/export`, b.owner.token)).artifacts.every(x => !x.error));

  // Deleting an engagement's content takes its wrapped key with it.
  await w.ok('DELETE', `${a.base}/evidence/${record.id}/content`, a.owner.token);
  assert.ok(!readdirSync(dir).includes(`${record.id}.key`));
});
