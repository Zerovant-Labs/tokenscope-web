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
