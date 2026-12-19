// The receiver for Scan's monitor event delivery, against the cases Scan's conformance receiver uses (duplicate, gap, conflict, bad
// signature, restart) with Scan's synthetic envelope and secret (monitor/), plus tenant scope, retest requests and freshness.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contentSha256, deliveryId, secretFrom, signBody } from '../src/monitor-receiver.mjs';
import { memoryRecordStore } from '../src/record-store.mjs';
import { createHttpServer } from '../src/server.mjs';
import { world } from './helpers.mjs';

const dir = new URL('../monitor/', import.meta.url);
const envelope0 = JSON.parse(readFileSync(new URL('event-envelope.json', dir), 'utf8'));
const secret = secretFrom(readFileSync(new URL('synthetic-secret.txt', dir)));
const PROGRAM = envelope0.event.address;

// An envelope for the same subscription at another sequence, built the way Scan builds one.
function envelopeAt(sequence, change = {}) {
  const event = { ...structuredClone(envelope0.event), sequence, ...change };
  return { ...envelope0, delivery_id: deliveryId(event), content_sha256: contentSha256(event), event };
}
const bytesOf = envelope => Buffer.from(JSON.stringify(envelope));
const post = (w, envelope, { key = secret, signature, delivery = envelope.delivery_id } = {}) => {
  const raw = Buffer.isBuffer(envelope) ? envelope : bytesOf(envelope);
  return w.service.handle({ method: 'POST', path: '/v1/monitor/deliveries', raw, signature: signature ?? signBody(key, raw), delivery, source: 'test' });
};

async function setup(options = {}) {
  const w = world({ monitorSecret: secret, ...options });
  if (options.recordStore) await w.service.loadRecords();
  const admin = await w.staff('admin@staff.test', 'staff_admin');
  const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name: 'Monitor Org' });
  const base = `/v1/organizations/${id}`;
  const owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
  const viewer = await w.member(owner, id, 'viewer@tenant.test', 'viewer');
  for (const u of [admin, owner, viewer]) await w.signIn(u);
  const engagement = await w.ok('POST', `${base}/engagements`, owner.token, { title: 'monitored', authorization_reference: 'synthetic-mon', target_program_id: PROGRAM,
    not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
  await w.ok('PATCH', `${base}/engagements/${engagement.id}`, owner.token, { status: 'active' });
  const sub = await w.ok('POST', `${base}/monitorsubscriptions`, owner.token, { engagement_id: engagement.id, subscription: envelope0.event.subscription });
  return { w, admin, owner, viewer, base, id, engagement, sub };
}

test('Scan\'s sample envelope is accepted by a fresh receiver at its own sequence; the same again is a duplicate; the digest is Scan\'s', async () => {
  assert.equal(contentSha256(envelope0.event), envelope0.content_sha256, 'the digest is rebuilt exactly as Scan writes it');
  const { w, owner, base } = await setup();
  assert.deepEqual(await post(w, envelope0), [200, { status: 'accepted', last_sequence: 2 }]);
  assert.deepEqual(await post(w, envelope0), [200, { status: 'duplicate', last_sequence: 2 }]);
  const events = (await w.ok('GET', `${base}/monitorevents`, owner.token)).items;
  assert.equal(events.length, 1, 'a duplicate adds nothing');
  assert.deepEqual([events[0].event.sequence, events[0].delivery_id, events[0].imported_by], [2, 'sub-1:2', 'delivery:sub-1']);
  assert.match(events[0].authentication.observation_source, /^unauthenticated/, 'the chain observation stays unauthenticated');
});

test('in order is accepted, a gap is told what the receiver holds, a conflicting event is refused, and an old sequence under a new id is a conflict', async () => {
  const { w } = await setup();
  assert.equal((await post(w, envelope0))[1].status, 'accepted');
  assert.deepEqual(await post(w, envelopeAt(3)), [200, { status: 'accepted', last_sequence: 3 }]);
  assert.deepEqual(await post(w, envelopeAt(5)), [202, { status: 'gap', last_sequence: 3, reason: 'events are missing before this one' }]);
  assert.deepEqual(await post(w, envelopeAt(4)), [200, { status: 'accepted', last_sequence: 4 }], 'the missing one fills it');
  assert.deepEqual(await post(w, envelopeAt(5)), [200, { status: 'accepted', last_sequence: 5 }]);
  const conflicting = envelopeAt(4, { observed_slot: 9999 });
  assert.deepEqual(await post(w, conflicting), [409, { status: 'conflict', last_sequence: 5, reason: 'same delivery id with different content' }]);
  assert.equal((await post(w, envelopeAt(1)))[1].status, 'conflict', 'a sequence already passed');
});

test('a bad or missing signature, a wrong secret, a malformed or mismatched body and a foreign subscription are refused and change nothing', async () => {
  const { w, owner, base } = await setup();
  const raw = bytesOf(envelope0);
  assert.equal((await post(w, raw, { signature: undefined, delivery: undefined }))[0], 200, 'sanity: signed correctly');
  const { w: w2, owner: owner2, base: base2 } = await setup();
  for (const [what, args] of [['no signature', { signature: '' }], ['wrong secret', { key: Buffer.alloc(40, 1) }], ['malformed header', { signature: 'sha256=zz' }], ['another body\'s signature', { signature: signBody(secret, Buffer.from('x')) }]]) {
    const [status, body] = await post(w2, envelope0, args);
    assert.deepEqual([what, status, body.status], [what, 401, 'rejected']);
  }
  const unsigned = Buffer.from('{"schema":"tokenscope-scan.monitor-event.v1"}');
  assert.equal((await post(w2, unsigned))[0], 400, 'signed but not an envelope');
  assert.equal((await post(w2, Buffer.from('not json')))[0], 400);
  assert.equal((await post(w2, { ...envelope0, schema: 'tokenscope-scan.monitor-event.v2' }))[0], 400, 'unsupported schema');
  assert.equal((await post(w2, { ...envelope0, content_sha256: '0'.repeat(64) }))[1].reason, 'envelope does not match its event');
  assert.equal((await post(w2, { ...envelope0, delivery_id: 'sub-1:9' }))[1].reason, 'envelope does not match its event');
  assert.equal((await post(w2, envelope0, { delivery: 'sub-1:3' }))[1].reason, 'envelope does not match its event', 'the delivery header must agree');
  assert.equal((await post(w2, { ...envelope0, extra: 1 }))[0], 400);
  assert.equal((await post(w2, { ...envelope0, retest_requires_human_approval: false }))[0], 400);
  const stranger = envelopeAt(2, { subscription: 'sub-other' });
  assert.deepEqual((await post(w2, stranger))[0], 404, 'a subscription nobody registered');
  assert.equal((await w2.ok('GET', `${base2}/monitorevents`, owner2.token)).items.length, 0, 'nothing was stored');
  void owner; void base;
});

test('without a configured secret nothing is received, and a source that keeps failing is slowed', async () => {
  const w = world();
  const raw = bytesOf(envelope0);
  assert.equal((await w.service.handle({ method: 'POST', path: '/v1/monitor/deliveries', raw, signature: signBody(secret, raw) }))[0], 503);
  const { w: w2 } = await setup();
  let last;
  for (let i = 0; i < 25; i += 1) last = await post(w2, envelope0, { key: Buffer.alloc(40, 2) });
  assert.equal(last[0], 429);
  assert.equal((await post(w2, envelope0))[0], 429, 'even a good delivery from that source waits');
  assert.equal((await w2.service.handle({ method: 'POST', path: '/v1/monitor/deliveries', raw: bytesOf(envelope0), signature: signBody(secret, bytesOf(envelope0)), source: 'another source' }))[0], 200);
});

test('a subscription belongs to one engagement of one organization, and a tenant sees only its own events', async () => {
  const { w, owner, viewer, base, engagement } = await setup();
  assert.equal((await w.call('POST', `${base}/monitorsubscriptions`, owner.token, { engagement_id: engagement.id, subscription: 'sub-2' }))[0], 409, 'one per engagement');
  assert.equal((await w.call('POST', `${base}/monitorsubscriptions`, viewer.token, { engagement_id: engagement.id, subscription: 'sub-3' }))[0], 403);
  const admin2 = await w.staff('admin2@staff.test', 'staff_admin');
  const other = await w.ok('POST', '/v1/organizations', admin2.token, { name: 'Other Org' });
  const owner2 = await w.member(admin2, other.id, 'owner@other.test', 'owner');
  await w.signIn(owner2);
  const e2 = await w.ok('POST', `/v1/organizations/${other.id}/engagements`, owner2.token, { title: 'other', authorization_reference: 'x', target_program_id: PROGRAM, not_before: w.now() - 1000, not_after: w.now() + 86_400_000 });
  await w.ok('PATCH', `/v1/organizations/${other.id}/engagements/${e2.id}`, owner2.token, { status: 'active' });
  assert.equal((await w.call('POST', `/v1/organizations/${other.id}/monitorsubscriptions`, owner2.token, { engagement_id: e2.id, subscription: envelope0.event.subscription }))[0], 409, 'another tenant cannot claim it');
  await post(w, envelope0);
  assert.equal((await w.ok('GET', `/v1/organizations/${other.id}/monitorevents`, owner2.token)).items.length, 0);
  assert.equal((await w.call('GET', `${base}/monitorevents`, owner2.token))[0], 404);
});

test('an event that leaves the report stale or unknown asks a person about a retest; approval is recorded as not run; freshness is unknown until observed', async () => {
  const { w, owner, viewer, base, sub } = await setup();
  const before = (await w.ok('GET', `${base}/monitorsubscriptions/${sub.id}`, viewer.token));
  assert.deepEqual([before.freshness.schema, before.freshness.report_freshness, before.freshness.never_observed, before.last_sequence], ['tokenscope-scan.monitor-freshness.v1', 'unknown', true, 0]);
  assert.equal(envelope0.event.report_freshness, 'stale');
  await post(w, envelope0);
  const after = await w.ok('GET', `${base}/monitorsubscriptions/${sub.id}`, viewer.token);
  assert.deepEqual([after.freshness.report_freshness, after.freshness.never_observed, after.freshness.last_observed_slot, after.last_sequence], ['stale', false, envelope0.event.observed_slot, 2]);
  const requests = (await w.ok('GET', `${base}/retestrequests`, viewer.token)).items;
  assert.deepEqual(requests.map(r => [r.request_id, r.state, r.decided_by]), [['sub-1:2', 'pending', null]]);
  await post(w, envelope0);
  assert.equal((await w.ok('GET', `${base}/retestrequests`, viewer.token)).items.length, 1, 'idempotent per event');
  // A person decides; a viewer cannot; it is decided once; nothing runs a retest.
  assert.equal((await w.call('PATCH', `${base}/retestrequests/${requests[0].id}`, viewer.token, { state: 'approved_not_run' }))[0], 403);
  const decided = await w.ok('PATCH', `${base}/retestrequests/${requests[0].id}`, owner.token, { state: 'approved_not_run' });
  assert.deepEqual([decided.state, decided.decided_by], ['approved_not_run', 'owner@tenant.test']);
  assert.equal((await w.call('PATCH', `${base}/retestrequests/${requests[0].id}`, owner.token, { state: 'declined' }))[0], 409);
  assert.equal((await w.call('PATCH', `${base}/retestrequests/${requests[0].id}`, owner.token, { state: 'passed' }))[0], 400);
  assert.equal((await w.ok('GET', `${base}/retests`, owner.token)).items.length, 0, 'no retest record was made');
  // A current event raises none.
  await post(w, envelopeAt(3, { report_freshness: 'current' }));
  assert.equal((await w.ok('GET', `${base}/retestrequests`, viewer.token)).items.length, 1);
});

test('a closed engagement refuses further events; the receiver\'s state survives a restart through the record store', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'monitor-store-'));
  try {
    const [store, audit] = [memoryRecordStore(), { key: Buffer.alloc(32, 1) }];
    const first = await setup({ dataDir, audit, recordStore: store });
    assert.equal((await post(first.w, envelope0))[1].status, 'accepted');
    assert.equal((await post(first.w, envelopeAt(3)))[1].status, 'accepted');
    await first.w.service.settle();
    // A new service on the same store: it holds sequence 3, repeats are duplicates, a gap is a gap, the next is accepted.
    const second = world({ dataDir, audit, recordStore: store, startAt: first.w.now(), monitorSecret: secret });
    await second.service.loadRecords();
    assert.deepEqual(await post(second, envelopeAt(3)), [200, { status: 'duplicate', last_sequence: 3 }]);
    assert.deepEqual((await post(second, envelopeAt(5)))[1], { status: 'gap', last_sequence: 3, reason: 'events are missing before this one' });
    assert.deepEqual(await post(second, envelopeAt(4)), [200, { status: 'accepted', last_sequence: 4 }]);
    assert.deepEqual(await post(second, envelope0), [200, { status: 'duplicate', last_sequence: 4 }], 'the first one is still known');
    const base = first.base;
    await first.w.ok('PATCH', `${base}/engagements/${first.engagement.id}`, first.owner.token, { status: 'closed' });
    assert.equal((await post(first.w, envelopeAt(4)))[0], 409, 'a closed engagement takes nothing new');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('over HTTP the signature is checked against the exact bytes, and the reply is Scan\'s acknowledgment', async () => {
  const w = world({ monitorSecret: secret });
  const admin = await w.staff('admin@staff.test', 'staff_admin');
  const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name: 'Http Org' });
  const owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
  await w.signIn(owner);
  const e = await w.ok('POST', `/v1/organizations/${id}/engagements`, owner.token, { title: 'h', authorization_reference: 'x', target_program_id: PROGRAM, not_before: w.now() - 1000, not_after: w.now() + 86_400_000 });
  await w.ok('PATCH', `/v1/organizations/${id}/engagements/${e.id}`, owner.token, { status: 'active' });
  await w.ok('POST', `/v1/organizations/${id}/monitorsubscriptions`, owner.token, { engagement_id: e.id, subscription: 'sub-1' });
  const server = createHttpServer(w.service);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/monitor/deliveries`;
  const send = async (body, headers) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }); return [r.status, await r.json()]; };
  try {
    const text = JSON.stringify(envelope0, null, 2);
    const signed = { 'X-TokenScope-Signature': signBody(secret, Buffer.from(text)), 'X-TokenScope-Delivery': 'sub-1:2' };
    assert.deepEqual(await send(text, signed), [200, { status: 'accepted', last_sequence: 2 }]);
    assert.deepEqual(await send(text, signed), [200, { status: 'duplicate', last_sequence: 2 }]);
    assert.equal((await send(`${text} `, signed))[0], 401, 'one byte more is another body');
    assert.equal((await send(text, { ...signed, 'X-TokenScope-Signature': 'sha256=' + '0'.repeat(64) }))[0], 401);
    assert.equal((await send(text, {}))[0], 401);
  } finally { server.close(); server.closeAllConnections?.(); }
});
