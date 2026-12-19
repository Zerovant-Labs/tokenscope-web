// O08: reads an OpenID Connect provider's own discovery document and key set, for Keycloak
// or any provider that publishes them. This is configuration plumbing for the boundary in
// oidc.mjs: it adds no trust of its own. Off unless an issuer is marked "discover" in the
// operator's OIDC configuration file. Nothing here signs in anyone or reads a role.
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

export class DiscoveryError extends Error {}
const bad = reason => { throw new DiscoveryError(reason); };

// Only keys that can verify a signature this service accepts: not encryption keys, and not other algorithms.
export function signingKeys(jwks) {
  const keys = (Array.isArray(jwks?.keys) ? jwks.keys : []).filter(k => k && k.use !== 'enc'
    && (k.alg === undefined || k.alg === 'RS256' || k.alg === 'ES256')
    && ((k.kty === 'RSA') || (k.kty === 'EC' && k.crv === 'P-256')) && typeof k.kid === 'string');
  if (!keys.length) bad('the provider published no usable signing key');
  return { keys };
}

async function getJson(url, { fetch, timeoutMs }) {
  let response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  } catch {
    bad('the provider could not be reached');
  }
  if (!response.ok) bad(`the provider answered with status ${response.status}`);
  try {
    return await response.json();
  } catch {
    return bad('the provider sent a document that cannot be read');
  }
}

// OpenID Connect Discovery 1.0 section 4.3: the document's issuer must be exactly the one asked about,
// and the key set must be served from the issuer's own origin.
export async function discoverIssuer(issuer, entry, { fetch = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const url = new URL(issuer);
  if (url.protocol !== 'https:' && !(entry.development === true && url.protocol === 'http:' && LOOPBACK.has(url.hostname))) bad('discovery needs an https issuer');
  const document = await getJson(`${issuer}/.well-known/openid-configuration`, { fetch, timeoutMs });
  if (document?.issuer !== issuer) bad('the discovery document names a different issuer');
  let keysUrl;
  try {
    keysUrl = new URL(document.jwks_uri);
  } catch {
    bad('the discovery document has no key set address');
  }
  if (keysUrl.origin !== url.origin) bad('the key set is not served from the issuer’s origin');
  const load = async () => signingKeys(await getJson(keysUrl.href, { fetch, timeoutMs }));
  const { discover, ...rest } = entry;
  // What a browser sign-in needs, only when the operator listed redirect addresses for it, and only from the issuer's own origin: the
  // service calls the token endpoint itself, so it must never be pointed anywhere else.
  const sameOrigin = value => { try { return new URL(value).origin === url.origin ? value : undefined; } catch { return undefined; } };
  const authorization = sameOrigin(document.authorization_endpoint);
  const token = sameOrigin(document.token_endpoint);
  const browser = entry.redirect_uris?.length && authorization && token ? { authorization_endpoint: authorization, token_endpoint: token, redirect_uris: entry.redirect_uris } : undefined;
  return { entry: { ...rest, jwks: await load(), ...(browser && { browser }) }, refresh: load };
}

// Turns a configuration's issuers into what createService takes: static entries unchanged, "discover" ones read now,
// with a refresh the service calls when a token names a key it does not know.
export async function discoverIssuers(issuers, options) {
  const out = {};
  const refreshers = new Map();
  for (const [issuer, entry] of Object.entries(issuers ?? {})) {
    if (entry.discover === true) {
      const found = await discoverIssuer(issuer, entry, options);
      out[issuer] = found.entry;
      refreshers.set(issuer, found.refresh);
    } else {
      out[issuer] = entry;
    }
  }
  return { issuers: out, refresh: refreshers.size ? issuer => refreshers.get(issuer)?.() : undefined };
}
