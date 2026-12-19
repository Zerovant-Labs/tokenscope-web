// WEB16: the engagement workspace against the customer service, started here with
// synthetic data. It is separate from web.html and its bundle.
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
// Unbroken text is the hardest to fit on a narrow screen.
const LONG_TITLE = `Synthetic escrow ${'e'.repeat(90)}`;
// Setup runs in the past and the clock then moves forward to now, so the codes used
// during setup are not the ones the tests sign in with. It never moves back.
let skew = -600_000;
let earlier;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor((Date.now() + skew) / 30_000) + ahead);

let service;
let server;
let origin;
let organization;
const users = {};

test.beforeAll(async () => {
  const outbox = [];
  service = createService({ now: () => Date.now() + skew, deliver: message => outbox.push(message), providerStatus: { source: 'synthetic', ready: true } });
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
  // A code works once per step, so the monitoring test has accounts of its own.
  for (const role of ['member', 'viewer']) {
    await call('POST', `${base}/memberships`, token, { email: `${role}-monitor@tenant.test`, role });
    users[`${role}Monitor`] = await enroll(outbox.at(-1));
  }
  await call('POST', `${base}/memberships`, token, { email: 'revoked-ui@tenant.test', role: 'member' });
  users.revoked = await enroll(outbox.at(-1));
  const engagement = await call('POST', `${base}/engagements`, token, { title: LONG_TITLE, authorization_reference: 'synthetic-auth-1',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 86_400_000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${engagement.id}`, token, { status: 'active' });
  await call('POST', `${base}/consents`, token, { engagement_id: engagement.id, purpose: 'import_evidence', expires_at: Date.now() + 3_600_000 });
  await call('POST', `${base}/revisions`, token, { engagement_id: engagement.id, source_revision: 'synthetic-r1', elf_sha256: 'a'.repeat(64) });

  // An engagement with nothing recorded under it, to see what an empty one says.
  const empty = await call('POST', `${base}/engagements`, token, { title: 'Empty synthetic', authorization_reference: 'synthetic-auth-0',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 1000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${empty.id}`, token, { status: 'active' });

  // A second, closed engagement with a review, a submitted fix and a withdrawn consent.
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  const reviewer = await enroll(outbox.at(-1));
  const reviewerToken = await signIn(reviewer, '/v1/staff/sessions');
  const reviewerId = (await call('GET', '/v1/session', reviewerToken)).account_id;
  const reviewed = await call('POST', `${base}/engagements`, token, { title: 'Reviewed synthetic', authorization_reference: 'synthetic-auth-2',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 86_400_000, not_after: Date.now() + 86_400_000 });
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
  await call('PATCH', `${base}/remediations/${fix.id}`, token, { evidence_id: evidence.id, status: 'fix_submitted' });
  await call('PATCH', `${base}/consents/${imports.id}`, token, { status: 'revoked' });
  await call('PATCH', `${base}/engagements/${reviewed.id}`, token, { status: 'closed' });

  // Separate accounts for the management tests, since a code signs in once.
  for (const [role, key] of [['owner', 'manager'], ['member', 'fixer'], ['owner', 'auditor'], ['owner', 'access'], ['member', 'flaky'], ['member', 'uploader'], ['owner', 'lifecycle']]) {
    await call('POST', `${base}/memberships`, token, { email: `${key}@tenant.test`, role });
    users[key] = await enroll(outbox.at(-1));
  }
  for (const [key, staffRole] of [['retester', 'staff_reviewer'], ['operator', 'staff_admin']]) {
    service.identity.invite({ email: `${key}@staff.test`, staffRole });
    users[key] = await enroll(outbox.at(-1));
  }
  skew = -300_000;
  const retesterToken = await signIn(users.retester, '/v1/staff/sessions');
  earlier = await signIn(users.manager, '/v1/sessions', { organization_id: organization });
  const retesterId = (await call('GET', '/v1/session', retesterToken)).account_id;
  const retest = await call('POST', `${base}/engagements`, token, { title: 'Retest synthetic', authorization_reference: 'synthetic-auth-3',
    target_program_id: '11111111111111111111111111111111', not_before: Date.now() - 86_400_000, not_after: Date.now() + 86_400_000 });
  await call('PATCH', `${base}/engagements/${retest.id}`, token, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) {
    await call('POST', `${base}/consents`, token, { engagement_id: retest.id, purpose, expires_at: Date.now() + 3_600_000 });
  }
  const r3 = await call('POST', `${base}/revisions`, token, { engagement_id: retest.id, source_revision: 'synthetic-r3', elf_sha256: 'd'.repeat(64) });
  const submitted = await call('POST', `${base}/evidence`, token, { engagement_id: retest.id, revision_id: r3.id,
    kind: 'campaign', artifact_sha256: 'e'.repeat(64), size_bytes: 10 });
  await service.handle({ method: 'PUT', path: `${base}/engagements/${retest.id}/reviewers`, token: admin, body: { reviewer_ids: [retesterId] } });
  const finding = await call('POST', `${base}/reviews`, retesterToken, { engagement_id: retest.id, evidence_id: submitted.id,
    disposition: 'confirmed', note: 'retest subject', severity: 'high', severity_rationale: 'synthetic reason' });
  const attempt = await call('POST', `${base}/remediations`, token, { engagement_id: retest.id, review_id: finding.id, note: 'first fix' });
  await call('PATCH', `${base}/remediations/${attempt.id}`, token, { evidence_id: submitted.id, status: 'fix_submitted' });
  skew = 0;
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});

async function signInAs(page, role, ahead = 1) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(users[role].email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(users[role].secret, ahead));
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
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(users.viewer.email);
  await page.getByLabel('Password').fill('not-the-password-here');
  await page.getByLabel('One-time code').fill('000000');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('#alert')).toHaveText('Not signed in: authentication failed');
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

async function staffSignIn(page, user) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Staff account').check();
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(user.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
}
const fits = async page => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

test('a finding goes through a failed retest, a new fix and a passed retest', async ({ page, browser }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await staffSignIn(page, users.retester);
  await page.getByLabel('Assigned organization ID').fill(organization);
  await page.getByRole('button', { name: 'Open organization' }).click();
  await page.getByRole('button', { name: 'Retest synthetic (active)' }).click();
  const finding = page.getByRole('region', { name: 'Finding: retest subject' });
  await expect(finding).toContainText('synthetic reason');
  await expect(page.locator('#engagement')).toContainText('Not visible to reviewers');
  await finding.getByLabel('Decision', { exact: true }).selectOption('failed');
  await finding.getByLabel('Rationale', { exact: true }).fill('synthetic: still credits too much');
  await finding.getByRole('button', { name: 'Record decision' }).click();
  await expect(page.getByRole('status')).toHaveText('Retest decision recorded.');
  await expect(finding).toContainText('Retest failed: reopened');
  await fits(page);

  const other = await browser.newPage();
  await signInAs(other, 'fixer');
  await other.getByRole('button', { name: 'Retest synthetic (active)' }).click();
  const theirs = other.getByRole('region', { name: 'Finding: retest subject' });
  await expect(theirs.getByRole('button', { name: 'Record decision' })).toHaveCount(0);
  await theirs.getByLabel('Assignee', { exact: true }).selectOption({ label: 'You' });
  await theirs.getByLabel('Status', { exact: true }).selectOption('fix_submitted');
  await theirs.getByRole('button', { name: 'Save' }).click();
  await expect(theirs).toContainText('Fix submitted: awaiting retest');
  await other.close();

  await page.getByRole('button', { name: 'Retest synthetic (active)' }).click();
  await finding.getByLabel('Decision', { exact: true }).selectOption('passed');
  await finding.getByLabel('Rationale', { exact: true }).fill('synthetic: holds');
  await finding.getByRole('button', { name: 'Record decision' }).click();
  await expect(finding).toContainText('Retest passed');
  await expect(finding.getByRole('region', { name: 'History' }).getByRole('row')).toHaveCount(6);
});

// WCAG 2.2 AA, as far as a script can check it: names, structure, target size and contrast.
// This is not a screen-reader pass; none has been done.
async function structure(page) {
  const problems = await page.evaluate(() => {
    const out = [];
    const shown = n => !n.closest('[hidden]') && n.getClientRects().length > 0;
    const nameOf = n => (n.getAttribute('aria-label') || n.labels?.[0]?.textContent || n.textContent || '').trim();
    const controls = [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, a[href]')].filter(shown);
    for (const n of controls) {
      if (!nameOf(n)) out.push(`no name: ${n.outerHTML.slice(0, 60)}`);
      const box = n.getBoundingClientRect();
      // 2.5.8: a target is at least 24 by 24 CSS pixels.
      if (box.width < 24 || box.height < 24) out.push(`small target ${Math.round(box.width)}x${Math.round(box.height)}: ${nameOf(n).slice(0, 30)}`);
    }
    const ids = [...document.querySelectorAll('[id]')].map(n => n.id);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) out.push(`duplicate id ${id}`);
    if ([...document.querySelectorAll('[tabindex]')].some(n => Number(n.getAttribute('tabindex')) > 0)) out.push('positive tabindex');
    if (document.querySelectorAll('main').length !== 1) out.push('one main landmark is required');
    const headings = [...document.querySelectorAll('h1, h2, h3, h4')].filter(shown);
    if (headings.filter(h => h.tagName === 'H1').length !== 1) out.push('one h1 is required');
    let level = 0;
    for (const h of headings) {
      const next = Number(h.tagName[1]);
      if (!h.textContent.trim()) out.push('empty heading');
      if (next > level + 1 && level) out.push(`heading jumps from h${level} to ${h.tagName}: ${h.textContent.slice(0, 30)}`);
      level = next;
    }
    for (const t of [...document.querySelectorAll('table')].filter(shown)) {
      const label = t.getAttribute('aria-labelledby') && document.getElementById(t.getAttribute('aria-labelledby'));
      if (!label?.textContent.trim()) out.push('table without a name');
      if (!t.querySelector('thead th')) out.push('table without column headers');
      for (const th of t.querySelectorAll('th')) if (!th.textContent.trim() || !th.getAttribute('scope')) out.push('header cell without text or scope');
    }
    for (const r of [...document.querySelectorAll('[role=region]')].filter(shown)) {
      if (!r.getAttribute('aria-label') || r.getAttribute('tabindex') !== '0') out.push('scroll region not named and focusable');
    }
    const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const parse = c => c.match(/[\d.]+/g).map(Number);
    const lum = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const background = n => {
      for (let node = n; node; node = node.parentElement) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c.length < 4 || c[3] > 0.99) return c.slice(0, 3);
      }
      return [255, 255, 255];
    };
    const page = background(document.body);
    for (const n of document.querySelectorAll('body *')) {
      if (!shown(n) || n.closest('.skip')) continue;
      const direct = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
      const style = getComputedStyle(n);
      if (direct && ratio(parse(style.color), background(n)) < 4.5) out.push(`text contrast ${n.tagName} ${n.textContent.slice(0, 30)}`);
      // 1.4.11: the edge of a field or button is at least 3:1 against what is behind it.
      if (['INPUT', 'SELECT', 'BUTTON'].includes(n.tagName) && n.type !== 'checkbox' && ratio(parse(style.borderTopColor), page) < 3) out.push(`border contrast ${nameOf(n).slice(0, 30)}`);
    }
    return out;
  });
  expect(problems).toEqual([]);
}

test('the workspace works from the keyboard, moves focus on purpose and passes the structural checks', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/app/`);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await structure(page);
  // A wrong code is announced assertively and focus stays where the person is.
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(users.access.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill('000000');
  await page.getByLabel('One-time code').press('Enter');
  await expect(page.locator('#alert')).toHaveText('Not signed in: authentication failed');
  await expect(page.getByLabel('One-time code')).toBeFocused();
  await page.getByLabel('One-time code').fill(code(users.access.secret, 1));
  await page.getByLabel('One-time code').press('Enter');
  await expect(page.locator('#organization')).toBeFocused();
  await expect(page.locator('#alert')).toBeEmpty();

  await page.getByRole('button', { name: 'Empty synthetic (active)' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#engagement h2')).toBeFocused();
  await expect(page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Engagements' })).toHaveAttribute('aria-current', 'page');
  await structure(page);
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).press('Enter');
  await expect(page.locator('#engagement')).toContainText('synthetic-r1');
  await structure(page);

  await page.getByRole('button', { name: 'Settings', exact: true }).press('Enter');
  await expect(page.locator('#settings h2').first()).toBeFocused();
  await expect(page).toHaveTitle(/^Settings/);
  await structure(page);

  // A dialog traps focus, names itself, closes on Escape and gives focus back.
  const close = page.getByRole('button', { name: 'Close Empty synthetic' });
  await close.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Close “Empty synthetic”?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog).toContainText('retention clock');
  await structure(page);
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    // The page behind a modal dialog is inert: focus is in the dialog or has left the page.
    expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest('dialog'))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(close).toBeFocused();
  // Nothing was closed by cancelling.
  await expect(page.getByRole('button', { name: 'Close Empty synthetic' })).toBeVisible();
});

test('interruption, refusal, repetition and stale data are each said plainly', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'flaky');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  const view = page.locator('#engagement');
  await expect(view).toContainText('synthetic-r1');
  const alert = page.locator('#alert');
  const status = page.getByRole('status');

  // A change that never got an answer is not reported as done, nor as not done.
  const settings = /\/v1\/organizations\/[^/]+\/preferences$/;
  await page.route(settings, route => route.abort());
  await page.getByLabel('A tracked value changed').check();
  await page.getByRole('button', { name: 'Save notice settings' }).click();
  await expect(alert).toContainText('may or may not have been saved');
  await expect(status).toBeEmpty();
  await page.unroute(settings);

  // A refusal says so and offers no retry that could not help.
  await page.route(settings, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"not permitted"}' }));
  await page.getByRole('button', { name: 'Save notice settings' }).click();
  await expect(alert).toHaveText('Not done: You do not have permission to do this.');
  await page.unroute(settings);

  // Pressing twice sends one request.
  let sent = 0;
  await page.route(settings, async route => { if (route.request().method() !== 'GET') sent += 1; await new Promise(resolve => setTimeout(resolve, 400)); await route.continue(); });
  await page.getByRole('button', { name: 'Save notice settings' }).dblclick();
  await expect(status).toHaveText('Notice settings saved.');
  expect(sent).toBe(1);
  await page.unroute(settings);

  // A refresh that fails keeps what was shown and marks it out of date.
  const reviews = /\/v1\/organizations\/[^/]+\/reviews(\?.*)?$/;
  await page.route(reviews, route => route.abort());
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(view.locator('.stale')).toContainText('may be out of date');
  await expect(view).toContainText('synthetic-r1');
  await page.unroute(reviews);
  await view.getByRole('button', { name: 'Retry' }).click();
  await expect(view.locator('.stale')).toHaveCount(0);

  // An engagement that cannot be loaded says why, and Retry loads it once the service answers.
  const evidence = /\/v1\/organizations\/[^/]+\/evidence(\?.*)?$/;
  await page.route(evidence, route => route.abort());
  await page.getByRole('button', { name: 'Empty synthetic (active)' }).click();
  await expect(view).toContainText('Could not load this. The service could not be reached');
  await expect(view).not.toContainText('Authorized scope');
  await page.unroute(evidence);
  await view.getByRole('button', { name: 'Retry' }).click();
  await expect(view.getByRole('heading', { name: 'Empty synthetic' })).toBeVisible();

  // Permission denied on a read has no Retry.
  await page.route(reviews, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"not permitted"}' }));
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  await expect(view).toContainText('You do not have permission to do this');
  await expect(view.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await page.unroute(reviews);
});

test('an upload that stops after its record was made is finished, not duplicated', async ({ page }) => {
  await signInAs(page, 'uploader');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  const view = page.locator('#engagement');
  await expect(view).toContainText('synthetic-r1');
  const rows = () => view.getByRole('region', { name: 'Evidence submissions' }).locator('tbody tr').count();
  const before = await rows();
  const file = { name: 'retry.json', mimeType: 'application/json', buffer: Buffer.from('{"synthetic":"retry"}') };
  const content = /\/evidence\/[^/]+\/content$/;
  await page.route(content, route => route.abort());
  await page.getByLabel('File').setInputFiles(file);
  await page.getByRole('button', { name: 'Submit evidence' }).click();
  await expect(page.locator('#alert')).toContainText('record was made but its file was not stored');
  await expect(page.getByRole('status')).toBeEmpty();
  await expect.poll(rows).toBe(before + 1);
  await page.unroute(content);
  await page.getByLabel('File').setInputFiles(file);
  await page.getByRole('button', { name: 'Submit evidence' }).click();
  await expect(page.getByRole('status')).toHaveText('Evidence submitted and its file stored.');
  expect(await rows()).toBe(before + 1);
});

test('retention, deletion, remediation timing, export and activity are shown to the customer and nothing internal is', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'lifecycle');
  const view = page.locator('#engagement');
  await page.getByRole('button', { name: 'Empty synthetic (active)' }).click();
  await expect(view.getByRole('region', { name: 'Retention' })).toContainText('No deletion is scheduled while the engagement is active. Once it is closed, it is deleted 30 days later.');
  await page.getByRole('button', { name: 'Reviewed synthetic (closed)' }).click();
  await expect(view.getByRole('region', { name: 'Retention' })).toContainText('Scheduled for deletion on or shortly after');
  await expect(view.getByRole('region', { name: 'Retention' })).toContainText('A period for real data has not been decided');
  const evidence = view.getByRole('region', { name: 'Evidence submissions' });
  await expect(evidence).toContainText('synthetic-r2');
  await expect(evidence).toContainText('Reviewed');
  const finding = view.getByRole('region', { name: 'Finding: synthetic finding' });
  await expect(finding).toContainText('after the review');
  await expect(finding.getByRole('region', { name: 'History' })).toContainText('First entry');
  await expect(view).toContainText('Loaded ');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('#settings');
  const data = settings.getByRole('region', { name: 'Engagement data' });
  await expect(data.getByRole('row', { name: /Reviewed synthetic/ })).toContainText(/UTC.*UTC/);
  await expect(data.getByRole('row', { name: /Empty synthetic/ })).toContainText('Not scheduled while open');
  await expect(settings.locator('#exportStatus')).toHaveText('No export has been made in this visit.');
  const download = page.waitForEvent('download');
  await settings.getByRole('button', { name: 'Export organization data' }).click();
  await download;
  await expect(settings.locator('#exportStatus')).toContainText(/^Export saved to your device at .* UTC: \d+ records and \d+ stored files?\.$/);
  await expect(page.getByRole('status')).toContainText('Export saved to your device');

  // Deleting says what goes and what stays, and cancelling deletes nothing.
  await data.getByRole('button', { name: 'Delete Reviewed synthetic' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete “Reviewed synthetic”?' });
  await expect(dialog).toContainText('cannot be undone');
  await expect(dialog).toContainText('Scheduled for deletion');
  await expect(dialog).toContainText('Backups taken earlier keep a copy');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(data.getByRole('button', { name: 'Delete Reviewed synthetic' })).toBeFocused();

  const activity = settings.getByRole('region', { name: 'Recent activity' });
  await expect(activity).toContainText('Listed');
  await settings.getByLabel('Show activity').selectOption('changes');
  await expect(activity).toContainText('Created');
  await expect(activity).not.toContainText('Listed');
  await expect(settings).toContainText(/Showing the latest \d+ of \d+ matching events/);
  await settings.getByLabel('Show activity').selectOption('refused');
  await expect(settings).toContainText(/Showing the latest \d+ of \d+ matching events/);
  for (const internal of ['audit_head', 'Audit key', 'Service readiness', 'Capacity and quotas', '@staff.test', 'Alerting', 'Incident indicators']) {
    await expect(page.locator('body')).not.toContainText(internal);
  }
});

test('an owner manages sessions, members and the organization’s data', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'manager');
  await page.getByRole('button', { name: 'Settings' }).click();
  const settings = page.locator('#settings');
  await expect(settings).toContainText('manager@tenant.test');
  await settings.getByRole('button', { name: 'End this session' }).first().click();
  await expect(page.getByRole('status')).toHaveText('Session ended.');
  await expect(service.handle({ method: 'GET', path: '/v1/session', token: earlier })).rejects.toThrow('authentication required');

  // Renaming is an owner's act; the heading and a fresh read follow it.
  await settings.getByLabel('Name', { exact: true }).fill('  Renamed synthetic organization ');
  await settings.getByLabel('Contact address').fill('owner@tenant.test');
  await settings.getByLabel('Time zone (for example Europe/London)').fill('Europe/London');
  await settings.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByRole('status')).toHaveText('Organization profile saved.');
  await expect(settings.getByRole('region', { name: 'Profile changes' })).toContainText('name, contact_email, time_zone');
  await expect(page.getByRole('heading', { level: 2, name: 'Renamed synthetic organization' })).toBeVisible();
  await expect(settings.getByLabel('Name', { exact: true })).toHaveValue('Renamed synthetic organization');

  await settings.getByLabel('Email of the new member').fill('joiner@tenant.test');
  await settings.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Invitation recorded.');
  await settings.getByRole('button', { name: 'Revoke joiner@tenant.test' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Membership revoked.');

  const download = page.waitForEvent('download');
  await settings.getByRole('button', { name: 'Export organization data' }).click();
  expect((await download).suggestedFilename()).toBe(`organization-export-${organization}.json`);
  await settings.getByRole('button', { name: 'Delete Reviewed synthetic' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently' }).click();
  await expect(page.getByRole('status')).toHaveText('Engagement deleted. The activity log keeps a record of it.');
  await expect(settings.getByRole('button', { name: 'Delete Reviewed synthetic' })).toHaveCount(0);
  await settings.getByLabel('Type the organization ID to confirm').fill(organization);
  await settings.getByRole('button', { name: 'Delete organization' }).click();
  await expect(page.locator('#alert')).toHaveText('Not deleted: close every engagement first');
  await fits(page);
});

test('a staff administrator sees status and administers without reading tenant content', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await staffSignIn(page, users.operator);
  const operations = page.locator('#operations');
  await expect(operations.getByRole('region', { name: 'Service readiness' })).toContainText('Ready');
  await expect(operations).toContainText('Synthetic input: ready');
  await expect(operations).toContainText('None configured');
  await expect(operations.getByRole('region', { name: 'Capacity and quotas' })).toContainText(organization);
  await expect(operations).toContainText('the chain verifies');
  await operations.getByLabel('Organization name').fill('Second synthetic');
  await operations.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('status')).toContainText('Organization created: org_');
  for (const content of ['@tenant.test', 'synthetic finding', 'retest subject', 'synthetic-auth-1']) {
    await expect(page.locator('body')).not.toContainText(content);
  }
  await expect(page.getByRole('button', { name: 'Engagements' })).toHaveCount(0);
  await fits(page);
});

// WEB17: Scan's approved synthetic sample, imported through the page.
test('monitoring history is imported, flags a stale report, is acknowledged and sets no retest', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 320, height: 800 });
  await signInAs(page, 'memberMonitor');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  const view = page.locator('#engagement');
  await expect(view).toContainText('No monitoring history is imported. That does not show the program is unchanged.');
  await page.getByLabel('Scan events (JSON)').setInputFiles('tests/fixtures/monitoring/events.json');
  await page.getByRole('button', { name: 'Import events' }).click();
  await expect(page.getByRole('status')).toHaveText('Imported 5 events; 0 already present.');
  const programs = view.getByRole('region', { name: 'Monitored programs' });
  await expect(programs).toContainText('Stale: a tracked value changed since the report was saved');
  await expect(programs).toContainText('1006');
  const history = view.getByRole('region', { name: 'Change history' });
  await expect(history).toContainText('deploy_slot: 10 → 20');
  await expect(history).toContainText('Could not be verified');
  await expect(history).toContainText('Not compared');
  await expect(history).not.toContainText('None recorded');
  await expect(view).toContainText('Highest sequence 5; no gaps.');
  await expect(view).toContainText('Nothing here polls the network, sends a notice or runs a retest.');
  // The same file again adds nothing.
  await page.getByLabel('Scan events (JSON)').setInputFiles('tests/fixtures/monitoring/events.json');
  await page.getByRole('button', { name: 'Import events' }).click();
  await expect(page.getByRole('status')).toHaveText('Imported 0 events; 5 already present.');

  await page.getByLabel('A tracked value changed').check();
  await page.getByRole('button', { name: 'Save notice settings' }).click();
  await expect(page.getByRole('status')).toHaveText('Notice settings saved.');
  await expect(view).toContainText('By your notice settings, 4 events need attention.');
  await page.getByRole('button', { name: 'Acknowledge event 2 of 11111111111111111111111111111112' }).click();
  await expect(view).toContainText('By your notice settings, 3 events need attention.');
  await expect(history).toContainText('You,');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // Notifications across engagements, by this member's own settings.
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.getByRole('button', { name: 'Notifications (3)' })).toBeVisible();
  const notices = page.locator('#notifications');
  await expect(notices.getByRole('heading', { name: 'Notifications', level: 2 })).toBeFocused();
  await expect(notices).toContainText('3 items need attention.');
  await expect(notices).toContainText('A tracked value changed');
  await expect(notices).toContainText('No email or any other route'.replace('No email or any other route', 'Nothing is sent by email or any other route'));
  await notices.getByRole('button', { name: `Open ${LONG_TITLE}` }).first().click();
  await expect(page.getByRole('heading', { name: LONG_TITLE, level: 2 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // A viewer sees the history and the member's settings are not theirs.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await signInAs(page, 'viewerMonitor');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  await expect(view).toContainText('deploy_slot: 10 → 20');
  await expect(view).toContainText('You have not chosen which events need your attention.');
  await expect(page.getByRole('button', { name: /^Acknowledge event/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Import events' })).toHaveCount(0);
  await expect(page.getByLabel('A tracked value changed')).not.toBeChecked();
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.locator('#notifications')).toContainText('Nothing needs attention.');
  await expect(page.locator('#notifications')).toContainText('no notice settings from you');
  expect(errors).toEqual([]);
});

// W02 and WEB16 to WEB20 composed: refusals, empty states and revocation, in one pass.
test('the report previews in pages and prints on its own, in every engine', async ({ page }) => {
  await page.addInitScript(() => { window.__printed = 0; window.print = () => { window.__printed += 1; }; });
  skew += 60_000; // a one-time code works once, and this account signed in during the previous test
  await signInAs(page, 'memberMonitor');
  await page.getByRole('button', { name: `${LONG_TITLE} (active)` }).click();
  const report = page.getByRole('region', { name: 'Engagement report' });
  await report.getByRole('button', { name: 'Show preview' }).click();
  const printable = page.locator('#printable');
  await expect(printable).toContainText('Consent');
  await expect(printable).toContainText('Evidence');
  await report.getByRole('button', { name: 'Print report' }).click();
  await expect.poll(() => page.evaluate(() => window.__printed)).toBe(1);
  await expect(page.locator('body')).toHaveClass(/printing/);
  await page.emulateMedia({ media: 'print' });
  await expect(printable).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Account settings' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Print report' })).toBeHidden();
});

test('an owner sees the audit trail, a revoked member is cut off mid-session, and empty states promise nothing', async ({ page, browser }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  // A member signs in on their own page.
  const memberPage = await browser.newPage();
  await signInAs(memberPage, 'revoked');
  await memberPage.getByRole('button', { name: 'Empty synthetic (active)' }).click();
  const view = memberPage.locator('#engagement');
  // Nothing imported: every empty state says what it does not show.
  await expect(view).toContainText('No revision is recorded.');
  await expect(view).toContainText('No evidence has been submitted.');
  await expect(view).toContainText('No review is recorded. That does not show the evidence was accepted.');
  await expect(view).toContainText('Not given');
  await expect(view).toContainText('No monitoring history is imported. That does not show the program is unchanged.');
  await expect(view).not.toContainText(/all clear|no issues|passed|secure|verified safe/i);
  await expect(view).not.toContainText('Highest sequence');

  // The owner reads the activity and revokes the member while their page is open.
  await signInAs(page, 'auditor');
  await page.getByRole('button', { name: 'Settings' }).click();
  const settings = page.locator('#settings');
  await expect(settings.getByText('The audit trail verifies.')).toBeVisible();
  const activity = settings.locator('section', { has: page.getByRole('heading', { name: 'Recent activity' }) });
  await expect(activity).toContainText('Allowed');
  await expect(activity).not.toContainText('@');
  await settings.getByRole('button', { name: 'Revoke revoked-ui@tenant.test' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Membership revoked.');
  await expect(activity).toContainText('Updated');

  // The revoked member's next action ends their session rather than showing stale data.
  await memberPage.getByRole('button', { name: 'Empty synthetic (active)' }).click();
  await expect(memberPage.locator('#alert')).toHaveText('Your session has ended. Sign in again.');
  await expect(memberPage.locator('#signInHeading')).toBeFocused();
  await expect(memberPage.locator('#engagement')).not.toContainText('Empty synthetic');
  await memberPage.close();
});
