#!/usr/bin/env node
// A scripted walkthrough of the pilot review states over real HTTP on loopback, in one process, with synthetic accounts that exist
// only while it runs (nothing is printed that signs in). Usage:
//   node pilot/walkthrough.mjs [--first FILE] [--second FILE] [--json]
// FILE is a pilot-report.json written by tokenscope-scan-pilot (default: the fixtures beside this file). The second report must be for
// a different observed program digest. Steps: load the first report into an engagement, review its finding, record a remediation, load
// the second report, submit it as the fix evidence, record the retest, and show the refusals that keep a retest honest.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { totpAt } from '../src/identity.mjs';
import { createHttpServer, createService } from '../src/server.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const first = load(option('--first', `${fixtures}pilot-report-1.json`));
const second = load(option('--second', `${fixtures}pilot-report-2.json`));
const asJson = args.includes('--json');
const PASSWORD = `walkthrough-${Math.random().toString(16).slice(2)}-synthetic`;
const log = [];
const say = text => { if (!asJson) console.log(text); };

const offset = -20 * 60_000; // seeded a little in the past, so no one-time code is the current one later
const outbox = [];
const service = createService({ now: () => Date.now() + offset, deliver: message => outbox.push(message), providerStatus: { source: 'synthetic', ready: true } });
const server = createHttpServer(service);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const step = (title) => say(`\n== ${title}`);

async function http(method, path, token, body) {
  const response = await fetch(`${origin}${path}`, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
  const payload = await response.json().catch(() => null);
  log.push({ method, path: path.replace(/(org|eng|plt|evd|rvw|rem|rts|rev)_[0-9a-f]{16}/g, '$1_…'), status: response.status });
  say(`   ${method} ${path.replace(/(org|eng|plt|evd|rvw|rem|rts|rev)_[0-9a-f]{16}/g, '$1_…')} -> ${response.status}${response.status >= 400 ? ` ${payload?.error}` : ''}`);
  return [response.status, payload];
}
const ok = async (...a) => { const [s, p] = await http(...a); if (s >= 300) throw new Error(`unexpected ${s}: ${p?.error}`); return p; };
const code = (secret, ahead) => totpAt(secret, Math.floor((Date.now() + offset) / 30_000) + ahead);
async function person(email, organizationId) {
  const message = outbox.at(-1);
  const { enrollment_id, totp_secret: secret } = await ok('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
  const { account_id: id } = await ok('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(secret, 0) });
  const { token } = await ok('POST', organizationId ? '/v1/sessions' : '/v1/staff/sessions', undefined, { email, password: PASSWORD, totp: code(secret, 1), ...(organizationId && { organization_id: organizationId }) });
  return { id, token };
}

try {
  step('Setup: a staff administrator, a staff reviewer, an organization with an owner and a member (synthetic)');
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await person('admin@staff.test');
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  const reviewer = await person('reviewer@staff.test');
  const { id: org } = await ok('POST', '/v1/organizations', admin.token, { name: 'Pilot walkthrough (synthetic)' });
  const base = `/v1/organizations/${org}`;
  await ok('POST', `${base}/memberships`, admin.token, { email: 'owner@walkthrough.test', role: 'owner' });
  const owner = await person('owner@walkthrough.test', org);
  await ok('POST', `${base}/memberships`, owner.token, { email: 'member@walkthrough.test', role: 'member' });
  const member = await person('member@walkthrough.test', org);

  step(`Intake: an engagement for program ${first.report.scope.program_id}, consent to import and to review, one revision per observed digest`);
  const day = 86_400_000;
  const now = Date.now() + offset;
  const engagement = await ok('POST', `${base}/engagements`, owner.token, { title: 'Pilot walkthrough engagement', authorization_reference: 'synthetic-pilot-1',
    target_program_id: first.report.scope.program_id, not_before: now - day, not_after: now + 30 * day });
  await ok('PATCH', `${base}/engagements/${engagement.id}`, owner.token, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) await ok('POST', `${base}/consents`, owner.token, { engagement_id: engagement.id, purpose, expires_at: now + day });
  for (const [i, doc] of [first, second].entries()) {
    await ok('POST', `${base}/revisions`, member.token, { engagement_id: engagement.id, source_revision: String(i + 1).repeat(40), elf_sha256: doc.report.observed_program_sha256 });
  }
  await ok('PUT', `${base}/engagements/${engagement.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });

  step('Load the first report (POST pilotreports, owner or member)');
  const one = await ok('POST', `${base}/pilotreports`, member.token, { engagement_id: engagement.id, document: first });
  const unassessed = one.report.items.filter(i => i.disposition === 'unassessed').map(i => `${i.kind} ${i.name}`);
  say(`   relation: ${one.compare.relation}; observed digest ${one.report.observed_program_sha256.slice(0, 12)}…; evidence record ${one.evidence_id.slice(0, 8)}…`);
  say(`   not assessed (never shown as passed): ${unassessed.join('; ') || 'none'}`);
  say(`   findings: ${one.report.findings.map(f => `${f.title} [${f.key}]`).join('; ') || 'none'}`);

  step('Review each finding (POST reviews, assigned staff reviewer, pilot_report_id + finding_key + the report\'s evidence_id)');
  const reviews = [];
  for (const f of one.report.findings) {
    reviews.push(await ok('POST', `${base}/reviews`, reviewer.token, { engagement_id: engagement.id, evidence_id: one.evidence_id, pilot_report_id: one.id, finding_key: f.key,
      disposition: 'confirmed_with_qualification', note: `Reviewed: ${f.title}`, severity: 'medium', severity_rationale: 'Synthetic: impact and limits stated by the reviewer; exploitability not established.' }));
  }

  step('Remediation (POST remediations, owner or member)');
  const fixes = [];
  for (const r of reviews) fixes.push(await ok('POST', `${base}/remediations`, member.token, { engagement_id: engagement.id, review_id: r.id, note: 'Customer-stated change (synthetic, not assessed here)' }));

  step('Load the second report, for another program digest');
  const two = await ok('POST', `${base}/pilotreports`, member.token, { engagement_id: engagement.id, document: second });
  say(`   relation to the previous report: ${two.compare.relation}; Scan's own word: ${two.report.retest}; pinned prior digest matches: ${two.compare.prior_matches}`);
  say(`   no longer listed (not the same as fixed): ${two.compare.findings.no_longer_reported.length}; still listed: ${two.compare.findings.still_reported.length}; new: ${two.compare.findings.new.length}`);
  say(`   items still not assessed: ${two.report.items.filter(i => i.disposition === 'unassessed').map(i => i.name).join(', ') || 'none'}`);

  step('Refusals that keep a retest honest');
  for (const fix of fixes) {
    await ok('PATCH', `${base}/remediations/${fix.id}`, member.token, { evidence_id: one.evidence_id, status: 'fix_submitted' });
    const [status, payload] = await http('POST', `${base}/retests`, reviewer.token, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed', rationale: 'x' });
    say(`   the first report as fix evidence: ${status} ${payload?.error}`);
    await ok('PATCH', `${base}/remediations/${fix.id}`, member.token, { evidence_id: two.evidence_id, status: 'fix_submitted' });
  }

  step('Retest decision (POST retests, assigned staff reviewer only), on the second report as the fix evidence');
  const retests = [];
  for (const fix of fixes) {
    retests.push(await ok('POST', `${base}/retests`, reviewer.token, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed',
      rationale: 'Synthetic: the second report, for a different program digest, no longer lists the finding; limited to what that report assessed.' }));
  }
  const after = await Promise.all(fixes.map(f => ok('GET', `${base}/remediations/${f.id}`, owner.token)));
  say(`\nResult: ${after.map(f => f.status).join(', ') || 'no findings'} (fix status after the retest decision); a retest never changes what was not assessed.`);
  if (asJson) console.log(JSON.stringify({ requests: log, relation: two.compare, unassessed_first: unassessed, fixes: after.map(f => f.status), retests: retests.map(r => r.decision) }, null, 1));
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
}
