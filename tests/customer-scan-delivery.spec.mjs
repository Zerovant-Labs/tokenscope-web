// Scan's REAL sender (tokenscope-scan-monitor deliver) against this service's receiver, then the owner looks at the result in the workspace:
// the events, their sequence, freshness and where each came from. On demand: set SCAN_MONITOR_BIN to a built sender and SCAN_FIXTURES to
// Scan's fixtures/monitoring directory; skipped otherwise (CI does not build Scan). Synthetic data and loopback only.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { secretFrom } from '../services/customer-api/src/monitor-receiver.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const BIN = process.env.SCAN_MONITOR_BIN;
const FIXTURES = process.env.SCAN_FIXTURES;
test.skip(!BIN || !FIXTURES, 'SCAN_MONITOR_BIN and SCAN_FIXTURES are not set');

const PASSWORD = 'synthetic-password-only';
let dir, service, server, origin, organization, owner, engagement;
const code = (s, ahead = 0) => totpAt(s, Math.floor(Date.now() / 30_000) + ahead);
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
const sender = (extra = []) => new Promise(resolve => {
  const child = spawn(BIN, ['deliver', '--state', join(dir, 'state.json'), '--consumer', 'web-local', '--url', `${origin}/v1/monitor/deliveries`, '--secret-file', join(dir, 'secret'), ...extra]);
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.on('close', status => resolve({ status, json: JSON.parse(out || 'null') }));
});

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scan-ui-'));
  copyFileSync(join(FIXTURES, 'synthetic-secret.txt'), join(dir, 'secret'));
  chmodSync(join(dir, 'secret'), 0o600);
  copyFileSync(join(FIXTURES, 'state.json'), join(dir, 'state.json'));
  const outbox = [];
  service = createService({ deliver: m => outbox.push(m), monitorSecret: secretFrom(readFileSync(join(dir, 'secret'))) });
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
  const staff = (await call('POST', '/v1/staff/sessions', undefined, { email: admin.email, password: PASSWORD, totp: code(admin.secret, 1) })).token;
  organization = (await call('POST', '/v1/organizations', staff, { name: 'Scan delivery synthetic organization' })).id;
  await call('POST', `/v1/organizations/${organization}/memberships`, staff, { email: 'first@tenant.test', role: 'owner' });
  const first = await enroll(outbox.at(-1));
  const t = (await call('POST', '/v1/sessions', undefined, { organization_id: organization, email: first.email, password: PASSWORD, totp: code(first.secret, 1) })).token;
  await call('POST', `/v1/organizations/${organization}/memberships`, t, { email: 'viewing-owner@tenant.test', role: 'owner' });
  owner = await enroll(outbox.at(-1));
  engagement = await call('POST', `/v1/organizations/${organization}/engagements`, t, { title: 'Scan delivery engagement', authorization_reference: 'synthetic-delivery',
    target_program_id: '11111111111111111111111111111112', not_before: Date.now() - 1000, not_after: Date.now() + 30 * 86_400_000 });
  await call('PATCH', `/v1/organizations/${organization}/engagements/${engagement.id}`, t, { status: 'active' });
  await call('POST', `/v1/organizations/${organization}/monitorsubscriptions`, t, { engagement_id: engagement.id, subscription: 'sub-1' });
});
test.afterAll(async () => {
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  service?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('what Scan\'s sender delivers is visible in the workspace with its sequence, freshness and provenance, and a replay adds nothing', async ({ page }) => {
  const first = await sender();
  expect([first.status, first.json.state, first.json.delivered]).toEqual([0, 'complete', 5]);

  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(owner.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Scan delivery engagement (active)' }).click();

  const monitoring = page.getByRole('region', { name: 'Program monitoring' });
  const delivery = monitoring.getByRole('region', { name: 'Delivery from Scan' });
  await expect(delivery).toContainText('sub-1');
  await expect(delivery.getByRole('row', { name: /sub-1/ })).toContainText('5');
  await expect(monitoring).toContainText('Highest sequence 5; no gaps.');
  const history = monitoring.getByRole('region', { name: 'Change history' });
  await expect(history.getByRole('row')).toHaveCount(6); // header and five events
  await expect(history).toContainText('Delivered by Scan for subscription sub-1; signature checked');
  await expect(history).not.toContainText('Imported by');
  await expect(history).toContainText('not authenticated');
  // Freshness is stated as Scan states it: never as "unchanged".
  await expect(delivery).toContainText(/Current|Stale|Unknown/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // The same delivery again changes nothing the owner sees.
  const replay = await sender(['--consumer', 'web-replay']);
  expect([replay.status, replay.json.state]).toEqual([0, 'complete']);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(history.getByRole('row')).toHaveCount(6);
  await expect(monitoring).toContainText('Highest sequence 5; no gaps.');
});
