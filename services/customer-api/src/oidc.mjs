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

export function createOidcBoundary({ issuers, now = Date.now }) {
  const configured = new Map();
  for (const [issuer, { audience, jwks }] of Object.entries(issuers ?? {})) {
    if (!audience || !Array.isArray(jwks?.keys) || !jwks.keys.length) throw new Error(`issuer ${issuer} needs an audience and keys`);
    configured.set(issuer, { audience, keys: jwks.keys.map(jwk => ({ kid: jwk.kid, alg: algorithmOf(jwk), key: createPublicKey({ key: jwk, format: 'jwk' }) })) });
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
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(issuer.audience)) bad('wrong audience');
    if (typeof nonce !== 'string' || !nonce || claims.nonce !== nonce) bad('wrong nonce');
    if (typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) bad('malformed subject');

    // Assurance is read from the issuer's authentication-method claim (RFC 8176).
    // Without one, assurance is missing, and the service denies by default.
    const assurance = !Array.isArray(claims.amr) ? 'missing' : claims.amr.includes('mfa') ? 'mfa' : 'single';
    return { issuer: claims.iss, subject: claims.sub, assurance };
  }
  return { verifyIdToken };
}
