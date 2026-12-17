import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createHttpServer } from '../src/server.mjs';
import { POLICY, totpAt } from '../src/identity.mjs';
import { PASSWORD, world } from './helpers.mjs';

async function oneOrganization() {
  const w = world();
  const admin = await w.staff('admin@staff.test', 'staff_admin');
  const { id } = await w.ok('POST', '/v1/organizations', admin.token, { name: 'alpha' });
  const owner = await w.member(admin, id, 'owner@tenant.test', 'owner');
  const attempt = (changes = {}) => w.call('POST', '/v1/sessions', undefined,
    { organization_id: id, email: owner.email, password: PASSWORD, totp: w.code(owner.secret), ...changes });
  const read = token => w.call('GET', `/v1/organizations/${id}`, token);
  return { w, admin, id, owner, attempt, read };
}

test('TOTP matches the RFC 6238 SHA-1 vector', () => {
  assert.equal(totpAt(Buffer.from('12345678901234567890').toString('hex'), 1), '287082');
});

test('MFA is required: no session before a code confirms enrollment, none without one', async () => {
  const { w, id, owner, attempt } = await oneOrganization();
  await w.ok('POST', `/v1/organizations/${id}/memberships`, owner.token, { email: 'new@tenant.test', role: 'member' });
  const { token } = w.outbox.at(-1);
  const enrollment = await w.ok('POST', '/v1/enrollments', undefined, { token, password: PASSWORD });
  w.advance(60_000);
  const early = await attempt({ email: 'new@tenant.test', totp: w.code(enrollment.totp_secret) });
  assert.equal(early[0], 401);
  const wrong = w.code(enrollment.totp_secret) === '000000' ? '111111' : '000000';
  assert.equal((await w.call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id: enrollment.enrollment_id, totp: wrong }))[0], 401);
  assert.equal((await attempt({ totp: undefined }))[0], 400);
});

test('invitations are single use, expire and are never returned to the inviter', async () => {
  const { w, id, owner } = await oneOrganization();
  const response = await w.ok('POST', `/v1/organizations/${id}/memberships`, owner.token, { email: 'late@tenant.test', role: 'viewer' });
  const { token } = w.outbox.at(-1);
  assert.ok(!JSON.stringify(response).includes(token));
  w.advance(POLICY.inviteMs + 1);
  assert.equal((await w.call('POST', '/v1/enrollments', undefined, { token, password: PASSWORD }))[0], 401);
  assert.equal((await w.call('POST', '/v1/enrollments', undefined, { token: w.outbox[0].token, password: PASSWORD }))[0], 401);
});

test('a code cannot be replayed and failures look alike', async () => {
  const { w, owner, attempt } = await oneOrganization();
  w.advance(60_000);
  const totp = w.code(owner.secret);
  assert.equal((await attempt({ totp }))[0], 201);
  const replay = await attempt({ totp });
  const unknown = await attempt({ email: 'nobody@tenant.test' });
  const wrong = await attempt({ password: 'not-the-password-here' });
  assert.deepEqual([replay, unknown, wrong], Array(3).fill([401, { error: 'authentication failed' }]));
});

test('parallel wrong guesses lock the account, and the lock expires', async () => {
  const { w, owner, attempt } = await oneOrganization();
  w.advance(60_000);
  await Promise.all(Array.from({ length: 12 }, () => attempt({ password: 'not-the-password-here' })));
  assert.equal((await attempt())[0], 401);
  w.advance(POLICY.lockMs + 1);
  assert.equal((await attempt({ totp: w.code(owner.secret) }))[0], 201);
});

test('sessions expire when idle and at their absolute limit, and end on sign-out', async () => {
  const { w, owner, read } = await oneOrganization();
  await w.signIn(owner);
  assert.equal((await read(owner.token))[0], 200);
  w.advance(POLICY.idleMs + 1);
  assert.equal((await read(owner.token))[0], 401);
  await w.signIn(owner);
  for (let used = 0; used < POLICY.sessionMs; used += POLICY.idleMs - 1) {
    await read(owner.token);
    w.advance(POLICY.idleMs - 1);
  }
  assert.equal((await read(owner.token))[0], 401);
  await w.signIn(owner);
  assert.equal((await w.call('DELETE', '/v1/session', owner.token))[0], 204);
  assert.equal((await read(owner.token))[0], 401);
});

test('a recovery code works once, ends every session and requires new enrollment', async () => {
  const { w, id, owner, read } = await oneOrganization();
  await w.signIn(owner);
  const body = { organization_id: id, email: owner.email, password: PASSWORD, recovery_code: owner.recovery[0] };
  assert.equal((await w.call('POST', '/v1/recoveries', undefined, { ...body, password: 'not-the-password-here' }))[0], 401);
  const enrollment = await w.ok('POST', '/v1/recoveries', undefined, body);
  assert.equal((await read(owner.token))[0], 401);
  assert.equal((await w.call('POST', '/v1/recoveries', undefined, body))[0], 401);
  const { recovery_codes } = await w.ok('POST', '/v1/enrollments/confirm', undefined,
    { enrollment_id: enrollment.enrollment_id, totp: w.code(enrollment.totp_secret) });
  assert.ok(!recovery_codes.includes(owner.recovery[1]));
  await w.signIn(Object.assign(owner, { secret: enrollment.totp_secret }));
});

test('an operator reset ends sessions and invalidates the old factors', async () => {
  const { w, owner, read, attempt } = await oneOrganization();
  await w.signIn(owner);
  assert.equal(w.service.identity.operatorReset(owner.id), true);
  assert.equal((await read(owner.token))[0], 401);
  w.advance(60_000);
  assert.equal((await attempt())[0], 401);
  await w.signIn(await w.enroll(w.outbox.at(-1)));
  assert.equal((await w.call('POST', '/v1/operator-reset', owner.token, {}))[0], 401);
});

test('revoking a member ends their session at once and keeps a usable owner', async () => {
  const { w, id, owner } = await oneOrganization();
  await w.signIn(owner);
  const other = await w.member(owner, id, 'member@tenant.test', 'member');
  const base = `/v1/organizations/${id}`;
  const list = (await w.ok('GET', `${base}/memberships`, owner.token)).items;
  const of = email => list.find(m => m.email === email).id;
  await w.ok('PATCH', `${base}/memberships/${of('member@tenant.test')}`, owner.token, { status: 'revoked' });
  assert.equal((await w.call('GET', base, other.token))[0], 401);
  assert.equal((await w.call('PATCH', `${base}/memberships/${of(owner.email)}`, owner.token, { role: 'viewer' }))[0], 409);
  // An invited owner who has not enrolled cannot take over yet.
  await w.ok('POST', `${base}/memberships`, owner.token, { email: 'second@tenant.test', role: 'owner' });
  assert.equal((await w.call('PATCH', `${base}/memberships/${of(owner.email)}`, owner.token, { status: 'revoked' }))[0], 409);
});

test('staff and customer accounts and routes stay separate', async () => {
  const { w, admin, id, owner } = await oneOrganization();
  assert.throws(() => w.service.identity.invite({ organizationId: id, email: 'x@tenant.test', staffRole: 'staff_admin' }));
  assert.throws(() => w.service.identity.invite({ email: 'x@tenant.test' }));
  w.advance(60_000);
  const asStaff = await w.call('POST', '/v1/staff/sessions', undefined, { email: owner.email, password: PASSWORD, totp: w.code(owner.secret) });
  const asCustomer = await w.call('POST', '/v1/sessions', undefined, { organization_id: id, email: admin.email, password: PASSWORD, totp: w.code(admin.secret) });
  assert.deepEqual([asStaff[0], asCustomer[0]], [401, 401]);
  await w.signIn(owner);
  assert.equal((await w.call('POST', '/v1/organizations', owner.token, { name: 'mine' }))[0], 403);
});

test('real email domains are refused', async () => {
  const { w, id, owner } = await oneOrganization();
  await w.signIn(owner);
  const invite = email => w.call('POST', `/v1/organizations/${id}/memberships`, owner.token, { email, role: 'viewer' });
  for (const email of ['person@gmail.com', 'person@company.io', 'person@test.com']) assert.equal((await invite(email))[0], 400, email);
});

test('HTTP refuses foreign hosts, other content types, oversized and malformed bodies', async t => {
  const server = createHttpServer(world().service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const send = (headers, body) => new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/v1/sessions', headers }, response => {
      response.resume();
      resolve([response.statusCode, response.headers]);
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
  const json = { 'content-type': 'application/json' };
  assert.equal((await send({ ...json, host: 'attacker.example' }, '{}'))[0], 421);
  assert.equal((await send({ 'content-type': 'text/plain' }, '{}'))[0], 415);
  assert.equal((await send(json, '{'))[0], 400);
  assert.equal((await send(json, `"${'x'.repeat(70_000)}"`))[0], 413);
  const [status, headers] = await send(json, '{}');
  assert.equal(status, 400);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['access-control-allow-origin'], undefined);
});
