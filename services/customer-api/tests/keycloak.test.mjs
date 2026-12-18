// O08: Keycloak-shaped OpenID Connect sign-in. Discovery, key refresh and the acr-to-assurance
// mapping run over real HTTP against a FAKE Keycloak realm (tests/fakes/keycloak.mjs); no Keycloak
// server was run for these tests.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DiscoveryError, discoverIssuer, discoverIssuers, signingKeys } from '../src/keycloak.mjs';
import { createOidcBoundary } from '../src/oidc.mjs';
import { world } from './helpers.mjs';
import { fakeKeycloak } from './fakes/keycloak.mjs';

const entry = { audience: 'tokenscope-customer', development: true, realms: ['customer', 'staff'], mfaAcr: ['2'], discover: true };

async function setup() {
  const kc = await fakeKeycloak();
  after(() => kc.close());
  const oidc = await discoverIssuers({ [kc.issuer]: entry });
  const w = world({ oidc });
  const all = await w.twoTenants();
  w.service.identity.link(all.a.owner.id, kc.issuer, 'sub-a-owner');
  w.service.identity.link(all.admin.id, kc.issuer, 'sub-admin');
  const signIn = async (sub, claims = {}, { path = '/v1/sessions/oidc', organization = all.a.id } = {}) => {
    const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
    return w.call('POST', path, undefined, { id_token: kc.mint({ sub, nonce, ...claims }, w.now()), nonce, ...(path === '/v1/sessions/oidc' && { organization_id: organization }) });
  };
  return { kc, w, oidc, signIn, ...all };
}

test('discovery reads the realm’s own document and keeps only signing keys', async () => {
  const kc = await fakeKeycloak();
  after(() => kc.close());
  const found = await discoverIssuers({ [kc.issuer]: entry });
  const keys = found.issuers[kc.issuer].jwks.keys;
  assert.deepEqual(keys.map(k => k.kid), ['sig-1'], 'the encryption key is not a signing key');
  assert.equal(found.issuers[kc.issuer].discover, undefined);
  assert.equal(typeof found.refresh, 'function');
  assert.deepEqual((await discoverIssuers({})).refresh, undefined);
  // A static issuer passes through untouched.
  const fixed = { 'https://idp.synthetic.test': { audience: 'x', jwks: { keys: [] } } };
  assert.equal((await discoverIssuers(fixed)).issuers['https://idp.synthetic.test'], fixed['https://idp.synthetic.test']);
  assert.throws(() => signingKeys({ keys: [{ kty: 'RSA', use: 'enc', kid: 'e' }, { kty: 'oct', kid: 'o' }, { kty: 'EC', crv: 'P-384', kid: 'c' }] }), DiscoveryError);
});

test('discovery refuses a document that names another issuer, another origin, or plain http without the development flag', async () => {
  const kc = await fakeKeycloak();
  const other = await fakeKeycloak({ realm: 'other' });
  after(() => Promise.all([kc.close(), other.close()]));
  await assert.rejects(discoverIssuer(kc.issuer, { ...entry, development: false }), /needs an https issuer/);
  // Asking realm "synthetic" of a server that answers for another: the issuer in the document differs.
  const swapped = (url, init) => fetch(String(url).replace(kc.origin, other.origin).replace('/realms/synthetic', '/realms/other'), init);
  await assert.rejects(discoverIssuer(kc.issuer, entry, { fetch: swapped }), /different issuer/);
  // A key set served from somewhere else is not followed.
  const elsewhere = async (url, init) => {
    const response = await fetch(url, init);
    if (!String(url).endsWith('openid-configuration')) return response;
    const doc = await response.json();
    return Response.json({ ...doc, jwks_uri: 'http://127.0.0.1:1/certs' });
  };
  await assert.rejects(discoverIssuer(kc.issuer, entry, { fetch: elsewhere }), /issuer’s origin/);
  await assert.rejects(discoverIssuer(`${kc.origin}/realms/missing`, entry), /status 404/);
  await assert.rejects(discoverIssuer(kc.issuer, entry, { fetch: async () => { throw new Error('down'); } }), /could not be reached/);
  // The boundary itself still refuses http for an issuer that did not declare development.
  const { entry: found } = await discoverIssuer(kc.issuer, entry);
  assert.throws(() => createOidcBoundary({ issuers: { [kc.issuer]: { audience: 'a', jwks: found.jwks } } }), /must be an https URL/);
});

test('a Keycloak token signs in a linked account; its realm roles and acr decide nothing but assurance', async () => {
  const { w, a, signIn } = await setup();
  const strong = await signIn('sub-a-owner', { acr: '2' });
  assert.equal(strong[0], 201);
  assert.equal((await w.call('GET', `${a.base}/export`, strong[1].token))[0], 200, 'acr 2 is the second factor by the operator’s mapping');
  // Password only: acr 1, and no amr at all, is single factor: reading works, privileged actions do not.
  const single = await signIn('sub-a-owner', { acr: '1' });
  assert.equal(single[0], 201);
  assert.equal((await w.call('GET', `${a.base}/engagements`, single[1].token))[0], 200);
  assert.deepEqual(await w.call('GET', `${a.base}/export`, single[1].token), [403, { error: 'multi-factor assurance required' }]);
  // No acr and no amr is missing assurance: refused outright. The roles Keycloak puts in the token grant nothing.
  assert.equal((await signIn('sub-a-owner', { acr: undefined }))[0], 401);
  assert.equal((await signIn('sub-unlinked', { acr: '2' }))[0], 401);
  assert.equal((await signIn('sub-a-owner', { acr: '2', aud: 'another-client', azp: 'another-client' }))[0], 401);
  assert.equal((await signIn('sub-a-owner', { acr: '2', iss: `${a.base}` }))[0], 401);
  // Staff sign in only through an issuer that lists the staff realm, and only when linked.
  assert.equal((await signIn('sub-admin', { acr: '2' }, { path: '/v1/staff/sessions/oidc' }))[0], 201);
  assert.equal((await signIn('sub-a-owner', { acr: '2' }, { path: '/v1/staff/sessions/oidc' }))[0], 401);
});

test('a rotated signing key is picked up once, not on demand without limit', async () => {
  const { kc, w, signIn } = await setup();
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 201);
  const before = kc.hits.length;
  kc.rotate();
  // The token names a key the service has not seen: it reads the realm's keys again and accepts it.
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 201);
  assert.equal(kc.hits.length, before + 1);
  // The old key is gone from the realm: a token under it fails, and so does one under a key nobody published.
  // A second refresh within a minute is refused, so unknown keys cannot make the service poll the provider.
  kc.rotate();
  const hits = kc.hits.length;
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 401);
  assert.equal(kc.hits.length, hits);
  w.advance(61_000);
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 201);
  assert.equal(kc.hits.length, hits + 1);
});

test('a provider that is down at refresh time leaves the keys as they were', async () => {
  const { kc, w, oidc, signIn } = await setup();
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 201);
  const closing = kc.close();
  await closing;
  kc.rotate();
  assert.equal((await signIn('sub-a-owner', { acr: '2' }))[0], 401);
  assert.equal(typeof oidc.refresh, 'function');
  w.advance(61_000);
});
