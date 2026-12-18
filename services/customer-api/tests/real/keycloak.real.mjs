// On-demand checks of the OpenID Connect adapter against a REAL Keycloak. Set KEYCLOAK_URL (a loopback
// Keycloak in dev mode) and KEYCLOAK_ENV_FILE (a file holding KC_ADMIN and KC_ADMIN_PW); without both
// the tests are skipped. A throwaway realm, clients and synthetic users are created and the realm is
// deleted afterwards; the admin credentials are never printed. Run with `npm run test:real`; not part of
// `node --test` or CI. The Keycloak process is not started or stopped here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { discoverIssuers } from '../../src/keycloak.mjs';
import { createOidcBoundary, OidcError } from '../../src/oidc.mjs';
import { world } from '../helpers.mjs';
import { claimsOf, startRealm } from './keycloak-harness.mjs';

const URL_ = process.env.KEYCLOAK_URL;
const FILE = process.env.KEYCLOAK_ENV_FILE;
const skip = !URL_ ? 'KEYCLOAK_URL is not set' : !FILE ? 'KEYCLOAK_ENV_FILE is not set' : false;
const STAFF_SECRET = 'abcdefghij0123456789';

let kc;
let issuerEntry;
before(async () => {
  if (skip) return;
  kc = await startRealm({ url: URL_, envFile: FILE });
  await kc.user('customer');
  await kc.user('staff', { otpSecret: STAFF_SECRET });
  await kc.user('stranger');
  issuerEntry = { audience: kc.client, development: true, discover: true, realms: ['customer', 'staff'], mfaAcr: ['2'] };
});
after(async () => { if (kc) await kc.stop(); });

// A service that trusts the real realm, with the customer and the staff user linked to synthetic accounts.
async function setup() {
  const oidc = await discoverIssuers({ [kc.issuer]: issuerEntry });
  // Setup signs people in and moves the clock on; starting early lets it catch up to real time without ever going back.
  const w = world({ oidc, startAt: Date.now() - 30 * 60_000 });
  const all = await w.twoTenants();
  w.service.identity.link(all.a.owner.id, kc.issuer, kc.users.customer.id);
  w.service.identity.link(all.admin.id, kc.issuer, kc.users.staff.id);
  // From here the service's clock follows real time, as the realm's does.
  assert.ok(Date.now() - w.now() >= 0, 'setup did not outrun real time');
  w.advance(Date.now() - w.now());
  const signIn = async (login, path = '/v1/sessions/oidc') => {
    const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
    const got = await login(nonce);
    assert.ok(got.idToken, got.refused);
    return w.call('POST', path, undefined, { id_token: got.idToken, nonce, ...(path === '/v1/sessions/oidc' && { organization_id: all.a.id }) });
  };
  return { w, oidc, signIn, ...all };
}
const header = token => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));

test('discovery reads the real realm and keeps only its signing key', { skip }, async () => {
  const found = await discoverIssuers({ [kc.issuer]: issuerEntry });
  const keys = found.issuers[kc.issuer].jwks.keys;
  assert.ok(keys.length >= 1 && keys.every(k => k.use === 'sig' && k.alg === 'RS256'), JSON.stringify(keys.map(k => [k.use, k.alg])));
  const all = await (await fetch(`${kc.issuer}/protocol/openid-connect/certs`)).json();
  assert.ok(all.keys.length > keys.length, 'the realm also publishes an encryption key, which was left out');
  assert.equal(typeof found.refresh, 'function');
});

test('authorization code with PKCE and a nonce: a password login is single factor, a step-up login is the second factor', { skip }, async () => {
  const { w, a, signIn } = await setup();
  const plain = await kc.login('customer');
  assert.deepEqual([plain.claims.acr, plain.claims.aud, plain.claims.azp, plain.claims.amr], ['1', kc.client, kc.client, undefined], 'real claim shape: acr 1, no amr');
  assert.equal(plain.claims.nonce, plain.nonce);
  const customer = await signIn(nonce => kc.login('customer', { nonce }));
  assert.equal(customer[0], 201);
  assert.equal((await w.call('GET', `${a.base}/engagements`, customer[1].token))[0], 200, 'reading works');
  assert.deepEqual(await w.call('GET', `${a.base}/export`, customer[1].token), [403, { error: 'multi-factor assurance required' }], 'acr 1 is single factor');
  // Asking for level 2 without the second factor does not produce a code at all.
  assert.ok((await kc.login('customer', { acr: '2' })).refused);
  // Staff: password alone is acr 1 and cannot enter; with the OTP step-up it is acr 2 and can.
  assert.equal((await signIn(nonce => kc.login('staff', { nonce }), '/v1/staff/sessions/oidc'))[0], 401);
  const staff = await kc.login('staff', { acr: '2', nonce: undefined });
  assert.equal(staff.claims.acr, '2');
  const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
  const again = await kc.login('staff', { acr: '2', nonce, otpAt: Date.now() + 30_000 });
  assert.equal(again.claims.acr, '2');
  assert.equal((await w.call('POST', '/v1/staff/sessions/oidc', undefined, { id_token: again.idToken, nonce }))[0], 201);
});

test('only linked accounts sign in; the wrong audience, a wrong or reused nonce and an expired token are refused with their own reason', { skip }, async () => {
  const { w, oidc, signIn, a } = await setup();
  assert.equal((await signIn(nonce => kc.login('stranger', { nonce })))[0], 401, 'a valid token for an unlinked person');
  // The same person asking through another client: the audience is that client, not this service's.
  const wrong = await kc.login('customer', { clientId: kc.other });
  assert.equal(wrong.claims.aud, kc.other);
  assert.equal((await signIn(async nonce => ({ idToken: (await kc.login('customer', { clientId: kc.other, nonce })).idToken })))[0], 401);
  // Reuse and a nonce that is not the service's.
  const [, { nonce }] = await w.call('POST', '/v1/oidc/nonces');
  const token = (await kc.login('customer', { nonce })).idToken;
  const body = { id_token: token, nonce, organization_id: a.id };
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, body))[0], 201);
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, body))[0], 401, 'replay');
  const [, fresh] = await w.call('POST', '/v1/oidc/nonces');
  assert.equal((await w.call('POST', '/v1/sessions/oidc', undefined, { ...body, nonce: fresh.nonce }))[0], 401, 'a token minted for another nonce');
  // Precise reasons, at the boundary, with the clock moved.
  const now = Date.now();
  const at = ms => createOidcBoundary({ issuers: oidc.issuers, now: () => now + ms });
  const good = (await kc.login('customer', { nonce: 'n-real' })).idToken;
  assert.equal(at(1000).verifyIdToken(good, { nonce: 'n-real' }).subject, kc.users.customer.id);
  assert.throws(() => at(1000).verifyIdToken(good, { nonce: 'other' }), /wrong nonce/);
  assert.throws(() => at(6 * 60_000).verifyIdToken(good, { nonce: 'n-real' }), error => error instanceof OidcError && error.message === 'token expired');
  assert.throws(() => at(1000).verifyIdToken(wrong.idToken, { nonce: wrong.nonce }), /wrong audience/);
  const [h, p, s] = good.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...claimsOf(good), sub: kc.users.staff.id })).toString('base64url')}.${s}`;
  assert.throws(() => at(1000).verifyIdToken(forged, { nonce: 'n-real' }), /bad signature/);
  assert.ok(p);
});

test('a key rotation in the realm is followed once, and not on demand without limit', { skip }, async () => {
  const { w, signIn } = await setup();
  const known = new Set();
  // The realm may keep signing with the old key for a moment after a rotation, so wait for a key not seen before.
  const newKey = async nonce => {
    for (let tries = 0; tries < 20; tries += 1) {
      const got = await kc.login('customer', { nonce });
      const kid = header(got.idToken).kid;
      if (!known.has(kid)) { known.add(kid); return got; }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error('the realm kept signing with a known key');
  };
  const sameKey = nonce => kc.login('customer', { nonce });
  assert.equal((await signIn(newKey))[0], 201, 'the key the service started with');
  await kc.rotate();
  assert.equal((await signIn(newKey))[0], 201, 'a new key was read from the realm and accepted');
  await kc.rotate();
  assert.equal((await signIn(newKey))[0], 401, 'a second unknown key within a minute is not chased');
  w.advance(61_000);
  assert.equal((await signIn(sameKey))[0], 201, 'a minute later it is');
});

test('a revoked realm session or a disabled user obtains no new token; an issued ID token lives only until it expires', { skip }, async () => {
  const { oidc } = await setup();
  const first = await kc.login('customer');
  // The single sign-on session answers without the password while it lasts (a wrong password proves none was asked for).
  const silent = await kc.login('customer', { jar: first.jar, password: 'not-the-password' });
  assert.ok(silent.idToken, silent.refused);
  assert.notEqual(silent.claims.acr, '2', 'a session reused without authenticating is never the second factor');
  await kc.logout(kc.users.customer.id);
  const revoked = await kc.login('customer', { jar: first.jar, password: 'not-the-password' });
  assert.ok(revoked.refused && !revoked.idToken, 'after the realm revokes the session the password is asked for again');
  // A disabled user cannot sign in even with the right password.
  await kc.setEnabled(kc.users.stranger.id, false);
  assert.ok((await kc.login('stranger')).refused);
  await kc.setEnabled(kc.users.stranger.id, true);
  // The adapter does not ask the realm whether a token's session is still alive: an ID token issued before the
  // revocation verifies until it expires (about five minutes) and not after. That is the bound, not a revocation.
  const now = Date.now();
  const boundary = at => createOidcBoundary({ issuers: oidc.issuers, now: () => now + at });
  assert.equal(boundary(2000).verifyIdToken(first.idToken, { nonce: first.nonce }).subject, kc.users.customer.id);
  assert.throws(() => boundary(6 * 60_000).verifyIdToken(first.idToken, { nonce: first.nonce }), /token expired/);
});
