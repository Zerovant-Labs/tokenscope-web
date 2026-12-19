// The engagement report: assembled from records the caller may read, with no score, unassessed items kept unassessed, and every
// loaded pilot report shown as unauthenticated until Scan defines a signature.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { world } from './helpers.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../pilot/fixtures/${name}`, import.meta.url), 'utf8'));

test('the report carries what was loaded, assessed, reviewed, fixed and retested, and says what it is not', async () => {
  const w = world();
  const { admin, reviewer, a, b } = await w.twoTenants();
  const call = (method, path, user, body) => w.call(method, path, user.token, body);
  const first = fixture('pilot-report-1.json');
  const engagement = await w.ok('POST', `${a.base}/engagements`, a.owner.token, { title: 'report engagement', authorization_reference: 'synthetic-report',
    target_program_id: first.report.scope.program_id, not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
  await w.ok('PATCH', `${a.base}/engagements/${engagement.id}`, a.owner.token, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) await w.ok('POST', `${a.base}/consents`, a.owner.token, { engagement_id: engagement.id, purpose, expires_at: w.now() + 86_400_000 });
  await w.ok('POST', `${a.base}/revisions`, a.writer.token, { engagement_id: engagement.id, source_revision: '1'.repeat(40), elf_sha256: first.report.observed_program_sha256 });
  await w.ok('PUT', `${a.base}/engagements/${engagement.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
  const loaded = await w.ok('POST', `${a.base}/pilotreports`, a.writer.token, { engagement_id: engagement.id, document: first });
  assert.equal(loaded.authenticity.status, 'unauthenticated');
  const finding = loaded.report.findings[0];
  await w.ok('POST', `${a.base}/reviews`, reviewer.token, { engagement_id: engagement.id, evidence_id: loaded.evidence_id, pilot_report_id: loaded.id, finding_key: finding.key,
    disposition: 'confirmed_with_qualification', note: 'reviewed', severity: 'medium', severity_rationale: 'Impact and limits stated by the reviewer.' });

  for (const who of [a.owner, a.writer, a.viewer]) assert.equal((await call('GET', `${a.base}/engagements/${engagement.id}/report`, who))[0], 200);
  const [, report] = await call('GET', `${a.base}/engagements/${engagement.id}/report`, a.viewer);
  assert.equal(report.schema, 'tokenscope-customer.engagement-report.v1');
  assert.equal(report.engagement.id, engagement.id);
  assert.equal(report.pilot_reports.length, 1);
  const [pilot] = report.pilot_reports;
  assert.deepEqual([pilot.authenticity.status, pilot.observed_program_sha256], ['unauthenticated', first.report.observed_program_sha256]);
  assert.equal(pilot.items.filter(i => i.disposition === 'unassessed').length, 4, 'the unassessed items stay unassessed');
  assert.deepEqual(pilot.findings.map(f => f.key), [finding.key]);
  assert.deepEqual(report.reviews.map(r => [r.finding_key, r.severity, r.severity_rationale.startsWith('Impact')]), [[finding.key, 'medium', true]]);
  assert.ok(report.evidence.some(e => e.kind === 'report' && e.file_stored === false));
  assert.ok(report.statements.some(s => /no score/i.test(s)) && report.statements.some(s => /unauthenticated/i.test(s)));
  const text = JSON.stringify({ ...report, statements: [] });
  assert.ok(!/"rendered"|score|percent/i.test(text), `nothing is scored or rendered: ${text.match(/.{40}("rendered"|score|percent).{40}/i)?.[0]}`);
  assert.ok(!/"(password|totp|totp_secret|token|secret|passwordHash)":/i.test(text), "no credential field");

  // Only readers of the organization, and only its own engagements.
  for (const who of [admin, reviewer]) assert.ok([403, 404].includes((await call('GET', `${a.base}/engagements/${engagement.id}/report`, who))[0]));
  assert.equal((await call('GET', `${a.base}/engagements/${engagement.id}/report`, b.owner))[0], 404);
  assert.equal((await call('GET', `${b.base}/engagements/${engagement.id}/report`, b.owner))[0], 404);
  assert.equal((await call('GET', `${a.base}/engagements/${engagement.id}/report`, { token: undefined }))[0], 401);
  assert.equal((await call('POST', `${a.base}/engagements/${engagement.id}/report`, a.owner, {}))[0], 404);
  const trail = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
  assert.ok(trail.some(e => e.action === 'read' && e.resource_type === 'engagement' && e.outcome === 'allowed'));
});
