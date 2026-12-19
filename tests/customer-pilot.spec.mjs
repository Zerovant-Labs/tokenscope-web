// Pilot review states in the customer workspace: Scan's pilot report loaded, its unassessed items shown as not assessed, a
// finding reviewed, remediated, and retested on a second report for a changed program digest. Synthetic data only; the report
// files are Scan's own output (services/customer-api/pilot/fixtures). customer-workspace.spec.mjs and customer-intake.spec.mjs are unchanged.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
const FIXTURES = fileURLToPath(new URL('../services/customer-api/pilot/fixtures/', import.meta.url));
let skew = -600_000;
const code = (secret, ahead = 0) => totpAt(secret, Math.floor((Date.now() + skew) / 30_000) + ahead);
let service;
let server;
let origin;
let organization;
let base;
let engagementId;
let owner;
let reviewer;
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
    const { account_id } = await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: message.email, secret: totp_secret, id: account_id };
  }
  async function signIn(user, route, extra) {
    return (await call('POST', route, undefined, { email: user.email, password: PASSWORD, totp: code(user.secret, 1), ...extra })).token;
  }
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await signIn(await enroll(outbox.at(-1)), '/v1/staff/sessions');
  organization = (await call('POST', '/v1/organizations', admin, { name: 'Pilot synthetic organization' })).id;
  base = `/v1/organizations/${organization}`;
  await call('POST', `${base}/memberships`, admin, { email: 'first@tenant.test', role: 'owner' });
  const first = await enroll(outbox.at(-1));
  const firstToken = await signIn(first, '/v1/sessions', { organization_id: organization });
  await call('POST', `${base}/memberships`, firstToken, { email: 'pilot-owner@tenant.test', role: 'owner' });
  owner = await enroll(outbox.at(-1));
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  reviewer = await enroll(outbox.at(-1));
  const digests = ['pilot-report-1.json', 'pilot-report-2.json'].map(n => JSON.parse(readFixture(n)).report.observed_program_sha256);
  const e = await call('POST', `${base}/engagements`, firstToken, { title: 'Pilot synthetic engagement', authorization_reference: 'synthetic-auth-pilot',
    target_program_id: '11111111111111111111111111111112', not_before: Date.now() + skew - 1000, not_after: Date.now() + skew + 30 * 86_400_000 });
  engagementId = e.id;
  await call('PATCH', `${base}/engagements/${e.id}`, firstToken, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) await call('POST', `${base}/consents`, firstToken, { engagement_id: e.id, purpose, expires_at: Date.now() + skew + 86_400_000 });
  for (const [i, digest] of digests.entries()) await call('POST', `${base}/revisions`, firstToken, { engagement_id: e.id, source_revision: `${i + 1}`.repeat(40), elf_sha256: digest });
  await call('PUT', `${base}/engagements/${e.id}/reviewers`, admin, { reviewer_ids: [reviewer.id] });
  skew = 0;
});

const readFixture = name => readFileSync(`${FIXTURES}${name}`, 'utf8');

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
});

async function ownerSignIn(page) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(owner.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Signed in with the owner role.')).toBeVisible();
}
async function reviewerSignIn(page) {
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Staff account').check();
  await page.getByLabel('Email').fill(reviewer.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('One-time code').fill(code(reviewer.secret, 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Assigned organization ID').fill(organization);
  await page.getByRole('button', { name: 'Open organization' }).click();
  await page.getByRole('button', { name: /Pilot synthetic engagement/ }).click();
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

test('a pilot report goes from load to review, remediation and a retest on a changed digest, with unassessed items never shown as passed', async ({ page, browser }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setViewportSize({ width: 320, height: 800 });
  await ownerSignIn(page);
  await page.getByRole('button', { name: /Pilot synthetic engagement/ }).click();
  const pilot = page.getByRole('region', { name: 'Pilot reports' });
  await expect(pilot).toContainText('No pilot report has been loaded.');

  // A file that is not a pilot report is refused by the service and nothing is loaded.
  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from('{"schema":"something-else"}') });
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.locator('#alert')).toContainText('Not done: invalid request');
  await expect(pilot).toContainText('No pilot report has been loaded.');

  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles(`${FIXTURES}pilot-report-1.json`);
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.getByRole('status')).toHaveText('Pilot report loaded.');
  const one = page.getByRole('region', { name: 'Pilot report 1' });
  await expect(one).toContainText('First report loaded for this engagement.');
  await expect(one.getByRole('row', { name: /Token extension ConfidentialTransferMint Not assessed/ })).toBeVisible();
  await expect(one.getByRole('row', { name: /Property no-loss-of-funds Not assessed/ })).toBeVisible();
  await expect(one.getByRole('row', { name: /Property digest-match Assessed/ })).toBeVisible();
  await expect(one.getByRole('row', { name: /Recorded amount equals the gross amount/ })).toContainText('Not reviewed');
  await structure(page);
  // No number stands for how much was assessed, and a row that is not assessed never reads as a pass.
  expect(await one.innerText()).not.toMatch(/%|\bscore\b|coverage/i);
  const notAssessed = await one.getByRole('row', { name: /Not assessed/ }).allInnerTexts();
  expect(notAssessed).toHaveLength(4);
  for (const row of notAssessed) expect(row).not.toMatch(/\b(pass|passed|ok|held)\b/i);

  // The reviewer reviews the finding itself, with a rationale for the severity.
  const staff = await browser.newPage();
  await staff.setViewportSize({ width: 320, height: 800 });
  await reviewerSignIn(staff);
  // The reviewer's own page first: the finding waits for a decision.
  await staff.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'My review work' }).click();
  const work = staff.getByRole('region', { name: /^Assignment: Pilot synthetic engagement/ });
  await expect(work.getByRole('row', { name: /Review of a pilot finding/ })).toContainText('Recorded amount equals the gross amount');
  await expect(work).toContainText('No decision recorded yet.');
  await structure(staff);
  await staff.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Engagements' }).click();
  await expect(staff.getByRole('region', { name: 'Pilot report 1' })).toBeVisible();
  await expect(staff.getByRole('status')).toHaveText('Choose an engagement.');
  await staff.waitForLoadState('networkidle');
  const form = staff.getByRole('form', { name: 'Record a review' });
  await form.getByLabel('Pilot finding').selectOption({ index: 1 });
  await form.getByLabel('Disposition', { exact: true }).selectOption('confirmed_with_qualification');
  await form.getByLabel('Severity', { exact: true }).selectOption('medium');
  await form.getByLabel('Severity rationale').fill('Impact and limits stated by the reviewer; exploitability not established.');
  await form.getByLabel('Finding note').fill('pilot finding review');
  await expect(form.getByLabel('Disposition', { exact: true })).toHaveValue('confirmed_with_qualification');
  await expect(form.getByLabel('Pilot finding')).not.toHaveValue('');
  await form.getByRole('button', { name: 'Record review' }).click();
  await expect(staff.getByRole('status')).toHaveText('Review recorded.');
  await expect(staff.getByRole('region', { name: 'Finding: pilot finding review' })).toContainText('Confirmed with qualification');

  // The owner sees the review on the report's finding and records a remediation.
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(one.getByRole('row', { name: /Recorded amount equals the gross amount/ })).toContainText('Confirmed with qualification');
  const finding = page.getByRole('region', { name: 'Finding: pilot finding review' });
  await finding.getByLabel('Fix note').fill('customer-stated change (synthetic)');
  await finding.getByRole('button', { name: 'Save' }).click();
  await expect(finding).toContainText('Open: no fix submitted');

  // Second report, for another program digest.
  await pilot.getByLabel('Scan pilot report (JSON)').setInputFiles(`${FIXTURES}pilot-report-2.json`);
  await pilot.getByRole('button', { name: 'Load pilot report' }).click();
  await expect(page.getByRole('status')).toHaveText('Pilot report loaded.');
  await structure(page);
  const two = page.getByRole('region', { name: 'Pilot report 2' });
  await expect(two).toContainText('this is a different build');
  await expect(two.getByRole('row', { name: /Property no-loss-of-funds Not assessed/ })).toBeVisible();
  await expect(two).toContainText('The report lists no findings. That is not a statement that the program has none');
  await expect(two).toContainText('does not show it was fixed');

  // The fix is submitted with the new report as its evidence.
  const reportEvidence = await page.evaluate(() => [...document.querySelectorAll('select[aria-label="Remediation evidence"] option')].map(o => [o.value, o.textContent]));
  const fresh = reportEvidence.filter(([, label]) => label.startsWith('report ')).at(-1)[0];
  await finding.getByLabel('Remediation evidence').selectOption(fresh);
  await finding.getByLabel('Status', { exact: true }).selectOption('fix_submitted');
  await finding.getByRole('button', { name: 'Save' }).click();
  await expect(finding).toContainText('Fix submitted: awaiting retest');

  // Only the reviewer decides, and only on that evidence.
  await staff.getByRole('button', { name: 'Refresh' }).click();
  const theirs = staff.getByRole('region', { name: 'Finding: pilot finding review' });
  await theirs.getByLabel('Decision', { exact: true }).selectOption('passed');
  await theirs.getByLabel('Rationale', { exact: true }).fill('synthetic: the second report, for another digest, no longer lists it; scope limited to what it assessed');
  await theirs.getByRole('button', { name: 'Record decision' }).click();
  await expect(staff.getByRole('status')).toHaveText('Retest decision recorded.');
  await expect(theirs).toContainText('Retest passed');
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(one.getByRole('row', { name: /Recorded amount equals the gross amount/ })).toContainText('Retest passed');
  // The page now shows nothing waiting and both decisions, with when, by whom and why, and no score.
  await staff.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'My review work' }).click();
  await expect(work).toContainText('Nothing is waiting for your decision.');
  const decided = work.getByRole('table', { name: 'Decisions recorded' });
  await expect(decided.getByRole('row')).toHaveCount(3);
  await expect(decided).toContainText('Review: Confirmed with qualification');
  await expect(decided).toContainText('Retest: Passed');
  await expect(decided).toContainText('reviewer@staff.test');
  await expect(decided).toContainText('pilot finding review');
  expect(await work.innerText()).not.toMatch(/%|\bscore\b|coverage/i);
  await structure(staff);
  // Open this engagement goes to the same engagement page.
  await work.getByRole('button', { name: /^Open engagement/ }).click();
  await expect(staff.getByRole('region', { name: 'Finding: pilot finding review' })).toContainText('Retest passed');
  // The report: origin shown as unauthenticated, and the downloads carry the same facts without a score.
  await expect(one.getByRole('row', { name: /Origin of this report/ })).toContainText('Unauthenticated');
  const [saved] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download report (JSON)' }).click()]);
  const json = JSON.parse(readFileSync(await saved.path(), 'utf8'));
  expect(json.schema).toBe('tokenscope-customer.engagement-report.v1');
  expect(json.pilot_reports).toHaveLength(2);
  expect(json.pilot_reports.every(p => p.authenticity.status === 'unauthenticated')).toBe(true);
  expect(json.retests.map(r => r.decision)).toEqual(['passed']);
  const [plain] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download report (text)' }).click()]);
  const text = readFileSync(await plain.path(), 'utf8');
  expect(text).toContain('NOT ASSESSED');
  expect(text).toContain('Origin: unauthenticated');
  expect(text.split('Consent')[1]).not.toMatch(/\d+%|\bscore\b|\bgrade\b/i);
  await staff.close();
  // The one console line is the browser noting the 400 the service gave the file that is not a pilot report.
  expect(errors).toEqual(['Failed to load resource: the server responded with a status of 400 (Bad Request)']);
});
