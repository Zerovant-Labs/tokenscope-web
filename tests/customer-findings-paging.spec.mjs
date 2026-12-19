// A finding with more retest decisions than the service sends with it, and an engagement with more evidence than one dropdown page, are
// read in full a page at a time on request. Nothing is loaded in full up front.
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
let skew = -600_000;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor((Date.now() + skew) / 30_000) + ahead);
let service, server, origin, organization, user;

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ now: () => Date.now() + skew, deliver: m => outbox.push(m) });
  server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
  const enroll = async message => {
    const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, secret: totp_secret };
  };
  const signIn = async (who, route, extra) => (await call('POST', route, undefined, { email: who.email, password: PASSWORD, totp: code(who.secret, 1), ...extra })).token;
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await signIn(await enroll(outbox.at(-1)), '/v1/staff/sessions');
  organization = (await call('POST', '/v1/organizations', admin, { name: 'Findings paging organization' })).id;
  const base = `/v1/organizations/${organization}`;
  await call('POST', `${base}/memberships`, admin, { email: 'first@tenant.test', role: 'owner' });
  const first = await enroll(outbox.at(-1));
  const token = await signIn(first, '/v1/sessions', { organization_id: organization });
  await call('POST', `${base}/memberships`, token, { email: 'second@tenant.test', role: 'owner' });
  user = await enroll(outbox.at(-1));
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  const reviewer = await enroll(outbox.at(-1));
  const reviewerToken = await signIn(reviewer, '/v1/staff/sessions');
  const reviewerId = (await call('GET', '/v1/session', reviewerToken)).account_id;
  const engagement = await call('POST', `${base}/engagements`, token, { title: 'Paged findings', authorization_reference: 'synthetic-paging',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 86_400_000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${engagement.id}`, token, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) {
    await call('POST', `${base}/consents`, token, { engagement_id: engagement.id, purpose, expires_at: Date.now() + 3_600_000 });
  }
  const revision = await call('POST', `${base}/revisions`, token, { engagement_id: engagement.id, source_revision: 'synthetic-p1', elf_sha256: 'a'.repeat(64) });
  const records = [];
  // 130 evidence records: more than the 100 one dropdown page holds.
  for (let i = 0; i < 130; i += 1) {
    records.push(await call('POST', `${base}/evidence`, token, { engagement_id: engagement.id, revision_id: revision.id, kind: 'campaign',
      artifact_sha256: i.toString(16).padStart(64, '0'), size_bytes: 10 }));
  }
  await service.handle({ method: 'PUT', path: `${base}/engagements/${engagement.id}/reviewers`, token: admin, body: { reviewer_ids: [reviewerId] } });
  const finding = await call('POST', `${base}/reviews`, reviewerToken, { engagement_id: engagement.id, evidence_id: records[0].id, disposition: 'confirmed', note: 'many retests' });
  const fix = await call('POST', `${base}/remediations`, token, { engagement_id: engagement.id, review_id: finding.id, note: 'fix' });
  await call('PATCH', `${base}/remediations/${fix.id}`, token, { evidence_id: records[0].id, status: 'fix_submitted' });
  for (let i = 1; i <= 60; i += 1) {
    await call('POST', `${base}/retests`, reviewerToken, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'inconclusive', rationale: `decision ${i}` });
  }
  skew = 0;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  service.close();
});

test('earlier retest decisions and older evidence are fetched on request', async ({ page }) => {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(user.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Paged findings (active)' }).press('Enter');
  const view = page.locator('#engagement');
  const decisions = view.getByRole('region', { name: 'Retest decisions' });
  await expect(decisions.locator('tbody tr')).toHaveCount(50);
  await expect(decisions.getByRole('cell', { name: 'decision 1', exact: true })).toHaveCount(0);
  await view.getByRole('button', { name: /Show the remaining 10 rows of Retest decisions/ }).click();
  await expect(decisions.locator('tbody tr')).toHaveCount(60);
  await expect(decisions.getByRole('cell', { name: 'decision 1', exact: true })).toHaveCount(1);

  // The evidence choices are the latest 100; older ones come on request and the dropdown ends with the full count.
  const evidence = view.getByLabel('Remediation evidence');
  await expect(evidence.locator('option')).toHaveCount(102); // none, the fix's own (older) evidence and the latest 100
  await view.getByRole('button', { name: /Show older evidence \(30 more\)/ }).click();
  await expect(evidence.locator('option')).toHaveCount(131);
  await expect(evidence.locator('option:checked')).toHaveCount(1);
  expect(await evidence.inputValue()).not.toBe('');
  await expect(view.getByRole('button', { name: /Show older evidence/ })).toHaveCount(0);
});
