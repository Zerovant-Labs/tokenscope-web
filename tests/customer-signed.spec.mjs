// A signed report and Scan's signed monitor delivery in the workspace: the owner registers signers, loads a signed envelope (shown as
// authenticated) and a tampered one (refused), registers a subscription, a delivery arrives and raises a retest request that a person approves.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { contentSha256, deliveryId, secretFrom, signBody } from '../services/customer-api/src/monitor-receiver.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';
import { signedPair } from '../services/customer-api/pilot/signing.mjs';

const PASSWORD = 'synthetic-password-only';
const FIX = fileURLToPath(new URL('../services/customer-api/', import.meta.url));
const read = file => JSON.parse(readFileSync(`${FIX}${file}`, 'utf8'));
const first = read('pilot/fixtures/pilot-report-1.json');
const pair = signedPair(first, read('pilot/fixtures/pilot-report-2.json'));
const secret = secretFrom(readFileSync(`${FIX}monitor/synthetic-secret.txt`));
const sample = read('monitor/event-envelope.json');
let skew = -600_000;
const code = (s, ahead = 0) => totpAt(s, Math.floor((Date.now() + skew) / 30_000) + ahead);
let service, server, origin, organization, owner;
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ now: () => Date.now() + skew, deliver: m => outbox.push(m), monitorSecret: secret });
  server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  const enroll = async message => {
    const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, secret: totp_secret };
  };
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await enroll(outbox.at(-1));
  const token = (await call('POST', '/v1/staff/sessions', undefined, { email: admin.email, password: PASSWORD, totp: code(admin.secret, 1) })).token;
  organization = (await call('POST', '/v1/organizations', token, { name: 'Signed synthetic organization' })).id;
  await call('POST', `/v1/organizations/${organization}/memberships`, token, { email: 'first@tenant.test', role: 'owner' });
  const firstOwner = await enroll(outbox.at(-1));
  const t = (await call('POST', '/v1/sessions', undefined, { organization_id: organization, email: firstOwner.email, password: PASSWORD, totp: code(firstOwner.secret, 1) })).token;
  await call('POST', `/v1/organizations/${organization}/memberships`, t, { email: 'signed-owner@tenant.test', role: 'owner' });
  owner = await enroll(outbox.at(-1));
  const e = await call('POST', `/v1/organizations/${organization}/engagements`, t, { title: 'Signed synthetic engagement', authorization_reference: 'synthetic-signed',
    target_program_id: first.report.scope.program_id, not_before: Date.now() + skew - 1000, not_after: Date.now() + skew + 30 * 86_400_000 });
  await call('PATCH', `/v1/organizations/${organization}/engagements/${e.id}`, t, { status: 'active' });
  await call('POST', `/v1/organizations/${organization}/consents`, t, { engagement_id: e.id, purpose: 'import_evidence', expires_at: Date.now() + skew + 86_400_000 });
  await call('POST', `/v1/organizations/${organization}/revisions`, t, { engagement_id: e.id, source_revision: '1'.repeat(40), elf_sha256: first.report.observed_program_sha256 });
  skew = 0;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});
const file = (name, value) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });

test('signers, a signed report, a refused tampered one, a signed delivery and a retest request a person approves', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(owner.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: /Signed synthetic engagement/ }).click();
  const pilot = page.getByRole('region', { name: 'Pilot reports' });
  // Without registered signers a signed report is refused, and nothing is kept.
  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles(file('signed.json', pair.first));
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.getByRole('alert')).toContainText('unknown_key');
  await expect(pilot).toContainText('No pilot report has been loaded.');
  await pilot.getByLabel('Trusted signers (JSON)').setInputFiles(file('signers.json', pair.signers));
  await pilot.getByRole('button', { name: 'Register signers' }).click();
  await expect(page.getByRole('status')).toHaveText('Signers registered.');
  const tampered = structuredClone(pair.first); tampered.payload.rendered = 'changed after signing';
  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles(file('tampered.json', tampered));
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.getByRole('alert')).toContainText('payload digest mismatch'.replace(' digest mismatch', '_digest_mismatch'));
  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles(file('signed.json', pair.first));
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.getByRole('status')).toHaveText('Pilot report loaded.');
  const report = page.getByRole('region', { name: 'Pilot report 1' });
  await expect(report.getByRole('row', { name: /Origin of this report/ })).toContainText('Authenticated: signed by Synthetic Publisher with key synthetic-publisher-2026a');
  await expect(report.getByRole('row', { name: /Origin of this report/ })).toContainText('does not show that the key belongs to a real publisher');

  // Scan's delivery: registered subscription, a signed POST, the event and its retest request.
  const monitoring = page.getByRole('region', { name: 'Program monitoring' });
  await monitoring.getByLabel('Subscription ID').fill('sub-ui-1');
  await monitoring.getByRole('button', { name: 'Register subscription' }).click();
  await expect(page.getByRole('status')).toHaveText('Subscription registered.');
  const event = { ...structuredClone(sample.event), subscription: 'sub-ui-1', sequence: 1, address: first.report.scope.program_id };
  const envelope = { ...sample, delivery_id: deliveryId(event), content_sha256: contentSha256(event), event };
  const body = Buffer.from(JSON.stringify(envelope));
  const reply = await fetch(`${origin}/v1/monitor/deliveries`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-TokenScope-Signature': signBody(secret, body) } });
  expect([reply.status, (await reply.json()).status]).toEqual([200, 'accepted']);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(monitoring.getByRole('region', { name: 'Delivery from Scan' })).toContainText('sub-ui-1');
  await expect(monitoring.getByRole('region', { name: 'Delivery from Scan' })).toContainText('Stale');
  const requests = monitoring.getByRole('region', { name: 'Retest requests from monitoring' });
  await expect(requests).toContainText('Waiting for a person');
  await requests.getByRole('button', { name: /^Approve the retest request/ }).click();
  await expect(page.getByRole('status')).toHaveText('Retest request approved.');
  await expect(requests).toContainText('Approved: nothing was run');
  await expect(requests).toContainText('signed-owner@tenant.test');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
