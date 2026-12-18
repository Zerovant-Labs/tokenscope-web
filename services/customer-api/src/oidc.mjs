// O08: the standards-based identity boundary. It checks an OpenID Connect ID token
// against issuers the operator configured, and returns only who the issuer says the
// person is (issuer, subject) and how strongly they proved it. It reads no organization,
// role or group claim: what a person may do comes from this service's own records.
// Tests use synthetic issuers and keys. No external provider is provisioned.
import { createPublicKey, verify } from 'node:crypto';

export class OidcError extends Error {}
const bad = reason => { throw new OidcError(reason); };

const SKEW_MS = 60_000;
export const MAX_TOKEN_AGE_MS = 10 * 60_000;
const MAX_TOKEN_BYTES = 4096;
const b64 = part => Buffer.from(part, 'base64url');
const json = part => {
  try {
    const value = JSON.parse(b64(part).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : bad('malformed token');
  } catch {
    return bad('malformed token');
  }
};

// Only these, each tied to its key type, so a token cannot choose a weaker check.
function algorithmOf(jwk) {
  if (jwk.kty === 'RSA' && typeof jwk.n === 'string' && b64(jwk.n).length >= 256) return 'RS256';
  if (jwk.kty === 'EC' && jwk.crv === 'P-256') return 'ES256';
  return bad('unsupported key');
}

const keysOf = jwks => jwks.keys.map(jwk => ({ kid: jwk.kid, alg: algorithmOf(jwk), key: createPublicKey({ key: jwk, format: 'jwk' }) }));

export function createOidcBoundary({ issuers, now = Date.now }) {
  const configured = new Map();
  for (const [issuer, { audience, jwks, realms = ['customer'], organizations = null, mfaAcr = [], development = false }] of Object.entries(issuers ?? {})) {
    // An issuer is an https origin or path: no query, fragment or credentials, so it names one authority.
    let url;
    try {
      url = new URL(issuer);
    } catch {
      throw new Error(`issuer ${issuer} is not a URL`);
    }
    // Plain http is for a loopback development identity provider only, and only when the issuer says so.
    const loopback = development === true && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !loopback) || url.search || url.hash || url.username || url.password || issuer.endsWith('/')) throw new Error(`issuer ${issuer} must be an https URL without query, fragment or trailing slash`);
    if (typeof audience !== 'string' || !audience || !Array.isArray(jwks?.keys) || !jwks.keys.length) throw new Error(`issuer ${issuer} needs an audience and keys`);
    // What an issuer may vouch for is stated, never assumed: customers by default, staff only when listed,
    // and optionally only for some organizations.
    if (!Array.isArray(realms) || !realms.length || realms.some(r => !['customer', 'staff'].includes(r))) throw new Error(`issuer ${issuer} has unknown realms`);
    if (organizations !== null && (!Array.isArray(organizations) || organizations.some(o => !/^org_[0-9a-f]{16}$/.test(o)))) throw new Error(`issuer ${issuer} has a bad organization list`);
    // Authentication context class values this issuer uses for a second factor (Keycloak's acr, by its level mapping).
    if (!Array.isArray(mfaAcr) || mfaAcr.some(v => typeof v !== 'string' || !v)) throw new Error(`issuer ${issuer} has a bad mfaAcr list`);
    configured.set(issuer, { audience, mfaAcr: new Set(mfaAcr), realms: new Set(realms), organizations: organizations && new Set(organizations), keys: keysOf(jwks) });
  }
  if (!configured.size) throw new Error('no issuer is configured');

  // Returns { issuer, subject, assurance }, where assurance is 'mfa', 'single' or 'missing'.
  // Anything unverifiable throws; no claim is trusted before the signature checks.
  function verifyIdToken(token, { nonce }) {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_BYTES) bad('malformed token');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) bad('malformed token');
    const header = json(parts[0]);
    const claims = json(parts[1]);
    const issuer = configured.get(claims.iss);
    if (typeof claims.iss !== 'string' || !issuer) bad('unknown issuer');
    const candidates = issuer.keys.filter(k => header.kid === undefined ? issuer.keys.length === 1 : k.kid === header.kid);
    if (candidates.length !== 1) bad('unknown key');
    const [{ alg, key }] = candidates;
    if (header.alg !== alg) bad('wrong algorithm');
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const ok = alg === 'ES256'
      ? verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, b64(parts[2]))
      : verify('RSA-SHA256', signed, key, b64(parts[2]));
    if (!ok) bad('bad signature');

    const at = now();
    const seconds = value => Number.isFinite(value) ? value * 1000 : bad('malformed claims');
    if (!(at < seconds(claims.exp) + SKEW_MS)) bad('token expired');
    if (claims.nbf !== undefined && at < seconds(claims.nbf) - SKEW_MS) bad('token not yet valid');
    const issued = seconds(claims.iat);
    if (issued > at + SKEW_MS || at - issued > MAX_TOKEN_AGE_MS) bad('token not fresh');
    // A token meant to live longer than a sign-in needs is not one this service takes.
    if (seconds(claims.exp) - issued > MAX_TOKEN_AGE_MS) bad('token lifetime too long');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(issuer.audience)) bad('wrong audience');
    // OpenID Core 3.1.3.7: with more than one audience, the authorized party must be this one.
    if (audiences.length > 1 && claims.azp !== issuer.audience) bad('wrong authorized party');
    if (claims.azp !== undefined && claims.azp !== issuer.audience) bad('wrong authorized party');
    if (typeof nonce !== 'string' || !nonce || claims.nonce !== nonce) bad('wrong nonce');
    if (typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) bad('malformed subject');

    // Assurance is read from the issuer's authentication-method claim (RFC 8176).
    // Without one, assurance is missing, and the service denies by default.
    // Keycloak does not emit amr by default; it states the level reached as acr, which the operator maps.
    const amr = Array.isArray(claims.amr);
    const assurance = amr && claims.amr.includes('mfa') ? 'mfa'
      : typeof claims.acr === 'string' && issuer.mfaAcr.has(claims.acr) ? 'mfa'
        : amr || typeof claims.acr === 'string' ? 'single' : 'missing';
    return { issuer: claims.iss, subject: claims.sub, assurance };
  }
  // Whether this issuer may vouch for someone in that realm and organization, by the operator's own configuration.
  function permits(issuerName, { realm, organizationId }) {
    const issuer = configured.get(issuerName);
    return !!issuer && issuer.realms.has(realm) && (realm === 'staff' || !issuer.organizations || issuer.organizations.has(organizationId));
  }
  // The issuer a token names, for choosing whose keys to refresh. Nothing in the token is trusted by this.
  function issuerOf(token) {
    try {
      const iss = json(String(token).split('.')[1] ?? '').iss;
      return typeof iss === 'string' && configured.has(iss) ? iss : null;
    } catch {
      return null;
    }
  }
  // The issuer's whole key set is replaced, as when it rotates; an empty or unusable set is refused and the old one stays.
  function replaceKeys(issuerName, jwks) {
    const issuer = configured.get(issuerName);
    if (!issuer || !Array.isArray(jwks?.keys) || !jwks.keys.length) bad('no usable keys');
    issuer.keys = keysOf(jwks);
  }
  return { verifyIdToken, permits, issuerOf, replaceKeys };
}
