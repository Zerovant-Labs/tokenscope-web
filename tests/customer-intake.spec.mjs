// WEB21: intake and consent capture in the customer workspace, against the customer service
// started here with synthetic data. Separate from customer-workspace.spec.mjs, which is unchanged.
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
let skew = -600_000;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor((Date.now() + skew) / 30_000) + ahead);
const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

let service;
let server;
let origin;
let organization;
let base;
let admin;
let setupOwner;
const users = {};
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ now: () => Date.now() + skew, deliver: message => outbox.push(message), providerStatus: { source: 'synthetic', ready: true } });
  server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  async function enroll(message) {
    const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, secret: totp_secret };
  }
  async function signIn(user, route, extra) {
    const { token } = await call('POST', route, undefined, { email: user.email, password: PASSWORD, totp: code(user.secret, 1), ...extra });
    return token;
  }
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  admin = await signIn(await enroll(outbox.at(-1)), '/v1/staff/sessions');
  organization = (await call('POST', '/v1/organizations', admin, { name: 'Intake synthetic organization' })).id;
  base = `/v1/organizations/${organization}`;
  await call('POST', `${base}/memberships`, admin, { email: 'owner@tenant.test', role: 'owner' });
  setupOwner = await signIn(await enroll(outbox.at(-1)), '/v1/sessions', { organization_id: organization });
  // A one-time code signs in once, so each test has accounts of its own.
  for (const [key, role] of [['owner', 'owner'], ['ownerB', 'owner'], ['member', 'member'], ['viewer', 'viewer'], ['ownerC', 'owner']]) {
    await call('POST', `${base}/memberships`, setupOwner, { email: `${key.toLowerCase()}-intake@tenant.test`, role });
    users[key] = await enroll(outbox.at(-1));
  }
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  users.reviewer = await enroll(outbox.at(-1));
  users.reviewerToken = await signIn(users.reviewer, '/v1/staff/sessions');
  users.reviewerId = (await call('GET', '/v1/session', users.reviewerToken)).account_id;
  skew = 0;
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});

async function signInAs(page, role) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(users[role].email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(users[role].secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(`Signed in with the ${role.replace(/[BC]$/, '')} role.`)).toBeVisible();
}

// Structure and name checks the whole workspace is held to (see customer-workspace.spec.mjs).
async function structure(page) {
  const problems = await page.evaluate(() => {
    const out = [];
    const shown = n => !n.closest('[hidden]') && n.getClientRects().length > 0 && !(n.closest('details') && !n.closest('details').open && !n.closest('summary') && n.closest('details') !== n);
    const nameOf = n => (n.getAttribute('aria-label') || n.labels?.[0]?.textContent || n.textContent || '').trim();
    for (const n of [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, summary, a[href]')].filter(shown)) {
      if (!nameOf(n)) out.push(`no name: ${n.outerHTML.slice(0, 60)}`);
      const box = n.getBoundingClientRect();
      if (box.width < 24 || box.height < 24) out.push(`small target ${Math.round(box.width)}x${Math.round(box.height)}: ${nameOf(n).slice(0, 30)}`);
    }
    const ids = [...document.querySelectorAll('[id]')].map(n => n.id);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) out.push(`duplicate id ${id}`);
    let level = 0;
    for (const h of [...document.querySelectorAll('h1, h2, h3, h4')].filter(shown)) {
      const next = Number(h.tagName[1]);
      if (!h.textContent.trim()) out.push('empty heading');
      if (next > level + 1 && level) out.push(`heading jumps from h${level} to ${h.tagName}: ${h.textContent.slice(0, 30)}`);
      level = next;
    }
    for (const t of [...document.querySelectorAll('table')].filter(shown)) {
      if (!t.querySelector('thead th')) out.push('table without column headers');
      for (const th of t.querySelectorAll('th')) if (!th.textContent.trim() || !th.getAttribute('scope')) out.push('header cell without text or scope');
    }
    for (const input of [...document.querySelectorAll('form input:not([type=hidden]), form select')].filter(shown)) {
      if (!input.labels?.length && !input.getAttribute('aria-label')) out.push(`unlabelled field ${input.outerHTML.slice(0, 50)}`);
    }
    return out;
  });
  expect(problems).toEqual([]);
}

const consentsOf = engagementId => call('GET', `${base}/consents`, setupOwner).then(r => r.items.filter(c => c.engagement_id === engagementId));

test('an owner starts an engagement, activates it, records and revokes consent on purpose, and each step is on the record', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'owner');

  // Starting an engagement: every field is needed, and the window must make sense.
  await page.getByText('Start an engagement', { exact: true }).click();
  const start = page.getByRole('form', { name: 'Start an engagement' });
  await expect(start).toBeVisible();
  await structure(page);
  await start.getByRole('button', { name: 'Start engagement' }).click();
  expect(await start.getByLabel('Title').evaluate(n => n.validity.valueMissing)).toBe(true);
  expect((await call('GET', `${base}/engagements`, setupOwner)).items).toHaveLength(0);
  await start.getByLabel('Title').fill('Intake synthetic engagement');
  await start.getByLabel('Authorization reference').fill('synthetic-auth-intake');
  await start.getByLabel('Target program identifier').fill('22222222222222222222222222222222');
  await start.getByLabel('Window starts (UTC date)').fill(day(5));
  await start.getByLabel('Window ends (UTC date, that whole day included)').fill(day(1));
  await start.getByRole('button', { name: 'Start engagement' }).click();
  await expect(page.locator('#alert')).toHaveText('The window must end after it starts.');
  expect((await call('GET', `${base}/engagements`, setupOwner)).items).toHaveLength(0);
  await start.getByLabel('Window starts (UTC date)').fill(day(-1));
  await start.getByLabel('Window ends (UTC date, that whole day included)').fill(day(30));
  await start.getByRole('button', { name: 'Start engagement' }).click();
  await expect(page.getByRole('status')).toHaveText('Engagement started as a draft. An owner activates it before evidence can be submitted.');
  const view = page.locator('#engagement');
  await expect(view.getByRole('heading', { level: 2 })).toHaveText('Intake synthetic engagement');
  await expect(view.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(view.getByRole('row', { name: /Status draft/ })).toBeVisible();
  const [made] = (await call('GET', `${base}/engagements`, setupOwner)).items;
  expect(made.status).toBe('draft');
  // Starting an engagement consents to nothing.
  expect(await consentsOf(made.id)).toEqual([]);
  await expect(view).toContainText('No consent has been recorded for this engagement.');
  await expect(view).toContainText('Not given');
  await expect(page.getByRole('button', { name: 'Submit evidence' })).toHaveCount(0);

  // Consent is explicit: nothing is ticked, a period must be chosen, and nothing is sent until both are.
  const grant = view.getByRole('form', { name: 'Record consent for Importing evidence' });
  await expect(grant.getByRole('checkbox')).not.toBeChecked();
  await expect(grant.getByLabel('Consent lasts')).toHaveValue('');
  await structure(page);
  await grant.getByRole('button', { name: 'Record consent for Importing evidence' }).click();
  expect(await grant.getByLabel('Consent lasts').evaluate(n => n.validity.valueMissing)).toBe(true);
  await grant.getByLabel('Consent lasts').selectOption('7');
  await grant.getByRole('button', { name: 'Record consent for Importing evidence' }).click();
  expect(await grant.getByRole('checkbox').evaluate(n => n.validity.valueMissing)).toBe(true);
  expect(await consentsOf(made.id)).toEqual([]);
  await grant.getByRole('checkbox').check();
  await grant.getByRole('button', { name: 'Record consent for Importing evidence' }).click();
  await expect(page.getByRole('status')).toHaveText('Consent recorded for Importing evidence.');
  const [given] = await consentsOf(made.id);
  expect([given.purpose, given.status]).toEqual(['import_evidence', 'active']);
  expect(Math.round((given.expires_at - given.created_at) / 86_400_000)).toBe(7);
  await expect(view.getByRole('row', { name: /Evidence import/ })).toContainText('In force');
  await expect(view.getByRole('row', { name: /^Importing evidence In force until/ })).toBeVisible();
  // The other purpose was not consented to by that.
  await expect(view.getByRole('row', { name: /^Staff review Not given/ })).toBeVisible();
  expect((await consentsOf(made.id)).map(c => c.purpose)).toEqual(['import_evidence']);

  // Evidence cannot be submitted to a draft, even with consent. Activating is deliberate and can be declined.
  await expect(page.getByRole('button', { name: 'Submit evidence' })).toHaveCount(0);
  await view.getByRole('button', { name: 'Activate engagement' }).click();
  const dialog = page.getByRole('dialog', { name: 'Activate this engagement?' });
  await expect(dialog).toContainText('synthetic-auth-intake');
  await expect(dialog).toContainText('It gives no consent');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect((await call('GET', `${base}/engagements/${made.id}`, setupOwner)).status).toBe('draft');
  await view.getByRole('button', { name: 'Activate engagement' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Activate' }).click();
  await expect(page.getByRole('status')).toHaveText('Engagement activated.');
  expect((await call('GET', `${base}/engagements/${made.id}`, setupOwner)).status).toBe('active');
  await expect(view.getByRole('button', { name: 'Activate engagement' })).toHaveCount(0);

  // A revision must be a real digest, then evidence can be submitted.
  const revision = view.getByRole('form', { name: 'Register a revision' });
  await revision.getByLabel('Source revision').fill('synthetic-intake-r1');
  await revision.getByLabel('Program ELF SHA-256 (64 lowercase hexadecimal characters)').fill('not-a-digest');
  await revision.getByRole('button', { name: 'Register revision' }).click();
  expect(await revision.getByLabel('Program ELF SHA-256 (64 lowercase hexadecimal characters)').evaluate(n => n.validity.patternMismatch)).toBe(true);
  expect((await call('GET', `${base}/revisions`, setupOwner)).items).toHaveLength(0);
  await revision.getByLabel('Program ELF SHA-256 (64 lowercase hexadecimal characters)').fill('f'.repeat(64));
  await revision.getByRole('button', { name: 'Register revision' }).click();
  await expect(page.getByRole('status')).toHaveText('Revision registered.');
  await expect(view.getByRole('row', { name: /synthetic-intake-r1/ })).toBeVisible();
  await view.getByLabel('File').setInputFiles({ name: 'campaign.json', mimeType: 'application/json', buffer: Buffer.from('{"synthetic":true}') });
  await view.getByRole('button', { name: 'Submit evidence' }).click();
  await expect(page.getByRole('status')).toHaveText('Evidence submitted and its file stored.');
  await structure(page);

  // Revoking is deliberate, says what it stops, and takes effect at once.
  await view.getByRole('button', { name: 'Revoke consent for Importing evidence' }).click();
  const revoke = page.getByRole('dialog', { name: 'Revoke consent for Importing evidence?' });
  await expect(revoke).toContainText('New evidence is refused at once and stored files can no longer be downloaded.');
  await expect(revoke).toContainText('Nothing already imported is deleted.');
  await revoke.getByRole('button', { name: 'Cancel' }).click();
  expect((await consentsOf(made.id))[0].status).toBe('active');
  await view.getByRole('button', { name: 'Revoke consent for Importing evidence' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke consent' }).click();
  await expect(page.getByRole('status')).toHaveText('Consent for Importing evidence revoked.');
  expect((await consentsOf(made.id))[0].status).toBe('revoked');
  await expect(view.getByRole('row', { name: /^Importing evidence Revoked/ })).toBeVisible();
  await expect(view.getByRole('row', { name: /Evidence import/ })).toContainText('Revoked');
  await expect(call('POST', `${base}/evidence`, setupOwner, { engagement_id: made.id, revision_id: (await call('GET', `${base}/revisions`, setupOwner)).items[0].id,
    kind: 'report', artifact_sha256: 'a'.repeat(64), size_bytes: 1 })).rejects.toThrow('no import consent in force');
  // The grant form is offered again, unticked, for a fresh decision.
  await expect(view.getByRole('form', { name: 'Record consent for Importing evidence' }).getByRole('checkbox')).not.toBeChecked();

  // Every step is in the audit trail, with who took it.
  const trail = (await call('GET', `${base}/audit`, setupOwner)).items;
  const mine = trail.filter(e => ['consent', 'engagement', 'revision'].includes(e.resource_type) && ['create', 'update'].includes(e.action) && e.outcome === 'allowed');
  expect(mine.map(e => `${e.action} ${e.resource_type}`)).toEqual(expect.arrayContaining(['create engagement', 'create consent', 'update engagement', 'create revision', 'update consent']));
  expect(new Set(mine.map(e => e.actor_id)).size).toBe(1);
  expect(errors).toEqual([]);
});

test('revoking staff review consent ends a reviewer’s access, and several consents in force are all revoked', async ({ page }) => {
  const engagement = await call('POST', `${base}/engagements`, setupOwner, { title: 'Review consent synthetic', authorization_reference: 'synthetic-auth-review',
    target_program_id: '33333333333333333333333333333333', not_before: Date.now() - 86_400_000, not_after: Date.now() + 5 * 86_400_000 });
  await call('PATCH', `${base}/engagements/${engagement.id}`, setupOwner, { status: 'active' });
  // Two consents for the one purpose already exist (made by other means): revoking must end both.
  await call('POST', `${base}/consents`, setupOwner, { engagement_id: engagement.id, purpose: 'staff_review', expires_at: Date.now() + 3_600_000 });
  await call('POST', `${base}/consents`, setupOwner, { engagement_id: engagement.id, purpose: 'staff_review', expires_at: Date.now() + 7_200_000 });
  await service.handle({ method: 'PUT', path: `${base}/engagements/${engagement.id}/reviewers`, token: admin, body: { reviewer_ids: [users.reviewerId] } });
  expect((await service.handle({ method: 'GET', path: `${base}/engagements/${engagement.id}`, token: users.reviewerToken }))[0]).toBe(200);

  await signInAs(page, 'ownerB');
  await page.getByRole('button', { name: 'Review consent synthetic (active)' }).click();
  const view = page.locator('#engagement');
  await expect(view.getByRole('row', { name: /^Reviewer access/ })).toHaveCount(2);
  await view.getByRole('button', { name: 'Revoke consent for Staff review' }).click();
  const dialog = page.getByRole('dialog', { name: 'Revoke consent for Staff review?' });
  await expect(dialog).toContainText('Assigned reviewers lose access to this engagement at once.');
  await dialog.getByRole('button', { name: 'Revoke consent' }).click();
  await expect(page.getByRole('status')).toHaveText('Consent for Staff review revoked.');
  expect((await consentsOf(engagement.id)).map(c => c.status)).toEqual(['revoked', 'revoked']);
  await expect(service.handle({ method: 'GET', path: `${base}/engagements/${engagement.id}`, token: users.reviewerToken })).rejects.toThrow('not found');
  await expect(view.getByRole('row', { name: /^Staff review Revoked/ })).toBeVisible();
});

test('a member can start an engagement but only an owner activates it or records consent; a viewer is offered neither', async ({ page, browser }) => {
  await signInAs(page, 'member');
  await page.getByText('Start an engagement', { exact: true }).click();
  const start = page.getByRole('form', { name: 'Start an engagement' });
  await start.getByLabel('Title').fill('Member synthetic engagement');
  await start.getByLabel('Authorization reference').fill('synthetic-auth-member');
  await start.getByLabel('Target program identifier').fill('44444444444444444444444444444444');
  await start.getByLabel('Window starts (UTC date)').fill(day(-1));
  await start.getByLabel('Window ends (UTC date, that whole day included)').fill(day(3));
  await start.getByRole('button', { name: 'Start engagement' }).click();
  const view = page.locator('#engagement');
  await expect(view.getByRole('heading', { level: 2 })).toHaveText('Member synthetic engagement');
  await expect(view).toContainText('Only an owner activates an engagement.');
  await expect(view).toContainText('Only an owner records or revokes consent.');
  await expect(page.getByRole('button', { name: 'Activate engagement' })).toHaveCount(0);
  await expect(page.getByRole('form', { name: /Record consent/ })).toHaveCount(0);
  await expect(page.getByRole('form', { name: 'Register a revision' })).toHaveCount(0);

  const other = await browser.newPage();
  await signInAs(other, 'viewer');
  await expect(other.getByText('Start an engagement', { exact: true })).toHaveCount(0);
  await other.getByRole('button', { name: /Member synthetic engagement/ }).click();
  await expect(other.locator('#engagement')).toContainText('Only an owner records or revokes consent.');
  await expect(other.getByRole('form', { name: /Record consent/ })).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Activate engagement' })).toHaveCount(0);
  await other.close();
});

test('the intake and consent forms work from the keyboard, with a dialog that traps focus and returns it', async ({ page }) => {
  const engagement = await call('POST', `${base}/engagements`, setupOwner, { title: 'Keyboard synthetic', authorization_reference: 'synthetic-auth-key',
    target_program_id: '55555555555555555555555555555555', not_before: Date.now() - 86_400_000, not_after: Date.now() + 5 * 86_400_000 });
  await call('PATCH', `${base}/engagements/${engagement.id}`, setupOwner, { status: 'active' });
  await signInAs(page, 'ownerC');
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole('button', { name: 'Keyboard synthetic (active)' }).press('Enter');
  const form = page.getByRole('form', { name: 'Record consent for Staff review' });
  await form.getByLabel('Consent lasts').focus();
  await page.keyboard.type('7');
  await expect(form.getByLabel('Consent lasts')).toHaveValue('7');
  await page.keyboard.press('Tab');
  await expect(form.getByRole('checkbox')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(form.getByRole('checkbox')).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(form.getByRole('button', { name: 'Record consent for Staff review' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Consent recorded for Staff review.');
  await structure(page);
  const revoke = page.getByRole('button', { name: 'Revoke consent for Staff review' });
  await revoke.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Revoke consent for Staff review?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest('dialog'))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(revoke).toBeFocused();
  expect((await consentsOf(engagement.id)).map(c => c.status)).toEqual(['active']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});
