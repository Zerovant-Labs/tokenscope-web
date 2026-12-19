// The scripted pilot walkthrough runs end to end over loopback HTTP and ends where the contract says.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the walkthrough loads two reports, refuses the stale evidence, and closes the fix only on the second', () => {
  const out = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../pilot/walkthrough.mjs', import.meta.url)), '--json'], { encoding: 'utf8', timeout: 60_000 }));
  assert.equal(out.relation.relation, 'digest_changed');
  assert.deepEqual(out.fixes, ['closed']);
  assert.deepEqual(out.retests, ['passed']);
  assert.ok(out.unassessed_first.includes('property no-loss-of-funds'));
  const retests = out.requests.filter(r => r.method === 'POST' && r.path.endsWith('/retests'));
  assert.deepEqual(retests.map(r => r.status), [409, 201], 'the first report as evidence is refused, the second accepted');
  assert.ok(!JSON.stringify(out).match(/token|password|secret/i), 'nothing that signs in is printed');
  // Identifiers for Master's lifecycle checker: added fields only, each in its documented shape.
  assert.match(out.engagement_id, /^eng_[0-9a-f]{16}$/);
  assert.match(out.organization_id, /^org_[0-9a-f]{16}$/);
  assert.equal(out.evidence.length, 2);
  for (const e of out.evidence) assert.ok(/^evd_[0-9a-f]{16}$/.test(e.id) && /^[0-9a-f]{64}$/.test(e.sha256) && /^[0-9a-f]{64}$/.test(e.observed_program_sha256) && /^plt_[0-9a-f]{16}$/.test(e.pilot_report_id));
  assert.notEqual(out.evidence[0].sha256, out.evidence[1].sha256);
  assert.deepEqual(out.finding_keys.map(k => /^[0-9a-f]{16}$/.test(k)), [true]);
  for (const [field, prefix] of [['review_ids', 'rvw'], ['remediation_ids', 'rem'], ['retest_ids', 'rts'], ['pilot_report_ids', 'plt']]) {
    assert.ok(out[field].length && out[field].every(id => new RegExp(`^${prefix}_[0-9a-f]{16}$`).test(id)), field);
  }
  assert.deepEqual(out.findings.map(f => [f.key, f.final_status]), [[out.finding_keys[0], 'closed']]);
  assert.deepEqual(out.findings[0].retest_id, out.retest_ids[0]);
  // Signing and monitoring, added for the Master demo: authenticated reports from two keys, and two deliveries.
  assert.deepEqual(out.authenticity.map(a => [a.status, a.key_id, a.current]), [['authenticated', 'synthetic-publisher-2026a', 'authenticated'], ['authenticated', 'synthetic-publisher-2026b', 'authenticated']]);
  assert.match(out.signer_set_id, /^sgn_[0-9a-f]{16}$/);
  assert.deepEqual(out.monitoring.deliveries.map(d => [d.status, d.last_sequence]), [['accepted', 1], ['accepted', 2]]);
  assert.ok(out.monitoring.deliveries.every(d => /^[0-9a-f]{64}$/.test(d.content_sha256)));
  assert.equal(out.monitoring.freshness, 'stale');
  assert.deepEqual(out.monitoring.retest_request_states, ['approved_not_run', 'approved_not_run']);
});
