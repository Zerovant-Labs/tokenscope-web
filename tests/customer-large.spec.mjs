// A large record stays usable: 200 monitoring events (the most one file may import) are shown a page at a time, the rest on request, from
// the keyboard, without a horizontal scroll on a phone-width screen, and the report preview pages the same way.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
const base = JSON.parse(readFileSync(new URL('./fixtures/monitoring/events.json', import.meta.url), 'utf8')).events[0];
const code = (s, ahead = 0) => totpAt(s, Math.floor(Date.now() / 30_000) + ahead);
let service, server, origin, organization, owner, hugeId, tenantToken;
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ deliver: m => outbox.push(m) });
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
  organization = (await call('POST', '/v1/organizations', staff, { name: 'Large synthetic organization' })).id;
  await call('POST', `/v1/organizations/${organization}/memberships`, staff, { email: 'first@tenant.test', role: 'owner' });
  const first = await enroll(outbox.at(-1));
  const t = (await call('POST', '/v1/sessions', undefined, { organization_id: organization, email: first.email, password: PASSWORD, totp: code(first.secret, 1) })).token;
  await call('POST', `/v1/organizations/${organization}/memberships`, t, { email: 'large-owner@tenant.test', role: 'owner' });
  owner = await enroll(outbox.at(-1));
  const e = await call('POST', `/v1/organizations/${organization}/engagements`, t, { title: 'Large engagement', authorization_reference: 'synthetic-large',
    target_program_id: base.address, not_before: Date.now() - 1000, not_after: Date.now() + 30 * 86_400_000 });
  await call('PATCH', `/v1/organizations/${organization}/engagements/${e.id}`, t, { status: 'active' });
  // 600 events: more than the 500 a list answers at once, so the page has to follow the service's cursor to see them all.
  const huge = await call('POST', `/v1/organizations/${organization}/engagements`, t, { title: 'Huge engagement', authorization_reference: 'synthetic-huge',
    target_program_id: base.address, not_before: Date.now() - 1000, not_after: Date.now() + 30 * 86_400_000 });
  await call('PATCH', `/v1/organizations/${organization}/engagements/${huge.id}`, t, { status: 'active' });
  for (let sequence = 1; sequence <= 600; sequence += 1) {
    await call('POST', `/v1/organizations/${organization}/monitorevents`, t, { engagement_id: huge.id, event: { ...base, sequence } });
  }
  hugeId = huge.id;
  tenantToken = t;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  service.close();
});

test('200 events are shown 100 at a time and the rest on request, by keyboard, on a phone-width screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(owner.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Large engagement (active)' }).click();
  const events = Array.from({ length: 200 }, (_, i) => ({ ...base, sequence: i + 1 }));
  await page.getByLabel('Scan events (JSON)').setInputFiles({ name: 'many.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 1, events })) });
  await page.getByRole('button', { name: 'Import events' }).click();
  await expect(page.getByRole('status')).toHaveText('Imported 200 events; 0 already present.', { timeout: 30_000 });

  const monitoring = page.getByRole('region', { name: 'Program monitoring' });
  const history = monitoring.getByRole('region', { name: 'Change history' });
  const block = monitoring.locator('section', { has: page.getByRole('heading', { name: 'Change history', level: 3 }) });
  await expect(history.getByRole('row')).toHaveCount(101); // header and the first page
  await expect(block).toContainText('Showing 100 of 200 rows.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const more = block.getByRole('button', { name: /Show the remaining 100 rows/ });
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(history.getByRole('row')).toHaveCount(201);
  await expect(block).toContainText('Showing all 200 rows.');
  await expect(more).toHaveCount(0);
  // Focus is not lost: it moves to the table's own region.
  await expect(history).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // More than one server page: the first list answer is cut at 500 of 800 in the organization, and the page followed the cursor to the rest.
  const first = await (await fetch(`${origin}/v1/organizations/${organization}/monitorevents`, { headers: { Authorization: `Bearer ${tenantToken}` } })).json();
  expect([first.items.length, first.total, typeof first.next_after]).toEqual([500, 800, 'string']);
  await page.getByRole('button', { name: 'Huge engagement (active)' }).click();
  const hugeBlock = page.getByRole('region', { name: 'Program monitoring' }).locator('section', { has: page.getByRole('heading', { name: 'Change history', level: 3 }) });
  await expect(hugeBlock).toContainText('Showing 100 of 600 rows.', { timeout: 30_000 });
  await expect(page.getByText('Not everything is shown')).toHaveCount(0);
  await expect(page.getByText('Highest sequence 600; no gaps.')).toBeVisible();
  // The rest stays on the service: one click fetches one more page of the same list, and a search starts again from the first page.
  const requests = [];
  page.on('request', r => { if (r.url().includes('/monitorevents')) requests.push(new URL(r.url()).searchParams); });
  await hugeBlock.getByRole('button', { name: /Show the remaining 500 rows/ }).click();
  await expect(hugeBlock).toContainText('Showing 200 of 600 rows.');
  expect(requests.length).toBe(1);
  expect(requests[0].get('after')).toBeTruthy();
  expect(requests[0].get('engagement_id')).toBe(hugeId);
  await page.getByRole('region', { name: 'Program monitoring' }).getByLabel('Search events').fill('no-such-program');
  await page.getByRole('region', { name: 'Program monitoring' }).getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByRole('region', { name: 'Program monitoring' })).toContainText('0 of 600 events match.');
  await expect(page.getByRole('region', { name: 'Program monitoring' })).toContainText('No event matches.');
});
