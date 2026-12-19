// Browser sign-in through an identity provider the operator configured (OpenID Connect authorization code with PKCE). The page only
// sends the person to the provider and, on their return, hands the one-time code and its verifier to this service, which redeems it
// and checks the ID token. No token is read or kept here. What is held in sessionStorage during the trip (verifier, nonce, state) is
// removed the moment the person returns, whether or not it worked.
const KEY = 'tokenscope.oidc.pending';
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const random = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
export const challengeOf = async verifier => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));

// api(method, path, body) is the page's own request function. Providers are public; none configured is 404, which means none.
export async function providers(api) {
  try {
    return (await api('GET', '/oidc/providers')).items;
  } catch (error) {
    if (error.kind === 'session') throw error;
    return [];
  }
}

// The address this page was loaded at is the one the provider must send the person back to; it has to be one the operator listed.
export const redirectFor = (provider, here) => provider.redirect_uris.find(uri => uri === here);

export async function begin({ api, provider, organization, staff, here, storage = sessionStorage, go }) {
  const redirect_uri = redirectFor(provider, here);
  if (!redirect_uri) throw new Error('This page’s address is not one the identity provider was set up to return to.');
  const { nonce } = await api('POST', '/oidc/nonces');
  const verifier = random(48);
  const state = random(24);
  storage.setItem(KEY, JSON.stringify({ issuer: provider.issuer, verifier, nonce, state, redirect_uri, ...(!staff && { organization }) }));
  const url = new URL(provider.authorization_endpoint);
  for (const [name, value] of Object.entries({ response_type: 'code', client_id: provider.client_id, redirect_uri, scope: 'openid', state, nonce,
    code_challenge: await challengeOf(verifier), code_challenge_method: 'S256' })) url.searchParams.set(name, value);
  // A staff sign-in needs a second factor: ask the provider for the level the operator named as multi-factor.
  if (staff && provider.mfa_acr?.length) url.searchParams.set('acr_values', provider.mfa_acr[0]);
  go(url.href);
}

// On load. Returns null when this is not a return from a provider; otherwise the session answer, or throws with a reason to show.
export async function finish({ api, search, storage = sessionStorage, clean }) {
  const params = new URLSearchParams(search);
  if (!params.has('state') && !params.has('error')) return null;
  const pending = JSON.parse(storage.getItem(KEY) ?? 'null');
  storage.removeItem(KEY);
  clean();
  if (!pending || params.get('state') !== pending.state) throw new Error('That sign-in was not started from this page, or it has expired. Start again.');
  if (params.has('error') || !params.has('code')) throw new Error('The identity provider did not complete the sign-in.');
  const { issuer, verifier, nonce, redirect_uri, organization } = pending;
  return api('POST', '/oidc/callback', { issuer, code: params.get('code'), code_verifier: verifier, redirect_uri, nonce, ...(organization && { organization_id: organization }) });
}
