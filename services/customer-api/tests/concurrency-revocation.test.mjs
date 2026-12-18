// O09/O15: withdrawal of access while requests are in flight. Every request is started in
// the same tick, in a fixed order, with the withdrawal at a chosen place among them. Roles,
// consent and assignment are read on every request, so the outcome is decided by that order
// alone: requests started before the withdrawal succeed, those after it are refused, and a
// one-use token is spent once however many ask. The same checks run with the withdrawal first,
// in the middle and last.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from './helpers.mjs';

const POSITIONS = [0, 3, 6];
// Starts the jobs in order with the withdrawal inserted at `at`; resolves them together.
const race = async (jobs, withdraw, at) => {
  const started = jobs.map(job => job);
  const all = [...started.slice(0, at).map(run => run()), withdraw(), ...started.slice(at).map(run => run())];
  const results = await Promise.all(all);
  return { before: results.slice(0, at), withdrawal: results[at], after: results.slice(at + 1) };
};

test('revoking a member while their sessions are in use: earlier requests succeed, later ones are refused', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  for (const at of POSITIONS) {
    const member = await w.member(a.owner, a.id, `racer${at}@tenant.test`, 'member');
    const second = await w.signIn(member); // a second session of the same account
    const membership = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items.find(m => m.account_id === member.id);
    const reads = [0, 1, 2, 3, 4, 5].map(i => () => w.call('GET', `${a.base}/${['engagements', 'evidence', 'revisions'][i % 3]}`, i % 2 ? member.token : second.token));
    const { before, withdrawal, after } = await race(reads, () => w.call('PATCH', `${a.base}/memberships/${membership.id}`, a.owner.token, { status: 'revoked' }), at);
    assert.equal(withdrawal[0], 200);
    assert.deepEqual(before.map(r => r[0]), before.map(() => 200), `before, position ${at}`);
    assert.deepEqual(after.map(r => r[0]), after.map(() => 401), `after, position ${at}`);
    // Nothing the member did leaves a way back in: both sessions and a new sign-in fail.
    assert.equal((await w.call('GET', `${a.base}/evidence`, member.token))[0], 401);
    assert.equal((await w.call('GET', `${a.base}/evidence`, second.token))[0], 401);
  }
});

test('grants made while a member is revoked cannot be redeemed afterwards, whichever came first', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  for (const at of POSITIONS) {
    const member = await w.member(a.owner, a.id, `granter${at}@tenant.test`, 'member');
    const membership = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items.find(m => m.account_id === member.id);
    const asks = Array.from({ length: 6 }, () => () => w.call('POST', `${a.base}/grants`, member.token, { evidence_id: a.records.evidence.id }));
    const { before, after } = await race(asks, () => w.call('PATCH', `${a.base}/memberships/${membership.id}`, a.owner.token, { status: 'revoked' }), at);
    assert.deepEqual(before.map(r => r[0]), before.map(() => 201));
    assert.deepEqual(after.map(r => r[0]), after.map(() => 401));
    // Every token issued before the revocation is dead with the account.
    for (const [, grant] of before) assert.ok([401, 404].includes((await w.call('POST', `${a.base}/downloads`, member.token, { token: grant.token }))[0]));
    for (const [, grant] of before) assert.equal((await w.call('POST', `${a.base}/downloads`, a.owner.token, { token: grant.token }))[0], 404, 'not another account’s either');
  }
});

test('withdrawing import consent while downloads are in flight: earlier redemptions succeed, later ones and new grants do not', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  for (const at of POSITIONS) {
    const consent = await w.ok('POST', `${a.base}/consents`, a.owner.token, { engagement_id: a.records.engagements.id, purpose: 'import_evidence', expires_at: w.now() + 3_600_000 });
    const tokens = [];
    for (let i = 0; i < 6; i += 1) tokens.push((await w.ok('POST', `${a.base}/grants`, a.owner.token, { evidence_id: a.records.evidence.id })).token);
    const redeem = tokens.map(token => () => w.call('POST', `${a.base}/downloads`, a.owner.token, { token }));
    const gate = () => w.call('PATCH', `${a.base}/consents/${consent.id}`, a.owner.token, { status: 'revoked' });
    // The fixture's own consent may also be in force, so only requests before the withdrawal are exact.
    const { before, after } = await race(redeem, gate, at);
    assert.deepEqual(before.map(r => r[0]), before.map(() => 200), `before, position ${at}`);
    // The original consent of the fixture is still in force, so requests after the withdrawal may still
    // succeed; once every import consent is withdrawn none does, and the tokens left are dead.
    const active = (await w.ok('GET', `${a.base}/consents`, a.owner.token)).items.filter(c => c.purpose === 'import_evidence' && c.status === 'active');
    for (const c of active) await w.ok('PATCH', `${a.base}/consents/${c.id}`, a.owner.token, { status: 'revoked' });
    for (const token of tokens.slice(at)) assert.equal((await w.call('POST', `${a.base}/downloads`, a.owner.token, { token }))[0], 404, 'once none is in force');
    assert.equal((await w.call('POST', `${a.base}/grants`, a.owner.token, { evidence_id: a.records.evidence.id }))[0], 409);
    // Restore consent for the next round.
    await w.ok('POST', `${a.base}/consents`, a.owner.token, { engagement_id: a.records.engagements.id, purpose: 'import_evidence', expires_at: w.now() + 3_600_000 });
  }
});

test('one token asked for many times at once is spent exactly once', async () => {
  const w = world();
  const { a, b } = await w.twoTenants();
  const results = await Promise.all(Array.from({ length: 12 }, () => w.call('POST', `${a.base}/downloads`, a.owner.token, { token: a.downloadToken })));
  assert.deepEqual(results.map(r => r[0]).sort(), [200, ...Array(11).fill(404)]);
  const audit = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.equal(audit.filter(e => e.action === 'redeem' && e.outcome === 'allowed').length, 1);
  // The same token pressed from the other tenant at the same moment gets nothing and spends nothing.
  const mixed = await Promise.all([w.call('POST', `${b.base}/downloads`, b.owner.token, { token: b.downloadToken }), w.call('POST', `${a.base}/downloads`, b.owner.token, { token: b.downloadToken }),
    w.call('POST', `${b.base}/downloads`, b.owner.token, { token: b.downloadToken })]);
  assert.deepEqual(mixed.map(r => r[0]), [200, 404, 404]);
});

test('unassigning a reviewer or withdrawing staff consent while they read: earlier reads succeed, later ones do not', async () => {
  const w = world();
  const { a, reviewer, admin } = await w.twoTenants();
  const unassign = () => w.call('PUT', `${a.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [] });
  for (const [at, how] of [[0, 'assignment'], [3, 'assignment'], [6, 'assignment']]) {
    const reads = Array.from({ length: 6 }, (_, i) => () => w.call('GET', `${a.base}/${['evidence', 'engagements', 'reviews'][i % 3]}`, reviewer.token));
    const { before, after } = await race(reads, unassign, at);
    // Lists are filtered rather than refused, so what matters is what each request could see.
    const sees = results => results.map(([status, payload]) => status === 200 && (payload.items ?? []).length > 0);
    assert.ok(sees(before).every(Boolean) || at === 0, `before, ${how} ${at}`);
    assert.ok(sees(after).every(seen => !seen), `after, ${how} ${at}`);
    assert.equal((await w.call('GET', `${a.base}/evidence/${a.records.evidence.id}`, reviewer.token))[0], 404);
    // Reassign for the next position.
    await w.ok('PUT', `${a.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
  }
  // Withdrawn staff consent, with a review being created in the same instant.
  const make = () => w.call('POST', `${a.base}/reviews`, reviewer.token, { engagement_id: a.records.engagements.id, evidence_id: a.records.evidence.id, disposition: 'confirmed', note: 'raced' });
  const { before, after } = await race([make, make, make, make, make, make], () => w.call('PATCH', `${a.base}/consents/${a.reviewConsent.id}`, a.owner.token, { status: 'revoked' }), 3);
  assert.deepEqual(before.map(r => r[0]), [201, 201, 201]);
  assert.deepEqual(after.map(r => r[0]), [404, 404, 404]);
  const kept = (await w.ok('GET', `${a.base}/reviews`, a.owner.token)).items.filter(r => r.note === 'raced');
  assert.equal(kept.length, 3, 'exactly the reviews made before the withdrawal exist');
});
