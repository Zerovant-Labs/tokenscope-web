// The support workflow in the workspace: an owner asks, a staff administrator answers, the owner closes; the administrator's page lists
// staff accounts and invites a reviewer. Synthetic data only.
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
let skew = -600_000;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor((Date.now() + skew) / 30_000) + ahead);
let service, server, origin, organization, owner, admin;
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ now: () => Date.now() + skew, deliver: message => outbox.push(message), providerStatus: { source: 'synthetic', ready: true } });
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
  admin = await enroll(outbox.at(-1));
  const token = (await call('POST', '/v1/staff/sessions', undefined, { email: admin.email, password: PASSWORD, totp: code(admin.secret, 1) })).token;
  organization = (await call('POST', '/v1/organizations', token, { name: 'Support synthetic organization' })).id;
  await call('POST', `/v1/organizations/${organization}/memberships`, token, { email: 'support-owner@tenant.test', role: 'owner' });
  owner = await enroll(outbox.at(-1));
  skew = 0;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});
const fits = page => expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);

test('a request for help is asked by the owner, answered by staff and closed, and the administrator page lists staff accounts', async ({ page, browser }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(owner.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Signed in with the owner role.')).toBeVisible();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Help from staff' }).click();
  await expect(page.getByRole('heading', { name: 'Help from staff' })).toBeVisible();
  await expect(page.getByText('No request yet.')).toBeVisible();
  const form = page.getByRole('form', { name: 'Ask staff' });
  await form.getByLabel('Subject').fill('Retest window');
  await form.getByLabel('What do you need').fill('Can the retest wait for the next program version?');
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('status')).toHaveText('Request sent.');
  const mine = page.getByRole('region', { name: 'Your requests' });
  await expect(mine).toContainText('Open: waiting for staff');
  await fits(page);

  const staff = await browser.newPage();
  await staff.setViewportSize({ width: 320, height: 800 });
  await staff.goto(`${origin}/app/`);
  await staff.getByLabel('Staff account').check();
  await staff.getByLabel('Email').fill(admin.email);
  await staff.getByLabel('Password').fill(PASSWORD);
  await staff.getByLabel('One-time code').fill(code(admin.secret, 1));
  await staff.getByRole('button', { name: 'Sign in' }).click();
  const operations = staff.locator('#operations');
  await expect(operations.getByRole('region', { name: 'Staff accounts' })).toContainText('admin@staff.test');
  await expect(operations.getByRole('region', { name: 'Requests for help' })).toContainText('Retest window');
  // The administrator reads the request, and still reads no tenant record.
  await expect(staff.locator('body')).not.toContainText('support-owner@tenant.test');
  await operations.getByRole('form', { name: 'Answer: Retest window' }).getByLabel('Answer to Retest window').fill('Yes: the retest follows the next digest.');
  await operations.getByRole('form', { name: 'Answer: Retest window' }).getByRole('button', { name: 'Answer' }).click();
  await expect(staff.getByRole('status')).toHaveText('Answer sent.');
  await operations.getByLabel('Reviewer email').fill('new-reviewer@staff.test');
  await operations.getByRole('button', { name: 'Invite reviewer' }).click();
  await expect(staff.getByRole('status')).toContainText('Invitation recorded.');
  await expect(operations.getByRole('region', { name: 'Staff accounts' })).toContainText('new-reviewer@staff.test');
  await expect(operations.getByRole('region', { name: 'Staff accounts' })).toContainText('Invited, not enrolled');
  await fits(staff);
  await staff.close();

  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Engagements' }).click();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Help from staff' }).click();
  await expect(mine).toContainText('Yes: the retest follows the next digest.');
  await expect(mine).toContainText('Answered');
  await mine.getByRole('button', { name: 'Close request: Retest window' }).click();
  await expect(page.getByRole('status')).toHaveText('Request closed.');
  await expect(mine).toContainText('Closed');
});
