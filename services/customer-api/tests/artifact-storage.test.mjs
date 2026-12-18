import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createArtifactStore, IntegrityError, MAX_ARTIFACT_BYTES } from '../src/artifact-access.mjs';
import { createHttpServer } from '../src/server.mjs';
import { contentOf, sha256, world } from './helpers.mjs';

const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const files = dir => readdirSync(dir).map(name => join(dir, name));
const record = (bytes, id = 'evd_1', organization_id = 'org_1') => ({ id, organization_id, artifact_sha256: sha256(bytes), size_bytes: bytes.length });

test('stored files are ciphertext, and any change to one is detected', () => {
  const dir = temporary();
  const store = createArtifactStore({ dir, now: () => 0 });
  const bytes = contentOf('plain');
  store.put(record(bytes), bytes);
  const [file] = files(dir);
  const sealed = readFileSync(file);
  assert.ok(!sealed.includes(bytes.subarray(0, 20)));
  assert.ok(store.get(record(bytes)).equals(bytes));
  const flipped = Buffer.from(sealed);
  flipped[0] ^= 1;
  for (const changed of [flipped, sealed.subarray(1), Buffer.alloc(0)]) {
    writeFileSync(file, changed);
    assert.throws(() => store.get(record(bytes)), IntegrityError);
  }
  rmSync(file);
  assert.throws(() => store.get(record(bytes)), IntegrityError);
});

test('a file cannot stand in for another record or organization', () => {
  const dir = temporary();
  const store = createArtifactStore({ dir, now: () => 0 });
  const bytes = contentOf('same');
  store.put(record(bytes), bytes);
  assert.throws(() => store.get(record(bytes, 'evd_1', 'org_2')), IntegrityError);
  const other = contentOf('other');
  const before = new Set(files(dir));
  store.put(record(other, 'evd_2'), other);
  const second = files(dir).find(f => !before.has(f));
  writeFileSync([...before][0], readFileSync(second));
  assert.throws(() => store.get(record(bytes)), IntegrityError);
  store.close();
  assert.deepEqual(files(dir), []);
});

async function setup(options) {
  const w = world(options);
  const all = await w.twoTenants();
  const { a } = all;
  const bytes = contentOf('second');
  const evidence = await w.ok('POST', `${a.base}/evidence`, a.writer.token, { engagement_id: a.records.engagements.id,
    revision_id: a.records.revisions.id, kind: 'report', artifact_sha256: sha256(bytes), size_bytes: bytes.length });
  const upload = (user, body = bytes, base = a.base) => w.call('PUT', `${base}/evidence/${evidence.id}/content`, user.token, body);
  const ask = () => w.call('POST', `${a.base}/grants`, a.owner.token, { evidence_id: evidence.id });
  const dir = join(w.service.dataDir, 'artifacts');
  return { w, ...all, bytes, evidence, upload, ask, dir };
}

test('content must match its record, is written once and only by the organization', async () => {
  const { a, b, reviewer, admin, bytes, upload, ask } = await setup();
  assert.deepEqual(await ask(), [409, { error: 'no content stored' }]);
  assert.equal((await upload(a.viewer))[0], 403);
  assert.equal((await upload(reviewer))[0], 403);
  assert.equal((await upload(admin))[0], 403);
  assert.equal((await upload(b.owner))[0], 404);
  assert.equal((await upload(b.owner, bytes, b.base))[0], 404);
  assert.equal((await upload(a.writer, Buffer.concat([bytes, bytes])))[0], 400);
  assert.equal((await upload(a.writer, Buffer.alloc(bytes.length)))[0], 400);
  assert.equal((await upload(a.writer))[0], 201);
  assert.equal((await upload(a.writer))[0], 409);
  assert.equal((await ask())[0], 201);
});

test('the file and organization limits hold', async () => {
  const { w, a, upload } = await setup({ maxOrganizationBytes: contentOf('alpha').length + 10 });
  assert.equal(MAX_ARTIFACT_BYTES, 5 * 1024 * 1024);
  assert.deepEqual(await upload(a.writer), [409, { error: 'storage quota reached' }]);
  const oversized = { engagement_id: a.records.engagements.id, revision_id: a.records.revisions.id, kind: 'report',
    artifact_sha256: 'a'.repeat(64), size_bytes: MAX_ARTIFACT_BYTES + 1 };
  assert.equal((await w.call('POST', `${a.base}/evidence`, a.writer.token, oversized))[0], 400);
});

test('a changed file is refused at download and reported in the audit trail', async () => {
  const { w, a, dir } = await setup();
  const { token } = await w.ok('POST', `${a.base}/grants`, a.owner.token, { evidence_id: a.records.evidence.id });
  for (const file of files(dir)) writeFileSync(file, 'changed');
  assert.deepEqual(await w.call('POST', `${a.base}/downloads`, a.owner.token, { token }), [409, { error: 'integrity check failed' }]);
  const out = await w.ok('GET', `${a.base}/export`, a.owner.token);
  assert.deepEqual(out.artifacts, [{ evidence_id: a.records.evidence.id, error: 'integrity check failed' }]);
  const events = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.ok(events.some(e => e.action === 'redeem' && e.outcome === 'rejected'));
});

test('export carries the files, and deletion destroys them', async () => {
  const { w, a, b, upload, dir } = await setup();
  await upload(a.writer);
  const out = await w.ok('GET', `${a.base}/export`, a.owner.token);
  assert.deepEqual(out.artifacts.map(x => Buffer.from(x.content_base64, 'base64').toString()).sort(),
    [contentOf('alpha'), contentOf('second')].map(String).sort());
  assert.equal(files(dir).length, 3);
  await w.ok('DELETE', `${a.base}/evidence/${a.records.evidence.id}/content`, a.owner.token);
  assert.equal(files(dir).length, 2);
  await w.ok('PATCH', `${a.base}/engagements/${a.records.engagements.id}`, a.owner.token, { status: 'closed' });
  await w.ok('DELETE', `${a.base}/engagements/${a.records.engagements.id}`, a.owner.token);
  assert.equal(files(dir).length, 1);
  await w.ok('PATCH', `${b.base}/engagements/${b.records.engagements.id}`, b.owner.token, { status: 'closed' });
  await w.ok('DELETE', b.base, b.owner.token, { confirm: b.id });
  assert.equal(files(dir).length, 0);
});

test('configured periods expire content and closed engagements, and record the purge', async () => {
  const { w, a, dir } = await setup({ retention: { artifactMs: 3_600_000, closedEngagementMs: 7_200_000 } });
  await w.ok('PATCH', `${a.base}/engagements/${a.records.engagements.id}`, a.owner.token, { status: 'closed' });
  w.advance(3_600_000);
  await w.signIn(a.owner);
  assert.equal(files(dir).length, 0);
  assert.equal((await w.ok('GET', `${a.base}/evidence`, a.owner.token)).items.length, 2);
  w.advance(3_600_000);
  await w.signIn(a.owner);
  assert.deepEqual((await w.ok('GET', `${a.base}/evidence`, a.owner.token)).items, []);
  const purges = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items.filter(e => e.action === 'purge');
  assert.deepEqual([...new Set(purges.map(e => `${e.realm} ${e.resource_type}`))].sort(), ['system content', 'system engagement']);
  assert.throws(() => world({ retention: { artifactMs: 0 } }));
  assert.throws(() => world({ retention: { forever: 1 } }));
});

test('HTTP takes a file only from a signed-in caller, within the limit, and returns it as an attachment', async t => {
  const { w, a, evidence, bytes } = await setup();
  const server = createHttpServer(w.service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (token, body, type = 'application/octet-stream') => fetch(`${base}${a.base}/evidence/${evidence.id}/content`,
    { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body }).then(r => r.status);
  assert.equal(await put('nobody', bytes), 401);
  // Refused for having no session, before its size is even considered.
  assert.equal(await put('nobody', Buffer.alloc(MAX_ARTIFACT_BYTES + 1)).catch(() => 'closed'), 401);
  assert.equal(await put(a.writer.token, bytes, 'application/json'), 415);
  assert.equal(await put(a.writer.token, Buffer.alloc(MAX_ARTIFACT_BYTES + 1)).catch(() => 413), 413);
  assert.equal(await put(a.writer.token, bytes), 201);
  const post = (path, body) => fetch(`${base}${a.base}/${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${a.owner.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { token } = await (await post('grants', { evidence_id: evidence.id })).json();
  const response = await post('downloads', { token });
  assert.equal(response.headers.get('content-disposition'), 'attachment');
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
});

// Implementer test of the content routes; not part of the independent O09 evidence.
test('no other tenant and no role below owner can delete or replace a stored file', async () => {
  const { w, a, b, reviewer, otherReviewer, admin, dir } = await setup();
  const path = `${a.base}/evidence/${a.records.evidence.id}/content`;
  const inB = `${b.base}/evidence/${a.records.evidence.id}/content`;
  const before = files(dir).map(f => readFileSync(f).toString('base64')).sort();
  for (const user of [b.owner, b.writer, b.viewer, otherReviewer]) {
    for (const [method, body] of [['PUT', contentOf('alpha')], ['DELETE']]) {
      assert.deepEqual(await w.call(method, path, user.token, body), [404, { error: 'not found' }], `${method} ${user.email}`);
    }
  }
  // Another tenant's evidence identifier does not resolve under your own organization.
  for (const [method, body] of [['PUT', contentOf('alpha')], ['DELETE']]) {
    assert.equal((await w.call(method, inB, b.owner.token, body))[0], 404, method);
  }
  for (const user of [a.writer, a.viewer, reviewer, admin]) {
    assert.equal((await w.call('DELETE', path, user.token))[0], 403, user.email);
  }
  assert.deepEqual(files(dir).map(f => readFileSync(f).toString('base64')).sort(), before);
  assert.equal((await w.call('DELETE', path, a.owner.token))[0], 204);
});

test('rotating artifact keys gives every file a new key and version, keeps it readable, and leaves a damaged one alone', async () => {
  const { w, a, b, bytes, evidence, upload, dir } = await setup();
  assert.equal((await upload(a.writer))[0], 201);
  const before = readdirSync(dir).sort();
  const firstText = Object.fromEntries(before.map(f => [f, readFileSync(join(dir, f))]));
  assert.equal(w.service.artifactKeyVersion(evidence.id), 1);
  const report = w.service.rotateArtifactKeys();
  assert.deepEqual(report, { rotated: 3, failed: [] }); // the second file here and each tenant's own
  assert.equal(w.service.artifactKeyVersion(evidence.id), 2);
  const after_ = readdirSync(dir).sort();
  assert.equal(after_.length, before.length);
  assert.ok(after_.every(f => !before.includes(f)), 'every file was rewritten under a new key and name');
  // Still the same bytes, through a grant and through export, for each tenant.
  const { token } = await w.ok('POST', `${a.base}/grants`, a.owner.token, { evidence_id: evidence.id });
  const [status, got] = await w.call('POST', `${a.base}/downloads`, a.owner.token, { token });
  assert.equal(status, 200);
  assert.deepEqual(got, bytes);
  assert.equal((await w.ok('GET', `${b.base}/export`, b.owner.token)).artifacts.length, 1);
  // The rotation is on record in the tenant's own trail, and not in anyone else's.
  const mine = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.ok(mine.some(e => e.action === 'update' && e.resource_type === 'content' && e.resource_id === evidence.id && e.outcome === 'allowed'));
  assert.ok(!JSON.stringify((await w.ok('GET', `${b.base}/audit`, b.owner.token)).items).includes(evidence.id));
  // A changed file fails its rotation, is reported, keeps its version and is not replaced.
  const target = readdirSync(dir).map(f => join(dir, f)).find(f => readFileSync(f).length);
  const original = readFileSync(target);
  writeFileSync(target, Buffer.concat([original.subarray(0, -1), Buffer.from([original.at(-1) ^ 1])]));
  const second = w.service.rotateArtifactKeys();
  assert.equal(second.failed.length, 1);
  assert.equal(second.rotated, 2);
  assert.deepEqual(readFileSync(target).subarray(0, -1), original.subarray(0, -1), 'the damaged file is left as found');
  assert.ok(firstText);
});
