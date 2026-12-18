// A stand-in for a Keycloak realm, serving the two documents a relying party reads (discovery and
// the key set) and minting ID tokens shaped like Keycloak's: iss ending /realms/<name>, azp, acr,
// no amr, realm roles that this service must ignore, and an encryption key beside the signing key.
// It is a FAKE: no Keycloak server ran. In memory, on loopback.
import { createServer } from 'node:http';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';

export async function fakeKeycloak({ realm = 'synthetic', clientId = 'tokenscope-customer' } = {}) {
  const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
  let signing = { kid: 'sig-1', pair: pair() };
  let retired = [];
  const encryption = { kid: 'enc-1', pair: pair() };
  const hits = [];
  let origin;
  const jwks = () => ({ keys: [signing, ...retired].map(k => ({ ...k.pair.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' }))
    .concat({ ...encryption.pair.publicKey.export({ format: 'jwk' }), kid: encryption.kid, use: 'enc', alg: 'RSA-OAEP' }) });
  const server = createServer((req, res) => {
    hits.push(req.url);
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === `/realms/${realm}/.well-known/openid-configuration`) {
      return reply(200, { issuer: `${origin}/realms/${realm}`, jwks_uri: `${origin}/realms/${realm}/protocol/openid-connect/certs`, id_token_signing_alg_values_supported: ['RS256'] });
    }
    if (req.url === `/realms/${realm}/protocol/openid-connect/certs`) return reply(200, jwks());
    return reply(404, { error: 'Page not found' });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return { issuer: `${origin}/realms/${realm}`, clientId, hits, origin,
    mint(claims, atMs) {
      const body = { exp: atMs / 1000 + 300, iat: atMs / 1000 - 5, auth_time: atMs / 1000 - 5, jti: randomUUID(), iss: `${origin}/realms/${realm}`, aud: clientId, typ: 'ID', azp: clientId,
        sid: randomUUID(), acr: '1', email_verified: true, preferred_username: 'synthetic', realm_access: { roles: ['admin', 'owner'] }, ...claims };
      const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: signing.kid })}.${b64(body)}`;
      return `${input}.${createSign('RSA-SHA256').update(input).sign(signing.pair.privateKey).toString('base64url')}`;
    },
    // The realm rotates its signing key; the old one stays published for a while, or is dropped.
    rotate({ keepOld = false } = {}) { retired = keepOld ? [signing] : []; signing = { kid: `sig-${Date.now()}`, pair: pair() }; },
    retire() { retired = []; },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
