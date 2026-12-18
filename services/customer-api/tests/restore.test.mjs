import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { abandonInterruptedRestore, openBackup, RecoveryError, RESTORE_MARKER, sealBackup, writeBackup } from '../src/recovery.mjs';
import { createService } from '../src/server.mjs';
import { contentOf, PASSWORD, sha256, world } from './helpers.mjs';

// The synthetic recovery time target in recovery.md.
const RESTORE_TARGET_MS = 60_000;
const KEY = Buffer.alloc(32, 7);
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function setup() {
  const w = world();
  const all = await w.twoTenants();
  const backup = () => w.service.backup(KEY);
  // A replacement service on the same clock, restored into an empty directory.
  function restore(saved, { dataDir = temporary(), ...options } = {}) {
    const started = performance.now();
    const next = createService({ now: w.now, deliver: message => w.outbox.push(message), dataDir,
      restore: { backup: saved, key: KEY, survivingDataDir: w.service.dataDir, ...options } });
    // Closing writes pending refusal counts, and the directory may be removed by then.
    after(() => { try { next.close(); } catch { /* directory already removed */ } });
    const call = async (method, path, token, body) => {
      try {
        return await next.handle({ method, path, token, body });
      } catch (error) {
        return [error.status ?? 401, { error: error.message }];
      }
    };
    return { next, call, took: performance.now() - started };
  }
  async function signIn(call, user) {
    w.advance(60_000);
    const [status, payload] = await call('POST', '/v1/sessions', undefined,
      { organization_id: user.organizationId, email: user.email, password: PASSWORD, totp: w.code(user.secret) });
    return status === 201 ? payload.token : null;
  }
  const records = async (call, tenant, token) => (await call('GET', `${tenant.base}/export`, token))[1];
  // The trusted recovery process end to end: the operator reauthorizes, the person enrolls and signs in.
  async function recover(call, next, user) {
    next.reauthorize(user.id);
    const message = w.outbox.at(-1);
    const enrolled = await call('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
    assert.equal(enrolled[0], 201);
    const confirmed = await call('POST', '/v1/enrollments/confirm', undefined,
      { enrollment_id: enrolled[1].enrollment_id, totp: w.code(enrolled[1].totp_secret) });
    assert.equal(confirmed[0], 201);
    return signIn(call, { ...user, secret: enrolled[1].totp_secret });
  }
  return { w, ...all, backup, restore, signIn, records, recover };
}

test('records, files, accounts and the audit trail come back within the recovery target', async () => {
  const { w, a, b, admin, backup, restore, signIn, records } = await setup();
  const large = Buffer.alloc(5 * 1024 * 1024, 1);
  const evidence = await w.ok('POST', `${a.base}/evidence`, a.writer.token, { engagement_id: a.records.engagements.id,
    revision_id: a.records.revisions.id, kind: 'package', artifact_sha256: sha256(large), size_bytes: large.length });
  await w.ok('PUT', `${a.base}/evidence/${evidence.id}/content`, a.writer.token, large);
  const before = await w.ok('GET', `${a.base}/export`, a.owner.token);
  const saved = backup();
  const { call, took, next } = restore(saved);
  assert.ok(took < RESTORE_TARGET_MS, `restored in ${took} ms`);
  assert.equal((await call('GET', a.base, a.owner.token))[0], 401); // sessions are not restored
  const token = await signIn(call, a.owner);
  const after_ = await records(call, a, token);
  assert.equal(before.records.grant.length, 1);
  assert.deepEqual(after_.records, { ...before.records, grant: [] }); // grants are asked for again
  assert.deepEqual(after_.artifacts, before.artifacts);
  assert.equal(after_.audit.integrity.valid, true);
  assert.deepEqual(after_.audit.items.slice(0, before.audit.items.length), before.audit.items);
  assert.ok(await signIn(call, b.owner));
  assert.ok(!readdirSync(join(next.dataDir, 'artifacts')).some(f => readFileSync(join(next.dataDir, 'artifacts', f)).includes(contentOf('alpha'))));
  assert.equal(admin.organizationId, null);
});

test('a restore does not bring back what was deleted or withdrawn after the backup', async () => {
  const { w, a, b, admin, reviewer, backup, restore, signIn, records } = await setup();
  const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
  const membership = user => members.find(m => m.account_id === user.id).id;
  const saved = backup();
  await w.ok('PATCH', `${a.base}/memberships/${membership(a.writer)}`, a.owner.token, { status: 'revoked' });
  await w.ok('PATCH', `${a.base}/memberships/${membership(a.viewer)}`, a.owner.token, { role: 'member' });
  await w.ok('PATCH', `${a.base}/consents/${a.records.consents.id}`, a.owner.token, { status: 'revoked' });
  await w.ok('PUT', `${a.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [] });
  await w.ok('DELETE', `${a.base}/evidence/${a.records.evidence.id}/content`, a.owner.token);
  await w.ok('PATCH', `${b.base}/engagements/${b.records.engagements.id}`, b.owner.token, { status: 'closed' });
  await w.ok('DELETE', b.base, b.owner.token, { confirm: b.id });

  const { call, next } = restore(saved);
  assert.equal(await signIn(call, a.writer), null);
  assert.equal(await signIn(call, b.owner), null);
  const owner = await signIn(call, a.owner);
  const out = await records(call, a, owner);
  assert.equal(out.records.consent.find(c => c.id === a.records.consents.id).status, 'revoked');
  assert.deepEqual(out.records.engagement[0].reviewer_ids, []);
  assert.equal(out.records.membership.find(m => m.id === membership(a.viewer)).role, 'member');
  assert.deepEqual(out.artifacts, []);
  assert.equal(readdirSync(join(next.dataDir, 'artifacts')).length, 0);
  // What happened after the backup is still on record.
  assert.ok(out.audit.items.some(e => e.action === 'delete' && e.resource_type === 'content'));
  assert.equal(reviewer.organizationId, null);
});

test('a credential replaced after the backup is not usable again', async () => {
  const { w, a, backup, restore, signIn } = await setup();
  const saved = backup();
  w.service.identity.operatorReset(a.owner.id);
  const { call } = restore(saved);
  assert.equal(await signIn(call, a.owner), null);
});

test('without the old ledger a restore is refused, or closes consent, review access and every account', async () => {
  const { w, a, b, reviewer, backup, restore, signIn } = await setup();
  const saved = backup();
  assert.throws(() => restore(saved, { survivingDataDir: undefined }), RecoveryError);
  const { call, next } = restore(saved, { survivingDataDir: undefined, acceptWithoutLedger: true });
  // Nobody signs in: not the owners, the members, the other organization or staff.
  for (const user of [a.owner, a.writer, a.viewer, b.owner]) assert.equal(await signIn(call, user), null);
  assert.equal((await call('POST', '/v1/staff/sessions', undefined, { email: reviewer.email, password: PASSWORD, totp: w.code(reviewer.secret) }))[0], 401);
  assert.equal(next.pendingReauthorization().length, 9); // two organizations' three members each, admin and two reviewers
  assert.equal((await call('GET', a.base, a.owner.token))[0], 401);
});

test('a restored account that was revoked after the backup does not sign in until an operator reauthorizes the person', async () => {
  const { w, a, b, backup, restore, signIn, records, recover } = await setup();
  const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
  const membership = user => members.find(m => m.account_id === user.id);
  // The exact drill case: revoked after the backup, and no ledger to say so.
  const saved = backup();
  await w.ok('PATCH', `${a.base}/memberships/${membership(a.writer).id}`, a.owner.token, { status: 'revoked' });
  const { call, next } = restore(saved, { survivingDataDir: undefined, acceptWithoutLedger: true });
  assert.equal(await signIn(call, a.writer), null);
  // The operator confirms the owner and not the revoked member. Only reauthorized accounts get an invitation.
  const invitations = w.outbox.length;
  const token = await recover(call, next, a.owner);
  assert.equal(w.outbox.length, invitations + 1);
  assert.equal(w.outbox.at(-1).email, a.owner.email);
  assert.ok(token, 'legitimate recovery works');
  assert.equal(await signIn(call, a.owner), null, 'the old password and code no longer work');
  // Back in, and still held to its own organization, consents and review access.
  const out = await records(call, a, token);
  assert.ok(out.records.consent.every(c => c.status === 'revoked'));
  assert.ok(out.records.engagement.every(e => e.reviewer_ids.length === 0));
  assert.equal((await call('GET', `${b.base}/evidence`, token))[0], 404);
  assert.equal((await call('GET', `${b.base}/export`, token))[0], 404);
  assert.equal((await call('GET', `${a.base}/evidence`, token))[0], 200);
  // The member still cannot sign in, and the service will not reauthorize one with no active membership.
  assert.equal(await signIn(call, a.writer), null);
  assert.throws(() => next.reauthorize('acc_0000000000000000'), RecoveryError);
});

test('a membership revoked before the backup stays out, and reauthorization is limited to waiting accounts', async () => {
  const { w, a, backup, restore, signIn } = await setup();
  const members = (await w.ok('GET', `${a.base}/memberships`, a.owner.token)).items;
  await w.ok('PATCH', `${a.base}/memberships/${members.find(m => m.account_id === a.viewer.id).id}`, a.owner.token, { status: 'revoked' });
  const { call, next } = restore(backup(), { survivingDataDir: undefined, acceptWithoutLedger: true });
  assert.ok(!next.pendingReauthorization().some(p => p.account_id === a.viewer.id));
  assert.throws(() => next.reauthorize(a.viewer.id), RecoveryError);
  assert.equal(await signIn(call, a.viewer), null);
  next.reauthorize(a.writer.id);
  assert.throws(() => next.reauthorize(a.writer.id), RecoveryError); // already invited
});

test('a damaged backup, a wrong key, a changed trail or a used directory stops the restore', async () => {
  const { w, a, backup, restore } = await setup();
  const saved = backup();
  for (const [name, changed] of [['changed', Buffer.concat([saved.subarray(0, -1), Buffer.from([saved.at(-1) ^ 1])])],
    ['truncated', saved.subarray(0, 100)], ['empty', Buffer.alloc(0)]]) {
    assert.throws(() => restore(changed), RecoveryError, name);
  }
  assert.throws(() => restore(saved, { key: Buffer.alloc(32, 8) }), RecoveryError);
  assert.throws(() => restore(saved, { key: Buffer.alloc(16) }), RecoveryError);
  assert.ok(!saved.includes(Buffer.from(a.owner.email)) && !saved.includes(contentOf('alpha')));
  const used = temporary();
  restore(saved, { dataDir: used });
  assert.throws(() => restore(saved, { dataDir: used }), RecoveryError);
  const audit = join(w.service.dataDir, 'audit', `${a.id}.jsonl`);
  writeFileSync(audit, readFileSync(audit, 'utf8').replace('"allowed"', '"denied"'));
  assert.throws(() => restore(saved), RecoveryError);
  assert.throws(() => backup(), RecoveryError);
});

test('a backup fails rather than leave out a damaged file', async () => {
  const { w, backup } = await setup();
  const dir = join(w.service.dataDir, 'artifacts');
  writeFileSync(join(dir, readdirSync(dir)[0]), 'changed');
  assert.throws(() => backup(), /integrity check failed/);
});

test('only the newest backups are kept, and other files are left alone', () => {
  const dir = temporary();
  writeFileSync(join(dir, 'notes.txt'), 'keep');
  for (const at of [1, 2, 10, 3]) writeBackup(Buffer.from(String(at)), dir, at, 2);
  assert.deepEqual(readdirSync(dir).sort(), ['backup-10.bin', 'backup-3.bin', 'notes.txt']);
  assert.throws(() => openBackup(readFileSync(join(dir, 'backup-3.bin')), KEY), RecoveryError);
});

const DAY = 86_400_000;

test('a restored engagement already past 30 days after closure is expired on the first run, with or without the old ledger', async () => {
  const { w, a, backup, restore, signIn, records, recover } = await setup();
  await w.ok('PATCH', `${a.base}/engagements/${a.records.engagements.id}`, a.owner.token, { status: 'closed' });
  const saved = backup();
  // Not yet due: the restored copy keeps it, with its closure time.
  const early = restore(saved);
  early.next.purge();
  assert.equal((await records(early.call, a, await signIn(early.call, a.owner))).records.engagement.length, 1);
  w.advance(31 * DAY);
  // The original expires it; a restore from the older backup brings it back, then expires it again.
  w.service.purge();
  for (const options of [{}, { survivingDataDir: undefined, acceptWithoutLedger: true }]) {
    const { call, next } = restore(saved, options);
    next.purge();
    const token = options.acceptWithoutLedger ? await recover(call, next, a.owner) : await signIn(call, a.owner);
    const out = await records(call, a, token);
    assert.equal(out.records.engagement.length, 0, JSON.stringify(Object.keys(options)));
    assert.deepEqual(out.artifacts, []);
    assert.equal(readdirSync(join(next.dataDir, 'artifacts')).length, 1); // only the other organization's file remains
    assert.ok(out.audit.items.some(e => e.action === 'purge' && e.resource_type === 'engagement'));
  }
});

test('a restore that stops part way is recorded, cannot be mistaken for a service, and can be abandoned and retried', async () => {
  const { w, a, backup, restore, signIn } = await setup();
  const saved = backup();
  // A backup that is authentic but cannot be loaded: it names a file for a record that is not there.
  const snapshot = openBackup(saved, KEY);
  snapshot.contents.push({ evidence_id: 'evd_0000000000000000', organization_id: a.id, stored_at: 1, content: 'AAAA' });
  const broken = sealBackup(snapshot, KEY);
  const dataDir = temporary();
  assert.throws(() => restore(broken, { dataDir }));
  assert.ok(existsSync(join(dataDir, RESTORE_MARKER)));
  // Trying again is refused, with the reason, and nothing is deleted by that.
  assert.throws(() => restore(saved, { dataDir }), /did not finish/);
  assert.ok(existsSync(join(dataDir, 'audit')));
  // Abandoning clears only what the restore wrote, and then the right backup restores.
  assert.equal(abandonInterruptedRestore(dataDir), true);
  assert.ok(!existsSync(join(dataDir, RESTORE_MARKER)) && !existsSync(join(dataDir, 'audit')));
  const { call } = restore(saved, { dataDir });
  assert.ok(await signIn(call, a.owner));
  assert.ok(!existsSync(join(dataDir, RESTORE_MARKER)), 'a finished restore leaves no marker');
  // A service's own directory, or one nothing was restored into, is never cleared.
  assert.throws(() => abandonInterruptedRestore(dataDir), RecoveryError);
  assert.throws(() => abandonInterruptedRestore(w.service.dataDir), RecoveryError);
  assert.ok(existsSync(join(w.service.dataDir, 'audit')));
  assert.throws(() => restore(saved, { dataDir: w.service.dataDir }), /not empty/);
  assert.ok(!existsSync(join(w.service.dataDir, RESTORE_MARKER)), 'a refused restore marks nothing');
});

test('a restored service keeps each tenant apart: no export, path or reference crosses', async () => {
  const { w, a, b, backup, restore, signIn, records } = await setup();
  const { call } = restore(backup());
  const ownerA = await signIn(call, a.owner);
  const ownerB = await signIn(call, b.owner);
  const exportA = JSON.stringify(await records(call, a, ownerA));
  const exportB = JSON.stringify(await records(call, b, ownerB));
  for (const [text, other] of [[exportA, b], [exportB, a]]) {
    assert.ok(!text.includes(other.id) && !text.includes(other.records.evidence.id) && !text.includes(other.records.engagements.id));
  }
  for (const path of ['', '/engagements', '/evidence', '/export', '/audit', `/evidence/${b.records.evidence.id}`]) {
    assert.equal((await call('GET', `${b.base}${path}`, ownerA))[0], 404, path);
    assert.equal((await call('GET', `${a.base}${path.replace(b.records.evidence.id, a.records.evidence.id)}`, ownerB))[0], 404, path);
  }
  // A file's own tenant reads it back; another's grant token cannot be redeemed here.
  const [, grant] = await call('POST', `${a.base}/grants`, ownerA, { evidence_id: a.records.evidence.id });
  assert.equal((await call('POST', `${b.base}/downloads`, ownerB, { token: grant.token }))[0], 404);
  assert.equal((await call('POST', `${a.base}/downloads`, ownerA, { token: grant.token }))[0], 200);
});
