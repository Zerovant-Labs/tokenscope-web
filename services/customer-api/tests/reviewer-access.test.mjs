// A staff reviewer is provisioned by a staff administrator, and reaches pilot records only while assigned, with consent in force,
// inside one organization, after a password and a second factor. Written from the contract, with the negative cases first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, test } from 'node:test';
import { world } from './helpers.mjs';

const R1 = JSON.parse(readFileSync(new URL('../pilot/fixtures/pilot-report-1.json', import.meta.url), 'utf8'));
const D1 = R1.report.observed_program_sha256;

describe('staff reviewer provisioning and access', () => {
  // Nothing is shown: either the organization is hidden (404, 403) or the list is empty.
  const nothing = ([status, payload]) => assert.ok([403, 404].includes(status) || (status === 200 && payload.items.length === 0), `status ${status}`);
  let w, admin, reviewer, writerA, ownerA, ownerB, a, b, finding, loaded, staffConsent;
  const call = (method, path, user, body) => w.call(method, path, user?.token, body);
  async function tenant(name) {
    const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name });
    const base = `/v1/organizations/${id}`;
    const owner = await w.member(admin, id, `owner@${name}.test`, 'owner');
    const writer = await w.member(owner, id, `writer@${name}.test`, 'member');
    for (const u of [admin, owner, writer]) await w.signIn(u);
    const post = (c, u, body) => w.ok('POST', `${base}/${c}`, u.token, body);
    const eng = await post('engagements', owner, { title: `${name} engagement`, authorization_reference: 'synthetic-auth', target_program_id: R1.report.scope.program_id,
      not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
    await w.ok('PATCH', `${base}/engagements/${eng.id}`, owner.token, { status: 'active' });
    await post('consents', owner, { engagement_id: eng.id, purpose: 'import_evidence', expires_at: w.now() + 86_400_000 });
    const staff = await post('consents', owner, { engagement_id: eng.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
    await post('revisions', writer, { engagement_id: eng.id, source_revision: 'a'.repeat(40), elf_sha256: D1 });
    const report = await post('pilotreports', writer, { engagement_id: eng.id, document: R1 });
    return { id, base, owner, writer, eng, report, staffConsent: staff };
  }

  before(async () => {
    w = world();
    admin = await w.staff('admin@staff.test', 'staff_admin');
    a = await tenant('alpha');
    b = await tenant('bravo');
    ownerA = a.owner; writerA = a.writer; ownerB = b.owner;
    staffConsent = a.staffConsent;
  });

  test('only a signed-in staff administrator with a second factor invites a reviewer, and never another administrator', async () => {
    assert.equal((await w.call('POST', '/v1/staff/accounts', undefined, { email: 'r@staff.test', role: 'staff_reviewer' }))[0], 401);
    for (const who of [ownerA, writerA]) assert.equal((await call('POST', '/v1/staff/accounts', who, { email: 'r@staff.test', role: 'staff_reviewer' }))[0], 403);
    const other = await w.staff('other-reviewer@staff.test', 'staff_reviewer');
    await w.signIn(other);
    assert.equal((await call('POST', '/v1/staff/accounts', other, { email: 'r@staff.test', role: 'staff_reviewer' }))[0], 403, 'a reviewer cannot invite');
    await w.signIn(admin);
    assert.equal((await call('POST', '/v1/staff/accounts', admin, { email: 'r@staff.test', role: 'staff_admin' }))[0], 400, 'never a second administrator');
    assert.equal((await call('POST', '/v1/staff/accounts', admin, { email: 'r@staff.test', role: 'staff_reviewer', extra: 1 }))[0], 400);
    assert.equal((await call('POST', '/v1/staff/accounts', admin, { email: 'real@example.com', role: 'staff_reviewer' }))[0], 400, 'synthetic addresses only');
    const [status, made] = await call('POST', '/v1/staff/accounts', admin, { email: 'reviewer@staff.test', role: 'staff_reviewer' });
    assert.equal(status, 201);
    assert.deepEqual([made.role, made.status], ['staff_reviewer', 'invited']);
    assert.ok(!JSON.stringify(made).match(/token/i), 'the invitation goes out of band, never back to the inviter');
    assert.equal(w.outbox.at(-1).email, 'reviewer@staff.test');
    reviewer = await w.signIn(await w.enroll(w.outbox.at(-1)));
    reviewer.id = made.account_id;
    assert.equal((await call('GET', '/v1/session', reviewer))[1].role, 'staff_reviewer');
    // The same address again is not a second account.
    assert.equal((await call('POST', '/v1/staff/accounts', admin, { email: 'reviewer@staff.test', role: 'staff_reviewer' }))[0], 409);
    const trail = (await w.ok('GET', '/v1/audit', admin.token)).items;
    assert.ok(trail.some(e => e.resource_type === 'staffaccount' && e.action === 'create'), 'the invitation is on the record');
  });

  test('a reviewer who is not assigned sees and can do nothing in the engagement', async () => {
    nothing(await call('GET', `${a.base}/engagements`, reviewer));
    nothing(await call('GET', `${a.base}/pilotreports`, reviewer));
    for (const path of [`pilotreports/${a.report.id}`, `engagements/${a.eng.id}`, `evidence/${a.report.evidence_id}`]) {
      assert.ok([403, 404].includes((await call('GET', `${a.base}/${path}`, reviewer))[0]), path);
    }
    const key = a.report.report.findings[0].key;
    const attempt = await call('POST', `${a.base}/reviews`, reviewer, { engagement_id: a.eng.id, evidence_id: a.report.evidence_id, pilot_report_id: a.report.id,
      finding_key: key, disposition: 'confirmed', note: 'x' });
    assert.ok([403, 404].includes(attempt[0]), `a review by an unassigned reviewer: ${attempt[0]}`);
    assert.equal((await w.ok('GET', `${a.base}/reviews`, ownerA.token)).items.length, 0);
  });

  test('assigned, but without staff_review consent, a reviewer still sees nothing; consent opens it, and revoking closes it at once', async () => {
    await w.ok('PUT', `${a.base}/engagements/${a.eng.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
    await w.ok('PATCH', `${a.base}/consents/${staffConsent.id}`, ownerA.token, { status: 'revoked' });
    await w.signIn(reviewer);
    nothing(await call('GET', `${a.base}/engagements`, reviewer));
    nothing(await call('GET', `${a.base}/pilotreports`, reviewer));
    const key = a.report.report.findings[0].key;
    const review = body => call('POST', `${a.base}/reviews`, reviewer, { engagement_id: a.eng.id, evidence_id: a.report.evidence_id, pilot_report_id: a.report.id, finding_key: key, disposition: 'confirmed', note: 'n', ...body });
    assert.ok([403, 404].includes((await review())[0]));
    await w.ok('POST', `${a.base}/consents`, ownerA.token, { engagement_id: a.eng.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
    assert.equal((await call('GET', `${a.base}/engagements`, reviewer))[1].items.length, 1);
    assert.equal((await call('GET', `${a.base}/pilotreports`, reviewer))[1].items.length, 1);
    const made = await review();
    assert.equal(made[0], 201);
    finding = made[1];
    const consents = (await w.ok('GET', `${a.base}/consents`, ownerA.token)).items.filter(c => c.purpose === 'staff_review' && c.status === 'active');
    for (const c of consents) await w.ok('PATCH', `${a.base}/consents/${c.id}`, ownerA.token, { status: 'revoked' });
    nothing(await call('GET', `${a.base}/reviews`, reviewer)); // withdrawn consent closes access at once
    assert.ok([403, 404].includes((await review())[0]));
    // What was recorded stays recorded.
    assert.equal((await w.ok('GET', `${a.base}/reviews/${finding.id}`, ownerA.token)).id, finding.id);
    await w.ok('POST', `${a.base}/consents`, ownerA.token, { engagement_id: a.eng.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
  });

  test('assigned to one organization\'s engagement, a reviewer finds nothing of another organization, by list or by identifier', async () => {
    await w.signIn(reviewer);
    for (const path of ['engagements', 'pilotreports', 'reviews', 'evidence']) {
      const [status, payload] = await call('GET', `${b.base}/${path}`, reviewer);
      assert.ok([403, 404].includes(status), `${path}: ${status}`);
      assert.equal(payload.items, undefined);
    }
    assert.equal((await call('GET', `${b.base}/pilotreports/${b.report.id}`, reviewer))[0], 404);
    // Nor can an identifier of B be reached through A's path.
    assert.equal((await call('GET', `${a.base}/pilotreports/${b.report.id}`, reviewer))[0], 404);
    const cross = await call('POST', `${a.base}/reviews`, reviewer, { engagement_id: b.eng.id, evidence_id: b.report.evidence_id, pilot_report_id: b.report.id,
      finding_key: b.report.report.findings[0].key, disposition: 'confirmed', note: 'x' });
    assert.ok([403, 404].includes(cross[0]), `${cross[0]}`);
    assert.equal((await w.ok('GET', `${b.base}/reviews`, ownerB.token)).items.length, 0, 'nothing was written to B');
    // An owner of A cannot read B either.
    assert.equal((await call('GET', `${b.base}/pilotreports`, ownerA))[0], 404);
  });

  test('a reviewer\'s decisions are on the record with who, when and why; the reviewer cannot change a customer\'s records', async () => {
    await w.signIn(reviewer);
    assert.equal(finding.reviewer_id, reviewer.id);
    assert.ok(finding.created_at > 0 && finding.note);
    for (const [method, path, body] of [['POST', 'pilotreports', { engagement_id: a.eng.id, document: R1 }], ['POST', 'remediations', { engagement_id: a.eng.id, review_id: finding.id, note: 'x' }],
      ['POST', 'revisions', { engagement_id: a.eng.id, source_revision: 'z', elf_sha256: 'e'.repeat(64) }], ['PATCH', `engagements/${a.eng.id}`, { status: 'closed' }],
      ['POST', 'consents', { engagement_id: a.eng.id, purpose: 'staff_review', expires_at: w.now() + 1000 }]]) {
      assert.equal((await call(method, `${a.base}/${path}`, reviewer, body))[0], 403, path);
    }
    const trail = (await w.ok('GET', `${a.base}/audit`, ownerA.token)).items;
    assert.ok(trail.some(e => e.action === 'create' && e.resource_type === 'review' && e.outcome === 'allowed'), 'the review is audited');
    assert.ok(trail.some(e => e.outcome === 'denied' || e.outcome === 'rejected'), 'refusals are audited too');
  });

  test('the reviewer\'s page lists only what they are assigned, what waits, and their decisions; it needs a reviewer with a second factor', async () => {
    assert.equal((await w.call('GET', '/v1/staff/assignments'))[0], 401);
    for (const who of [ownerA, writerA, admin]) assert.equal((await call('GET', '/v1/staff/assignments', who))[0], 403, 'not a reviewer');
    await w.signIn(reviewer);
    const [status, page] = await call('GET', '/v1/staff/assignments', reviewer);
    assert.equal(status, 200);
    assert.deepEqual(page.items.map(i => i.engagement.id), [a.eng.id], 'organization B\'s engagement is not there');
    const [mine] = page.items;
    assert.equal(mine.organization_id, a.id);
    assert.deepEqual(mine.waiting, [], 'the only finding was reviewed in the earlier test');
    assert.equal(mine.decisions.length, 1);
    assert.deepEqual([mine.decisions[0].kind, mine.decisions[0].by, mine.decisions[0].reviewer_email, mine.decisions[0].why.length > 0],
      ['review', reviewer.id, 'reviewer@staff.test', true]);
    assert.ok(!JSON.stringify(page).match(/score|percent|coverage/i), 'no score anywhere');
    // A later report that still lists the finding waits for its own decision.
    const again = await call('POST', `${a.base}/pilotreports`, writerA, { engagement_id: a.eng.id, document: JSON.parse(readFileSync(new URL('../pilot/fixtures/pilot-report-unchanged.json', import.meta.url), 'utf8')) });
    assert.equal(again[0], 201);
    const fresh = (await call('GET', '/v1/staff/assignments', reviewer))[1].items[0];
    assert.deepEqual(fresh.waiting.map(x => [x.kind, x.pilot_report_id, x.finding_key]), [['review', again[1].id, a.report.report.findings[0].key]]);
    // Another reviewer, not assigned, sees an empty page, and an unassigned engagement of the same organization is not listed.
    const other = await w.staff('second-reviewer@staff.test', 'staff_reviewer');
    await w.signIn(other);
    assert.deepEqual((await call('GET', '/v1/staff/assignments', other))[1].items, []);
    // Withdrawn consent removes the engagement and its decisions at once.
    const consents = (await w.ok('GET', `${a.base}/consents`, ownerA.token)).items.filter(c => c.purpose === 'staff_review' && c.status === 'active');
    for (const c of consents) await w.ok('PATCH', `${a.base}/consents/${c.id}`, ownerA.token, { status: 'revoked' });
    assert.deepEqual((await call('GET', '/v1/staff/assignments', reviewer))[1].items, []);
  });

  test('no second factor, no reviewer session: a wrong or missing one-time code is refused, and a customer session is not a reviewer\'s', async () => {
    const attempt = body => w.call('POST', '/v1/staff/sessions', undefined, { email: 'reviewer@staff.test', password: 'p'.repeat(24), ...body });
    assert.equal((await attempt({ totp: '000000' }))[0], 401);
    assert.equal((await attempt({}))[0], 400, 'the code is required');
    assert.equal((await w.call('POST', '/v1/staff/sessions', undefined, { email: 'owner@alpha.test', password: 'p'.repeat(24), totp: '000000' }))[0], 401, 'a customer address is not staff');
  });

  test('staff account lifecycle: list, disable, never oneself or the last administrator, sessions end at once', async () => {
    await w.signIn(admin);
    const [status, listed] = await call('GET', '/v1/staff/accounts', admin);
    assert.equal(status, 200);
    assert.ok(listed.items.some(i => i.email === 'reviewer@staff.test' && i.role === 'staff_reviewer' && i.status === 'active'));
    assert.ok(!JSON.stringify(listed).match(/password|secret|totp|token|recovery/i), 'only who and where each stands');
    for (const who of [ownerA, writerA, reviewer]) assert.equal((await call('GET', '/v1/staff/accounts', who))[0], 403);
    assert.equal((await call('PATCH', `/v1/staff/accounts/${admin.id}`, admin, { status: 'disabled' }))[0], 409, 'not oneself (and not the last administrator)');
    assert.equal((await call('PATCH', '/v1/staff/accounts/acc_0000000000000000', admin, { status: 'disabled' }))[0], 404);
    assert.equal((await call('PATCH', `/v1/staff/accounts/${reviewer.id}`, admin, { status: 'enabled' }))[0], 400);
    assert.equal((await call('PATCH', `/v1/staff/accounts/${reviewer.id}`, reviewer, { status: 'disabled' }))[0], 403);
    // A customer account is not a staff account, whatever its identifier.
    const customerId = (await call('GET', '/v1/session', ownerA))[1].account_id;
    assert.equal((await call('PATCH', `/v1/staff/accounts/${customerId}`, admin, { status: 'disabled' }))[0], 404);
    await w.signIn(reviewer);
    assert.equal((await call('GET', '/v1/staff/assignments', reviewer))[0], 200);
    const [done, made] = await call('PATCH', `/v1/staff/accounts/${reviewer.id}`, admin, { status: 'disabled' });
    assert.deepEqual([done, made.status], [200, 'disabled']);
    assert.equal((await call('GET', '/v1/staff/assignments', reviewer))[0], 401, 'the open session ends at once');
    assert.equal((await w.call('POST', '/v1/staff/sessions', undefined, { email: 'reviewer@staff.test', password: 'synthetic-password-only', totp: w.code(reviewer.secret, 1) }))[0], 401);
    await w.ok('POST', `${a.base}/consents`, ownerA.token, { engagement_id: a.eng.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
    assert.equal((await call('PUT', `${a.base}/engagements/${a.eng.id}/reviewers`, admin, { reviewer_ids: [reviewer.id] }))[0], 400, 'a disabled reviewer cannot be assigned');
    const trail = (await w.ok('GET', '/v1/audit', admin.token)).items;
    assert.ok(trail.some(e => e.resource_type === 'staffaccount' && e.action === 'update'));
    const again = await call('POST', '/v1/staff/accounts', admin, { email: 'reviewer@staff.test', role: 'staff_reviewer' });
    assert.equal(again[0], 201, 'a disabled address is invited afresh, as a new account');
    assert.notEqual(again[1].account_id, reviewer.id);
  });
});
