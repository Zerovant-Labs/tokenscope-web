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
});
