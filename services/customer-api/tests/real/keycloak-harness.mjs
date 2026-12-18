// Drives a REAL Keycloak over HTTP for the on-demand checks: creates a throwaway realm with a
// two-level authentication flow (password, then OTP for level 2), public clients, and synthetic
// users, then performs the browser authorization-code flow with PKCE and a nonce by hand (form
// posts and a cookie jar, no browser). The admin credentials are read from a file at run time and
// are used only to obtain an admin token: they are never logged, stored or put in an error.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const hex = n => randomBytes(n).toString('hex');
export const claimsOf = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

// RFC 6238, HMAC-SHA1, six digits, thirty seconds. Keycloak keys it with the stored secret's bytes.
export function totp(secret, at = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', Buffer.from(secret)).update(counter).digest();
  const o = mac[19] & 15;
  return String(((mac.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}

// `name` fixes the realm's name (default: a random one); `existing` is the users of a realm that is already there (its passwords and
// OTP secrets), in which case nothing is created and only the sign-in helpers are returned.
export async function startRealm({ url, envFile, name, existing }) {
  const env = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(l => l.includes('=')).map(l => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim().replace(/^export /, ''), l.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')];
  }));
  const grant = await fetch(`${url}/realms/master/protocol/openid-connect/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: env.KC_ADMIN, password: env.KC_ADMIN_PW }) });
  if (!grant.ok) throw new Error(`the admin sign-in was refused (status ${grant.status})`);
  const admin = (await grant.json()).access_token;
  const realm = name ?? `tokenscope-${hex(4)}`;
  const api = async (method, path, body) => {
    const r = await fetch(`${url}/admin/realms${path}`, { method, headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!r.ok) throw new Error(`${method} ${path.replace(realm, '<realm>')} -> ${r.status} ${typeof data?.errorMessage === 'string' ? data.errorMessage : ''}`);
    return { data, location: r.headers.get('location') };
  };
  if (!existing) await api('POST', '', { realm, enabled: true, accessTokenLifespan: 300, ssoSessionIdleTimeout: 1800 });
  const flows = `/${realm}/authentication/flows`;
  const executions = async alias => (await api('GET', `${flows}/${encodeURIComponent(alias)}/executions`)).data;
  const add = async (alias, provider) => { await api('POST', `${flows}/${encodeURIComponent(alias)}/executions/execution`, { provider }); return (await executions(alias)).filter(e => e.providerId === provider).at(-1); };
  const sub = async (parent, alias) => { await api('POST', `${flows}/${encodeURIComponent(parent)}/executions/flow`, { alias, type: 'basic-flow', provider: 'registration-page-form', description: alias }); return (await executions(parent)).find(e => e.displayName === alias); };
  const require = (alias, execution, requirement) => api('PUT', `${flows}/${encodeURIComponent(alias)}/executions`, { ...execution, requirement });
  const configure = (execution, level, maxAge) => api('POST', `/${realm}/authentication/executions/${execution.id}/config`, { alias: `loa-${hex(3)}`, config: { 'loa-condition-level': String(level), 'loa-max-age': String(maxAge) } });

  const redirect = 'http://127.0.0.1:41999/callback';
  const CLIENT = 'tokenscope-customer';
  const OTHER = 'tokenscope-other';
  if (!existing) {
    // Cookie (single sign-on) or a form flow; in the form flow level 1 asks for the password and level 2 for the OTP.
    await api('POST', flows, { alias: 'stepup', providerId: 'basic-flow', topLevel: true, builtIn: false, description: 'password, then OTP at level 2' });
    await require('stepup', await add('stepup', 'auth-cookie'), 'ALTERNATIVE');
    await require('stepup', await sub('stepup', 'stepup-forms'), 'ALTERNATIVE');
    await require('stepup-forms', await sub('stepup-forms', 'level-1'), 'CONDITIONAL');
    await require('level-1', await add('level-1', 'conditional-level-of-authentication').then(async e => { await configure(e, 1, 36000); return e; }), 'REQUIRED');
    await require('level-1', await add('level-1', 'auth-username-password-form'), 'REQUIRED');
    await require('stepup-forms', await sub('stepup-forms', 'level-2'), 'CONDITIONAL');
    await require('level-2', await add('level-2', 'conditional-level-of-authentication').then(async e => { await configure(e, 2, 0); return e; }), 'REQUIRED');
    await require('level-2', await add('level-2', 'auth-otp-form'), 'REQUIRED');
    await api('PUT', `/${realm}`, { realm, enabled: true, browserFlow: 'stepup' });

    const client = async clientId => { await api('POST', `/${realm}/clients`, { clientId, enabled: true, publicClient: true, standardFlowEnabled: true,
      directAccessGrantsEnabled: false, redirectUris: [redirect], attributes: { 'pkce.code.challenge.method': 'S256' } }); return clientId; };
    await client(CLIENT);
    await client(OTHER);
  }

  const users = existing ? { ...existing } : {};
  async function user(name, { otpSecret } = {}) {
    const password = hex(12);
    const created = await api('POST', `/${realm}/users`, { username: name, enabled: true, email: `${name}@synthetic.test`, emailVerified: true, firstName: 'Synthetic', lastName: name,
      credentials: [{ type: 'password', value: password, temporary: false },
        ...(otpSecret ? [{ type: 'otp', secretData: JSON.stringify({ value: otpSecret }), credentialData: JSON.stringify({ subType: 'totp', digits: 6, period: 30, algorithm: 'HmacSHA1', counter: 0 }) }] : [])] });
    users[name] = { id: created.location.split('/').at(-1), username: name, password, otpSecret };
    return users[name];
  }

  let rotations = 0;
  const base = `${url}/realms/${realm}`;
  const cookies = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function hop(target, jar, init = {}) {
    const response = await fetch(target, { redirect: 'manual', ...init, headers: { ...init.headers, ...(jar.size && { Cookie: cookies(jar) }) } });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      if (/expires=Thu, 01 Jan 1970|max-age=0/i.test(line)) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return response;
  }
  const formAction = html => /<form[^>]*action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');

  // The authorization-code flow with PKCE and a nonce. Returns the tokens, or { refused } when the
  // server shows the login page again or an error instead of issuing a code.
  async function login(name, { acr, nonce = hex(12), clientId = CLIENT, jar = new Map(), otpAt, password } = {}) {
    const person = users[name];
    const verifier = randomBytes(32).toString('base64url');
    const state = hex(8);
    const query = new URLSearchParams({ client_id: clientId, response_type: 'code', scope: 'openid', redirect_uri: redirect, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...(acr && { acr_values: acr }) });
    let response = await hop(`${base}/protocol/openid-connect/auth?${query}`, jar);
    for (let step = 0; step < 4 && response.status === 200; step += 1) {
      const html = await response.text();
      const action = formAction(html);
      if (!action) return { refused: 'no form', jar };
      const body = /name="otp"/.test(html) ? { otp: totp(person.otpSecret, otpAt ?? Date.now()) } : /name="username"/.test(html) ? { username: person.username, password: password ?? person.password } : null;
      if (!body) return { refused: 'unexpected page', jar };
      response = await hop(action, jar, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
      if (response.status === 200 && /kc-feedback-text|alert-error/.test(await response.clone().text())) return { refused: 'the server refused the credentials', jar };
    }
    const where = response.headers.get('location');
    if (response.status !== 302 || !where?.startsWith(redirect)) return { refused: `no code (status ${response.status})`, jar };
    const params = new URL(where).searchParams;
    if (params.get('state') !== state || !params.get('code')) return { refused: 'no code', jar };
    const token = await fetch(`${base}/protocol/openid-connect/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: params.get('code'),
      redirect_uri: redirect, client_id: clientId, code_verifier: verifier }) });
    if (!token.ok) return { refused: `the token endpoint answered ${token.status}`, jar };
    const tokens = await token.json();
    return { idToken: tokens.id_token, nonce, jar, claims: claimsOf(tokens.id_token) };
  }

  return { realm, issuer: base, client: CLIENT, other: OTHER, users, user, login, api,
    logout: id => api('POST', `/${realm}/users/${id}/logout`),
    setEnabled: (id, enabled) => api('PUT', `/${realm}/users/${id}`, { enabled }),
    // A new signing key with a higher priority than any before it (equal priorities are not ordered by age): the realm now signs with it.
    rotate: () => api('POST', `/${realm}/components`, { name: `rotated-${hex(3)}`, providerId: 'rsa-generated', providerType: 'org.keycloak.keys.KeyProvider',
      config: { priority: [String(200 + (rotations += 1))], enabled: ['true'], active: ['true'], keySize: ['2048'] } }),
    stop: () => api('DELETE', `/${realm}`) };
}
