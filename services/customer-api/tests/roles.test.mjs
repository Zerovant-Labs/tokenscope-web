// The two halves of "this caller belongs to this organization", each tested
// alone. The buckets are built by hand so that only one half can refuse: through
// the service the other one would cover for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, roleIn } from '../src/authorization.mjs';

const bucket = (...memberships) => ({ record: { id: 'org_a' }, membership: new Map(memberships.map((m, i) => [i, m])) });
const caller = organizationId => ({ realm: 'customer', organizationId, accountId: 'acc_1' });
const owner = { account_id: 'acc_1', role: 'owner', status: 'active' };
const read = (principal, target) => decide({ principal, bucket: target, type: 'organization', action: 'read', at: 0 });

test('control: an active member of the matching organization is allowed', () => {
  assert.equal(roleIn(caller('org_a'), bucket(owner)), 'owner');
  assert.equal(read(caller('org_a'), bucket(owner)), 'allow');
});

test('organization match: another organization’s account is refused even with an active membership here', () => {
  assert.equal(roleIn(caller('org_b'), bucket(owner)), null);
  assert.equal(read(caller('org_b'), bucket(owner)), 'hidden');
});

test('active membership: a matching account without one is refused', () => {
  for (const [name, target] of [
    ['none', bucket()],
    ['someone else’s', bucket({ ...owner, account_id: 'acc_2' })],
    ['revoked', bucket({ ...owner, status: 'revoked' })],
  ]) {
    assert.equal(roleIn(caller('org_a'), target), null, name);
    assert.equal(read(caller('org_a'), target), 'hidden', name);
  }
});
