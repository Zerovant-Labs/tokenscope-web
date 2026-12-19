// The OIDC configuration generator: what it accepts, what it refuses, and that no secret is read or written.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, generate, parse, write } from '../../../scripts/oidc-config.mjs';

const good = { issuer: 'https://login.example.test/realms/customers', audience: 'tokenscope-customer', origins: ['https://workspace.example.test'], realms: ['customer', 'staff'], mfaAcr: ['2'] };

test('a valid set of options gives a config the service accepts, and a Keycloak client with exactly those redirects', () => {
  const { oidc, client } = generate(good);
  const [[issuer, entry]] = Object.entries(oidc.issuers);
  assert.equal(issuer, 'https://login.example.test/realms/customers');
  assert.deepEqual(entry.redirect_uris, ['https://workspace.example.test/app/']);
  assert.deepEqual([entry.realms, entry.mfaAcr, entry.discover], [['customer', 'staff'], ['2'], true]);
  assert.deepEqual([client.publicClient, client.directAccessGrantsEnabled, client.redirectUris, client.attributes['pkce.code.challenge.method']], [true, false, entry.redirect_uris, 'S256']);
  assert.ok(Object.keys(entry).every(key => ['audience', 'discover', 'realms', 'mfaAcr', 'redirect_uris', 'development'].includes(key)), 'only keys the service reads');
});

test('http is for loopback in development only; wildcards, credentials, fragments and foreign redirects are refused', () => {
  const refuse = (change, text) => assert.throws(() => generate({ ...good, ...change }), error => error instanceof ConfigError && text.test(error.message), JSON.stringify(change));
  refuse({ issuer: 'http://login.example.test/realms/x' }, /https/);
  refuse({ issuer: 'http://127.0.0.1:8080/realms/x' }, /--development/);
  refuse({ origins: ['http://workspace.example.test'], development: true }, /https|loopback/);
  refuse({ redirectUris: ['https://workspace.example.test/*'] }, /wildcard/);
  refuse({ redirectUris: ['https://*.example.test/app/'] }, /wildcard/);
  refuse({ redirectUris: ['https://user:pw@workspace.example.test/app/'] }, /credentials/);
  refuse({ redirectUris: ['https://workspace.example.test/app/#x'] }, /fragment/);
  refuse({ redirectUris: ['https://elsewhere.example.test/app/'] }, /outside/);
  refuse({ origins: [], redirectUris: [] }, /at least one/);
  refuse({ audience: 'a b' }, /audience/);
  refuse({ realms: ['admin'] }, /realm/);
  refuse({ mfaAcr: [] }, /staff realm needs/);
  refuse({ clientSecretFile: 'relative/secret' }, /absolute/);
  const dev = generate({ issuer: 'http://127.0.0.1:8080/realms/dev', audience: 'dev', origins: ['http://localhost:4173'], development: true });
  assert.equal(Object.values(dev.oidc.issuers)[0].development, true);
  assert.deepEqual(Object.values(dev.oidc.issuers)[0].redirect_uris, ['http://localhost:4173/app/']);
});

test('files are written without any secret, a secret is a path only, and nothing is replaced without --force', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'oidc-gen-')), 'out');
  const secret = join(mkdtempSync(join(tmpdir(), 'oidc-secret-')), 'client-secret');
  writeFileSync(secret, 'TOP-SECRET-VALUE');
  const { options, out } = parse(['--issuer', good.issuer, '--audience', good.audience, '--origin', good.origins[0], '--realms', 'customer,staff', '--mfa-acr', '2', '--client-secret-file', secret, '--out', dir]);
  write(options, out);
  assert.deepEqual(readdirSync(dir).sort(), ['keycloak-client.json', 'oidc.env', 'oidc.json']);
  const all = readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf8')).join('\n');
  assert.ok(!all.includes('TOP-SECRET-VALUE'));
  assert.ok(readFileSync(join(dir, 'oidc.env'), 'utf8').includes(`CUSTOMER_API_OIDC_CLIENT_SECRET_FILE=${secret}`));
  assert.throws(() => write(options, out), /--force/);
  write(options, out, { force: true });
  assert.throws(() => parse(['--nope']), /unknown option/);
});
