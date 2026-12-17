// WEB17: Scan's monitor events (S11) imported as synthetic records, acknowledged,
// and kept inside their tenant. Nothing here may start a retest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { before, describe, test } from 'node:test';
import { changes, importSummary, rangeText, sequenceStatus } from '../../../apps/customer/monitoring.mjs';
import { schema, valid } from '../src/server.mjs';
import { world } from './helpers.mjs';

const path = new URL('../../../tests/fixtures/monitoring/events.json', import.meta.url);
const fixture = JSON.parse(readFileSync(path, 'utf8'));
// The digest Scan published with the sample (docs/scanner.md, S11 handoff).
const SCAN_DIGEST = 'd4eb4ba924c6acecc6e6821c599326958866a4f3e4fea987488bacd05af1d4b0';

describe('monitoring records', () => {
  let w, admin, reviewer, a, b, imported;
  const post = (user, tenant, collection, body) => w.call('POST', `${tenant.base}/${collection}`, user.token, body);
  const importAll = (user, tenant, events = fixture.events) => Promise.all(events.map(event =>
    post(user, tenant, 'monitorevents', { engagement_id: tenant.records.engagements.id, event })));

  before(async () => {
    w = world();
    ({ admin, reviewer, a, b } = await w.twoTenants());
    imported = await importAll(a.writer, a);
  });

  test('the fixture is the sample Scan approved, and every event imports and matches the schema', async () => {
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), SCAN_DIGEST);
    assert.deepEqual(imported.map(([status]) => status), fixture.events.map(() => 201));
    const items = (await w.ok('GET', `${a.base}/monitorevents`, a.viewer.token)).items;
    assert.equal(items.length, fixture.events.length);
    for (const item of items) assert.ok(valid(schema.$defs.monitorevent, item), JSON.stringify(item));
    // Imported as recorded: unknown stays unknown and no retest is implied.
    assert.deepEqual(items.map(i => i.event).sort((x, y) => x.sequence - y.sequence), fixture.events);
    assert.equal(items.at(-1).imported_by, a.writer.id);
  });

  test('a repeated, malformed or widened event is refused', async () => {
    const [first] = fixture.events;
    assert.equal((await importAll(a.owner, a, [first]))[0][0], 409);
    const bad = changes => importAll(a.owner, a, [{ ...structuredClone(first), sequence: 99, ...changes }]).then(([[status]]) => status);
    assert.equal(await bad({ retest: 'automatic' }), 400);
    assert.equal(await bad({ extra: true }), 400);
    assert.equal(await bad({ changed: ['lamports'] }), 400);
    assert.equal(await bad({ report_freshness: 'fresh' }), 400);
    assert.equal(await bad({ address: '<img src=x>' }), 400);
    assert.equal((await post(a.owner, a, 'monitorevents', { event: first }))[0], 400);
    assert.equal((await w.ok('GET', `${a.base}/monitorevents`, a.owner.token)).items.length, fixture.events.length);
  });

  test('importing and acknowledging need the writer roles, and acknowledging starts no retest', async () => {
    const [id] = (await w.ok('GET', `${a.base}/monitorevents`, a.viewer.token)).items.map(i => i.id);
    const retests = (await w.ok('GET', `${a.base}/retests`, a.owner.token)).items.length;
    for (const user of [a.viewer, reviewer, admin]) {
      assert.ok([403, 404].includes((await post(user, a, 'acknowledgments', { monitor_event_id: id }))[0]));
      assert.ok([403, 404].includes((await importAll(user, a, [{ ...fixture.events[0], sequence: 98 }]))[0][0]));
    }
    const [status, ack] = await post(a.writer, a, 'acknowledgments', { monitor_event_id: id, note: 'seen' });
    assert.equal(status, 201);
    assert.ok(valid(schema.$defs.acknowledgment, ack));
    assert.equal(ack.acknowledged_by, a.writer.id);
    assert.equal((await post(a.owner, a, 'acknowledgments', { monitor_event_id: id }))[0], 409);
    assert.equal((await post(a.owner, a, 'acknowledgments', { monitor_event_id: 'mev_0000000000000000' }))[0], 404);
    assert.equal((await w.ok('GET', `${a.base}/retests`, a.owner.token)).items.length, retests);
    // The remediation is exactly as it was.
    assert.equal((await w.ok('GET', `${a.base}/remediations`, a.owner.token)).items[0].status, 'fix_submitted');
  });

  test('another tenant sees and changes nothing', async () => {
    const ids = (await w.ok('GET', `${a.base}/monitorevents`, a.owner.token)).items.map(i => i.id);
    const mark = await w.ok('GET', `${a.base}/acknowledgments`, a.owner.token);
    for (const user of [b.owner, b.writer, b.viewer]) {
      for (const collection of ['monitorevents', 'acknowledgments', 'preferences']) {
        assert.equal((await w.call('GET', `${a.base}/${collection}`, user.token))[0], 404, collection);
      }
      assert.equal((await w.call('GET', `${a.base}/monitorevents/${ids[0]}`, user.token))[0], 404);
      assert.equal((await post(user, a, 'acknowledgments', { monitor_event_id: ids[0] }))[0], 404);
      assert.equal((await post(user, a, 'monitorevents', { engagement_id: a.records.engagements.id, event: { ...fixture.events[0], sequence: 97 } }))[0], 404);
    }
    // A foreign engagement or event cannot be named from one's own tenant.
    assert.equal((await post(b.owner, b, 'monitorevents', { engagement_id: a.records.engagements.id, event: fixture.events[0] }))[0], 404);
    assert.equal((await post(b.owner, b, 'acknowledgments', { monitor_event_id: ids[0] }))[0], 404);
    assert.equal((await post(b.owner, b, 'preferences', { engagement_id: a.records.engagements.id, kinds: [] }))[0], 404);
    assert.equal((await w.ok('GET', `${b.base}/monitorevents`, b.owner.token)).items.length, 0);
    assert.deepEqual(await w.ok('GET', `${a.base}/acknowledgments`, a.owner.token), mark);
  });

  test('notice settings are personal, even to an owner', async () => {
    const engagement_id = a.records.engagements.id;
    const [status, mine] = await post(a.viewer, a, 'preferences', { engagement_id, kinds: ['metadata_changed'] });
    assert.equal(status, 201);
    assert.ok(valid(schema.$defs.preference, mine));
    assert.equal((await post(a.viewer, a, 'preferences', { engagement_id, kinds: [] }))[0], 409);
    assert.equal((await post(a.viewer, a, 'preferences', { engagement_id, kinds: ['sms'] }))[0], 400);
    await w.ok('POST', `${a.base}/preferences`, a.owner.token, { engagement_id, kinds: ['unverifiable'] });
    for (const user of [a.owner, a.writer]) {
      const items = (await w.ok('GET', `${a.base}/preferences`, user.token)).items;
      assert.ok(items.every(p => p.account_id === user.id));
    }
    const theirs = `${a.base}/preferences/${mine.id}`;
    assert.equal((await w.call('GET', theirs, a.owner.token))[0], 404);
    assert.equal((await w.call('PATCH', theirs, a.owner.token, { kinds: [] }))[0], 404);
    assert.equal((await w.call('PATCH', theirs, a.viewer.token, { kinds: ['unverifiable', 'metadata_changed'] }))[0], 200);
    assert.equal((await w.call('PATCH', theirs, b.owner.token, { kinds: [] }))[0], 404);
  });

  test('events import only into an open engagement, are exported, and go with a deleted engagement', async () => {
    const second = (await w.ok('POST', `${a.base}/engagements`, a.owner.token, { title: 'later', authorization_reference: 'r',
      target_program_id: '11111111111111111111111111111111', not_before: w.now() - 1000, not_after: w.now() + 86_400_000 })).id;
    const into = () => post(a.owner, a, 'monitorevents', { engagement_id: second, event: fixture.events[0] });
    assert.equal((await into())[0], 409); // still a draft
    await w.ok('PATCH', `${a.base}/engagements/${second}`, a.owner.token, { status: 'active' });
    assert.equal((await into())[0], 201);
    assert.equal((await post(a.owner, a, 'preferences', { engagement_id: second, kinds: [] }))[0], 201);
    const exported = await w.ok('GET', `${a.base}/export`, a.owner.token);
    assert.equal(exported.records.monitorevent.length, fixture.events.length + 1);
    // Another account's notice settings are not in the owner's export.
    assert.ok(exported.records.preference.length >= 1);
    assert.ok(exported.records.preference.every(p => p.account_id === a.owner.id));
    assert.equal(exported.records.preference.some(p => p.account_id === a.viewer.id), false);
    assert.ok(exported.records.acknowledgment.length >= 1);
    await w.ok('PATCH', `${a.base}/engagements/${second}`, a.owner.token, { status: 'closed' });
    assert.equal((await post(a.owner, a, 'monitorevents', { engagement_id: second, event: fixture.events[1] }))[0], 409);
    await w.ok('DELETE', `${a.base}/engagements/${second}`, a.owner.token);
    const left = (await w.ok('GET', `${a.base}/monitorevents`, a.owner.token)).items;
    assert.equal(left.length, fixture.events.length);
    assert.ok(left.every(i => i.engagement_id === a.records.engagements.id));
    assert.equal((await w.ok('GET', `${a.base}/preferences`, a.owner.token)).items.some(p => p.engagement_id === second), false);
  });

  test('sequence numbers are tracked per engagement: out of order, gaps and their filling are reported', async () => {
    const at = n => ({ ...structuredClone(fixture.events[1]), sequence: n });
    const send = events => importAll(b.owner, b, events).then(r => r.map(([status]) => status));
    const state = async () => sequenceStatus((await w.ok('GET', `${b.base}/monitorevents`, b.owner.token)).items);
    assert.deepEqual(await send([at(5), at(3), at(1)]), [201, 201, 201]);
    assert.deepEqual(await state(), { highest: 5, gaps: [[2, 2], [4, 4]] });
    const before = await state();
    assert.deepEqual(await send([at(2)]), [201]);
    const after = await state();
    assert.deepEqual(after, { highest: 5, gaps: [[4, 4]] });
    assert.equal(importSummary({ before, after, imported: [2], skipped: 0, conflicts: [] }),
      'Imported 1 event; 0 already present. Filled gaps: 2. Gaps remain: 4.');
    assert.equal(rangeText(sequenceStatus([{ event: { sequence: 3 } }, { event: { sequence: 9 } }]).gaps), '1–2, 4–8');
    // A huge number is one range, not a long list.
    assert.deepEqual(sequenceStatus([{ event: { sequence: 9_000_000_000_000 } }]).gaps, [[1, 8_999_999_999_999]]);
  });

  test('a different event under an imported sequence is refused as a conflict, never dropped or replaced', async () => {
    const stored = (await w.ok('GET', `${b.base}/monitorevents`, b.owner.token)).items;
    const original = stored.find(i => i.event.sequence === 3);
    const send = event => w.call('POST', `${b.base}/monitorevents`, b.owner.token, { engagement_id: b.records.engagements.id, event });
    assert.deepEqual(await send(original.event), [409, { error: 'event already imported' }]);
    // Same sequence, another subscription (a second state file) or other content.
    assert.deepEqual(await send({ ...original.event, subscription: 'sub-2' }), [409, { error: 'conflicting event for this sequence' }]);
    assert.deepEqual(await send({ ...original.event, kind: 'unverifiable', current: null, observed_slot: null }),
      [409, { error: 'conflicting event for this sequence' }]);
    const after = (await w.ok('GET', `${b.base}/monitorevents`, b.owner.token)).items;
    assert.equal(after.length, stored.length);
    assert.deepEqual(after.find(i => i.id === original.id), original);
    assert.match(importSummary({ before: { gaps: [] }, after: { gaps: [] }, imported: [], skipped: 1, conflicts: [3] }),
      /Conflicting events not imported: sequence 3\./);
  });

  test('an unverifiable event says nothing was compared, not that nothing changed', () => {
    const unverifiable = fixture.events.find(e => e.kind === 'unverifiable');
    assert.equal(changes(unverifiable), 'Not compared');
    assert.equal(changes({ ...unverifiable, indeterminate: ['loader'] }), 'Not compared: loader');
    assert.match(changes(fixture.events[1]), /deploy_slot: 10 → 20/);
  });
});
