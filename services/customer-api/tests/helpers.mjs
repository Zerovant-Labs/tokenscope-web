import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after } from 'node:test';
import { createService } from '../src/server.mjs';
import { AuthError, totpAt, POLICY } from '../src/identity.mjs';

export const PASSWORD = 'synthetic-password-only';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const contentOf = name => Buffer.from(`${name} synthetic artifact\n`.repeat(40));

const services = [];
after(() => services.splice(0).forEach(service => service.close()));

// A service with a clock the test moves and an outbox in place of mail.
export function world({ monitoring = false, startAt = 1_800_000_000_000, ...options } = {}) {
  let time = startAt;
  const outbox = [];
  const service = createService({ ...options, now: () => time, deliver: message => outbox.push(message) });
  services.push(service);
  const advance = ms => { time += ms; };
  const now = () => time;

  // Returns [status, payload], with thrown errors mapped as the HTTP layer maps them.
  async function call(method, path, token, body) {
    // A query string in the path is parsed as the HTTP layer parses it.
    const [bare, search = ''] = path.split('?');
    try {
      return await service.handle({ method, path: bare, token, body, query: Object.fromEntries(new URLSearchParams(search)) });
    } catch (error) {
      const status = error instanceof AuthError ? 401 : error.status;
      if (!status) throw error;
      return [status, { error: error.message }];
    }
  }
  async function ok(method, path, token, body) {
    const [status, payload] = await call(method, path, token, body);
    assert.ok(status < 300, `${method} ${path}: ${status} ${payload?.error}`);
    return payload;
  }

  const code = (secret, offset = 0) => totpAt(secret, Math.floor(time / POLICY.totpStepMs) + offset);

  async function enroll(message) {
    const { enrollment_id, totp_secret } = await ok('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    const { account_id, recovery_codes } = await ok('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, organizationId: message.organizationId, secret: totp_secret, id: account_id, recovery: recovery_codes };
  }
  async function signIn(user) {
    advance(POLICY.totpStepMs * 2); // each code works once
    const path = user.organizationId ? '/v1/sessions' : '/v1/staff/sessions';
    const body = { email: user.email, password: PASSWORD, totp: code(user.secret) };
    if (user.organizationId) body.organization_id = user.organizationId;
    user.token = (await ok('POST', path, undefined, body)).token;
    return user;
  }
  async function staff(email, staffRole) {
    service.identity.invite({ email, staffRole });
    return signIn(await enroll(outbox.at(-1)));
  }
  async function member(by, organizationId, email, role) {
    await ok('POST', `/v1/organizations/${organizationId}/memberships`, by.token, { email, role });
    return signIn(await enroll(outbox.at(-1)));
  }

  // One organization with every kind of record.
  async function tenant(admin, reviewer, name) {
    const { id } = await ok('POST', '/v1/organizations', admin.token, { name });
    const base = `/v1/organizations/${id}`;
    // The same addresses in every tenant: accounts must stay unrelated.
    const owner = await member(admin, id, 'owner@tenant.test', 'owner');
    const writer = await member(owner, id, 'member@tenant.test', 'member');
    const viewer = await member(owner, id, 'viewer@tenant.test', 'viewer');
    for (const user of [admin, reviewer, owner, writer]) await signIn(user);
    const post = (collection, user, body) => ok('POST', `${base}/${collection}`, user.token, body);
    const records = {};
    records.memberships = (await ok('GET', `${base}/memberships`, owner.token)).items[0];
    records.engagements = await post('engagements', owner, { title: `${name} engagement`, authorization_reference: 'synthetic-auth-1',
      target_program_id: '11111111111111111111111111111111', not_before: now() - 1000, not_after: now() + 30 * 86_400_000 });
    const engagement_id = records.engagements.id;
    await ok('PATCH', `${base}/engagements/${engagement_id}`, owner.token, { status: 'active' });
    records.consents = await post('consents', owner, { engagement_id, purpose: 'import_evidence', expires_at: now() + 86_400_000 });
    const reviewConsent = await post('consents', owner, { engagement_id, purpose: 'staff_review', expires_at: now() + 86_400_000 });
    records.revisions = await post('revisions', writer, { engagement_id, source_revision: 'a'.repeat(40), elf_sha256: 'b'.repeat(64) });
    records.profiles = await post('profiles', writer, { engagement_id, profile_id: 'synthetic', profile_version: '1', declaration_sha256: 'c'.repeat(64) });
    records.evidence = await post('evidence', writer, { engagement_id, revision_id: records.revisions.id,
      profile_record_id: records.profiles.id, kind: 'campaign', artifact_sha256: sha256(contentOf(name)), size_bytes: contentOf(name).length });
    await ok('PUT', `${base}/evidence/${records.evidence.id}/content`, writer.token, contentOf(name));
    await ok('PUT', `${base}/engagements/${engagement_id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
    records.reviews = await post('reviews', reviewer, { engagement_id, evidence_id: records.evidence.id, disposition: 'confirmed', note: `${name} review` });
    const fix = await post('remediations', writer, { engagement_id, review_id: records.reviews.id, note: 'synthetic fix' });
    records.remediations = await ok('PATCH', `${base}/remediations/${fix.id}`, writer.token, { evidence_id: records.evidence.id, status: 'fix_submitted' });
    records.retests = await post('retests', reviewer, { engagement_id, remediation_id: fix.id, decision: 'inconclusive', rationale: 'synthetic retest' });
    // WEB17, only when asked for: one of Scan's synthetic events, its acknowledgment, and the owner's notice settings.
    if (monitoring) {
      const sample = JSON.parse(readFileSync(new URL('../../../tests/fixtures/monitoring/events.json', import.meta.url), 'utf8')).events[1];
      records.monitorevents = await post('monitorevents', writer, { engagement_id, event: sample });
      records.acknowledgments = await post('acknowledgments', writer, { monitor_event_id: records.monitorevents.id });
      records.preferences = await post('preferences', owner, { engagement_id, kinds: ['metadata_changed'] });
    }
    records.subscriptions = await post('subscriptions', admin, { plan: 'evaluation' });
    return { id, base, name, owner, writer, viewer, records, reviewConsent };
  }

  async function twoTenants() {
    const admin = await staff('admin@staff.test', 'staff_admin');
    const reviewer = await staff('reviewer@staff.test', 'staff_reviewer');
    const otherReviewer = await staff('other@staff.test', 'staff_reviewer');
    const a = await tenant(admin, reviewer, 'alpha');
    const b = await tenant(admin, otherReviewer, 'bravo');
    for (const user of [admin, reviewer, otherReviewer, a.owner, a.writer, a.viewer, b.owner, b.writer, b.viewer]) await signIn(user);
    // Grants are short-lived, so they are issued after the clock has stopped moving.
    for (const t of [a, b]) {
      const { token, ...held } = await ok('POST', `${t.base}/grants`, t.owner.token, { evidence_id: t.records.evidence.id });
      Object.assign(t, { downloadToken: token });
      t.records.grants = held;
    }
    return { admin, reviewer, otherReviewer, a, b };
  }

  return { service, outbox, advance, now, call, ok, code, enroll, signIn, staff, member, twoTenants };
}
