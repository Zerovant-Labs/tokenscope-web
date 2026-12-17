import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuditTrail, verifyChain } from '../src/audit-events.mjs';
import { schema, valid } from '../src/server.mjs';
import { contentOf, PASSWORD, sha256, world } from './helpers.mjs';

const ID = 'acc_0123456789abcdef';
const CHAIN = 'org_0123456789abcdef';

function trail() {
  const dir = mkdtempSync(join(tmpdir(), 'audit-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;
  const open = () => createAuditTrail({ dir, now: () => (n += 1), newId: () => 'aud_0123456789abcdef' });
  const file = join(dir, `${CHAIN}.jsonl`);
  const lines = () => readFileSync(file, 'utf8').trim().split('\n');
  return { dir, open, file, lines };
}

test('an event holds identifiers only, whatever it is given', () => {
  const log = trail().open();
  log.record(CHAIN, { principal: { accountId: ID, realm: 'customer', email: 'someone@tenant.test' }, action: 'read', type: 'evidence',
    id: 'a free-text note', engagementId: PASSWORD, outcome: 'allowed', note: 'secret', token: 'secret' });
  const [event] = log.read(CHAIN).items;
  assert.ok(valid(schema.$defs.audit, event));
  assert.deepEqual([event.resource_id, event.engagement_id, event.actor_id], [null, null, ID]);
  assert.ok(!/secret|someone|free-text|synthetic/.test(JSON.stringify(event)));
  assert.throws(() => log.record(CHAIN, { action: 'shout', type: 'evidence', outcome: 'allowed' }));
  assert.throws(() => log.record(CHAIN, { action: 'read', type: 'two words', outcome: 'allowed' }));
  assert.throws(() => log.record('../escape', { action: 'read', type: 'evidence', outcome: 'allowed' }));
});

test('every change to the stored log is detected, and nothing is dropped', () => {
  const { dir, open, file, lines } = trail();
  const log = open();
  for (let i = 0; i < 12_000; i += 4000) log.record(CHAIN, { action: 'read', type: 'evidence', outcome: 'allowed' });
  for (let i = 0; i < 3; i += 1) log.record(CHAIN, { action: 'list', type: 'evidence', outcome: 'denied' });
  assert.deepEqual([log.read(CHAIN).integrity.valid, log.read(CHAIN).integrity.count], [true, 6]);
  const original = lines();
  const rewrite = changed => writeFileSync(file, `${changed.join('\n')}\n`);
  for (const [name, changed] of [
    ['edited', original.map((l, i) => i === 3 ? l.replace('"denied"', '"allowed"') : l)],
    ['removed from the middle', original.filter((_, i) => i !== 2)],
    ['removed from the end', original.slice(0, -1)],
    ['reordered', [original[1], original[0], ...original.slice(2)]],
    ['repeated', [...original, original.at(-1)]],
    ['garbled', [...original.slice(0, -1), '{']],
    ['emptied', []],
  ]) {
    rewrite(changed);
    assert.equal(log.read(CHAIN).integrity.valid, false, name);
    assert.equal(open().read(CHAIN).integrity.valid, false, `${name}, after a restart`);
  }
  rewrite(original);
  assert.equal(open().read(CHAIN).integrity.valid, true);
  // Without the key, a rewritten chain does not verify.
  assert.equal(verifyChain(CHAIN, original.join('\n'), Buffer.alloc(32), log.read(CHAIN).integrity.head).integrity.valid, false);
  const check = () => spawnSync(process.execPath, [fileURLToPath(new URL('../src/audit-events.mjs', import.meta.url)), dir]).status;
  assert.equal(check(), 0);
  rewrite(original.slice(1));
  assert.equal(check(), 1);
});

test('a restarted service continues the chain it left', () => {
  const { open } = trail();
  open().record(CHAIN, { action: 'read', type: 'evidence', outcome: 'allowed' });
  const second = open();
  second.record(CHAIN, { action: 'read', type: 'evidence', outcome: 'allowed' });
  assert.deepEqual(second.read(CHAIN).items.map(e => e.seq), [1, 2]);
  assert.equal(second.read(CHAIN).integrity.valid, true);
});

test('authorized, denied and rejected operations carry actor, action, engagement, time and disposition', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  const engagement = a.records.engagements.id;
  const evidence = `${a.base}/evidence/${a.records.evidence.id}`;
  w.advance(1);
  await w.ok('GET', evidence, a.viewer.token);
  await w.call('GET', `${a.base}/export`, a.viewer.token);
  await w.call('DELETE', `${a.base}/engagements/${engagement}`, a.owner.token);
  const { token } = await w.ok('POST', `${a.base}/grants`, a.viewer.token, { evidence_id: a.records.evidence.id });
  await w.ok('POST', `${a.base}/downloads`, a.viewer.token, { token });
  const events = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items.slice(-5);
  assert.deepEqual(events.map(e => [e.actor_id, e.action, e.resource_type, e.engagement_id, e.outcome]), [
    [a.viewer.id, 'read', 'evidence', engagement, 'allowed'],
    [a.viewer.id, 'export', 'export', null, 'denied'],
    [a.owner.id, 'delete', 'engagement', engagement, 'rejected'],
    [a.viewer.id, 'create', 'grant', engagement, 'allowed'],
    [a.viewer.id, 'redeem', 'grant', engagement, 'allowed'],
  ]);
  assert.ok(events.every(e => e.created_at === w.now() && valid(schema.$defs.audit, e)));
  const all = JSON.stringify((await w.ok('GET', `${a.base}/audit`, a.owner.token)).items);
  for (const secret of [token, a.downloadToken, a.owner.email, 'alpha review', 'synthetic fix', sha256(contentOf('alpha'))]) assert.ok(!all.includes(secret));
});

test('staff, customer and failed authentication are recorded, floods as a count', async () => {
  const w = world();
  const { a, b, admin } = await w.twoTenants();
  const system = async () => (await w.ok('GET', '/v1/audit', admin.token)).items;
  const mine = async () => (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  const signedIn = (events, id) => events.some(e => e.action === 'authenticate' && e.resource_type === 'session'
    && e.outcome === 'allowed' && e.actor_id === id);
  assert.ok(signedIn(await system(), admin.id));
  assert.ok(signedIn(await mine(), a.owner.id));
  const signIn = (path, body) => w.call('POST', path, undefined, { password: 'not-the-password-here', totp: '000000', ...body });
  for (let i = 0; i < 8; i += 1) await signIn('/v1/sessions', { organization_id: a.id, email: a.owner.email });
  await signIn('/v1/staff/sessions', { email: admin.email });
  await signIn('/v1/sessions', { organization_id: 'org_0000000000000000', email: 'x@tenant.test' });
  await w.call('GET', a.base, 'unknown-token');
  await w.call('GET', a.base, 'unknown-token');
  for (let i = 0; i < 3; i += 1) await w.call('POST', '/v1/enrollments', undefined, { token: `guess-${i}`, password: PASSWORD });
  w.advance(60_000);
  const events = await mine();
  const failed = events.filter(e => e.action === 'authenticate' && e.outcome === 'denied');
  assert.deepEqual(failed.filter(e => e.resource_type === 'session').map(e => e.actor_id), Array(5).fill(a.owner.id));
  assert.equal(failed.filter(e => e.resource_type === 'throttled').reduce((n, e) => n + e.count, 0), 3);
  const outside = await system();
  assert.ok(outside.some(e => e.realm === 'staff' && e.outcome === 'denied' && e.actor_id === admin.id));
  assert.ok(outside.some(e => e.organization_id === null && e.realm === 'customer' && e.outcome === 'denied' && e.actor_id === null));
  assert.equal(outside.filter(e => e.resource_type === 'token').reduce((n, e) => n + e.count, 0), 2);
  assert.deepEqual(outside.filter(e => e.resource_type === 'enrollment' && e.outcome === 'denied').map(e => e.count), [3]);
  assert.ok(!JSON.stringify([events, outside]).includes('@'));
  assert.equal((await w.call('GET', '/v1/audit', b.owner.token))[0], 403);
});

test('the trail of a deleted organization stays readable to staff and verifies', async () => {
  const w = world();
  const { a, admin } = await w.twoTenants();
  await w.ok('PATCH', `${a.base}/engagements/${a.records.engagements.id}`, a.owner.token, { status: 'closed' });
  await w.ok('DELETE', a.base, a.owner.token, { confirm: a.id });
  const [deletion] = (await w.ok('GET', '/v1/deletions', admin.token)).items;
  const kept = await w.ok('GET', `/v1/deletions/${deletion.id}/audit`, admin.token);
  assert.equal(kept.integrity.valid, true);
  assert.deepEqual(kept.items.at(-1).mac, deletion.audit_head.mac);
  assert.ok(kept.items.some(e => e.action === 'delete' && e.resource_type === 'organization'));
});

test('when an event cannot be written the service stops instead of carrying on unrecorded', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  rmSync(join(w.service.dataDir, 'audit'), { recursive: true, force: true });
  await assert.rejects(w.call('GET', a.base, a.owner.token));
  assert.equal((await w.call('GET', a.base, a.owner.token))[0], 503);
});
