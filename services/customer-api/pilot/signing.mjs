// Signing Scan's pilot report as Scan's `tokenscope-scan-evidence sign` does, from Scan's SYNTHETIC seeds (pilot/fixtures/provenance), so
// the walkthrough and the staging run can show a signed report verified, rotation between two keys, and a refusal. Synthetic identities
// only: nothing here is a real signing key, and the seeds are public fixtures.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson, sha256 } from '../src/signed-report.mjs';

const dir = new URL('./fixtures/provenance/', import.meta.url);
export const signersFile = () => JSON.parse(readFileSync(new URL('signers.json', dir), 'utf8'));
const seedOf = name => readFileSync(new URL(name, dir), 'utf8').split('\n').map(l => l.trim()).filter(l => l && l !== 'SYNTHETIC')[0];

// seed: 'seed-a.txt' | 'seed-b.txt' | 'seed-revoked.txt' | 'seed-unlisted.txt'
export function signReport(document, { seed, keyId, signedAt }) {
  const payload = { ...document, authentication: { state: 'unauthenticated', reason: 'the document carries no signature' } };
  const provenance = { version: 1, producer: 'tokenscope-scan', producer_version: '0.1.0', payload_schema: payload.schema, payload_sha256: sha256(canonicalJson(payload)),
    algorithm: 'ed25519', key_id: keyId, signed_at: signedAt };
  const envelope = { schema: 'tokenscope-scan.signed-report.v1', payload, provenance };
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seedOf(seed), 'hex')]), format: 'der', type: 'pkcs8' });
  return { ...envelope, signature: sign(null, Buffer.from(canonicalJson(envelope)), key).toString('hex') };
}

// Report 1 signed by the first key in its period, report 2 by its successor: a rotation, both verifying.
export const signedPair = (first, second) => ({
  signers: signersFile(),
  first: signReport(first, { seed: 'seed-a.txt', keyId: 'synthetic-publisher-2026a', signedAt: 1500 }),
  second: signReport(second, { seed: 'seed-b.txt', keyId: 'synthetic-publisher-2026b', signedAt: 2500 }),
});
