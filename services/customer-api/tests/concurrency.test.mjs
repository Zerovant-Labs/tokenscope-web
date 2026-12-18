// O09's independent evidence did not cover concurrent requests. Many requests from
// two organizations at once must still each see only their own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from './helpers.mjs';

test('interleaved requests from two organizations never see each other’s records', async () => {
  const w = world();
  const { a, b, otherReviewer } = await w.twoTenants();
  const own = [['GET', 'engagements'], ['GET', 'evidence'], ['GET', 'reviews'], ['GET', 'export'], ['GET', 'audit'], ['GET', 'memberships']];
  const jobs = [];
  for (let round = 0; round < 8; round += 1) {
    for (const [mine, theirs] of [[a, b], [b, a]]) {
      for (const [method, collection] of own) {
        jobs.push(w.call(method, `${mine.base}/${collection}`, mine.owner.token).then(([status, payload]) => ({ kind: 'own', mine, status, payload })));
        // Every role of the other organization, and its staff, probes this one's paths.
        for (const user of [theirs.owner, theirs.writer, theirs.viewer, ...(theirs === b ? [otherReviewer] : [])]) {
          jobs.push(w.call(method, `${mine.base}/${collection}`, user.token).then(([status]) => ({ kind: 'foreign', status })));
        }
      }
    }
  }
  const results = await Promise.all(jobs);
  assert.ok(results.length > 400);
  for (const result of results.filter(r => r.kind === 'foreign')) assert.equal(result.status, 404);
  for (const { mine, status, payload } of results.filter(r => r.kind === 'own')) {
    assert.equal(status, 200);
    const other = mine === a ? b : a;
    const text = JSON.stringify(payload);
    assert.ok(!text.includes(other.id), 'no foreign organization id');
    assert.ok(!text.includes(other.records.evidence.id) && !text.includes(other.records.engagements.id));
  }
});
