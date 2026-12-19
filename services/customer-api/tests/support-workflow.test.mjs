// A request for help: written by an owner or member, answered by a staff administrator (second factor), closed by either. It carries no
// evidence, and answering it gives the administrator no other access to the organization.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from './helpers.mjs';

test('a customer asks, staff answer, the customer closes; each sees only their part, and tenants stay apart', async () => {
  const w = world();
  const { admin, reviewer, a, b } = await w.twoTenants();
  const call = (method, path, user, body) => w.call(method, path, user.token, body);
  const ask = { category: 'question', subject: 'Retest window', message: 'Can the retest wait until the next program version?', engagement_id: a.records.engagements.id };
  assert.equal((await call('POST', `${a.base}/supportrequests`, a.viewer, ask))[0], 403, 'a viewer cannot ask');
  assert.ok([403, 404].includes((await call('POST', `${a.base}/supportrequests`, reviewer, ask))[0]), 'nor a reviewer');
  assert.equal((await call('POST', `${a.base}/supportrequests`, admin, ask))[0], 403, 'nor staff');
  assert.equal((await call('POST', `${a.base}/supportrequests`, a.writer, { ...ask, engagement_id: b.records.engagements.id }))[0], 400, 'an engagement of another organization is unknown');
  assert.equal((await call('POST', `${a.base}/supportrequests`, a.writer, { ...ask, evidence_id: 'x' }))[0], 400, 'nothing is attached');
  assert.equal((await call('POST', `${a.base}/supportrequests`, a.writer, { ...ask, message: '' }))[0], 400);
  const [made, request] = await call('POST', `${a.base}/supportrequests`, a.writer, ask);
  assert.equal(made, 201);
  assert.deepEqual([request.status, request.response, request.requested_by.startsWith('acc_')], ['open', null, true]);
  await call('POST', `${b.base}/supportrequests`, b.owner, { category: 'access', subject: 'Other tenant', message: 'bravo only' });

  // What each may read.
  assert.equal((await call('GET', `${a.base}/supportrequests/${request.id}`, a.viewer))[0], 200);
  assert.equal((await call('GET', `${a.base}/supportrequests/${request.id}`, b.owner))[0], 404, 'another tenant learns nothing');
  assert.ok([403, 404].includes((await call('GET', `${a.base}/supportrequests/${request.id}`, reviewer))[0]));
  const [, overview] = await call('GET', '/v1/staff/support', admin);
  assert.deepEqual(overview.items.map(i => i.subject).sort(), ['Other tenant', 'Retest window']);
  assert.ok(overview.items.every(i => i.organization_id && i.organization_name));
  for (const who of [a.owner, reviewer]) assert.equal((await call('GET', '/v1/staff/support', who))[0], 403);
  // The administrator reads these records and no other customer record.
  assert.equal((await call('GET', `${a.base}/supportrequests/${request.id}`, admin))[0], 200);
  assert.ok([403, 404].includes((await call('GET', `${a.base}/evidence`, admin))[0]));

  // Answering: staff only, with text; a customer cannot answer their own.
  assert.equal((await call('PATCH', `${a.base}/supportrequests/${request.id}`, a.owner, { response: 'self', status: 'answered' }))[0], 403);
  assert.equal((await call('PATCH', `${a.base}/supportrequests/${request.id}`, admin, { status: 'answered' }))[0], 400, 'an answer needs its text');
  const [answered, reply] = await call('PATCH', `${a.base}/supportrequests/${request.id}`, admin, { response: 'Yes: the retest follows the next digest.' });
  assert.equal(answered, 200);
  assert.deepEqual([reply.status, reply.answered_by, reply.response.startsWith('Yes')], ['answered', admin.id ?? reply.answered_by, true]);
  assert.ok(reply.answered_at > 0);
  assert.equal((await call('PATCH', `${a.base}/supportrequests/${request.id}`, a.viewer, { status: 'closed' }))[0], 403);
  assert.equal((await call('PATCH', `${a.base}/supportrequests/${request.id}`, a.writer, { status: 'closed' }))[0], 200);
  assert.equal((await call('PATCH', `${a.base}/supportrequests/${request.id}`, admin, { response: 'late' }))[0], 409, 'a closed request stays closed');

  // The trail records the asking, the answering and the closing, and the request leaves with the engagement's organization data on export.
  const trail = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items.filter(e => e.resource_type === 'supportrequest' && e.outcome === 'allowed');
  assert.deepEqual(trail.map(e => e.action).filter(x => x !== 'read' && x !== 'list'), ['create', 'update', 'update']);
  const exported = JSON.stringify(await w.ok('GET', `${a.base}/export`, a.owner.token));
  assert.ok(exported.includes('Retest window'));
});
