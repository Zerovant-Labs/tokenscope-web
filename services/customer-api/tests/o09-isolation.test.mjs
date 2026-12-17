// Contract-driven O09 checks. Only server startup, staff invitations, the
// synthetic mailbox, MFA code generation and time are outside HTTP.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { totpAt } from '../src/identity.mjs';
import { createHttpServer, createService } from '../src/server.mjs';

const revoked = { status: 'revoked' };
const closed = { status: 'closed' };
const active = { status: 'active' };
const revision = engagement_id => ({ engagement_id, source_revision: 'synthetic', elf_sha256: 'f'.repeat(64) });
const review = (engagement_id, evidence_id) => ({ engagement_id, evidence_id, note: 'synthetic', disposition: 'confirmed' });
const redeem = grant => ({ token: grant.token });

async function setup(t) {
  let now = Date.UTC(2030, 0, 1);
  const mail = new Map();
  const service = createService({
    now: () => now,
    deliver: ({ organizationId, email, token }) => mail.set([organizationId, email].join('/'), token),
  });
  const server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';

  async function request(actor, method, path, body, expected) {
    const headers = { 'Content-Type': 'application/json' };
    if (actor) headers.Authorization = 'Bearer ' + actor.token;
    const response = await fetch(base + path, {
      method, headers, body: JSON.stringify(body), redirect: 'error',
    });
    const data = response.status === 204 ? undefined : await response.json();
    const context = [actor?.email, method, path, response.status, data?.error].join(' ');
    assert.equal(response.status, expected, context);
    if (response.status >= 400) {
      assert.deepEqual(Object.keys(data), ['error'], context);
      assert.equal(typeof data.error, 'string');
      assert.ok(data.error.length > 0);
    }
    return data;
  }
  const get = (actor, path) => request(actor, 'GET', path, undefined, 200);
  const post = (actor, path, body) => request(actor, 'POST', path, body, 201);
  const patch = (actor, path, body) => request(actor, 'PATCH', path, body, 200);
  const deny = (actor, method, path, body) => request(actor, method, path, body, 403);
  const advance = ms => { now += ms; };

  async function enroll(email, org, membership) {
    const password = 'synthetic-password-' + (org?.id ?? email);
    const token = mail.get([org?.id, email].join('/'));
    assert.ok(token);
    const { enrollment_id, totp_secret } = await post(null, '/enrollments', { token, password });
    const code = () => totpAt(totp_secret, Math.floor(now / 30_000));
    const { account_id } = await post(null, '/enrollments/confirm', { enrollment_id, totp: code() });
    if (membership) assert.equal(account_id, membership.account_id);
    async function login(expected = 201) {
      advance(30_000);
      return request(null, 'POST', org ? '/sessions' : '/staff/sessions',
        { email, organization_id: org?.id, password, totp: code() }, expected);
    }
    const session = await login();
    assert.equal(session.account_id, account_id);
    return { ...session, login, membership, email };
  }

  async function staff(staffRole) {
    const email = staffRole + '@o09.test';
    service.identity.invite({ email, staffRole });
    return enroll(email);
  }
  const admin = await staff('staff_admin');
  const reviewer = await staff('staff_reviewer');
  async function customer(org, role, inviter = org.owner) {
    const email = role + '@o09.test';
    const membership = await post(inviter, org.path + '/memberships', { role, email });
    return enroll(email, org, membership);
  }
  async function tenant(name) {
    const { id } = await post(admin, '/organizations', { name });
    const org = { id, path: '/organizations/' + id };
    org.owner = await customer(org, 'owner', admin);
    return org;
  }
  const a = await tenant('Synthetic Amber');
  const b = await tenant('Synthetic Blue');
  assert.notEqual(a.owner.account_id, b.owner.account_id);

  const consent = (org, engagement_id, purpose) => post(org.owner, org.path + '/consents',
    { engagement_id, purpose, expires_at: now + 3_600_000 });
  const assign = (item, reviewer_ids = [reviewer.account_id]) =>
    request(admin, 'PUT', item.path + '/reviewers', { reviewer_ids }, 200);
  async function seed(org, marker) {
    const { owner, path } = org;
    const { id } = await post(owner, path + '/engagements', {
      title: 'Synthetic ' + marker, authorization_reference: 'test-only',
      target_program_id: 'synthetic', not_before: now - 1, not_after: now + 7_200_000,
    });
    const item = { id, path: path + '/engagements/' + id };
    await patch(owner, item.path, active);
    item.consent = await consent(org, id, 'import_evidence');
    item.revision = await post(owner, path + '/revisions', revision(id));
    item.profile = await post(owner, path + '/profiles', {
      engagement_id: id, profile_id: 'sample', profile_version: '1', declaration_sha256: 'e'.repeat(64),
    });
    item.input = {
      engagement_id: id, revision_id: item.revision.id, profile_record_id: item.profile.id,
      kind: 'report', artifact_sha256: marker.repeat(64), size_bytes: 1234,
    };
    item.evidence = await post(owner, path + '/evidence', item.input);
    return item;
  }
  const grant = (actor, org, item) => post(actor, org.path + '/grants', { evidence_id: item.evidence.id });
  return { request, get, post, patch, deny, advance, admin, reviewer, a, b, customer, seed, assign, consent, grant };
}

test('O09 member loses write access immediately and revocation ends both sessions', async t => {
  const { request, get, post, patch, deny, a, b, customer, seed, grant } = await setup(t);
  const item = await seed(a, 'a');
  const member = await customer(a, 'member');
  const counterpart = await customer(b, 'member');
  const second = await member.login();
  assert.notEqual(second.token, member.token);
  const path = a.path + '/memberships/' + member.membership.id;
  const revisions = a.path + '/revisions';
  await post(member, revisions, revision(item.id));
  await patch(a.owner, path, { role: 'viewer' });
  await deny(member, 'POST', revisions, revision(item.id));
  assert.equal((await get(second, revisions)).items.length, 2);
  const pending = await grant(member, a, item);
  await patch(a.owner, path, revoked);
  for (const session of [member, second]) {
    await request(session, 'GET', a.path, undefined, 401);
    await request(session, 'POST', a.path + '/downloads', redeem(pending), 401);
  }
  await member.login(401);
  assert.equal((await get(counterpart, b.path)).id, b.id);
  assert.equal((await counterpart.login()).account_id, counterpart.account_id);
  await post(a.owner, a.path + '/memberships', { role: 'owner', email: 'pending@o09.test' });
  const last = a.path + '/memberships/' + a.owner.membership.id;
  for (const change of [{ role: 'member' }, revoked]) {
    await request(a.owner, 'PATCH', last, change, 409);
    assert.deepEqual(await get(a.owner, last), a.owner.membership);
  }
  assert.equal((await get(b.owner, b.path)).id, b.id);
});

test('O09 foreign organization behaves like an absent one and denials stay in the caller audit', async t => {
  const { request, get, a, b, seed } = await setup(t);
  const target = await seed(b, 'b');
  const missing = 'org_0000000000000000';
  const before = await get(b.owner, b.path + '/export');
  const paths = [
    ['GET', ''], ['GET', '/export'], ['GET', '/audit'], ['GET', '/memberships'],
    ['GET', '/evidence'], ['GET', '/evidence/' + target.evidence.id],
    ['POST', '/memberships', { email: 'extra@o09.test', role: 'member' }],
    ['PATCH', '/engagements/' + target.id, closed],
    ['DELETE', '/engagements/' + target.id], ['DELETE', '', { confirm: b.id }],
  ];
  for (const [method, suffix, body] of paths) {
    const foreign = await request(a.owner, method, b.path + suffix, body, 404);
    const absent = await request(a.owner, method, '/organizations/' + missing + suffix, body, 404);
    assert.deepEqual(foreign, absent);
  }
  const after = await get(b.owner, b.path + '/export');
  assert.deepEqual(after.records, before.records);
  const audit = async org => (await get(org.owner, org.path + '/audit')).items
    .filter(event => event.actor_id === a.owner.account_id && event.outcome === 'denied');
  assert.equal((await audit(a)).length, paths.length * 2);
  assert.deepEqual(await audit(b), []);
});

test('O09 local paths and references cannot resolve foreign records', async t => {
  const { request, get, post, a, b, admin, reviewer, seed, consent, assign, grant } = await setup(t);
  const left = await seed(a, 'a');
  const right = await seed(b, 'b');
  for (const [org, item] of [[a, left], [b, right]]) {
    await consent(org, item.id, 'staff_review');
    await assign(item);
    item.subscription = await post(admin, org.path + '/subscriptions', { plan: 'evaluation' });
    item.review = await post(reviewer, org.path + '/reviews', review(item.id, item.evidence.id));
    item.remediation = await post(org.owner, org.path + '/remediations', {
      engagement_id: item.id, review_id: item.review.id, note: 'synthetic',
    });
    item.grant = await grant(org.owner, org, item);
  }
  const snapshot = async org => (await get(org.owner, org.path + '/export')).records;
  const beforeA = await snapshot(a);
  const beforeB = await snapshot(b);
  for (const [collection, record] of [
    ['memberships', b.owner.membership], ['engagements', right], ['consents', right.consent],
    ['revisions', right.revision], ['profiles', right.profile], ['evidence', right.evidence],
    ['reviews', right.review], ['remediations', right.remediation], ['grants', right.grant],
    ['subscriptions', right.subscription],
  ]) {
    const suffix = '/' + collection;
    assert.equal((await get(b.owner, b.path + suffix + '/' + record.id)).id, record.id);
    await request(a.owner, 'GET', a.path + suffix + '/' + record.id, undefined, 404);
    const { items } = await get(a.owner, a.path + suffix);
    assert.ok(items.length && items.every(row => row.organization_id === a.id && row.id !== record.id));
  }
  await request(admin, 'PUT', a.path + '/engagements/' + right.id + '/reviewers', { reviewer_ids: [] }, 404);
  await request(a.owner, 'PATCH', a.path + '/memberships/' + b.owner.membership.id, revoked, 404);
  await request(a.owner, 'PATCH', a.path + '/consents/' + right.consent.id, revoked, 404);
  await request(a.owner, 'PATCH', a.path + '/grants/' + right.grant.id, revoked, 404);
  await request(a.owner, 'PATCH', a.path + '/engagements/' + right.id, closed, 404);
  for (const [collection, body, actor = a.owner] of [
    ['revisions', revision(right.id)],
    ['evidence', { ...left.input, revision_id: right.revision.id }],
    ['evidence', { ...left.input, profile_record_id: right.profile.id }],
    ['reviews', review(left.id, right.evidence.id), reviewer],
    ['remediations', { engagement_id: left.id, review_id: right.review.id, note: 'synthetic' }],
    ['grants', { evidence_id: right.evidence.id }],
  ]) {
    await request(actor, 'POST', a.path + '/' + collection, body, 404);
  }
  assert.deepEqual(await snapshot(a), beforeA);
  assert.deepEqual(await snapshot(b), beforeB);
});

test('O09 reviewer access follows assignment, staff consent and engagement state on each request', async t => {
  const { request, get, post, patch, deny, a, admin, reviewer, seed, consent, assign, grant } = await setup(t);
  const item = await seed(a, 'a');
  const sibling = await seed(a, 'c');
  const evidence = a.path + '/evidence';
  const reviews = a.path + '/reviews';
  const grants = a.path + '/grants';
  const input = review(item.id, item.evidence.id);
  const pending = () => grant(reviewer, a, item);
  const allow = async () => {
    assert.equal((await get(reviewer, item.path)).id, item.id);
    assert.deepEqual((await get(reviewer, evidence)).items, [item.evidence]);
    assert.deepEqual((await get(reviewer, a.path + '/engagements')).items.map(row => row.id), [item.id]);
    assert.deepEqual(await get(reviewer, evidence + '/' + item.evidence.id), item.evidence);
  };
  const hidden = (method, path, body) => request(reviewer, method, path, body, 404);
  const blocked = async outstanding => {
    await hidden('GET', item.path);
    await hidden('GET', evidence + '/' + item.evidence.id);
    await hidden('GET', evidence);
    await hidden('GET', reviews);
    await hidden('POST', reviews, input);
    await hidden('POST', grants, { evidence_id: item.evidence.id });
    if (outstanding) await hidden('POST', a.path + '/downloads', redeem(outstanding));
  };

  await deny(a.owner, 'PUT', item.path + '/reviewers', { reviewer_ids: [reviewer.account_id] });
  await blocked();
  await request(admin, 'PUT', item.path + '/reviewers', { reviewer_ids: [reviewer.account_id] }, 409);
  const permission = await consent(a, item.id, 'staff_review');
  await blocked();
  await assign(item);
  await consent(a, sibling.id, 'staff_review');
  await allow();
  await hidden('GET', sibling.path);
  await hidden('POST', reviews, review(sibling.id, sibling.evidence.id));
  const created = await post(reviewer, reviews, input);
  assert.equal(created.reviewer_id, reviewer.account_id);
  for (const path of [item.path, evidence + '/' + item.evidence.id, reviews + '/' + created.id,
    a.path + '/consents/' + permission.id]) {
    await deny(admin, 'GET', path);
  }
  const beforeRemoval = await pending();
  await assign(item, []);
  await blocked(beforeRemoval);
  await assign(item);
  await allow();
  const beforeWithdrawal = await pending();
  await patch(a.owner, a.path + '/consents/' + permission.id, revoked);
  await blocked(beforeWithdrawal);
  await consent(a, item.id, 'staff_review');
  await assign(item);
  await allow();
  const beforeClosure = await pending();
  await patch(a.owner, item.path, closed);
  await blocked(beforeClosure);
  assert.deepEqual((await get(a.owner, reviews)).items, [created]);
});

test('O09 grant is bound to the requesting account and tenant, single-use, revocable and time limited', async t => {
  const { request, get, patch, a, b, customer, seed, grant, advance } = await setup(t);
  const item = await seed(a, 'a');
  const viewer = await customer(a, 'viewer');
  const path = a.path + '/downloads';
  const issued = await grant(a.owner, a, item);
  assert.equal(issued.account_id, a.owner.account_id);
  assert.equal(issued.expires_at - issued.created_at, 300_000);
  const stored = await get(a.owner, a.path + '/grants/' + issued.id);
  assert.ok(!JSON.stringify(stored).includes(issued.token));
  await request(viewer, 'POST', path, redeem(issued), 404);
  await request(b.owner, 'POST', path, redeem(issued), 404);
  await request(b.owner, 'POST', b.path + '/downloads', redeem(issued), 404);
  const reference = await request(a.owner, 'POST', path, redeem(issued), 200);
  const { id, artifact_sha256, kind, size_bytes } = item.evidence;
  assert.deepEqual(reference, { evidence_id: id, artifact_sha256, kind, size_bytes, content: 'not stored' });
  await request(a.owner, 'POST', path, redeem(issued), 404);
  const withdrawn = await grant(viewer, a, item);
  await patch(a.owner, a.path + '/grants/' + withdrawn.id, revoked);
  await request(viewer, 'POST', path, redeem(withdrawn), 404);
  const expired = await grant(viewer, a, item);
  advance(300_001);
  await request(viewer, 'POST', path, redeem(expired), 404);
  assert.deepEqual(await get(viewer, a.path + '/evidence/' + id), item.evidence);
});

test('O09 import consent withdrawal blocks imports, issuance and outstanding redemption only in scope', async t => {
  const { request, get, patch, a, b, seed, grant } = await setup(t);
  const item = await seed(a, 'a');
  const other = await seed(b, 'b');
  const pending = await grant(a.owner, a, item);
  const control = await grant(b.owner, b, other);
  await patch(a.owner, a.path + '/consents/' + item.consent.id, revoked);
  await request(a.owner, 'POST', a.path + '/evidence', { ...item.input, size_bytes: 100 }, 409);
  await request(a.owner, 'POST', a.path + '/grants', { evidence_id: item.evidence.id }, 409);
  await request(a.owner, 'POST', a.path + '/downloads', redeem(pending), 404);
  assert.deepEqual((await get(a.owner, a.path + '/evidence')).items, [item.evidence]);
  const reference = await request(b.owner, 'POST', b.path + '/downloads', redeem(control), 200);
  assert.equal(reference.artifact_sha256, other.evidence.artifact_sha256);
});

test('O09 exports include only the requesting tenant and omit credentials', async t => {
  const { get, post, deny, a, b, admin, reviewer, customer, seed, assign, consent, grant } = await setup(t);
  const member = await customer(a, 'member');
  const viewer = await customer(a, 'viewer');
  const left = await seed(a, 'a');
  const right = await seed(b, 'b');
  await consent(a, left.id, 'staff_review');
  await assign(left);
  const subscription = await post(admin, b.path + '/subscriptions', { plan: 'evaluation' });
  const first = await grant(reviewer, a, left);
  const second = await grant(b.owner, b, right);
  for (const actor of [member, viewer, reviewer, admin]) {
    await deny(actor, 'GET', a.path + '/export');
  }
  for (const [org, own, other, foreign, issued] of [[a, left, b, right, first], [b, right, a, left, second]]) {
    const data = await get(org.owner, org.path + '/export');
    assert.equal(data.organization.id, org.id);
    assert.deepEqual(data.records.evidence, [own.evidence]);
    assert.deepEqual(data.records.subscription, org === b ? [subscription] : []);
    assert.deepEqual(data.records.grant.map(row => row.id), [issued.id]);
    assert.ok(data.audit.length > 0);
    for (const record of [...Object.values(data.records).flat(), ...data.audit]) {
      assert.equal(record.organization_id, org.id);
    }
    const json = JSON.stringify(data);
    for (const value of [other.id, other.owner.account_id, foreign.id, foreign.evidence.artifact_sha256,
      first.token, second.token, org.owner.token, reviewer.token]) {
      assert.ok(!json.includes(value), 'export contains a foreign marker or secret');
    }
  }
});

test('O09 deletion requires ownership, closure and confirmation and leaves the other tenant intact', async t => {
  const { request, get, patch, deny, a, b, admin, reviewer, customer, seed, assign, consent, grant } = await setup(t);
  const member = await customer(a, 'member');
  const viewer = await customer(a, 'viewer');
  const item = await seed(a, 'a');
  const sibling = await seed(a, 'c');
  const other = await seed(b, 'b');
  const pending = await grant(a.owner, a, item);
  const control = await grant(b.owner, b, other);
  await consent(a, sibling.id, 'staff_review');
  await assign(sibling);
  const confirm = { confirm: a.id };
  await request(a.owner, 'DELETE', item.path, undefined, 409);
  await request(a.owner, 'DELETE', a.path, confirm, 409);
  assert.equal((await get(a.owner, item.path)).status, 'active');
  await patch(a.owner, item.path, closed);
  for (const actor of [member, viewer, reviewer, admin]) {
    await deny(actor, 'DELETE', item.path);
    await deny(actor, 'DELETE', a.path, confirm);
  }
  await request(b.owner, 'DELETE', item.path, undefined, 404);
  assert.equal((await get(a.owner, item.path)).status, 'closed');
  assert.deepEqual((await get(admin, '/deletions')).items, []);
  await request(a.owner, 'DELETE', item.path, undefined, 204);
  await request(a.owner, 'GET', item.path, undefined, 404);
  await request(a.owner, 'POST', a.path + '/downloads', redeem(pending), 404);
  const { records } = await get(a.owner, a.path + '/export');
  assert.deepEqual(records.evidence, [sibling.evidence]);
  assert.ok(!Object.values(records).flat().some(row => row.engagement_id === item.id || row.id === item.id));
  await patch(a.owner, sibling.path, closed);
  for (const actor of [member, viewer, admin]) await deny(actor, 'DELETE', a.path, confirm);
  await request(reviewer, 'DELETE', a.path, confirm, 404);
  await request(b.owner, 'DELETE', a.path, confirm, 404);
  await request(a.owner, 'DELETE', a.path, { confirm: b.id }, 400);
  assert.equal((await get(a.owner, a.path)).id, a.id);
  await request(a.owner, 'DELETE', a.path, confirm, 204);
  for (const actor of [a.owner, member, viewer]) await request(actor, 'GET', a.path, undefined, 401);
  await a.owner.login(401);
  await request(admin, 'GET', a.path, undefined, 404);
  assert.equal((await get(b.owner, b.path)).id, b.id);
  const reference = await request(b.owner, 'POST', b.path + '/downloads', redeem(control), 200);
  assert.equal(reference.artifact_sha256, other.evidence.artifact_sha256);
  for (const actor of [b.owner, reviewer]) await deny(actor, 'GET', '/deletions');
  const { items } = await get(admin, '/deletions');
  assert.deepEqual(items.map(row => [row.scope, row.engagement_id]), [
    ['engagement', item.id], ['organization', null],
  ]);
  for (const row of items) {
    assert.deepEqual(Object.keys(row).sort(), [
      'actor_id', 'created_at', 'engagement_id', 'id', 'organization_id', 'removed', 'scope',
    ]);
    assert.equal(row.actor_id, a.owner.account_id);
    assert.equal(row.organization_id, a.id);
    assert.match(row.id, /^del_[0-9a-f]{16}$/);
    assert.ok(Number.isInteger(row.created_at));
    assert.equal(row.removed.evidence, 1);
    assert.ok(Object.values(row.removed).every(Number.isInteger));
  }
});

test('O09 withdrawing one review permission preserves other assignments in both tenants', async t => {
  const { request, get, patch, a, b, reviewer, seed, consent, assign, grant } = await setup(t);
  const target = await seed(a, 'a');
  const sibling = await seed(a, 'c');
  const other = await seed(b, 'b');
  for (const [org, item] of [[a, target], [a, sibling], [b, other]]) {
    item.permission = await consent(org, item.id, 'staff_review');
    await assign(item);
    item.pending = await grant(reviewer, org, item);
  }
  const evidence = a.path + '/evidence';
  assert.deepEqual(await get(reviewer, evidence + '/' + target.evidence.id), target.evidence);
  await request(reviewer, 'POST', b.path + '/downloads', redeem(sibling.pending), 404);
  await patch(a.owner, a.path + '/consents/' + target.permission.id, revoked);
  assert.deepEqual((await get(reviewer, evidence)).items, [sibling.evidence]);
  await request(reviewer, 'GET', evidence + '/' + target.evidence.id, undefined, 404);
  await request(reviewer, 'POST', a.path + '/reviews', review(target.id, target.evidence.id), 404);
  await request(reviewer, 'POST', a.path + '/downloads', redeem(target.pending), 404);
  for (const [org, item] of [[a, sibling], [b, other]]) {
    const result = await request(reviewer, 'POST', org.path + '/downloads', redeem(item.pending), 200);
    assert.equal(result.evidence_id, item.evidence.id);
    assert.equal(result.artifact_sha256, item.evidence.artifact_sha256);
  }
});
