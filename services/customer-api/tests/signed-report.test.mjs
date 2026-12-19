// Scan's signed report envelope, verified against signers an organization registers, with Scan's own synthetic fixtures
// (pilot/fixtures/provenance) and envelopes signed here from Scan's synthetic seeds for the rotation, revocation and period cases.
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { canonicalJson, sha256, verifyEnvelope } from '../src/signed-report.mjs';
import { world } from './helpers.mjs';

const dir = new URL('../pilot/fixtures/provenance/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
const seed = name => readFileSync(new URL(name, dir), 'utf8').split('\n').map(l => l.trim()).filter(l => l && l !== 'SYNTHETIC')[0];
const signers = read('signers.json');
const signed = read('signed-pilot-report.json');
const NOW = 1_800_000_000;

// What Scan's `sign` does: Ed25519 over the canonical envelope without the signature.
function signWith(seedFile, keyId, signedAt, payload = signed.payload) {
  const provenance = { ...signed.provenance, key_id: keyId, signed_at: signedAt, payload_sha256: sha256(canonicalJson(payload)) };
  const envelope = { schema: 'tokenscope-scan.signed-report.v1', payload, provenance };
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed(seedFile), 'hex')]), format: 'der', type: 'pkcs8' });
  return { ...envelope, signature: sign(null, Buffer.from(canonicalJson(envelope)), key).toString('hex') };
}

test('Scan\'s own signed fixture verifies, and each way of failing is named', () => {
  assert.deepEqual(verifyEnvelope(signed, signers.keys, NOW), { state: 'authenticated', key_id: 'synthetic-publisher-2026a', signer: 'Synthetic Publisher', signed_at: 1500 });
  const reason = (envelope, now = NOW, keys = signers.keys) => verifyEnvelope(envelope, keys, now).reason;
  const copy = () => structuredClone(signed);
  const tampered = copy(); tampered.payload.report.findings[0].title = 'changed';
  assert.equal(reason(tampered), 'payload_digest_mismatch');
  const resigned = copy(); resigned.provenance.signed_at = 1600;
  assert.equal(reason(resigned), 'bad_signature', 'a changed provenance breaks the signature');
  const flipped = copy(); flipped.signature = `${flipped.signature.slice(0, -1)}${flipped.signature.endsWith('0') ? '1' : '0'}`;
  assert.equal(reason(flipped), 'bad_signature');
  const unknown = copy(); unknown.provenance.key_id = 'nobody';
  assert.equal(reason(unknown), 'unknown_key');
  const revoked = copy(); revoked.provenance.key_id = 'synthetic-revoked';
  assert.equal(reason(revoked), 'revoked_key');
  const version = copy(); version.provenance.version = 2;
  assert.equal(reason(version), 'unsupported_version');
  const algorithm = copy(); algorithm.provenance.algorithm = 'rsa';
  assert.equal(reason(algorithm), 'unsupported_algorithm');
  const future = copy();
  assert.equal(reason(future, 1000), 'outside_key_period', 'signed after now');
  assert.equal(reason({ ...copy(), schema: 'tokenscope-scan.signed-report.v2' }), 'unsupported_version');
  assert.equal(reason({ ...copy(), schema: 'other' }), 'malformed_envelope');
  assert.equal(reason({ schema: signed.schema, payload: {} }), 'malformed_envelope');
  assert.equal(reason(null), 'malformed_envelope');
});

test('rotation: each key verifies its own period; a revoked key rejects whatever it signed; unlisted and wrong-period keys are refused', () => {
  const ok = envelope => verifyEnvelope(envelope, signers.keys, NOW);
  assert.equal(ok(signWith('seed-a.txt', 'synthetic-publisher-2026a', 1999)).state, 'authenticated', 'the rotated-out key, at the end of its period');
  assert.equal(ok(signWith('seed-b.txt', 'synthetic-publisher-2026b', 2000)).state, 'authenticated', 'its successor, from the start of its own');
  assert.equal(ok(signWith('seed-a.txt', 'synthetic-publisher-2026a', 2000)).reason, 'outside_key_period', 'the old key after its period');
  assert.equal(ok(signWith('seed-b.txt', 'synthetic-publisher-2026b', 1999)).reason, 'outside_key_period', 'the new key before its period');
  assert.equal(ok(signWith('seed-revoked.txt', 'synthetic-revoked', 1400)).reason, 'revoked_key', 'revoked: even signed before it was revoked');
  assert.equal(ok(signWith('seed-unlisted.txt', 'synthetic-unlisted', 1500)).reason, 'unknown_key');
  assert.equal(ok(signWith('seed-b.txt', 'synthetic-publisher-2026a', 1500)).reason, 'bad_signature', 'another key\'s signature under a listed id');
});

test('canonical form: integers only, keys sorted, no whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson({ a: 1.5 }), null);
  assert.equal(canonicalJson({ a: 2 ** 60 }), null, 'an integer that is not exactly representable has no canonical form here');
});

test('in the service: signers are registered by the owner, a signed report is authenticated or refused, and a later revocation shows', async () => {
  const w = world();
  const { admin, reviewer, a, b } = await w.twoTenants();
  const first = JSON.parse(readFileSync(new URL('../pilot/fixtures/pilot-report-1.json', import.meta.url), 'utf8'));
  const call = (method, path, user, body) => w.call(method, path, user.token, body);
  async function engagement(tenant, title) {
    const e = await w.ok('POST', `${tenant.base}/engagements`, tenant.owner.token, { title, authorization_reference: 'synthetic-sig',
      target_program_id: signed.payload.report.scope.program_id, not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
    await w.ok('PATCH', `${tenant.base}/engagements/${e.id}`, tenant.owner.token, { status: 'active' });
    await w.ok('POST', `${tenant.base}/consents`, tenant.owner.token, { engagement_id: e.id, purpose: 'import_evidence', expires_at: w.now() + 86_400_000 });
    await w.ok('POST', `${tenant.base}/revisions`, tenant.writer.token, { engagement_id: e.id, source_revision: '7'.repeat(40), elf_sha256: signed.payload.report.observed_program_sha256 });
    return e;
  }
  const e = await engagement(a, 'signed one');
  const load = (tenant, eng, signed_document) => call('POST', `${tenant.base}/pilotreports`, tenant.writer, { engagement_id: eng.id, signed_document });
  // No signers registered: the key is unknown, and the refusal is a refusal, not an unauthenticated load.
  assert.deepEqual([(await load(a, e, signed))[0], (await load(a, e, signed))[1].error], [422, 'the signed report is rejected: unknown_key']);
  assert.equal((await call('GET', `${a.base}/pilotreports`, a.writer))[1].items.length, 0);
  // Only an owner registers signers, and only a synthetic file.
  assert.equal((await call('POST', `${a.base}/signersets`, a.writer, { document: signers }))[0], 403);
  assert.equal((await call('POST', `${a.base}/signersets`, a.owner, { document: { ...signers, synthetic: false } }))[0], 400);
  assert.equal((await call('POST', `${a.base}/signersets`, a.owner, { document: { ...signers, keys: [signers.keys[0], signers.keys[0]] } }))[0], 400, 'a key id twice');
  assert.equal((await call('POST', `${a.base}/signersets`, a.owner, { document: { ...signers, keys: [{ ...signers.keys[0], public_key: '00'.repeat(32) }] } }))[0], 201, 'a well-formed key is kept; it simply verifies nothing');
  const set = await w.ok('POST', `${a.base}/signersets`, a.owner.token, { document: signers });
  assert.ok(set.id.startsWith('sgn_'));
  // Another organization registered nothing, so the same file there is unknown.
  const other = await engagement(b, 'other tenant');
  assert.equal((await load(b, other, signed))[1].error, 'the signed report is rejected: unknown_key');

  const [status, loaded] = await load(a, e, signed);
  assert.equal(status, 201);
  assert.deepEqual([loaded.authenticity.status, loaded.authenticity.key_id, loaded.authenticity.signer, loaded.authenticity.signed_at],
    ['authenticated', 'synthetic-publisher-2026a', 'Synthetic Publisher', 1500]);
  assert.match(loaded.authenticity.basis, /does not show that the key belongs to a real publisher/);
  assert.equal(loaded.authenticity.current.state, 'authenticated');
  assert.equal(loaded.envelope, undefined, 'the stored envelope is not sent back');
  assert.equal(loaded.report.findings.length, signed.payload.report.findings.length);
  // The same report again, signed or not, is the same report.
  assert.equal((await load(a, e, signed))[0], 409);
  // Tampered: refused with its reason, and nothing stored.
  const e2 = await engagement(a, 'signed two');
  const tampered = structuredClone(signed); tampered.payload.report.findings[0].title = 'changed after signing';
  assert.equal((await load(a, e2, tampered))[1].error, 'the signed report is rejected: payload_digest_mismatch');
  // Signed by the key of another period.
  assert.equal((await load(a, e2, signWith('seed-a.txt', 'synthetic-publisher-2026a', 2500)))[1].error, 'the signed report is rejected: outside_key_period');
  assert.equal((await call('GET', `${a.base}/pilotreports`, a.viewer))[1].items.filter(r => r.engagement_id === e2.id).length, 0);
  // A document that says it is authenticated is not believed; one that says nothing is unauthenticated.
  const claim = structuredClone(first); claim.authentication = { state: 'authenticated' };
  assert.equal((await call('POST', `${a.base}/pilotreports`, a.writer, { engagement_id: e2.id, document: claim }))[0], 400);
  const plain = { ...first, authentication: { state: 'unauthenticated', reason: 'the document carries no signature' } };
  const [plainStatus, plainReport] = await call('POST', `${a.base}/pilotreports`, a.writer, { engagement_id: e2.id, document: plain });
  assert.deepEqual([plainStatus, plainReport.authenticity.status], [201, 'unauthenticated']);
  assert.equal((await call('POST', `${a.base}/pilotreports`, a.writer, { engagement_id: e2.id }))[0], 400);
  assert.equal((await call('POST', `${a.base}/pilotreports`, a.writer, { engagement_id: e2.id, document: first, signed_document: signed }))[0], 400);

  // The key is revoked later, by a newer set that lists it again: the stored verdict is shown with what is true now.
  await w.ok('POST', `${a.base}/signersets`, a.owner.token, { document: { ...signers, keys: [{ ...signers.keys[0], revoked_at: 1800 }] } });
  const [, listed] = await call('GET', `${a.base}/pilotreports`, a.viewer);
  const shown = listed.items.find(r => r.id === loaded.id);
  assert.deepEqual([shown.authenticity.status, shown.authenticity.current], ['authenticated', { state: 'rejected', reason: 'revoked_key' }]);
  const [, report] = await call('GET', `${a.base}/engagements/${e.id}/report`, a.viewer);
  assert.equal(report.pilot_reports[0].authenticity.current.reason, 'revoked_key');
  assert.ok(!JSON.stringify(report).includes('envelope'));
  // Others see nothing of these signers.
  assert.equal((await call('GET', `${b.base}/signersets`, b.owner))[1].items.length, 0);
  assert.ok([403, 404].includes((await call('GET', `${a.base}/signersets`, admin))[0]));
  assert.ok([403, 404].includes((await call('GET', `${a.base}/signersets`, reviewer))[0]));
});
