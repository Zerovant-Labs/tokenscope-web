#!/usr/bin/env node
// Writes the files a local or staging identity provider setup needs, from options, after checking them:
//   oidc.json             the customer service's CUSTOMER_API_OIDC_CONFIG (public: issuer, audience, realms, MFA acr values, redirect addresses)
//   keycloak-client.json  the Keycloak client to import (public client, authorization code with PKCE, exactly the listed redirect addresses)
//   oidc.env              environment lines pointing at those files; a secret is only ever a file path here
// No secret is read or written. A file path given for a client secret is checked to be absolute and is copied as a path, nothing more.
// The service itself reads discovery and the key set from the issuer; there is no key material in these files.
//
//   node scripts/oidc-config.mjs --issuer https://login.example.test/realms/customers --audience tokenscope-customer \
//     --origin https://workspace.example.test [--redirect-uri https://workspace.example.test/app/] [--realms customer,staff] \
//     [--mfa-acr 2] [--development] [--client-secret-file /run/secrets/oidc-client] --out ./oidc-out [--force]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const REALMS = ['customer', 'staff'];

export class ConfigError extends Error {}
const bad = message => { throw new ConfigError(message); };

function address(name, value, development) {
  let url;
  try { url = new URL(value); } catch { bad(`${name} is not an address: ${value}`); }
  if (value.includes('*')) bad(`${name} must not contain a wildcard: ${value}`);
  if (url.username || url.password) bad(`${name} must not carry credentials: ${value}`);
  if (url.hash) bad(`${name} must not have a fragment: ${value}`);
  const loopback = development && url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !loopback) bad(`${name} must be https${development ? ' (http only for localhost, 127.0.0.1 or [::1])' : ' (plain http needs --development and a loopback host)'}: ${value}`);
  return url;
}

// options: { issuer, audience, origins[], redirectUris[], realms[], mfaAcr[], development, clientSecretFile }
export function generate(options) {
  const development = options.development === true;
  const issuer = address('the issuer', options.issuer ?? bad('--issuer is required'), development);
  if (issuer.search || issuer.pathname.endsWith('/') && issuer.pathname !== '/') bad('the issuer is written without a query or a trailing slash');
  const audience = options.audience ?? bad('--audience is required');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(audience)) bad('the audience is 1 to 128 letters, digits and . _ : -');
  const origins = [...new Set((options.origins ?? []).map(o => {
    const url = address('an origin', o, development);
    if (url.pathname !== '/' || url.search) bad(`an origin has no path or query: ${o}`);
    return url.origin;
  }))];
  const explicit = (options.redirectUris ?? []).map(u => address('a redirect address', u, development));
  for (const url of explicit) if (origins.length && !origins.includes(url.origin)) bad(`a redirect address is outside the listed origins: ${url}`);
  const redirects = [...new Set([...explicit.map(String), ...(explicit.length ? [] : origins.map(o => `${o}/app/`))])];
  if (!redirects.length) bad('give at least one --origin or --redirect-uri');
  const realms = options.realms?.length ? [...new Set(options.realms)] : ['customer'];
  for (const realm of realms) if (!REALMS.includes(realm)) bad(`a realm is customer or staff: ${realm}`);
  const mfaAcr = [...new Set(options.mfaAcr ?? [])];
  if (mfaAcr.some(v => !/^[A-Za-z0-9._:-]{1,64}$/.test(v))) bad('an MFA acr value is 1 to 64 letters, digits and . _ : -');
  if (realms.includes('staff') && !mfaAcr.length) bad('the staff realm needs at least one --mfa-acr value, so staff sign in with a second factor');
  if (options.clientSecretFile !== undefined && !isAbsolute(options.clientSecretFile)) bad('--client-secret-file is an absolute path; the file is never read or copied');
  const entry = { audience, discover: true, realms, ...(mfaAcr.length && { mfaAcr }), redirect_uris: redirects, ...(development && { development: true }) };
  const oidc = { issuers: { [issuer.href.replace(/\/$/, '')]: entry } };
  const client = { clientId: audience, protocol: 'openid-connect', enabled: true, publicClient: true, standardFlowEnabled: true, implicitFlowEnabled: false,
    directAccessGrantsEnabled: false, serviceAccountsEnabled: false, redirectUris: redirects, webOrigins: [...new Set(redirects.map(r => new URL(r).origin))],
    attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': redirects.join('##') } };
  return { oidc, client };
}

export function write(options, directory, { force = false } = {}) {
  const { oidc, client } = generate(options);
  const out = resolve(directory ?? bad('--out is required'));
  const files = { 'oidc.json': oidc, 'keycloak-client.json': client };
  const env = [`CUSTOMER_API_OIDC_CONFIG=${join(out, 'oidc.json')}`, ...(options.clientSecretFile ? [`CUSTOMER_API_OIDC_CLIENT_SECRET_FILE=${options.clientSecretFile}`] : [])].join('\n') + '\n';
  if (!force) for (const name of [...Object.keys(files), 'oidc.env']) if (existsSync(join(out, name))) bad(`${join(out, name)} exists; pass --force to replace it`);
  mkdirSync(out, { recursive: true });
  for (const [name, value] of Object.entries(files)) writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
  writeFileSync(join(out, 'oidc.env'), env, { mode: 0o644 });
  return { directory: out, files: [...Object.keys(files), 'oidc.env'] };
}

export function parse(argv) {
  const options = { origins: [], redirectUris: [], realms: [], mfaAcr: [] };
  let out;
  let force = false;
  const list = value => value.split(',').map(v => v.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => argv[i += 1] ?? bad(`${flag} needs a value`);
    if (flag === '--issuer') options.issuer = value();
    else if (flag === '--audience') options.audience = value();
    else if (flag === '--origin') options.origins.push(value());
    else if (flag === '--redirect-uri') options.redirectUris.push(value());
    else if (flag === '--realms') options.realms.push(...list(value()));
    else if (flag === '--mfa-acr') options.mfaAcr.push(...list(value()));
    else if (flag === '--client-secret-file') options.clientSecretFile = value();
    else if (flag === '--development') options.development = true;
    else if (flag === '--out') out = value();
    else if (flag === '--force') force = true;
    else bad(`unknown option ${flag}`);
  }
  return { options, out, force };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { options, out, force } = parse(process.argv.slice(2));
    const result = write(options, out, { force });
    console.log(`Wrote ${result.files.join(', ')} to ${result.directory}`);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(`Not written: ${error.message}`);
    process.exit(2);
  }
}
