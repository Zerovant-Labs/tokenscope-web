// WEB16: the engagement workspace against the customer service, started here with
// synthetic data. It is separate from web.html and its bundle.
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
// Unbroken text is the hardest to fit on a narrow screen.
const LONG_TITLE = `Synthetic escrow ${'e'.repeat(90)}`;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor(Date.now() / 30_000) + ahead);

let service;
let server;
let origin;
let organization;
const users = {};

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ deliver: message => outbox.push(message) });
  server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
  async function enroll(message) {
    const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, secret: totp_secret };
  }
  // A code works once, so each sign-in here and in the tests uses the next one.
  async function signIn(user, route, extra) {
    const { token } = await call('POST', route, undefined, { email: user.email, password: PASSWORD, totp: code(user.secret, 1), ...extra });
    return token;
  }
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await signIn(await enroll(outbox.at(-1)), '/v1/staff/sessions');
  organization = (await call('POST', '/v1/organizations', admin, { name: `<img src=x onerror="window.__injected=1">${'w'.repeat(120)}` })).id;
  const base = `/v1/organizations/${organization}`;
  await call('POST', `${base}/memberships`, admin, { email: 'owner@tenant.test', role: 'owner' });
  const owner = await enroll(outbox.at(-1));
  const token = await signIn(owner, '/v1/sessions', { organization_id: organization });
  // The first owner has used its code for setup, so tests sign in as a second one.
  for (const role of ['owner', 'member', 'viewer']) {
    await call('POST', `${base}/memberships`, token, { email: `${role}-ui@tenant.test`, role });
    users[role] = await enroll(outbox.at(-1));
  }
  const engagement = await call('POST', `${base}/engagements`, token, { title: LONG_TITLE, authorization_reference: 'synthetic-auth-1',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 1000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${engagement.id}`, token, { status: 'active' });
  await call('POST', `${base}/consents`, token, { engagement_id: engagement.id, purpose: 'import_evidence', expires_at: Date.now() + 3_600_000 });
  await call('POST', `${base}/revisions`, token, { engagement_id: engagement.id, source_revision: 'synthetic-r1', elf_sha256: 'a'.repeat(64) });

  // A second, closed engagement with a review, a submitted fix and a withdrawn consent.
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  const reviewer = await enroll(outbox.at(-1));
  const reviewerToken = await signIn(reviewer, '/v1/staff/sessions');
  const reviewerId = (await call('GET', '/v1/session', reviewerToken)).account_id;
  const reviewed = await call('POST', `${base}/engagements`, token, { title: 'Reviewed synthetic', authorization_reference: 'synthetic-auth-2',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 1000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${reviewed.id}`, token, { status: 'active' });
  const consent = purpose => call('POST', `${base}/consents`, token, { engagement_id: reviewed.id, purpose, expires_at: Date.now() + 3_600_000 });
  const imports = await consent('import_evidence');
  await consent('staff_review');
  const revision = await call('POST', `${base}/revisions`, token, { engagement_id: reviewed.id, source_revision: 'synthetic-r2', elf_sha256: 'b'.repeat(64) });
  const evidence = await call('POST', `${base}/evidence`, token, { engagement_id: reviewed.id, revision_id: revision.id,
    kind: 'report', artifact_sha256: 'c'.repeat(64), size_bytes: 10 });
  await service.handle({ method: 'PUT', path: `${base}/engagements/${reviewed.id}/reviewers`, token: admin, body: { reviewer_ids: [reviewerId] } });
  const review = await call('POST', `${base}/reviews`, reviewerToken, { engagement_id: reviewed.id, evidence_id: evidence.id,
    disposition: 'confirmed', note: 'synthetic finding' });
  const fix = await call('POST', `${base}/remediations`, token, { engagement_id: reviewed.id, review_id: review.id, note: 'synthetic fix' });
  await call('PATCH', `${base}/remediations/${fix.id}`, token, { status: 'fix_submitted' });
  await call('PATCH', `${base}/consents/${imports.id}`, token, { status: 'revoked' });
  await call('PATCH', `${base}/engagements/${reviewed.id}`, token, { status: 'closed' });
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});

async function signInAs(page, role) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID').fill(organization);
  await page.getByLabel('Email').fill(users[role].email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(users[role].secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('a member sees scope, consent and inventory, submits evidence and signs out', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'member');
  await expect(page.getByText('Signed in with the member role.')).toBeVisible();
  // Recorded text is shown as text.
  await expect(page.getByRole('heading', { level: 2 }).first()).toContainText('<img src=x');
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).press('Enter');
  const view = page.locator('#engagement');
  await expect(view).toContainText('synthetic-auth-1');
  await expect(view).toContainText('In force until');
  await expect(view).toContainText('Not given');
  await expect(view).toContainText('synthetic-r1');
  await expect(view).toContainText('No evidence has been submitted.');
  await expect(view).toContainText('That does not show the evidence was accepted.');
  await page.getByLabel('File').setInputFiles({ name: 'campaign.json', mimeType: 'application/json', buffer: Buffer.from('{"synthetic":true}') });
  await page.getByRole('button', { name: 'Submit evidence' }).click();
  await expect(page.getByRole('status')).toHaveText('Evidence submitted and its file stored.');
  await expect(view).toContainText('a8198524f58e72b5');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, '']);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(page.locator('#engagement')).toBeEmpty();
  expect(errors).toEqual([]);
});

test('a viewer reads but is offered no submission, and a wrong code is refused', async ({ page }) => {
  await signInAs(page, 'viewer');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  await expect(page.locator('#engagement')).toContainText('synthetic-r1');
  await expect(page.getByRole('button', { name: 'Submit evidence' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Organization ID').fill(organization);
  await page.getByLabel('Email').fill(users.viewer.email);
  await page.getByLabel('Password').fill('not-the-password-here');
  await page.getByLabel('One-time code').fill('000000');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('status')).toHaveText('Not signed in: authentication failed');
});

test('a reviewed engagement shows the review, its retest status and withdrawn consent', async ({ page }) => {
  await signInAs(page, 'owner');
  await page.getByRole('button', { name: 'Reviewed synthetic (closed)' }).click();
  const view = page.locator('#engagement');
  await expect(view.getByRole('row', { name: /synthetic finding/ })).toContainText('Fix submitted: awaiting retest');
  await expect(view.getByRole('row', { name: /Importing evidence/ })).toContainText('Revoked');
  await expect(view.getByRole('row', { name: /Staff review/ })).toContainText('In force until');
  await expect(page.getByRole('button', { name: 'Submit evidence' })).toHaveCount(0);
});
