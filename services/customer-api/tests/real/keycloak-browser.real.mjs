// On-demand: the workspace's browser sign-in against a REAL Keycloak, driven in a real Chromium. Same switches as keycloak.real.mjs
// (KEYCLOAK_URL, KEYCLOAK_ENV_FILE); skipped without them or without an installed Chromium. A throwaway realm and synthetic user are
// created and deleted. The page is served by this service on a free loopback port that is registered as a redirect address of the
// realm's client for the duration. Not part of `node --test` or CI.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { freePort } from '../../../../scripts/preview-port.mjs';
import { discoverIssuers } from '../../src/keycloak.mjs';
import { createHttpServer, createService } from '../../src/server.mjs';
import { world } from '../helpers.mjs';
import { startRealm, totp } from './keycloak-harness.mjs';

const URL_ = process.env.KEYCLOAK_URL;
const FILE = process.env.KEYCLOAK_ENV_FILE;
let chromium;
try { ({ chromium } = await import('@playwright/test')); } catch { /* not installed */ }
const skip = !URL_ ? 'KEYCLOAK_URL is not set' : !FILE ? 'KEYCLOAK_ENV_FILE is not set' : !chromium ? 'Playwright is not installed' : false;

const STAFF_SECRET = 'abcdefghij0123456789';
let kc, server, origin, w, all, browser;
before(async () => {
  if (skip) return;
  kc = await startRealm({ url: URL_, envFile: FILE });
  await kc.user('customer');
  await kc.user('staff', { otpSecret: STAFF_SECRET });
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const [client] = (await kc.api('GET', `/${kc.realm}/clients?clientId=${kc.client}`)).data;
  await kc.api('PUT', `/${kc.realm}/clients/${client.id}`, { ...client, redirectUris: [`${origin}/app/`] });
  const oidc = await discoverIssuers({ [kc.issuer]: { audience: kc.client, development: true, discover: true, realms: ['customer', 'staff'], mfaAcr: ['2'], redirect_uris: [`${origin}/app/`] } });
  w = world({ oidc, startAt: Date.now() - 30 * 60_000 });
  all = await w.twoTenants();
  w.service.identity.link(all.a.owner.id, kc.issuer, kc.users.customer.id);
  w.service.identity.link(all.admin.id, kc.issuer, kc.users.staff.id);
  w.advance(Date.now() - w.now());
  server = createHttpServer(w.service);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  await kc?.stop();
});

test('a person signs in through the real Keycloak login page and lands in the workspace', { skip }, async () => {
  const page = await browser.newPage();
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Organization ID', { exact: true }).fill(all.a.id);
  await page.getByRole('button', { name: /^Continue with/ }).click();
  // Keycloak's own login page.
  await page.waitForURL(url => url.origin === new URL(kc.issuer).origin, { timeout: 20_000 });
  await page.locator('input[name="username"]').fill('customer');
  await page.locator('input[name="password"]').fill(kc.users.customer.password);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  await page.getByText('Signed in with the owner role.').waitFor({ timeout: 20_000 });
  assert.equal(page.url(), `${origin}/app/`);
  assert.equal(await page.evaluate(() => sessionStorage.length + localStorage.length), 0);
  // A wrong password stays on Keycloak's page and never reaches this service.
  const second = await browser.newPage();
  await second.goto(`${origin}/app/`);
  await second.getByLabel('Organization ID', { exact: true }).fill(all.a.id);
  await second.getByRole('button', { name: /^Continue with/ }).click();
  await second.waitForURL(url => url.origin === new URL(kc.issuer).origin, { timeout: 20_000 });
  await second.locator('input[name="username"]').fill('customer');
  await second.locator('input[name="password"]').fill('not-the-password');
  await second.locator('input[type="submit"], button[type="submit"]').first().click();
  await second.getByText(/Invalid username or password/i).waitFor({ timeout: 20_000 });
  assert.equal(new URL(second.url()).origin, new URL(kc.issuer).origin);
});

test('a staff member signs in through the real Keycloak with a second factor', { skip }, async () => {
  const page = await browser.newPage();
  await page.goto(`${origin}/app/`);
  await page.getByLabel('Staff account').check();
  await page.getByRole('button', { name: /^Continue with/ }).click();
  await page.waitForURL(url => url.origin === new URL(kc.issuer).origin, { timeout: 20_000 });
  assert.equal(new URL(page.url()).searchParams.get('acr_values'), '2', 'the page asked for the multi-factor level');
  await page.locator('input[name="username"]').fill('staff');
  await page.locator('input[name="password"]').fill(kc.users.staff.password);
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  // The second factor, at level 2.
  await page.locator('input[name="otp"]').fill(totp(STAFF_SECRET));
  await page.locator('input[type="submit"], button[type="submit"]').first().click();
  await page.getByText('Signed in with the staff_admin role.').waitFor({ timeout: 20_000 });
  assert.equal(page.url(), `${origin}/app/`);
});
