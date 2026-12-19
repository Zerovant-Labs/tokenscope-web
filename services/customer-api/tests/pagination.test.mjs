import { readFileSync } from 'node:fs';
// List calls are answered a page at a time, in the order the records were made, and refuse nonsense.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from './helpers.mjs';

async function seeded(count) {
  const w = world();
  const all = await w.twoTenants();
  const made = [];
  for (let i = 0; i < count; i += 1) {
    made.push((await w.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: `page ${i}`, authorization_reference: `synthetic-${i}`,
      target_program_id: '11111111111111111111111111111111', not_before: w.now() - 1000, not_after: w.now() + 86_400_000 })).id);
  }
  return { w, all, made };
}

test('a list is cut into pages that join back into the whole list, in order, with no repeat', async () => {
  const { w, all } = await seeded(6);
  const whole = (await w.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items.map(e => e.id);
  assert.equal(whole.length, 7); // the tenant's own engagement and six more
  const gathered = [];
  let after;
  let pages = 0;
  for (;;) {
    const page = await w.ok('GET', `${all.a.base}/engagements?limit=3${after ? `&after=${after}` : ''}`, all.a.owner.token);
    gathered.push(...page.items.map(e => e.id));
    pages += 1;
    if (!page.next_after) break;
    assert.ok(page.items.length === 3, 'a page with more after it is full');
    after = page.next_after;
  }
  assert.deepEqual(gathered, whole);
  assert.equal(pages, 3);
});

test('a list that fits has no cursor, and nonsense is refused', async () => {
  const { w, all } = await seeded(2);
  const page = await w.ok('GET', `${all.a.base}/engagements?limit=500`, all.a.owner.token);
  assert.equal(page.next_after, undefined);
  for (const bad of ['limit=0', 'limit=501', 'limit=abc', 'limit=1.5', 'after=eng_doesnotexist', 'limit=-1']) {
    const [status] = await w.call('GET', `${all.a.base}/engagements?${bad}`, all.a.owner.token);
    assert.equal(status, 400, bad);
  }
});

test('a page is only ever what the caller may read, and another tenant\'s id is no cursor', async () => {
  const { w, all } = await seeded(3);
  const theirs = (await w.ok('GET', `${all.b.base}/engagements`, all.b.owner.token)).items[0].id;
  const [status] = await w.call('GET', `${all.a.base}/engagements?after=${theirs}`, all.a.owner.token);
  assert.equal(status, 400);
  // A viewer of the same tenant is paged over their own view of the list.
  const page = await w.ok('GET', `${all.a.base}/engagements?limit=2`, all.a.viewer.token);
  assert.ok(page.items.length <= 2);
});

test('a list can be narrowed, searched and ordered on the server, and monitor events carry their acknowledgment and a summary of the whole engagement', async () => {
  const w = world();
  const all = await w.twoTenants();
  const t = all.a;
  const engagement = t.records.engagements.id;
  const fixture = JSON.parse(readFileSync(new URL('../../../tests/fixtures/monitoring/events.json', import.meta.url), 'utf8')).events;
  const seed = fixture[1];
  // Sequences 1, 2, 3 and 5: 4 is missing. Event 5 is about another program.
  for (const sequence of [1, 2, 3, 5]) {
    const event = { ...fixture[sequence - 1] };
    if (sequence === 5) event.address = '11111111111111111111111111111113';
    await w.ok('POST', `${t.base}/monitorevents`, t.writer.token, { engagement_id: engagement, event });
  }
  const events = (await w.ok('GET', `${t.base}/monitorevents`, t.owner.token)).items;
  await w.ok('POST', `${t.base}/acknowledgments`, t.writer.token, { monitor_event_id: events.find(e => e.event.sequence === 2).id });
  const q = query => w.ok('GET', `${t.base}/monitorevents?${query}`, t.owner.token);
  const newest = await q(`engagement_id=${engagement}&order=desc&limit=2&summary=1&expand=acknowledgment`);
  assert.deepEqual(newest.items.map(i => i.event.sequence), [5, 3]);
  assert.ok(newest.total >= 4 && newest.next_after);
  // The summary covers the whole engagement, not the page or the filters.
  assert.deepEqual([newest.summary.highest, newest.summary.gaps], [5, [[4, 4]]]);
  assert.equal(newest.summary.events, newest.total);
  assert.equal(newest.summary.programs.length, 1);
  assert.equal(newest.summary.programs[0].address, '11111111111111111111111111111113');
  assert.equal(Object.values(newest.summary.unacknowledged_by_kind).reduce((x, y) => x + y, 0), newest.total - 1, 'only event 2 is acknowledged');
  assert.ok(newest.items.every(i => i.acknowledgment === null));
  const next = await q(`engagement_id=${engagement}&order=desc&limit=2&after=${newest.next_after}`);
  assert.deepEqual(next.items.map(i => i.event.sequence).slice(0, 1), [2]);
  assert.ok(next.items.some(i => i.event.sequence === 1));
  // Narrowing keeps its own total, and the summary is not narrowed.
  const searched = await q('q=1111113&summary=1&expand=acknowledgment');
  assert.deepEqual(searched.items.map(i => i.event.sequence), [5]);
  assert.equal(searched.total, 1);
  assert.equal(searched.summary.events, newest.total);
  const acked = await q('acknowledged=true&expand=acknowledgment');
  assert.ok(acked.total >= 1 && acked.items.every(i => i.acknowledgment.monitor_event_id === i.id));
  assert.equal((await q('acknowledged=false')).total, newest.total - acked.total);
  assert.equal((await q('kind=unverifiable')).total, 1);
  assert.equal((await q(`address=11111111111111111111111111111113&kind=${seed.kind}`)).total, 1);
  // Another tenant's engagement matches nothing here; bad parameters are refused; a viewer may read but a reviewer may not expand what they cannot list.
  assert.equal((await w.ok('GET', `${t.base}/monitorevents?engagement_id=${all.b.records.engagements.id}`, t.owner.token)).total, 0);
  for (const bad of ['engagement_id=x', 'order=sideways', 'acknowledged=maybe', 'q=' + 'x'.repeat(101), 'unknown=1', 'summary=2', 'expand=everything']) {
    assert.equal((await w.call('GET', `${t.base}/monitorevents?${bad}`, t.owner.token))[0], 400, bad);
  }
  assert.equal((await w.call('GET', `${t.base}/revisions?kind=x`, t.owner.token))[0], 400, 'kind is for monitor events and evidence only');
  assert.equal((await w.call('GET', `${t.base}/monitorevents?summary=1`, undefined))[0], 401);
});

test('the organization audit trail can be filtered to changes or refusals and read newest first', async () => {
  const w = world();
  const all = await w.twoTenants();
  const a = all.a;
  await w.call('PATCH', a.base, a.viewer.token, { name: 'x' });
  const every = await w.ok('GET', `${a.base}/audit`, a.owner.token);
  const changes = await w.ok('GET', `${a.base}/audit?view=changes&order=desc`, a.owner.token);
  const refused = await w.ok('GET', `${a.base}/audit?view=refused`, a.owner.token);
  assert.ok(changes.total < every.total && changes.items.every(e => !['read', 'list'].includes(e.action)));
  assert.ok(changes.items[0].seq > changes.items.at(-1).seq);
  assert.ok(refused.total >= 1 && refused.items.every(e => e.outcome !== 'allowed'));
  assert.equal(changes.integrity.valid, true);
  assert.equal((await w.call('GET', `${a.base}/audit?view=everything`, a.owner.token))[0], 400);
});
