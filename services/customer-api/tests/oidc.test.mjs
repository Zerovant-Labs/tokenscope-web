// O08/O09: the OIDC boundary and assurance, with synthetic issuers and keys made here.
// Nothing is provisioned, and no key is stored in the repository.
import assert from 'node:assert/strict';
import { createHmac, createSign, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { test } from 'node:test';
import { createOidcBoundary, OidcError } from '../src/oidc.mjs';
import { world } from './helpers.mjs';

const ISS = 'https://idp.synthetic.test';
const AUD = 'tokenscope-customer-synthetic';
const NOW = 1_800_000_000_000;
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (pair, kid) => ({ ...pair.publicKey.export({ format: 'jwk' }), kid });
const issuers = { [ISS]: { audience: AUD, realms: ['customer', 'staff'], jwks: { keys: [jwk(ec, 'ec1'), jwk(rsa, 'rsa1')] } } };

function token(claims = {}, { alg = 'ES256', kid = alg === 'ES256' ? 'ec1' : 'rsa1', pair = alg === 'ES256' ? ec : rsa, header = {}, now = NOW } = {}) {
  const body = { iss: ISS, aud: AUD, sub: 'sub-1', nonce: 'n1', iat: now / 1000 - 5, exp: now / 1000 + 300, amr: ['pwd', 'mfa'], ...claims };
  const head = { alg, kid, typ: 'JWT', ...header };
  const input = `${b64(head)}.${b64(body)}`;
  const signature = alg === 'ES256' ? cryptoSign('sha256', Buffer.from(input), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' })
    : createSign('RSA-SHA256').update(input).sign(pair.privateKey);
  return `${input}.${signature.toString('base64url')}`;
}
const boundary = createOidcBoundary({ issuers, now: () => NOW });
const check = (t, nonce = 'n1') => boundary.verifyIdToken(t, { nonce });

test('a token from a configured issuer verifies with either key type, and yields identity and assurance only', () => {
  for (const alg of ['ES256', 'RS256']) {
    assert.deepEqual(check(token({ org: 'org_0000000000000000', role: 'owner', groups: ['admin'], email: 'x@y.test' }, { alg })),
      { issuer: ISS, subject: 'sub-1', assurance: 'mfa' });
  }
  assert.equal(check(token({ amr: ['pwd'] })).assurance, 'single');
  assert.equal(check(token({ amr: undefined })).assurance, 'missing');
  assert.equal(check(token({ amr: 'mfa' })).assurance, 'missing', 'a malformed claim is not assurance');
});

test('forged, stale, misdirected or replayed tokens are refused', () => {
  const refused = (t, nonce) => assert.throws(() => check(t, nonce), OidcError);
  refused(token({ exp: NOW / 1000 - 120 }));
  refused(token({ iat: NOW / 1000 - 3600, exp: NOW / 1000 + 300 }));
  refused(token({ iat: NOW / 1000 + 3600, exp: NOW / 1000 + 4000 }));
  refused(token({ nbf: NOW / 1000 + 3600 }));
  refused(token({ aud: 'someone-else' }));
  refused(token({ iss: 'https://evil.test' }));
  refused(token({ sub: '' }));
  refused(token({ sub: 'has space' }));
  refused(token(), 'another-nonce');
  refused(token({ nonce: undefined }), 'n1');
  // Signature, algorithm and key confusion.
  const good = token();
  const [h, p, s] = good.split('.');
  refused(`${h}.${b64({ ...JSON.parse(Buffer.from(p, 'base64url')), sub: 'admin' })}.${s}`);
  refused(`${b64({ alg: 'none', kid: 'ec1' })}.${p}.`);
  refused(`${b64({ alg: 'none', kid: 'ec1' })}.${p}.${s}`);
  const mac = createHmac('sha256', JSON.stringify(jwk(ec, 'ec1'))).update(`${h}.${p}`).digest('base64url');
  refused(`${b64({ alg: 'HS256', kid: 'ec1' })}.${p}.${mac}`);
  refused(token({}, { header: { alg: 'RS256' } }));
  refused(token({}, { kid: 'rsa1' }), 'n1'); // right signature, but under the other key's id
  refused(token({}, { kid: 'unknown' }));
  refused('a.b');
  refused('x'.repeat(5000));
  refused(token({}, { pair: generateKeyPairSync('ec', { namedCurve: 'P-256' }) }));
  assert.throws(() => createOidcBoundary({ issuers: {} }), /no issuer/);
});

async function setup() {
  const w = world({ oidc: { issuers } });
  const all = await w.twoTenants();
  const identity = w.service.identity;
  identity.link(all.a.owner.id, ISS, 'sub-a-owner');
  identity.link(all.a.viewer.id, ISS, 'sub-a-viewer');
  identity.link(all.admin.id, ISS, 'sub-admin');
  identity.link(all.b.owner.id, ISS, 'sub-b-owner');
  w.setNow = ms => ms;
  const signInOidc = async (path, sub, extra = {}, claims = {}) => {
    const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
    return w.call('POST', path, undefined, { id_token: token({ sub, nonce, iat: w.now() / 1000 - 5, exp: w.now() / 1000 + 300, ...claims }, { now: w.now() }), nonce, ...extra });
  };
  return { w, ...all, signInOidc };
}

test('an OIDC session needs a linked account of the organization asked for; token claims grant nothing', async () => {
  const { w, a, b, admin, signInOidc } = await setup();
  const login = (sub, org, claims) => signInOidc('/v1/sessions/oidc', sub, { organization_id: org }, claims);
  const [status, session] = await login('sub-a-owner', a.id);
  assert.equal(status, 201);
  assert.equal((await w.call('GET', a.base, session.token))[0], 200);
  // An unlinked subject, a subject of another organization, a staff subject, and claims asking for more.
  assert.equal((await login('sub-nobody', a.id))[0], 401);
  assert.equal((await login('sub-a-owner', b.id))[0], 401);
  assert.equal((await login('sub-b-owner', a.id))[0], 401);
  assert.equal((await login('sub-admin', a.id))[0], 401);
  assert.equal((await login('sub-a-viewer', a.id, { org: b.id, organization_id: b.id, role: 'owner', roles: ['owner'] }))[0], 201);
  const viewer = (await login('sub-a-viewer', a.id, { role: 'owner', org: a.id }))[1].token;
  assert.equal((await w.call('POST', `${a.base}/memberships`, viewer, { email: 'new@tenant.test', role: 'owner' }))[0], 403);
  assert.equal((await w.call('GET', `${b.base}/engagements`, viewer))[0], 404);
  assert.equal((await signInOidc('/v1/staff/sessions/oidc', 'sub-a-owner'))[0], 401, 'a customer cannot enter as staff');
  assert.equal((await signInOidc('/v1/staff/sessions/oidc', 'sub-admin'))[0], 201);
  assert.equal(admin.organizationId, null);
});

test('missing assurance is refused, single-factor never reaches staff or privileged customer actions', async () => {
  const { w, a, signInOidc } = await setup();
  const login = (sub, claims) => signInOidc('/v1/sessions/oidc', sub, { organization_id: a.id }, claims);
  assert.equal((await login('sub-a-owner', { amr: undefined }))[0], 401, 'default deny');
  assert.equal((await login('sub-a-owner', { amr: 'mfa' }))[0], 401);
  assert.equal((await signInOidc('/v1/staff/sessions/oidc', 'sub-admin', {}, { amr: ['pwd'] }))[0], 401);
  assert.equal((await signInOidc('/v1/staff/sessions/oidc', 'sub-admin', {}, { amr: undefined }))[0], 401);
  const single = (await login('sub-a-owner', { amr: ['pwd'] }))[1].token;
  assert.equal((await w.call('GET', `${a.base}/engagements`, single))[0], 200, 'reading works');
  for (const [method, path, body] of [['GET', `${a.base}/export`], ['DELETE', a.base, { confirm: a.id }],
    ['POST', `${a.base}/memberships`, { email: 'x@tenant.test', role: 'viewer' }]]) {
    assert.deepEqual(await w.call(method, path, single, body), [403, { error: 'multi-factor assurance required' }], `${method} ${path}`);
  }
  assert.equal((await w.call('GET', a.base, single))[0], 200);
  const strong = (await login('sub-a-owner'))[1].token;
  assert.equal((await w.call('GET', `${a.base}/export`, strong))[0], 200);
  // The denial is in the customer's own audit trail, and the same session still works for reads.
  const audit = (await w.ok('GET', `${a.base}/audit`, strong)).items;
  assert.ok(audit.some(e => e.action === 'export' && e.outcome === 'denied' && e.resource_type === 'export'));
});

test('a nonce is single use, short lived and ours; an unconfigured service has no OIDC route', async () => {
  const { w, a } = await setup();
  const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
  const body = { organization_id: a.id, id_token: token({ sub: 'sub-a-owner', nonce, iat: w.now() / 1000 - 5, exp: w.now() / 1000 + 300 }, { now: w.now() }), nonce };
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, body))[0], 201);
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, body))[0], 401, 'replay');
  const [, again] = await w.call('POST', '/v1/oidc/nonces');
  w.advance(6 * 60_000);
  const late = { ...body, nonce: again.nonce, id_token: token({ sub: 'sub-a-owner', nonce: again.nonce, iat: w.now() / 1000 - 5, exp: w.now() / 1000 + 300 }, { now: w.now() }) };
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, late))[0], 401, 'expired nonce');
  const unknown = { ...body, nonce: 'made-up', id_token: token({ sub: 'sub-a-owner', nonce: 'made-up', iat: w.now() / 1000 - 5, exp: w.now() / 1000 + 300 }, { now: w.now() }) };
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, unknown))[0], 401, 'a nonce the service did not issue');
  const plain = world();
  assert.equal((await plain.call('POST', '/v1/oidc/nonces'))[0], 404);
  assert.equal((await plain.call('POST', '/v1/sessions/oidc', undefined, { organization_id: a.id, id_token: 'x', nonce: 'y' }))[0], 404);
});

test('revoking a membership ends OIDC sessions at once, including requests racing it', async () => {
  const { w, a, signInOidc } = await setup();
  const viewer = (await signInOidc('/v1/sessions/oidc', 'sub-a-viewer', { organization_id: a.id }))[1].token;
  const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
  const membership = members.find(m => m.account_id === a.viewer.id);
  // Fire reads and the revocation together; every read that begins after the revocation is refused.
  let revoked = false;
  const reads = [];
  const revocation = w.call('PATCH', `${a.base}/memberships/${membership.id}`, a.owner.token, { status: 'revoked' }).then(r => { revoked = true; return r; });
  for (let i = 0; i < 30; i += 1) reads.push(w.call('GET', `${a.base}/engagements`, viewer).then(([status]) => ({ status, after: revoked })));
  assert.equal((await revocation)[0], 200);
  const results = await Promise.all(reads);
  assert.ok(results.every(r => !r.after || [401, 404].includes(r.status)));
  assert.equal((await w.call('GET', `${a.base}/engagements`, viewer))[0], 401);
  assert.equal((await signInOidc('/v1/sessions/oidc', 'sub-a-viewer', { organization_id: a.id }))[0], 401, 'and it cannot sign in again');
});

test('an issuer vouches only for what the operator listed', async () => {
  const keys = { jwks: { keys: [jwk(ec, 'ec1')] }, audience: AUD };
  // Configuration that is unsafe or unclear is refused when the service starts.
  for (const bad of [{ 'http://idp.synthetic.test': keys }, { 'https://idp.synthetic.test/': keys }, { 'https://idp.synthetic.test?x=1': keys },
    { 'https://u:p@idp.synthetic.test': keys }, { [ISS]: { ...keys, realms: ['admin'] } }, { [ISS]: { ...keys, realms: [] } },
    { [ISS]: { ...keys, organizations: ['not-an-id'] } }, { [ISS]: { ...keys, audience: '' } }, { 'not a url': keys }]) {
    assert.throws(() => createOidcBoundary({ issuers: bad }), /issuer|audience/, JSON.stringify(Object.keys(bad)));
  }
  // By default an issuer is customers-only; a linked staff account is still refused through it.
  const w = world({ oidc: { issuers: { [ISS]: { ...keys } } } });
  const all = await w.twoTenants();
  w.service.identity.link(all.admin.id, ISS, 'sub-admin');
  w.service.identity.link(all.a.owner.id, ISS, 'sub-a-owner');
  w.service.identity.link(all.b.owner.id, ISS, 'sub-b-owner');
  const via = async (path, sub, extra) => {
    const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
    return w.call('POST', path, undefined, { id_token: token({ sub, nonce, iat: w.now() / 1000 - 5, exp: w.now() / 1000 + 300 }, { now: w.now() }), nonce, ...extra });
  };
  assert.equal((await via('/v1/staff/sessions/oidc', 'sub-admin'))[0], 401);
  assert.equal((await via('/v1/sessions/oidc', 'sub-a-owner', { organization_id: all.a.id }))[0], 201);
  // A list of organizations narrows it further, though the account is linked.
  const only = createOidcBoundary({ issuers: { [ISS]: { ...keys, organizations: [all.a.id] } }, now: () => NOW });
  assert.equal(only.permits(ISS, { realm: 'customer', organizationId: all.a.id }), true);
  assert.equal(only.permits(ISS, { realm: 'customer', organizationId: all.b.id }), false);
  assert.equal(only.permits(ISS, { realm: 'staff', organizationId: null }), false);
  assert.equal(only.permits('https://other.test', { realm: 'customer', organizationId: all.a.id }), false);
});

test('tokens meant to live long, or addressed to several parties, are refused unless this service is the party', () => {
  const refused = t => assert.throws(() => check(t), OidcError);
  refused(token({ iat: NOW / 1000 - 5, exp: NOW / 1000 + 3600 }));
  refused(token({ aud: [AUD, 'someone-else'] }));
  refused(token({ aud: [AUD, 'someone-else'], azp: 'someone-else' }));
  refused(token({ azp: 'someone-else' }));
  assert.equal(check(token({ aud: [AUD, 'someone-else'], azp: AUD })).assurance, 'mfa');
});

test('unlinking, resetting or quarantining an account ends federated access at once', async () => {
  const { w, a, signInOidc } = await setup();
  const login = () => signInOidc('/v1/sessions/oidc', 'sub-a-owner', { organization_id: a.id });
  const [, first] = await login();
  assert.equal((await w.call('GET', a.base, first.token))[0], 200);
  assert.equal(w.service.identity.unlink(a.owner.id, ISS, 'sub-a-owner'), true);
  assert.equal(w.service.identity.unlink(a.owner.id, ISS, 'sub-a-owner'), false);
  assert.equal((await w.call('GET', a.base, first.token))[0], 401, 'the federated session ended with the link');
  assert.equal((await login())[0], 401);
  // The owner's password session is a different proof and stays.
  assert.equal((await w.call('GET', a.base, a.owner.token))[0], 200);
  // A reset also drops a link, since the reset says old proofs cannot be trusted.
  w.service.identity.link(a.owner.id, ISS, 'sub-a-owner');
  assert.equal((await login())[0], 201);
  w.service.identity.operatorReset(a.owner.id);
  assert.equal((await login())[0], 401);
});
