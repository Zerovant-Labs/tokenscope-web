// Scan's signed report envelope (tokenscope-scan.signed-report.v1), verified here exactly as docs/scanner.md of Scan defines it:
// Ed25519 over the canonical JSON (sorted keys, no whitespace, UTF-8, integers only) of the envelope without `signature`; the key id
// resolves through a signers file; a revoked key rejects everything it signed; a rotated-out key verifies its own period; `now` is
// supplied (seconds) and a `signed_at` after it is rejected. A valid signature shows only that the holder of a listed key signed
// these bytes: not that the key belongs to a real publisher, and not that the report is right. Pure functions, no I/O.
import { createHash, createPublicKey, verify } from 'node:crypto';

export const SIGNED_SCHEMA = 'tokenscope-scan.signed-report.v1';
export const SIGNERS_SCHEMA = 'tokenscope-scan.signers.v1';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HEX = /^[0-9a-f]*$/;

// Returns the canonical text, or null when a number has no canonical form here (not an integer, or not exactly representable).
export function canonicalJson(value) {
  let ok = true;
  const walk = v => {
    if (Array.isArray(v)) return `[${v.map(walk).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${walk(v[k])}`).join(',')}}`;
    if (typeof v === 'number' && !Number.isSafeInteger(v)) ok = false;
    return JSON.stringify(v);
  };
  const text = walk(value);
  return ok ? text : null;
}
export const sha256 = text => createHash('sha256').update(text).digest('hex');

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
export const rejected = reason => ({ state: 'rejected', reason });

// `keys`: an array of signers-file key entries (the registered ones, newest entry per key_id). Returns
// { state: 'authenticated', key_id, signer, signed_at } or { state: 'rejected', reason }.
export function verifyEnvelope(envelope, keys, now) {
  if (!isObject(envelope)) return rejected('malformed_envelope');
  if (envelope.schema !== SIGNED_SCHEMA) {
    return typeof envelope.schema === 'string' && envelope.schema.startsWith('tokenscope-scan.signed-report.') ? rejected('unsupported_version') : rejected('malformed_envelope');
  }
  const { payload, provenance, signature } = envelope;
  if (!isObject(payload) || !isObject(provenance) || typeof signature !== 'string') return rejected('malformed_envelope');
  if (provenance.version !== 1) return rejected('unsupported_version');
  if (provenance.algorithm !== 'ed25519') return rejected('unsupported_algorithm');
  const { key_id: keyId, signed_at: signedAt } = provenance;
  if (typeof keyId !== 'string' || !Number.isSafeInteger(signedAt) || signedAt < 0) return rejected('malformed_envelope');
  const key = keys.find(k => k.key_id === keyId);
  if (!key) return rejected('unknown_key');
  if (key.revoked_at !== null && key.revoked_at !== undefined) return rejected('revoked_key');
  if (signedAt < key.not_before || (key.not_after !== null && key.not_after !== undefined && signedAt > key.not_after) || signedAt > now) return rejected('outside_key_period');
  const payloadText = canonicalJson(payload);
  if (payloadText === null) return rejected('malformed_envelope');
  if (provenance.payload_sha256 !== sha256(payloadText)) return rejected('payload_digest_mismatch');
  const { signature: _omitted, ...unsigned } = envelope;
  const message = canonicalJson(unsigned);
  if (message === null || signature.length !== 128 || !HEX.test(signature) || !/^[0-9a-f]{64}$/.test(key.public_key)) return rejected('malformed_envelope');
  let good = false;
  try {
    good = verify(null, Buffer.from(message, 'utf8'), createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(key.public_key, 'hex')]), format: 'der', type: 'spki' }),
      Buffer.from(signature, 'hex'));
  } catch { good = false; }
  return good ? { state: 'authenticated', key_id: key.key_id, signer: key.signer, signed_at: signedAt } : rejected('bad_signature');
}
