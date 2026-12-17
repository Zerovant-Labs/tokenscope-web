import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { base32, seedDemo } from '../src/demo.mjs';
import { POLICY, totpAt } from '../src/identity.mjs';
import { createService } from '../src/server.mjs';

test('base32 matches the RFC 4648 vector', () => {
  assert.equal(base32(Buffer.from('foobar').toString('hex')), 'MZXW6YTBOI');
});

test('the service seeds nothing by itself', async () => {
  const service = createService();
  await assert.rejects(service.handle({ method: 'GET', path: '/v1/session' }), /authentication required/);
  assert.deepEqual(service.identity.snapshot(), []);
  service.close();
});

test('every demonstration account signs in with the current code', async t => {
  const { service, organization, password, users } = await seedDemo();
  t.after(() => service.close());
  assert.equal(users.length, 5);
  for (const user of users) {
    const [status] = await service.handle({ method: 'POST', path: user.organizationId ? '/v1/sessions' : '/v1/staff/sessions',
      body: { email: user.email, password, totp: totpAt(user.secret, Math.floor(Date.now() / POLICY.totpStepMs)),
        ...(user.organizationId && { organization_id: organization }) } });
    assert.equal(status, 201, user.email);
  }
});

test('the command prints where to sign in and serves the workspace on loopback', async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/demo.mjs', import.meta.url))],
    { env: { ...process.env, CUSTOMER_API_DEMO_PORT: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGTERM'));
  let out = '';
  while (!out.includes('One-time codes')) [out] = [out + (await once(child.stdout, 'data'))[0]];
  assert.match(out, /synthetic data only/);
  assert.match(out, /org_[0-9a-f]{16}/);
});

test('the demonstration includes Scan’s monitoring sample, one event acknowledged', async t => {
  const { service, organization, password, users } = await seedDemo();
  t.after(() => service.close());
  const owner = users.find(u => u.label === 'Owner');
  const [, { token }] = await service.handle({ method: 'POST', path: '/v1/sessions',
    body: { email: owner.email, password, organization_id: organization, totp: totpAt(owner.secret, Math.floor(Date.now() / POLICY.totpStepMs)) } });
  const list = async name => (await service.handle({ method: 'GET', path: `/v1/organizations/${organization}/${name}`, token }))[1].items;
  assert.equal((await list('monitorevents')).length, 5);
  assert.equal((await list('acknowledgments')).length, 1);
});
