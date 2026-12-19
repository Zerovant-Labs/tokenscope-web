// Finding state, open and closed counts, retest status and each evidence's latest review are worked out by the service, inside one organization,
// and match what the whole lists say. A page of any size, and any filter, never gives a different state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentOf, sha256, world } from './helpers.mjs';

// The workspace's old rule, applied to whole lists: what the screens used to compute in the browser.
const newest = (items, match) => items.filter(match).sort((a, b) => b.created_at - a.created_at)[0];
function oldStatus(fix, retests) {
  if (!fix) return 'no_remediation';
  const latest = retests.filter(r => r.remediation_id === fix.id).at(-1);
  if (fix.status === 'fix_submitted') return 'fix_submitted';
  if (fix.status === 'closed') return latest?.decision === 'passed' ? 'retest_passed' : 'closed_not_retested';
  if (fix.status === 'open') return latest?.decision === 'failed' ? 'retest_failed' : 'open';
  return 'unknown';
}

async function busy(w, all) {
  const t = all.a;
  const engagement_id = t.records.engagements.id;
  const post = (path, who, body) => w.ok('POST', `${t.base}/${path}`, who.token, body);
  for (let i = 0; i < 5; i += 1) {
    const bytes = contentOf(`extra ${i}`);
    const evidence = await post('evidence', t.writer, { engagement_id, revision_id: t.records.revisions.id, profile_record_id: t.records.profiles.id, kind: i % 2 ? 'report' : 'campaign',
      artifact_sha256: sha256(bytes), size_bytes: bytes.length });
    await w.ok('PUT', `${t.base}/evidence/${evidence.id}/content`, t.writer.token, bytes);
    if (i === 4) continue; // one evidence stays unreviewed
    const review = await post('reviews', all.reviewer, { engagement_id, evidence_id: evidence.id, disposition: i % 2 ? 'not_reproduced' : 'confirmed', note: `finding ${i}` });
    if (i === 0) continue; // reviewed, no fix
    const fix = await post('remediations', t.writer, { engagement_id, review_id: review.id, note: `fix ${i}` });
    if (i === 1) continue; // open
    await w.ok('PATCH', `${t.base}/remediations/${fix.id}`, t.writer.token, { evidence_id: evidence.id, status: 'fix_submitted' });
    if (i === 2) continue; // awaiting retest
    await post('retests', all.reviewer, { engagement_id, remediation_id: fix.id, decision: i === 3 ? 'passed' : 'failed', rationale: 'synthetic' });
  }
}

test('the service gives the same finding states, counts and latest reviews as the whole lists', async () => {
  const w = world();
  const all = await w.twoTenants();
  await busy(w, all);
  const t = all.a;
  const eng = t.records.engagements.id;
  const get = (path, who = t.owner) => w.ok('GET', `${t.base}/${path}`, who.token);
  const [reviews, fixes, retests, evidence] = (await Promise.all(['reviews', 'remediations', 'retests', 'evidence'].map(n => get(`${n}?limit=500`)))).map(r => r.items);
  const expected = new Map(reviews.map(r => [r.id, oldStatus(newest(fixes, f => f.review_id === r.id), retests)]));
  // Pages of 2, every page expanded: together the same states, in order, with the fix and its retests.
  const gathered = [];
  let after;
  do {
    const page = await get(`reviews?engagement_id=${eng}&expand=finding&limit=2${after ? `&after=${after}` : ''}`);
    gathered.push(...page.items);
    after = page.next_after;
  } while (after);
  assert.deepEqual(gathered.map(r => r.id), reviews.map(r => r.id));
  for (const r of gathered) {
    assert.equal(r.retest_status, expected.get(r.id), r.note);
    assert.equal(r.fix?.id ?? null, newest(fixes, f => f.review_id === r.id)?.id ?? null);
    assert.equal(r.evidence_sha256, evidence.find(e => e.id === r.evidence_id).artifact_sha256);
  }
  assert.deepEqual(new Set(gathered.map(r => r.retest_status)), new Set(expected.values()));
  assert.ok(new Set(expected.values()).size >= 4, 'the data covers several states');
  // The summary is the old whole-list count, whatever the page or the filter.
  const summary = (await get(`reviews?engagement_id=${eng}&summary=1&limit=1`)).summary;
  const count = key => [...expected.values()].filter(v => v === key).length;
  assert.equal(summary.reviews, reviews.length);
  for (const key of Object.keys(summary.by_retest_status)) assert.equal(summary.by_retest_status[key], count(key), key);
  assert.equal(summary.closed, count('retest_passed') + count('closed_not_retested'));
  assert.equal(summary.open, reviews.length - summary.closed);
  const failed = await get(`reviews?engagement_id=${eng}&retest_status=retest_failed&expand=finding`);
  assert.deepEqual(failed.items.map(r => r.id), reviews.filter(r => expected.get(r.id) === 'retest_failed').map(r => r.id));
  assert.equal(failed.summary, undefined);
  assert.ok(failed.items.every(r => r.retests.at(-1).decision === 'failed' && r.retest_count === r.retests.length));
  assert.equal((await get(`reviews?disposition=confirmed`)).items.every(r => r.disposition === 'confirmed'), true);
  // Evidence: each carries its latest review, the unreviewed are findable, and the summary counts them.
  const ev = await get(`evidence?engagement_id=${eng}&order=desc&expand=review&limit=3`);
  assert.equal(ev.items.length, 3);
  for (const e of ev.items) assert.equal(e.review?.id ?? null, newest(reviews, r => r.evidence_id === e.id)?.id ?? null);
  const unreviewed = await get(`evidence?engagement_id=${eng}&reviewed=false&summary=1`);
  assert.deepEqual(unreviewed.items.map(e => e.id), evidence.filter(e => !reviews.some(r => r.evidence_id === e.id)).map(e => e.id));
  assert.equal(unreviewed.summary.evidence, evidence.length);
  assert.equal(unreviewed.summary.unreviewed, unreviewed.total);
  assert.equal((await get(`evidence?kind=report`)).items.every(e => e.kind === 'report'), true);
  assert.ok((await get(`evidence?q=${evidence[1].artifact_sha256.slice(0, 10)}`)).total >= 1);
});

test('queries stay inside the organization, the caller\'s authorization and the engagement', async () => {
  const w = world();
  const all = await w.twoTenants();
  await busy(w, all);
  const a = all.a;
  const b = all.b;
  const own = (await w.ok('GET', `${a.base}/reviews?summary=1&expand=finding`, a.owner.token));
  const theirs = (await w.ok('GET', `${b.base}/reviews?summary=1&expand=finding`, b.owner.token));
  assert.equal(own.summary.reviews, own.total);
  assert.equal(theirs.summary.reviews, 1, 'the other organization has only its own one review, and its summary does not include these');
  const ids = new Set(own.items.flatMap(r => [r.id, r.evidence_id, r.fix?.id, ...Object.keys(r.evidence_labels)]).filter(Boolean));
  assert.ok(theirs.items.every(r => !ids.has(r.id) && !ids.has(r.evidence_id)));
  // Another organization's engagement id, or another organization's record id in a filter, finds nothing here.
  assert.equal((await w.ok('GET', `${a.base}/reviews?engagement_id=${b.records.engagements.id}&summary=1`, a.owner.token)).summary.reviews, 0);
  assert.equal((await w.ok('GET', `${a.base}/reviews?evidence_id=${b.records.evidence.id}`, a.owner.token)).total, 0);
  assert.equal((await w.ok('GET', `${a.base}/evidence?engagement_id=${b.records.engagements.id}&expand=review`, a.owner.token)).total, 0);
  // Another organization's own token cannot ask at all; nor can anyone without a session.
  assert.ok([403, 404].includes((await w.call('GET', `${a.base}/reviews?summary=1`, b.owner.token))[0]));
  assert.equal((await w.call('GET', `${a.base}/reviews?summary=1`, undefined))[0], 401);
  // A reviewer reads only what is assigned to them, and the other tenant's reviewer sees nothing of this one.
  const mine = await w.ok('GET', `${a.base}/reviews?summary=1&expand=finding`, all.reviewer.token);
  assert.equal(mine.summary.reviews, own.summary.reviews);
  assert.ok([403, 404].includes((await w.call('GET', `${a.base}/reviews?summary=1`, all.otherReviewer.token))[0]));
  for (const bad of ['expand=review', 'retest_status=won', 'latest=report', 'summary=2', 'reviewed=true', 'unknown=1', 'disposition=a%20b']) {
    assert.equal((await w.call('GET', `${a.base}/reviews?${bad}`, a.owner.token))[0], 400, bad);
  }
  assert.equal((await w.call('GET', `${a.base}/evidence?expand=finding`, a.owner.token))[0], 400);
  assert.equal((await w.call('GET', `${a.base}/retests?retest_status=open`, a.owner.token))[0], 400);
});

test('the latest review of each pilot finding, one per finding', async () => {
  const w = world();
  const all = await w.twoTenants();
  const t = all.a;
  const eng = t.records.engagements.id;
  const first = t.records.reviews;
  const again = await w.ok('POST', `${t.base}/reviews`, all.reviewer.token, { engagement_id: eng, evidence_id: first.evidence_id, disposition: 'needs_information', note: 'second look' });
  const every = await w.ok('GET', `${t.base}/reviews`, t.owner.token);
  const latest = await w.ok('GET', `${t.base}/reviews?latest=finding`, t.owner.token);
  assert.equal(every.total, 2);
  assert.equal(latest.total, 2, 'reviews without a finding key each stand alone');
  assert.ok(latest.items.some(r => r.id === again.id));
});

test('engagements?notices=unset counts exactly the active engagements the caller has chosen no notice settings for', async () => {
  const w = world();
  const all = await w.twoTenants();
  const t = all.a;
  const unset = async who => w.ok('GET', `${t.base}/engagements?notices=unset&limit=1`, who.token);
  const before = await unset(t.writer);
  assert.equal(before.total, 1);
  await w.ok('POST', `${t.base}/preferences`, t.writer.token, { engagement_id: t.records.engagements.id, kinds: [] });
  assert.equal((await unset(t.writer)).total, 0);
  const refused = await w.call('GET', `${t.base}/engagements?notices=set`, t.writer.token);
  assert.equal(refused[0], 400);
});
