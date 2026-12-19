import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvePorts } from '../staging/stack.mjs';

test('staging ports: defaults, a base, single overrides, the saved choice, and refusals', () => {
  assert.deepEqual(resolvePorts({}), { api: 41901, keycloak: 41080, keycloak_management: 41090, openbao: 41200, openbao_cluster: 41201, postgres: 41432 });
  const based = resolvePorts({ STAGING_PORT_BASE: '52000', STAGING_PORT_API: '53000' });
  assert.deepEqual(based, { api: 53000, keycloak: 52001, keycloak_management: 52002, openbao: 52003, openbao_cluster: 52004, postgres: 52005 });
  assert.equal(resolvePorts({ STAGING_PORT_OPENBAO: '50000' }).openbao_cluster, 50001);
  assert.deepEqual(resolvePorts({}, based), based, 'later commands need no variables');
  assert.deepEqual(resolvePorts({ STAGING_PORT_BASE: '52000', STAGING_PORT_API: '53000' }, based), based);
  assert.throws(() => resolvePorts({ STAGING_PORT_BASE: '54000' }, based), /was set up with/);
  assert.throws(() => resolvePorts({ STAGING_PORT_API: '80' }), /1024 to 65535/);
  assert.throws(() => resolvePorts({ STAGING_PORT_BASE: '65534' }), /1024 to 65535/);
  assert.throws(() => resolvePorts({ STAGING_PORT_API: '41432' }), /same port/);
});
