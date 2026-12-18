// Scan's pilot report carried through the engagement records: loaded, reviewed per finding, remediated and retested.
// The fixtures are the real output of tokenscope-scan-pilot on Scan's synthetic fixture (pilot/fixtures/README.md).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { before, describe, test } from 'node:test';
import { canonical, compare, findingKey, normalize } from '../src/pilot-report.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryRecordStore } from '../src/record-store.mjs';
import { openBackup } from '../src/recovery.mjs';
import { world } from './helpers.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../pilot/fixtures/${name}`, import.meta.url), 'utf8'));
const [R1, R2, RSAME] = ['pilot-report-1.json', 'pilot-report-2.json', 'pilot-report-unchanged.json'].map(fixture);
const D1 = R1.report.observed_program_sha256;
const D2 = R2.report.observed_program_sha256;
const D3 = createHash('sha256').update('a third, synthetic program digest').digest('hex');
const PROGRAM = R1.report.scope.program_id;

describe('pilot report logic', () => {
  test('a finding keeps its key when its message, evidence pointer or position change, and loses it when its rule, instruction or title do', () => {
    const f = R1.report.findings[0];
    const key = findingKey(f);
    assert.match(key, /^[0-9a-f]{16}$/);
    assert.equal(findingKey({ ...f, message: 'a different message with 3% in it', evidence: '/autoscan/findings/7' }), key);
    for (const change of [{ rule_id: 'OTHER' }, { instruction: 'open' }, { title: 'another title' }]) assert.notEqual(findingKey({ ...f, ...change }), key);
  });

  test('the stored form is canonical, drops Scan\'s rendered text, and refuses a document that is not the pilot schema', () => {
    const a = normalize(R1);
    assert.equal(a.report.rendered, undefined);
    assert.equal(normalize({ ...R1, rendered: 'something else' }).digest, a.digest, 'the rendered text is not part of the identity');
    const reordered = { schema: R1.schema, report: Object.fromEntries(Object.entries(R1.report).reverse()) };
    assert.equal(normalize(reordered).digest, a.digest, 'key order does not matter');
    assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
    assert.match(normalize({ ...R1, schema: 'tokenscope-scan.pilot-report.v2' }).error, /not a tokenscope-scan.pilot-report.v1/);
    const twin = structuredClone(R1);
    twin.report.findings.push({ ...twin.report.findings[0], message: 'same rule, instruction and title' });
    assert.match(normalize(twin).error, /same rule, instruction and title/);
  });

  test('comparison: no earlier report, changed digest, unchanged digest; a finding no longer listed is not called fixed', () => {
    const first = { id: 'plt_0000000000000001', ...normalize(R1) };
    const second = normalize(R2).report;
    assert.deepEqual(compare(undefined, normalize(R1).report).relation, 'no_previous_report');
    const c = compare(first, second);
    assert.equal(c.relation, 'digest_changed');
    assert.equal(c.prior_matches, true);
    assert.equal(c.agrees_with_report, true);
    assert.equal(c.findings.no_longer_reported.length, 1);
    assert.deepEqual(c.findings.still_reported, []);
    assert.ok(!JSON.stringify(c).match(/fixed|resolved|score|coverage|percent/i), 'the comparison states no verdict and no number');
    const same = compare(first, normalize(RSAME).report);
    assert.equal(same.relation, 'digest_unchanged');
    assert.deepEqual(same.findings.still_reported, first.report.findings.map(f => f.key));
    assert.equal(compare(first, { ...second, observed_program_sha256: null }).relation, 'unknown');
  });

  test('items that stay unassessed stay unassessed in both fixtures, and no report field is a score', () => {
    for (const doc of [R1, R2]) {
      const unassessed = doc.report.items.filter(i => i.disposition === 'unassessed').map(i => i.name);
      assert.ok(unassessed.includes('ConfidentialTransferMint') && unassessed.includes('no-loss-of-funds'));
      assert.ok(!Object.keys(doc.report).some(k => /score|coverage|percent/i.test(k)));
    }
  });
});

describe('pilot report through the service', () => {
  let w, admin, reviewer, other, owner, writer, viewer, base, engagement, revision1, revision2, load, review;
  before(async () => {
    w = world();
    admin = await w.staff('admin@staff.test', 'staff_admin');
    reviewer = await w.staff('reviewer@staff.test', 'staff_reviewer');
    other = await w.staff('other@staff.test', 'staff_reviewer');
    const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name: 'Pilot Org' });
    base = `/v1/organizations/${id}`;
    owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
    writer = await w.member(owner, id, 'member@tenant.test', 'member');
    viewer = await w.member(owner, id, 'viewer@tenant.test', 'viewer');
    for (const u of [admin, reviewer, other, owner, writer, viewer]) await w.signIn(u);
    const post = (c, u, body) => w.ok('POST', `${base}/${c}`, u.token, body);
    engagement = await post('engagements', owner, { title: 'pilot engagement', authorization_reference: 'synthetic-auth-1', target_program_id: PROGRAM,
      not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
    await w.ok('PATCH', `${base}/engagements/${engagement.id}`, owner.token, { status: 'active' });
    load = (user, document, engagementId = engagement.id) => w.call('POST', `${base}/pilotreports`, user.token, { engagement_id: engagementId, document });
    // Refused before any consent, and before any revision is registered.
    assert.equal((await load(writer, R1))[0], 409);
    await post('consents', owner, { engagement_id: engagement.id, purpose: 'import_evidence', expires_at: w.now() + 86_400_000 });
    await post('consents', owner, { engagement_id: engagement.id, purpose: 'staff_review', expires_at: w.now() + 86_400_000 });
    assert.deepEqual((await load(writer, R1)), [409, { error: 'register a revision with the report\'s observed program digest first' }]);
    revision1 = await post('revisions', writer, { engagement_id: engagement.id, source_revision: 'a'.repeat(40), elf_sha256: D1 });
    revision2 = await post('revisions', writer, { engagement_id: engagement.id, source_revision: 'b'.repeat(40), elf_sha256: D2 });
    await w.ok('PUT', `${base}/engagements/${engagement.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
    for (const u of [admin, reviewer, owner, writer]) await w.signIn(u);
  });
  const get = (user, path) => w.ok('GET', `${base}/${path}`, user.token);

  test('only an owner or member loads a report; a viewer, a reviewer and an outsider cannot; a malformed or foreign report is refused', async () => {
    assert.equal((await load(viewer, R1))[0], 403);
    assert.equal((await load(reviewer, R1))[0], 403);
    const bad = [{ ...R1, extra: 1 }, { ...R1, schema: 'other' }, { schema: R1.schema }, { ...R1, report: { ...R1.report, score: 97 } },
      { ...R1, report: { ...R1.report, retest: 'fixed' } }, { ...R1, report: { ...R1.report, items: [{ ...R1.report.items[0], disposition: 'passed' }] } }];
    for (const document of bad) assert.equal((await load(writer, document))[0], 400, JSON.stringify(document).slice(0, 80));
    const elsewhere = structuredClone(R1);
    elsewhere.report.scope.program_id = '11111111111111111111111111111113';
    assert.deepEqual(await load(writer, elsewhere), [409, { error: 'the report is for a different program than the engagement' }]);
    const wrongScan = structuredClone(R1);
    wrongScan.report.scan_matches_scope = false;
    assert.equal((await load(writer, wrongScan))[1].error, 'the report\'s saved scan is not of the scoped program');
    const noDigest = structuredClone(R1);
    noDigest.report.observed_program_sha256 = null;
    assert.match((await load(writer, noDigest))[1].error, /no observed program digest/);
    assert.equal((await get(owner, 'pilotreports')).items.length, 0, 'nothing was stored by a refusal');
  });

  test('the first report is stored as recorded, with its own evidence record, its unassessed items intact and no score', async () => {
    const [status, one] = await load(writer, R1);
    assert.equal(status, 201);
    assert.equal(one.revision_id, revision1.id);
    assert.equal(one.compare.relation, 'no_previous_report');
    assert.equal(one.report.retest, 'no_prior_assessment');
    assert.deepEqual(one.report.items.filter(i => i.disposition === 'unassessed').map(i => i.name).sort(), ['ConfidentialTransferMint', 'FutureExtension', 'TransferHook', 'no-loss-of-funds']);
    assert.ok(one.report.findings.every(f => /^[0-9a-f]{16}$/.test(f.key)));
    assert.ok(!JSON.stringify(one).match(/"score"|coverage|percent/i));
    const evidence = await get(owner, `evidence/${one.evidence_id}`);
    assert.deepEqual([evidence.kind, evidence.revision_id, evidence.artifact_sha256], ['report', revision1.id, one.report_sha256]);
    assert.deepEqual(await load(writer, R1), [409, { error: 'this report is already loaded' }]);
    assert.equal((await get(viewer, `pilotreports/${one.id}`)).id, one.id, 'a viewer reads it');
    assert.equal((await get(reviewer, 'pilotreports')).items.length, 1, 'the assigned reviewer reads it, with consent');
    assert.equal((await w.call('GET', `${base}/pilotreports`, other.token))[1].items?.length ?? 0, 0, 'an unassigned reviewer sees none');
    review = { report: one };
  });

  test('a review of a finding names the report, its evidence and the finding; a bare or mismatched reference is refused', async () => {
    const { report } = review;
    const finding = report.report.findings[0];
    const post = body => w.call('POST', `${base}/reviews`, reviewer.token, { engagement_id: engagement.id, note: 'synthetic review', ...body });
    assert.equal((await post({ evidence_id: report.evidence_id, pilot_report_id: report.id }))[0], 400);
    assert.equal((await post({ evidence_id: report.evidence_id, finding_key: finding.key }))[0], 400);
    assert.equal((await post({ evidence_id: report.evidence_id, pilot_report_id: report.id, finding_key: 'f'.repeat(16), disposition: 'confirmed' }))[0], 404);
    assert.equal((await post({ evidence_id: report.evidence_id, pilot_report_id: 'plt_ffffffffffffffff', finding_key: finding.key, disposition: 'confirmed' }))[0], 404);
    assert.equal((await post({ evidence_id: report.evidence_id, pilot_report_id: report.id, finding_key: finding.key, disposition: 'confirmed', severity: 'medium' }))[0], 400, 'a severity needs its rationale');
    assert.equal((await w.call('POST', `${base}/reviews`, writer.token, { engagement_id: engagement.id, evidence_id: report.evidence_id, pilot_report_id: report.id,
      finding_key: finding.key, disposition: 'confirmed', note: 'x' }))[0], 403, 'a customer does not review');
    // Not confirmed: it returns to review and is not remediated.
    const unsure = (await post({ evidence_id: report.evidence_id, pilot_report_id: report.id, finding_key: finding.key, disposition: 'needs_information' }))[1];
    assert.equal((await w.call('POST', `${base}/remediations`, writer.token, { engagement_id: engagement.id, review_id: unsure.id, note: 'fix' }))[0], 409);
    const rejected = (await post({ evidence_id: report.evidence_id, pilot_report_id: report.id, finding_key: finding.key, disposition: 'rejected_property_or_fixture' }))[1];
    assert.equal((await w.call('POST', `${base}/remediations`, writer.token, { engagement_id: engagement.id, review_id: rejected.id, note: 'fix' }))[0], 409);
    const [status, confirmed] = await post({ evidence_id: report.evidence_id, pilot_report_id: report.id, finding_key: finding.key, disposition: 'confirmed_with_qualification',
      severity: 'medium', severity_rationale: 'Impact and limits stated by the reviewer; exploitability not established.' });
    assert.equal(status, 201);
    review.review = confirmed;
  });

  test('remediation, then a retest on a changed program digest: the second report shows the digest changed and the finding no longer listed', async () => {
    const { report, review: reviewed } = review;
    const fix = await w.ok('POST', `${base}/remediations`, writer.token, { engagement_id: engagement.id, review_id: reviewed.id, note: 'customer-stated change (synthetic)' });
    const [status, two] = await load(writer, R2);
    assert.equal(status, 201);
    assert.equal(two.revision_id, revision2.id);
    assert.deepEqual([two.compare.relation, two.compare.previous_id, two.compare.prior_matches, two.compare.agrees_with_report], ['digest_changed', report.id, true, true]);
    assert.deepEqual(two.compare.findings.no_longer_reported, [report.report.findings[0].key]);
    assert.ok(two.report.items.some(i => i.disposition === 'unassessed'), 'what was not assessed is still not assessed');
    // The fix is submitted with the new report as its evidence; only a reviewer decides.
    await w.ok('PATCH', `${base}/remediations/${fix.id}`, writer.token, { evidence_id: two.evidence_id, status: 'fix_submitted' });
    assert.equal((await w.call('POST', `${base}/retests`, writer.token, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed', rationale: 'x' }))[0], 403);
    const retest = await w.ok('POST', `${base}/retests`, reviewer.token, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed',
      rationale: 'The second report, for program digest 9d0a…, no longer lists the finding; scope limited to the properties it assessed.' });
    assert.equal(retest.evidence_id, two.evidence_id);
    assert.equal((await get(owner, `remediations/${fix.id}`)).status, 'closed');
    review.fix = fix;
    review.two = two;
  });

  test('a retest cannot rest on evidence that is not a changed-digest pilot report, and cannot pass while the report still lists the finding', async () => {
    const { report, review: reviewed } = review;
    const post = (c, user, body) => w.call('POST', `${base}/${c}`, user.token, { engagement_id: engagement.id, ...body });
    const mk = async note => (await post('remediations', writer, { review_id: reviewed.id, note }))[1];
    const submit = (fix, evidence_id) => w.ok('PATCH', `${base}/remediations/${fix.id}`, writer.token, { evidence_id, status: 'fix_submitted' });
    const decide = (fix, decision) => post('retests', reviewer, { remediation_id: fix.id, decision, rationale: 'synthetic' });
    // The first report again: the same digest.
    let fix = await mk('same digest');
    await submit(fix, report.evidence_id);
    assert.match((await decide(fix, 'passed'))[1].error, /older|after the one that was reviewed/);
    // A later report for the same program digest (Scan's own word for it: digest_unchanged).
    const sameDigest = await load(writer, RSAME);
    assert.equal(sameDigest[0], 201);
    assert.equal(sameDigest[1].compare.relation, 'digest_changed', 'relative to the report loaded just before it (the second one), the digest did change');
    fix = await mk('same digest, later report');
    await submit(fix, sameDigest[1].evidence_id);
    assert.match((await decide(fix, 'passed'))[1].error, /same program digest/);
    // Plain evidence that is no pilot report.
    const plain = await post('evidence', writer, { revision_id: revision1.id, kind: 'trace', artifact_sha256: 'e'.repeat(64), size_bytes: 1 });
    fix = await mk('plain evidence');
    await submit(fix, plain[1].id);
    assert.match((await decide(fix, 'passed'))[1].error, /needs a pilot report/);
    // A later report for another digest that still lists the finding: failed and inconclusive are allowed, passed is not.
    const third = structuredClone(R1);
    third.report.observed_program_sha256 = D3;
    third.report.scope.program_sha256 = D3;
    third.report.scope.prior_program_sha256 = D2;
    third.report.retest = 'digest_changed';
    await w.ok('POST', `${base}/revisions`, writer.token, { engagement_id: engagement.id, source_revision: 'c'.repeat(40), elf_sha256: D3 });
    const loaded = (await load(writer, third));
    assert.equal(loaded[0], 201);
    assert.deepEqual(loaded[1].compare.findings.still_reported, [report.report.findings[0].key], 'the report loaded just before it listed the finding too');
    assert.equal(loaded[1].compare.relation, 'digest_changed');
    fix = await mk('still listed');
    await submit(fix, loaded[1].evidence_id);
    // The reviewed report listed the finding, the new one lists it too: passing is refused.
    assert.match((await decide(fix, 'passed'))[1].error, /still lists the finding/);
    assert.equal((await decide(fix, 'inconclusive'))[0], 201);
    assert.equal((await decide(fix, 'failed'))[0], 201);
    assert.equal((await get(owner, `remediations/${fix.id}`)).status, 'open', 'a failed retest reopens the fix');
  });

  test('a record of one organization is invisible to another; the export carries the reports', async () => {
    const foreignOrg = await w.ok('POST', '/v1/organizations', admin.token, { name: 'Other Org' });
    const stranger = await w.member(admin, foreignOrg.id, 'owner@other.test', 'owner');
    await w.signIn(stranger);
    const id = review.report.id;
    assert.equal((await w.call('GET', `${base}/pilotreports/${id}`, stranger.token))[0], 404);
    assert.equal((await w.call('GET', `/v1/organizations/${foreignOrg.id}/pilotreports/${id}`, stranger.token))[0], 404);
    assert.equal((await w.ok('GET', `/v1/organizations/${foreignOrg.id}/pilotreports`, stranger.token)).items.length, 0);
    const exported = await get(owner, 'export');
    assert.ok(Object.keys(exported.records ?? exported).length > 0);
    assert.ok(JSON.stringify(exported).includes(review.report.report_sha256), 'the export holds the loaded report');
  });

  test('deleting a closed engagement removes its pilot reports and their evidence records with it', async () => {
    await w.ok('PATCH', `${base}/engagements/${engagement.id}`, owner.token, { status: 'closed' });
    await w.signIn(owner);
    const [status] = await w.call('DELETE', `${base}/engagements/${engagement.id}`, owner.token);
    assert.equal(status, 204);
    assert.deepEqual([(await get(owner, 'pilotreports')).items.length, (await get(owner, 'evidence')).items.length], [0, 0]);
  });
});

test('a loaded report, its evidence record and a finding review survive a restart through the record store', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pilot-store-'));
  try {
    const [store, KEY, audit] = [memoryRecordStore(), Buffer.alloc(32, 7), { key: Buffer.alloc(32, 1) }];
    const w = world({ dataDir, audit, recordStore: store });
    await w.service.loadRecords();
    const admin = await w.staff('admin@staff.test', 'staff_admin');
    const reviewer = await w.staff('reviewer@staff.test', 'staff_reviewer');
    const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name: 'Persist Org' });
    const base = `/v1/organizations/${id}`;
    const owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
    for (const u of [admin, reviewer, owner]) await w.signIn(u);
    const post = (c, u, body) => w.ok('POST', `${base}/${c}`, u.token, body);
    const e = await post('engagements', owner, { title: 't', authorization_reference: 'r', target_program_id: PROGRAM, not_before: w.now() - 1000, not_after: w.now() + 86_400_000 });
    await w.ok('PATCH', `${base}/engagements/${e.id}`, owner.token, { status: 'active' });
    for (const purpose of ['import_evidence', 'staff_review']) await post('consents', owner, { engagement_id: e.id, purpose, expires_at: w.now() + 3_600_000 });
    await post('revisions', owner, { engagement_id: e.id, source_revision: 'a'.repeat(40), elf_sha256: D1 });
    await w.ok('PUT', `${base}/engagements/${e.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
    await w.signIn(reviewer);
    const loaded = await post('pilotreports', owner, { engagement_id: e.id, document: R1 });
    await post('reviews', reviewer, { engagement_id: e.id, evidence_id: loaded.evidence_id, pilot_report_id: loaded.id, finding_key: loaded.report.findings[0].key, disposition: 'confirmed', note: 'n' });
    await w.service.settle();
    const kindsOf = service => openBackup(service.backup(KEY), KEY).organizations.find(o => o.organization.name === 'Persist Org').records;
    const before = JSON.parse(JSON.stringify(kindsOf(w.service)));
    const second = world({ dataDir, audit, recordStore: store, startAt: w.now() });
    await second.service.loadRecords();
    const after = JSON.parse(JSON.stringify(kindsOf(second.service)));
    assert.deepEqual(after.pilotreport, before.pilotreport);
    assert.deepEqual(after.review.map(r => [r.pilot_report_id, r.finding_key]), [[loaded.id, loaded.report.findings[0].key]]);
    assert.ok(after.pilotreport.length === 1 && after.evidence.some(x => x.id === loaded.evidence_id));
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
