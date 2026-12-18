import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schema, valid } from '../src/server.mjs';
import { PASSWORD, world } from './helpers.mjs';

async function setup(options) {
  const w = world(options);
  const all = await w.twoTenants();
  const { a } = all;
  const engagement = `${a.base}/engagements/${a.records.engagements.id}`;
  const close = () => w.ok('PATCH', engagement, a.owner.token, { status: 'closed' });
  const export_ = user => w.ok('GET', `${user === all.b.owner ? all.b.base : a.base}/export`, user.token);
  const deletions = async () => (await w.ok('GET', '/v1/deletions', all.admin.token)).items;
  return { w, ...all, engagement, close, export_, deletions };
}

test('an owner exports their own records, without secrets or anyone else’s', async () => {
  const { w, a, b, export_ } = await setup();
  const out = await export_(a.owner);
  assert.equal(out.organization.id, a.id);
  assert.equal(out.records.evidence.length, 1);
  const text = JSON.stringify(out);
  for (const secret of [a.downloadToken, a.owner.secret, a.owner.token, PASSWORD, ...a.owner.recovery, b.id, b.owner.id]) {
    assert.ok(!text.includes(secret));
  }
  for (const user of [a.writer, a.viewer]) assert.equal((await w.call('GET', `${a.base}/export`, user.token))[0], 403);
});

test('an engagement is deleted only once closed, with everything under it', async () => {
  const { w, a, b, engagement, close, export_, deletions } = await setup();
  const before = await export_(b.owner);
  assert.equal((await w.call('DELETE', engagement, a.owner.token))[0], 409);
  await close();
  assert.equal((await w.call('DELETE', engagement, a.writer.token))[0], 403);
  await w.ok('DELETE', engagement, a.owner.token);
  const after = await export_(a.owner);
  for (const name of ['engagement', 'consent', 'revision', 'profile', 'evidence', 'review', 'remediation', 'grant']) {
    assert.deepEqual(after.records[name], [], name);
  }
  assert.equal(after.records.membership.length, 3);
  const [tombstone] = await deletions();
  assert.ok(valid(schema.$defs.deletion, tombstone), JSON.stringify(tombstone));
  assert.equal(tombstone.removed.evidence, 1);
  assert.deepEqual((await export_(b.owner)).records, before.records);
});

test('deleting an organization removes its accounts and addresses and nothing of another', async () => {
  const { w, a, b, close, deletions, export_ } = await setup();
  const remove = confirm => w.call('DELETE', a.base, a.owner.token, { confirm });
  assert.equal((await remove(a.id))[0], 409);
  await close();
  assert.equal((await remove(b.id))[0], 400);
  const before = await export_(b.owner);
  assert.equal((await remove(a.id))[0], 204);
  assert.equal((await w.call('GET', a.base, a.owner.token))[0], 401);
  w.advance(60_000);
  const signIn = await w.call('POST', '/v1/sessions', undefined,
    { organization_id: a.id, email: a.owner.email, password: PASSWORD, totp: w.code(a.owner.secret) });
  assert.equal(signIn[0], 401);
  const [tombstone] = await deletions();
  assert.ok(valid(schema.$defs.deletion, tombstone), JSON.stringify(tombstone));
  assert.ok(!JSON.stringify(tombstone).includes('@'));
  await w.signIn(b.owner);
  assert.deepEqual((await export_(b.owner)).records, before.records);
});

const DAY = 86_400_000;

test('a closed engagement expires 30 days after closure by default, with its files, and is recorded', async () => {
  const { w, a, b, admin, close, export_, deletions } = await setup();
  await close();
  // Signing in again moves the clock a minute, so stay clear of the boundary.
  w.advance(30 * DAY - 10 * 60_000);
  w.service.purge();
  await w.signIn(a.owner);
  assert.equal((await export_(a.owner)).records.engagement.length, 1, 'still held before day 30');
  assert.equal((await export_(a.owner)).artifacts.length, 1);
  w.advance(20 * 60_000);
  w.service.purge();
  await w.signIn(a.owner);
  const after = await export_(a.owner);
  assert.equal(after.records.engagement.length, 0);
  assert.equal(after.records.evidence.length, 0);
  assert.deepEqual(after.artifacts, []);
  assert.ok(after.audit.items.some(e => e.action === 'purge' && e.resource_type === 'engagement'));
  await w.signIn(admin);
  const [tombstone] = await deletions();
  assert.equal(tombstone.scope, 'engagement');
  // Another organization's open engagement is untouched.
  await w.signIn(b.owner);
  assert.equal((await export_(b.owner)).records.engagement.length, 1);
});

test('a configured period replaces the default, and an open engagement never expires', async () => {
  const { w, a, close, export_ } = await setup({ retention: { closedEngagementMs: 1_000_000 } });
  w.advance(100 * DAY);
  w.service.purge();
  await w.signIn(a.owner);
  assert.equal((await export_(a.owner)).records.engagement.length, 1, 'active, not closed');
  await close();
  w.advance(800_000);
  w.service.purge();
  await w.signIn(a.owner);
  assert.equal((await export_(a.owner)).records.engagement.length, 1);
  w.advance(200_000);
  w.service.purge();
  await w.signIn(a.owner);
  assert.equal((await export_(a.owner)).records.engagement.length, 0);
});

test('a customer reads the retention periods that apply to them, and nothing else of the policy', async () => {
  const { w, a, b } = await setup({ retention: { closedEngagementMs: 5 * 86_400_000 } });
  const own = await w.ok('GET', a.base, a.owner.token);
  assert.deepEqual(own.retention, { closed_engagement_ms: 5 * 86_400_000, artifact_ms: null });
  assert.equal(own.id, a.id);
  const viewer = await w.ok('GET', a.base, a.viewer?.token ?? a.owner.token);
  assert.deepEqual(Object.keys(viewer.retention).sort(), ['artifact_ms', 'closed_engagement_ms']);
  // Another organization's owner does not read this one.
  const [status] = await w.call('GET', a.base, b.owner.token);
  assert.ok(status >= 400);
});
