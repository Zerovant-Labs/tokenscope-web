// O15/O19: adapters for an OpenBao (Vault API compatible) key service. Two uses:
//  - a key provider that reads the audit and backup keys from a KV v2 secret, so they are
//    held off the host and survive a restart (same { name, load() } shape as fileKeyProvider);
//  - a Transit wrapper that seals each artifact's data key under a key that never leaves the
//    key service, so a stored file's key can be written beside it and read back after a restart.
// Request shapes follow the OpenBao API documentation (X-Vault-Token header;
// POST /v1/<mount>/encrypt|decrypt/<name>; GET /v1/<mount>/data/<path>).
// Off unless an operator configures an address and a token file. Nothing is provisioned here.
import { ConfigurationError, secretFile } from './production.mjs';

export class KeyServiceError extends Error {}

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const PATH = /^[A-Za-z0-9_.\/-]{1,128}$/;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

// https only. Plain http is allowed for a loopback address and only when the caller says it
// is a development instance; the production profile never does.
function checkedAddress(address, { development }) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new ConfigurationError('the key service address is not a URL');
  }
  if (url.username || url.password || url.search || url.hash) throw new ConfigurationError('the key service address has no credentials, query or fragment');
  const dev = development === true && url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !dev) throw new ConfigurationError('the key service address must be https (http only for a loopback development instance)');
  return url.origin;
}

// The token is read from an owner-only file kept away from the data it protects.
export function tokenFromFile(file, apart) {
  return secretFile(file, { apart, what: 'the key service token file' }).toString('utf8').trim();
}

function client({ address, token, development = false, fetch = globalThis.fetch, timeoutMs = 5000 }) {
  const origin = checkedAddress(address, { development });
  if (typeof token !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(token)) throw new ConfigurationError('the key service token is missing or malformed');
  return async (method, path, body) => {
    let response;
    try {
      response = await fetch(`${origin}/v1/${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'X-Vault-Token': token, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
    } catch {
      // The message never carries the address or the token.
      throw new KeyServiceError('the key service could not be reached');
    }
    if (!response.ok) throw new KeyServiceError(`the key service refused the request (status ${response.status})`);
    try {
      return (await response.json()).data ?? null;
    } catch {
      throw new KeyServiceError('the key service sent an answer that cannot be read');
    }
  };
}

// Keys for the audit trail and backups, read from KV v2 at <mount>/data/<path>. The secret holds
// the same object the key file does: { audit: { keys: { id: hex }, current }, backup: hex }.
export function openBaoKeyProvider({ mount = 'secret', path, ...connection }) {
  if (!NAME.test(mount) || typeof path !== 'string' || !PATH.test(path) || path.includes('..')) throw new ConfigurationError('the key service mount or path is malformed');
  const call = client(connection);
  return { name: 'openbao-kv', async load() {
    const read = await call('GET', `${mount}/data/${path}`);
    // KV v2 nests the secret under data.data; a deleted or destroyed version has none.
    if (!read?.data || typeof read.data !== 'object') throw new KeyServiceError('the key service holds no keys at that path');
    return read.data;
  } };
}

// Wraps and unwraps a data key under a named Transit key. The key service sees the data key
// only while wrapping it; the wrapped form is "vault:v<n>:..." and is useless without the service.
export function openBaoTransit({ mount = 'transit', keyName, ...connection }) {
  if (!NAME.test(mount) || !NAME.test(keyName ?? '')) throw new ConfigurationError('the key service mount or key name is malformed');
  const call = client(connection);
  return {
    name: 'openbao-transit',
    // Encrypting under a name that does not exist makes OpenBao create that key (as its documentation says), so a
    // misspelled name would quietly wrap file keys under a new key. Reading the key first catches that at start.
    async verify() {
      const key = await call('GET', `${mount}/keys/${keyName}`);
      if (key?.supports_encryption !== true || key?.supports_decryption !== true) throw new KeyServiceError('the transit key cannot both encrypt and decrypt');
      return true;
    },
    async wrap(bytes) {
      const out = await call('POST', `${mount}/encrypt/${keyName}`, { plaintext: Buffer.from(bytes).toString('base64') });
      if (typeof out?.ciphertext !== 'string' || !/^vault:v\d+:[A-Za-z0-9+/=]+$/.test(out.ciphertext)) throw new KeyServiceError('the key service returned no usable ciphertext');
      return out.ciphertext;
    },
    async unwrap(wrapped) {
      if (typeof wrapped !== 'string' || !/^vault:v\d+:[A-Za-z0-9+/=]+$/.test(wrapped)) throw new KeyServiceError('the wrapped key is malformed');
      const out = await call('POST', `${mount}/decrypt/${keyName}`, { ciphertext: wrapped });
      if (typeof out?.plaintext !== 'string') throw new KeyServiceError('the key service returned no plaintext');
      return Buffer.from(out.plaintext, 'base64');
    },
  };
}
