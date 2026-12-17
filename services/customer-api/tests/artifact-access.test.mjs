import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GRANT_MS } from '../src/artifact-access.mjs';
import { world } from './helpers.mjs';

async function setup() {
  const w = world();
  const all = await w.twoTenants();
  const { a } = all;
  const issue = user => w.ok('POST', `${a.base}/grants`, user.token, { evidence_id: a.records.evidence.id });
  const redeem = (user, token, base = a.base) => w.call('POST', `${base}/downloads`, user.token, { token });
  return { w, ...all, issue, redeem };
}

test('a grant yields a reference once, and no bytes', async () => {
  const { a, issue, redeem } = await setup();
  const { token, ...held } = await issue(a.viewer);
  const [status, body] = await redeem(a.viewer, token);
  assert.deepEqual([status, body], [200, { evidence_id: a.records.evidence.id, kind: 'campaign', artifact_sha256: 'd'.repeat(64), size_bytes: 1024, content: 'not stored' }]);
  assert.equal((await redeem(a.viewer, token))[0], 404);
  assert.equal(held.account_id, a.viewer.id);
});

test('a grant is bound to its account and its organization', async () => {
  const { a, b, issue, redeem } = await setup();
  const { token } = await issue(a.writer);
  for (const [user, base] of [[a.owner, a.base], [a.viewer, a.base], [b.owner, a.base], [b.owner, b.base]]) {
    assert.equal((await redeem(user, token, base))[0], 404);
  }
  assert.equal((await redeem(a.writer, token))[0], 200);
});

test('a grant expires', async () => {
  const { w, a, issue, redeem } = await setup();
  const { token } = await issue(a.owner);
  w.advance(GRANT_MS);
  await w.signIn(a.owner);
  assert.equal((await redeem(a.owner, token))[0], 404);
  assert.deepEqual((await w.ok('GET', `${a.base}/grants`, a.owner.token)).items, []);
});

test('revoking the grant, the consent, the membership or the assignment denies the download', async () => {
  const revocations = {
    grant: ({ w, a }, grant) => w.ok('PATCH', `${a.base}/grants/${grant.id}`, a.owner.token, { status: 'revoked' }),
    consent: ({ w, a }) => w.ok('PATCH', `${a.base}/consents/${a.records.consents.id}`, a.owner.token, { status: 'revoked' }),
    membership: async ({ w, a }) => {
      const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
      const writer = members.find(m => m.account_id === a.writer.id);
      await w.ok('PATCH', `${a.base}/memberships/${writer.id}`, a.owner.token, { status: 'revoked' });
    },
  };
  for (const [name, revoke] of Object.entries(revocations)) {
    const env = await setup();
    const { token, ...grant } = await env.issue(env.a.writer);
    await revoke(env, grant);
    assert.ok([401, 404].includes((await env.redeem(env.a.writer, token))[0]), name);
  }
  const { w, a, reviewer, admin, issue, redeem } = await setup();
  const { token } = await issue(reviewer);
  await w.ok('PUT', `${a.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [] });
  assert.equal((await redeem(reviewer, token))[0], 404);
});

test('no grant is issued for evidence out of reach', async () => {
  const { w, a, b, otherReviewer, admin } = await setup();
  const ask = (user, base, evidence) => w.call('POST', `${base}/grants`, user.token, { evidence_id: evidence });
  assert.equal((await ask(b.owner, a.base, a.records.evidence.id))[0], 404);
  assert.equal((await ask(b.owner, b.base, a.records.evidence.id))[0], 404);
  assert.equal((await ask(otherReviewer, a.base, a.records.evidence.id))[0], 404);
  assert.equal((await ask(admin, a.base, a.records.evidence.id))[0], 403);
  await w.ok('PATCH', `${a.base}/consents/${a.records.consents.id}`, a.owner.token, { status: 'revoked' });
  assert.equal((await ask(a.owner, a.base, a.records.evidence.id))[0], 409);
});

test('a reviewer who keeps another engagement cannot use a grant from a withdrawn one', async () => {
  const { w, a, reviewer, admin, issue, redeem } = await setup();
  const post = (collection, body) => w.ok('POST', `${a.base}/${collection}`, a.owner.token, body);
  const second = await post('engagements', { title: 'second', authorization_reference: 'synthetic-auth-2', target_program_id: 'p',
    not_before: 0, not_after: w.now() + 86_400_000 });
  await w.ok('PATCH', `${a.base}/engagements/${second.id}`, a.owner.token, { status: 'active' });
  await post('consents', { engagement_id: second.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
  const assign = (id, reviewer_ids) => w.ok('PUT', `${a.base}/engagements/${id}/reviewers`, admin.token, { reviewer_ids });
  await assign(second.id, [reviewer.id]);
  const { token } = await issue(reviewer);
  await assign(a.records.engagements.id, []);
  assert.equal((await redeem(reviewer, token))[0], 404);
});
