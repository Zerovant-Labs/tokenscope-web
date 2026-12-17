import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuditLog } from '../src/audit-events.mjs';
import { schema, valid } from '../src/server.mjs';
import { PASSWORD, world } from './helpers.mjs';

const ID = 'acc_0123456789abcdef';

test('an event holds identifiers only, whatever it is given', () => {
  const bucket = { record: { id: 'org_0123456789abcdef' }, audit: [] };
  const record = createAuditLog({ now: () => 1, newId: () => 'aud_0123456789abcdef' });
  record(bucket, { principal: { accountId: ID, realm: 'customer', email: 'someone@tenant.test' }, action: 'read', type: 'evidence',
    id: 'a free-text note', engagementId: PASSWORD, outcome: 'allowed', note: 'secret', token: 'secret' });
  const [event] = bucket.audit;
  assert.ok(valid(schema.$defs.audit, event));
  assert.deepEqual([event.resource_id, event.engagement_id, event.actor_id], [null, null, ID]);
  assert.ok(!/secret|someone|free-text|synthetic/.test(JSON.stringify(event)));
  assert.throws(() => record(bucket, { action: 'shout', type: 'evidence', outcome: 'allowed' }));
  assert.throws(() => record(bucket, { action: 'read', type: 'two words', outcome: 'allowed' }));
});

test('the trail keeps its latest entries only', () => {
  const bucket = { record: { id: 'org_0123456789abcdef' }, audit: [] };
  let n = 0;
  const record = createAuditLog({ now: () => (n += 1), newId: () => 'aud_0123456789abcdef', max: 3 });
  for (let i = 0; i < 5; i += 1) record(bucket, { action: 'read', type: 'evidence', outcome: 'allowed' });
  assert.deepEqual(bucket.audit.map(e => e.created_at), [3, 4, 5]);
});

test('authorized, denied and rejected operations carry actor, action, engagement, time and disposition', async () => {
  const w = world();
  const { a } = await w.twoTenants();
  const engagement = a.records.engagements.id;
  const evidence = `${a.base}/evidence/${a.records.evidence.id}`;
  w.advance(1);
  await w.ok('GET', evidence, a.viewer.token);
  await w.call('GET', `${a.base}/export`, a.viewer.token);
  await w.call('DELETE', `${a.base}/engagements/${engagement}`, a.owner.token);
  const { token } = await w.ok('POST', `${a.base}/grants`, a.viewer.token, { evidence_id: a.records.evidence.id });
  await w.ok('POST', `${a.base}/downloads`, a.viewer.token, { token });
  const events = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items.slice(-5);
  assert.deepEqual(events.map(e => [e.actor_id, e.action, e.resource_type, e.engagement_id, e.outcome]), [
    [a.viewer.id, 'read', 'evidence', engagement, 'allowed'],
    [a.viewer.id, 'export', 'export', null, 'denied'],
    [a.owner.id, 'delete', 'engagement', engagement, 'rejected'],
    [a.viewer.id, 'create', 'grant', engagement, 'allowed'],
    [a.viewer.id, 'redeem', 'grant', engagement, 'allowed'],
  ]);
  assert.ok(events.every(e => e.created_at === w.now() && valid(schema.$defs.audit, e)));
  const all = JSON.stringify((await w.ok('GET', `${a.base}/audit`, a.owner.token)).items);
  for (const secret of [token, a.downloadToken, a.owner.email, 'alpha review', 'synthetic fix', 'd'.repeat(64)]) assert.ok(!all.includes(secret));
});
