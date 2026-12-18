// WEB18 to WEB20: remediation and retest, own sessions, and what staff may see.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schema, valid } from '../src/server.mjs';
import { contentOf, PASSWORD, world } from './helpers.mjs';

async function setup(options) {
  const w = world(options);
  const all = await w.twoTenants();
  const { a } = all;
  const fix = `${a.base}/remediations/${a.records.remediations.id}`;
  const retest = (user, decision, tenant = a) => w.call('POST', `${tenant.base}/retests`, user.token,
    { engagement_id: tenant.records.engagements.id, remediation_id: tenant.records.remediations.id, decision, rationale: 'synthetic' });
  return { w, ...all, fix, retest };
}

test('only an assigned reviewer decides a retest, and the decision moves the fix', async () => {
  const { w, a, b, reviewer, otherReviewer, fix, retest } = await setup();
  for (const user of [a.owner, a.writer, a.viewer]) assert.equal((await retest(user, 'passed'))[0], 403);
  assert.equal((await retest(b.owner, 'passed'))[0], 404);
  assert.equal((await retest(otherReviewer, 'passed'))[0], 404);
  assert.equal((await retest(reviewer, 'failed'))[0], 201);
  assert.equal((await w.ok('GET', fix, a.owner.token)).status, 'open');
  assert.equal((await retest(reviewer, 'passed'))[0], 409); // nothing submitted now
  await w.ok('PATCH', fix, a.writer.token, { status: 'fix_submitted' });
  assert.equal((await retest(reviewer, 'passed'))[0], 201);
  const done = await w.ok('GET', fix, a.viewer.token);
  assert.equal(done.status, 'closed');
  assert.deepEqual(done.history.map(h => h.status), ['open', 'fix_submitted', 'open', 'fix_submitted', 'closed']);
  assert.ok(valid(schema.$defs.remediation, done));
  const decisions = (await w.ok('GET', `${a.base}/retests`, a.viewer.token)).items;
  assert.deepEqual(decisions.map(d => d.decision), ['inconclusive', 'failed', 'passed']);
  assert.ok(decisions.every(d => d.evidence_id === a.records.evidence.id && d.reviewer_id === reviewer.id));
});

test('a fix is assigned only to an active owner or member, with evidence of its own engagement', async () => {
  const { w, a, b, fix, reviewer } = await setup();
  const patch = body => w.call('PATCH', fix, a.owner.token, body);
  for (const account of [a.viewer.id, b.writer.id, reviewer.id]) assert.equal((await patch({ assignee_id: account }))[0], 409, account);
  assert.equal((await patch({ assignee_id: a.writer.id }))[0], 200);
  assert.equal((await patch({ evidence_id: b.records.evidence.id }))[0], 404);
  assert.equal((await patch({ evidence_id: null, status: 'fix_submitted' }))[0], 409);
  assert.equal((await patch({ assignee_id: null }))[0], 200);
  const review = { engagement_id: a.records.engagements.id, evidence_id: a.records.evidence.id, disposition: 'confirmed', note: 'n' };
  const post = body => w.call('POST', `${a.base}/reviews`, reviewer.token, body);
  assert.equal((await post({ ...review, severity: 'high' }))[0], 400);
  assert.equal((await post({ ...review, severity_rationale: 'why' }))[0], 400);
  const [status, made] = await post({ ...review, severity: 'high', severity_rationale: 'synthetic reason' });
  assert.deepEqual([status, made.severity, made.severity_rationale], [201, 'high', 'synthetic reason']);
});

test('sessions are listed and ended by their own account only, without tokens', async () => {
  const { w, a } = await setup();
  const first = a.owner.token;
  await w.signIn(a.owner);
  const list = async token => (await w.ok('GET', '/v1/sessions', token)).items;
  const mine = await list(a.owner.token);
  assert.ok(mine.length >= 2);
  assert.equal(mine.filter(s => s.current).length, 1);
  assert.ok(!JSON.stringify(mine).includes(first) && !JSON.stringify(mine).includes(a.owner.token));
  const other = mine.find(s => !s.current);
  assert.equal((await w.call('DELETE', `/v1/sessions/${other.id}`, a.writer.token))[0], 404);
  await w.signIn(a.writer);
  assert.equal((await w.call('DELETE', `/v1/sessions/${other.id}`, a.writer.token))[0], 404);
  assert.equal((await w.call('DELETE', `/v1/sessions/${other.id}`, a.owner.token))[0], 204);
  assert.equal((await list(a.owner.token)).some(s => s.id === other.id), false);
});

test('operational status is for staff administrators and carries no tenant content', async () => {
  const { w, a, b, admin, reviewer } = await setup({ providerStatus: { source: 'synthetic', ready: true } });
  for (const user of [a.owner, a.viewer, b.owner, reviewer]) assert.equal((await w.call('GET', '/v1/operations', user.token))[0], 403);
  await w.call('POST', '/v1/sessions', undefined, { organization_id: 'org_0000000000000000', email: 'x@tenant.test', password: PASSWORD, totp: '000000' });
  w.advance(60_000);
  await w.signIn(admin);
  const status = await w.ok('GET', '/v1/operations', admin.token);
  assert.deepEqual(status.readiness, { status: 'ready', audit_writable: true });
  assert.equal(status.capacity.organizations, 2);
  assert.equal(status.quotas.find(q => q.organization_id === a.id).bytes_stored, contentOf('alpha').length);
  assert.ok(status.incidents.refused_outside_organizations.session >= 1);
  assert.deepEqual(status.provider, { source: 'synthetic', ready: true });
  const text = JSON.stringify(status);
  for (const secret of ['@', 'synthetic finding', 'synthetic fix', a.records.engagements.id, a.records.evidence.id, a.records.evidence.artifact_sha256,
    'alpha engagement', a.owner.id]) assert.ok(!text.includes(secret), secret);
});

test('the status does not claim a clean, protected log when events were dropped or the key sits beside it', async () => {
  const plain = await setup();
  await plain.w.signIn(plain.admin);
  const before = (await plain.w.ok('GET', '/v1/operations', plain.admin.token)).audit_policy;
  assert.equal(before.events_dropped, false);
  assert.equal(before.key_supplied, false);
  assert.equal(before.anchored, false);
  // A tiny limit drops the oldest events; the status says so, and names the key, never its bytes.
  const K = Buffer.alloc(32, 3);
  const small = await setup({ audit: { keys: { k1: K }, current: 'k1', maxEvents: 10 } });
  await small.w.signIn(small.admin);
  for (let i = 0; i < 40; i += 1) await small.w.call('GET', '/v1/organizations/org_ffffffffffffffff', small.admin.token);
  for (let i = 0; i < 40; i += 1) await small.w.call('GET', `${small.a.base}/engagements`, small.a.owner.token);
  const after = (await small.w.ok('GET', '/v1/operations', small.admin.token)).audit_policy;
  assert.equal(after.events_dropped, true);
  assert.equal(after.key_supplied, true);
  assert.deepEqual(after.key_ids, ['k1']);
  assert.ok(!JSON.stringify(after).includes(K.toString('hex')));
});
