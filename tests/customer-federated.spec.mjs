// Browser sign-in through an identity provider: the page sends the person away with a PKCE challenge, state and nonce, and on return
// this service redeems the code and checks the ID token. The provider here is a synthetic one on loopback (discovery, authorization,
// token and key endpoints), signing with a key made in the test. A real Keycloak is exercised on demand by tests/real/keycloak.real.mjs.
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { freePort } from '../scripts/preview-port.mjs';
import { discoverIssuers } from '../services/customer-api/src/keycloak.mjs';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';

const PASSWORD = 'synthetic-password-only';
const CLIENT = 'tokenscope-customer-synthetic';
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
let idp, idpOrigin, service, server, origin, organization, issued, seen, subjectOf;

test.beforeAll(async () => {
  issued = new Map(); // code -> { challenge, nonce, redirect, sub }
  seen = [];
  subjectOf = 'subject-owner';
  const idpPort = await freePort();
  idpOrigin = `http://127.0.0.1:${idpPort}`;
  const jwk = { ...ec.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' };
  idp = createServer(async (request, response) => {
    const url = new URL(request.url, idpOrigin);
    const json = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer: idpOrigin, jwks_uri: `${idpOrigin}/jwks`, authorization_endpoint: `${idpOrigin}/authorize`, token_endpoint: `${idpOrigin}/token` });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      seen.push(Object.fromEntries(q));
      const code = randomBytes(12).toString('hex');
      issued.set(code, { challenge: q.get('code_challenge'), nonce: q.get('nonce'), redirect: q.get('redirect_uri'), sub: subjectOf, used: false });
      response.writeHead(302, { Location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state'))}` });
      return response.end();
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      let text = '';
      for await (const chunk of request) text += chunk;
      const form = new URLSearchParams(text);
      const grant = issued.get(form.get('code'));
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!grant || grant.used || grant.challenge !== challenge || grant.redirect !== form.get('redirect_uri') || form.get('client_id') !== CLIENT) return json(400, { error: 'invalid_grant' });
      grant.used = true;
      const now = Math.floor(Date.now() / 1000);
      const input = `${b64({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${b64({ iss: idpOrigin, aud: CLIENT, sub: grant.sub, nonce: grant.nonce, iat: now - 2, exp: now + 300, amr: ['pwd', 'mfa'] })}`;
      const signature = cryptoSign('sha256', Buffer.from(input), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
      return json(200, { id_token: `${input}.${signature.toString('base64url')}` });
    }
    return json(404, {});
  });
  idp.listen(idpPort, '127.0.0.1');
  await once(idp, 'listening');

  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const outbox = [];
  const oidc = await discoverIssuers({ [idpOrigin]: { audience: CLIENT, development: true, discover: true, realms: ['customer'], mfaAcr: [], redirect_uris: [`${origin}/app/`] } });
  service = createService({ deliver: m => outbox.push(m), oidc });
  server = createHttpServer(service);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
  const code = secret => totpAt(secret, Math.floor(Date.now() / 30_000));
  const enroll = async message => {
    const started = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    const done = await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id: started.enrollment_id, totp: code(started.totp_secret) });
    return { email: message.email, secret: started.totp_secret, id: done.account_id ?? started.account_id };
  };
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await enroll(outbox.at(-1));
  const staff = (await call('POST', '/v1/staff/sessions', undefined, { email: admin.email, password: PASSWORD, totp: totpAt(admin.secret, Math.floor(Date.now() / 30_000) + 1) })).token;
  organization = (await call('POST', '/v1/organizations', staff, { name: 'Federated synthetic organization' })).id;
  await call('POST', `/v1/organizations/${organization}/memberships`, staff, { email: 'owner@tenant.test', role: 'owner' });
  const owner = await enroll(outbox.at(-1));
  service.identity.link(owner.id, idpOrigin, 'subject-owner');
});
test.afterAll(async () => {
  for (const s of [server, idp]) {
    s.closeAllConnections();
    await new Promise(resolve => s.close(resolve));
  }
  service.close();
});

const providerButton = page => page.getByRole('button', { name: /^Continue with 127\.0\.0\.1/ });

test('a person signs in through the identity provider, with PKCE, state and a nonce, and nothing is left behind', async ({ page }) => {
  seen.length = 0;
  await page.goto(`${origin}/app/`);
  await expect(providerButton(page)).toBeVisible();
  // The organization comes first: without it nothing starts.
  await providerButton(page).click();
  await expect(page.getByRole('alert')).toHaveText('Enter your organization ID first.');
  await page.getByLabel('Organization ID', { exact: true }).fill(organization);
  await providerButton(page).click();
  await expect(page.getByText('Signed in with the owner role.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Federated synthetic organization' })).toBeVisible();
  // What the provider was asked.
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ response_type: 'code', client_id: CLIENT, scope: 'openid', code_challenge_method: 'S256', redirect_uri: `${origin}/app/` });
  expect(seen[0].state.length).toBeGreaterThanOrEqual(20);
  expect(seen[0].code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // The code and state are gone from the address, and nothing pending stays in the browser.
  expect(page.url()).toBe(`${origin}/app/`);
  expect(await page.evaluate(() => sessionStorage.length + localStorage.length)).toBe(0);
});

test('a person the service does not know is refused and the sign-in form stays', async ({ page }) => {
  subjectOf = 'subject-stranger';
  try {
    await page.goto(`${origin}/app/`);
    await page.getByLabel('Organization ID', { exact: true }).fill(organization);
    await providerButton(page).click();
    await expect(page.getByRole('alert')).toContainText('Not signed in');
    await expect(page.getByRole('heading', { name: 'Sign in', level: 2 })).toBeVisible();
    await expect(page.locator('#workspace')).toBeHidden();
    expect(page.url()).toBe(`${origin}/app/`);
  } finally {
    subjectOf = 'subject-owner';
  }
});

test('a return that this page did not start is refused, and nothing is sent to the service', async ({ page }) => {
  const calls = [];
  page.on('request', r => { if (r.url().includes('/v1/oidc/callback')) calls.push(r.url()); });
  await page.goto(`${origin}/app/?code=forged&state=forged`);
  await expect(page.getByRole('alert')).toContainText('was not started from this page');
  expect(calls).toEqual([]);
  expect(page.url()).toBe(`${origin}/app/`);
  await page.goto(`${origin}/app/?error=access_denied&state=x`);
  await expect(page.getByRole('alert')).toContainText('Not signed in');
});

test('the service refuses a replayed code, an unlisted return address and an unknown issuer', async () => {
  const post = body => fetch(`${origin}/v1/oidc/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const nonce = async () => (await (await fetch(`${origin}/v1/oidc/nonces`, { method: 'POST' })).json()).nonce;
  const verifier = randomBytes(40).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const n = await nonce();
  issued.set('known-code', { challenge, nonce: n, redirect: `${origin}/app/`, sub: 'subject-owner', used: false });
  const good = { issuer: idpOrigin, code: 'known-code', code_verifier: verifier, redirect_uri: `${origin}/app/`, nonce: n, organization_id: organization };
  expect((await post(good)).status).toBe(201);
  expect((await post({ ...good, nonce: await nonce() })).status, 'the same code a second time').toBe(401);
  issued.set('other-code', { challenge, nonce: 'x', redirect: 'https://evil.test/app/', sub: 'subject-owner', used: false });
  expect((await post({ ...good, code: 'other-code', redirect_uri: 'https://evil.test/app/', nonce: await nonce() })).status, 'a return address the operator did not list').toBe(401);
  expect((await post({ ...good, issuer: 'https://unknown.test', nonce: await nonce() })).status, 'an issuer that is not configured').toBe(401);
  const providers = await (await fetch(`${origin}/v1/oidc/providers`)).json();
  expect(providers.items).toEqual([{ issuer: idpOrigin, authorization_endpoint: `${idpOrigin}/authorize`, client_id: CLIENT, redirect_uris: [`${origin}/app/`], realms: ['customer'], mfa_acr: [] }]);
});
