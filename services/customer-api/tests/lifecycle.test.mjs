// W02: the evidence-only lifecycle over HTTP, the refusals along it, and what
// the workspace needs. Implementer tests with synthetic data.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHttpServer } from '../src/server.mjs';
import { contentOf, sha256, world } from './helpers.mjs';

async function serve(t) {
  const w = world();
  const server = createHttpServer(w.service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(user, method, path, body, expected) {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(`${origin}/v1${path}`, { method, body: raw ? body : body && JSON.stringify(body),
      headers: { ...(user && { authorization: `Bearer ${user.token}` }), ...(body && { 'content-type': raw ? 'application/octet-stream' : 'application/json' }) } });
    assert.equal(response.status, expected, `${method} ${path}`);
    if (response.status === 204) return undefined;
    return response.headers.get('content-type').startsWith('application/json') ? response.json() : Buffer.from(await response.arrayBuffer());
  }
  return { w, origin, request };
}

test('evidence goes from onboarding to deletion, refused wherever it is out of turn', async t => {
  const { w, request } = await serve(t);
  const admin = await w.staff('admin@staff.test', 'staff_admin');
  const reviewer = await w.staff('reviewer@staff.test', 'staff_reviewer');
  const { id } = await request(admin, 'POST', '/organizations', { name: 'synthetic' }, 201);
  const base = `/organizations/${id}`;
  const owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
  const writer = await w.member(owner, id, 'member@tenant.test', 'member');
  for (const user of [admin, reviewer, owner, writer]) await w.signIn(user);
  const post = (user, path, body, status = 201) => request(user, 'POST', `${base}/${path}`, body, status);
  const patch = (path, body, status = 200) => request(owner, 'PATCH', `${base}/${path}`, body, status);

  const engagement = await post(owner, 'engagements', { title: 'First', authorization_reference: 'synthetic-1', target_program_id: 'p',
    not_before: w.now() - 1, not_after: w.now() + 86_400_000 });
  const engagement_id = engagement.id;
  const bytes = contentOf('lifecycle');
  const revision = { engagement_id, source_revision: 'r1', elf_sha256: 'a'.repeat(64) };
  await post(writer, 'revisions', revision, 409); // not yet open
  await patch(`engagements/${engagement_id}`, { status: 'active' });
  const { id: revision_id } = await post(writer, 'revisions', revision);
  const submission = { engagement_id, revision_id, kind: 'report', artifact_sha256: sha256(bytes), size_bytes: bytes.length };
  await post(writer, 'evidence', submission, 409); // no consent
  await post(writer, 'consents', { engagement_id, purpose: 'import_evidence', expires_at: w.now() + 3_600_000 }, 403);
  await post(owner, 'consents', { engagement_id, purpose: 'import_evidence', expires_at: w.now() + 3_600_000 });
  const evidence = await post(writer, 'evidence', submission);
  await post(writer, 'grants', { evidence_id: evidence.id }, 409); // nothing stored yet
  await request(writer, 'PUT', `${base}/evidence/${evidence.id}/content`, bytes, 201);

  await request(reviewer, 'GET', `${base}/evidence/${evidence.id}`, undefined, 404);
  const consent = await post(owner, 'consents', { engagement_id, purpose: 'staff_review', expires_at: w.now() + 3_600_000 });
  await request(admin, 'PUT', `${base}/engagements/${engagement_id}/reviewers`, { reviewer_ids: [reviewer.id] }, 200);
  const grant = await post(reviewer, 'grants', { evidence_id: evidence.id });
  assert.ok((await post(reviewer, 'downloads', { token: grant.token }, 200)).equals(bytes));
  const review = await post(reviewer, 'reviews', { engagement_id, evidence_id: evidence.id, disposition: 'confirmed', note: 'synthetic' });
  const fix = await post(writer, 'remediations', { engagement_id, review_id: review.id, note: 'synthetic' });
  await request(writer, 'PATCH', `${base}/remediations/${fix.id}`, { status: 'fix_submitted' }, 409); // no evidence yet
  await request(writer, 'PATCH', `${base}/remediations/${fix.id}`, { evidence_id: evidence.id, status: 'fix_submitted' }, 200);
  await request(reviewer, 'PATCH', `${base}/remediations/${fix.id}`, { status: 'closed' }, 403);
  await patch(`remediations/${fix.id}`, { status: 'closed' });

  await patch(`consents/${consent.id}`, { status: 'revoked' });
  await request(reviewer, 'GET', `${base}/evidence/${evidence.id}`, undefined, 404);
  await request(admin, 'GET', `${base}/export`, undefined, 403);
  await request(owner, 'DELETE', `${base}/engagements/${engagement_id}`, undefined, 409);
  await patch(`engagements/${engagement_id}`, { status: 'closed' });
  await post(writer, 'evidence', submission, 409);
  assert.equal((await request(owner, 'GET', `${base}/export`, undefined, 200)).artifacts.length, 1);
  await request(owner, 'DELETE', `${base}/engagements/${engagement_id}`, undefined, 204);
  const audit = await request(owner, 'GET', `${base}/audit`, undefined, 200);
  assert.equal(audit.integrity.valid, true);
  assert.ok(audit.items.some(e => e.action === 'delete' && e.engagement_id === engagement_id));
});

test('the workspace gets its files, its own identity and nothing else without a session', async t => {
  const { w, origin, request } = await serve(t);
  const { a, reviewer } = await w.twoTenants();
  for (const [path, type] of [['/app/', 'text/html'], ['/app/main.mjs', 'text/javascript'], ['/app/engagements.mjs', 'text/javascript']]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get('content-type').startsWith(type));
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'; script-src 'self';/);
  }
  for (const path of ['/app/../contract.md', '/app/%2e%2e/src/server.mjs', '/app/other.mjs']) {
    assert.ok([401, 404].includes((await fetch(origin + path)).status), path);
  }
  await request(undefined, 'GET', '/session', undefined, 401);
  assert.deepEqual(await request(a.viewer, 'GET', '/session', undefined, 200),
    { account_id: a.viewer.id, email: 'viewer@tenant.test', realm: 'customer', organization_id: a.id, role: 'viewer' });
  assert.equal((await request(reviewer, 'GET', '/session', undefined, 200)).role, 'staff_reviewer');
});

test('a refused request body is recorded for a caller who may have made it, and for no one else', async () => {
  const w = world();
  const { a, b } = await w.twoTenants();
  const [status] = await w.call('POST', `${a.base}/engagements`, a.owner.token, { title: 'x', unexpected: true });
  assert.equal(status, 400);
  const mine = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.ok(mine.some(e => e.action === 'create' && e.resource_type === 'engagement' && e.outcome === 'rejected'));
  // A viewer is refused before the body is read, and a foreign caller is told nothing and writes nothing.
  const before = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items.length;
  assert.equal((await w.call('POST', `${a.base}/engagements`, a.viewer.token, { bad: 1 }))[0], 403);
  assert.equal((await w.call('POST', `${a.base}/engagements`, b.owner.token, { bad: 1 }))[0], 404);
  assert.equal((await w.call('PATCH', `${a.base}/engagements/${a.records.engagements.id}`, b.owner.token, { bad: 1 }))[0], 404);
  const after_ = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  const added = after_.slice(before);
  assert.ok(added.every(e => e.outcome === 'denied' || e.action === 'read' || e.action === 'list'), JSON.stringify(added));
  assert.ok(!added.some(e => e.outcome === 'rejected'));
});
