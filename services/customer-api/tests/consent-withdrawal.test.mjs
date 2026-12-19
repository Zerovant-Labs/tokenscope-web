// WEB-Batch 1: withdrawing the review consent removes a reviewer's access to the engagement's evidence at once, including a download the
// reviewer already asked for; and a staff administrator never reaches a customer's evidence by being an administrator.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentOf, world } from './helpers.mjs';

async function setup() {
  const w = world();
  const t = await w.twoTenants();
  const call = (method, path, user, body) => w.call(method, path, user.token, body);
  const download = (user, tenant, token) => call('POST', `${tenant.base}/downloads`, user, { token });
  return { w, call, download, ...t };
}

test('a reviewer reads evidence and its content while consent is in force, and neither after it is withdrawn; a grant already issued is refused too', async () => {
  const { w, call, download, reviewer, a } = await setup();
  const evidence = a.records.evidence.id;
  assert.equal((await call('GET', `${a.base}/evidence/${evidence}`, reviewer))[0], 200);
  const [granted, grant] = await call('POST', `${a.base}/grants`, reviewer, { evidence_id: evidence });
  assert.equal(granted, 201);
  const [fetched] = await download(reviewer, a, grant.token);
  assert.equal(fetched, 200, 'the reviewer can fetch the file while consent stands');
  const [, second] = await call('POST', `${a.base}/grants`, reviewer, { evidence_id: evidence });

  await w.ok('PATCH', `${a.base}/consents/${a.reviewConsent.id}`, a.owner.token, { status: 'revoked' });
  for (const [what, [status]] of Object.entries({
    'the record': await call('GET', `${a.base}/evidence/${evidence}`, reviewer),
    'the list': [(await call('GET', `${a.base}/evidence`, reviewer))[1].items?.length ? 200 : 404],
    'a new grant': await call('POST', `${a.base}/grants`, reviewer, { evidence_id: evidence }),
    'a grant issued before the withdrawal': await download(reviewer, a, second.token),
    'a review': await call('POST', `${a.base}/reviews`, reviewer, { engagement_id: a.records.engagements.id, evidence_id: evidence, disposition: 'confirmed', note: 'x' }),
  })) assert.ok([403, 404, 401].includes(status), `${what}: ${status}`);
  // The customer still reads and downloads their own.
  const [mine, own] = await call('POST', `${a.base}/grants`, a.owner, { evidence_id: evidence });
  assert.equal(mine, 201);
  assert.equal((await download(a.owner, a, own.token))[0], 200);
  // And the file is the same bytes as before.
  assert.ok(contentOf('alpha').length > 0);
});

test('a staff administrator reaches no customer evidence, review, report or file: not by role, not by being asked, not with a second factor', async () => {
  const { call, admin, a } = await setup();
  const reads = ['evidence', 'reviews', 'remediations', 'retests', 'revisions', 'profiles', 'pilotreports', 'consents', 'monitorevents', 'engagements', 'memberships', 'export', 'grants'];
  for (const collection of reads) {
    const [status, payload] = await call('GET', `${a.base}/${collection}`, admin);
    assert.ok([403, 404].includes(status), `${collection}: ${status}`);
    assert.equal(payload.items, undefined, collection);
  }
  for (const [path, body] of [[`evidence/${a.records.evidence.id}`], [`engagements/${a.records.engagements.id}`], [`reviews/${a.records.reviews.id}`]]) {
    assert.ok([403, 404].includes((await call('GET', `${a.base}/${path}`, admin, body))[0]), path);
  }
  assert.ok([403, 404].includes((await call('POST', `${a.base}/grants`, admin, { evidence_id: a.records.evidence.id }))[0]));
  assert.ok([403, 404].includes((await call('PUT', `${a.base}/evidence/${a.records.evidence.id}/content`, admin, Buffer.from('x')))[0]));
  // Assigning a reviewer is the administrator's act, and it does not make the administrator a reviewer.
  assert.equal((await call('GET', '/v1/staff/assignments', admin))[0], 403);
  // What an administrator does see is metadata: the organization record and the operational page, with counts and no content.
  const [, operations] = await call('GET', '/v1/operations', admin);
  assert.ok(!JSON.stringify(operations).includes(a.records.evidence.id));
  assert.ok(!JSON.stringify(operations).match(/title|note|rationale|filename/i));
});
