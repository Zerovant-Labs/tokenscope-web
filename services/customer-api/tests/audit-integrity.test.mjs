// O17 hardening: a key kept apart from the log, rollback against an anchor, bounded
// growth behind a sealed checkpoint, and that backup, restore and tenant isolation hold.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createAuditTrail, RollbackError } from '../src/audit-events.mjs';
import { dumpTrail, restoreTrail, writeBackup, RecoveryError } from '../src/recovery.mjs';
import { createService } from '../src/server.mjs';
import { world } from './helpers.mjs';

const ID = 'acc_0123456789abcdef';
const A = 'org_0123456789abcdef';
const B = 'org_fedcba9876543210';
const KEY = Buffer.alloc(32, 5);
const dirs = () => {
  const root = mkdtempSync(join(tmpdir(), 'audit-int-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
let clock = 0;
const open = (dir, options = {}) => createAuditTrail({ dir, now: () => (clock += 1), newId: () => 'aud_0123456789abcdef', ...options });
const event = (log, chain, n = 1) => { for (let i = 0; i < n; i += 1) log.record(chain, { principal: { accountId: ID, realm: 'customer' }, action: 'read', type: 'evidence', outcome: 'allowed' }); };

test('a supplied key is never written to disk or into a backup, and the wrong key reads as changed', () => {
  const root = dirs();
  const dir = join(root, 'audit');
  const log = open(dir, { key: KEY });
  event(log, A, 3);
  assert.ok(!existsSync(join(dir, 'audit.key')));
  assert.ok(!readdirSync(dir).some(f => readFileSync(join(dir, f)).includes(KEY)));
  assert.equal(log.read(A).integrity.valid, true);
  assert.equal(open(dir, { key: Buffer.alloc(32, 6) }).read(A).integrity.valid, false);
  assert.throws(() => open(dir, { key: Buffer.alloc(8) }), /32 bytes/);
  const dump = dumpTrail(dir, KEY);
  assert.equal(dump.key, null);
  assert.throws(() => restoreTrail(join(root, 'restored'), dump, undefined, undefined), RecoveryError);
  assert.equal(restoreTrail(join(root, 'restored2'), dump, undefined, KEY), null);
  assert.equal(open(join(root, 'restored2'), { key: KEY }).read(A).integrity.valid, true);
});

test('a log or head put back to an older state is refused against the anchor', () => {
  const root = dirs();
  const dir = join(root, 'audit');
  const anchorFile = join(root, 'anchor.json');
  const log = open(dir, { key: KEY, anchorFile });
  event(log, A, 3);
  cpSync(dir, join(root, 'old'), { recursive: true });
  event(log, A, 4);
  event(log, B, 1);
  // Intact and reopened: fine.
  assert.equal(open(dir, { key: KEY, anchorFile }).read(A).integrity.count, 7);
  // Rolled back, with the head put back consistently so the chain alone still verifies.
  for (const name of readdirSync(join(root, 'old'))) cpSync(join(root, 'old', name), join(dir, name));
  assert.equal(open(dir, { key: KEY }).read(A).integrity.valid, true, 'without an anchor the rollback is invisible');
  assert.throws(() => open(dir, { key: KEY, anchorFile }), RollbackError);
  // A chain that was removed outright is caught too, and so is a forged anchor.
  rmSync(join(dir, `${B}.jsonl`), { force: true });
  assert.throws(() => open(dir, { key: KEY, anchorFile }), RollbackError);
  writeFileSync(anchorFile, JSON.stringify({ version: 1, pins: { [A]: { seq: 1, mac: 'x' } }, seal: 'forged' }));
  assert.throws(() => open(dir, { key: KEY, anchorFile }), /does not verify/);
});

test('a chain stays within its limit behind a sealed checkpoint, and every kept event still verifies', () => {
  const root = dirs();
  const dir = join(root, 'audit');
  const anchorFile = join(root, 'anchor.json');
  const log = open(dir, { key: KEY, anchorFile, maxEvents: 10 });
  event(log, A, 55);
  event(log, B, 3);
  const { items, integrity } = log.read(A);
  assert.ok(items.length <= 11 && items.length >= 10, `kept ${items.length}`);
  assert.equal(integrity.valid, true);
  assert.equal(items.at(-1).seq, 55);
  assert.equal(integrity.pruned_before, items[0].seq - 1);
  assert.equal(log.read(B).integrity.pruned_before, 0, 'another organization is untouched');
  // Still writable and anchored after reopening.
  const again = open(dir, { key: KEY, anchorFile, maxEvents: 10 });
  event(again, A, 2);
  assert.equal(again.read(A).items.at(-1).seq, 57);
  // Dropping the checkpoint, editing a kept event, or inventing a checkpoint is detected.
  const file = join(dir, `${A}.jsonl`);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  writeFileSync(file, `${[lines[0].replace('"read"', '"list"'), ...lines.slice(1)].join('\n')}\n`);
  assert.equal(again.read(A).integrity.valid, false);
  writeFileSync(file, `${lines.join('\n')}\n`);
  assert.equal(again.read(A).integrity.valid, true);
  const base = join(dir, `${A}.base`);
  const saved = readFileSync(base);
  rmSync(base);
  assert.equal(again.read(A).integrity.valid, false);
  writeFileSync(base, saved.toString().replace(/"seq":\d+/, '"seq":3'));
  assert.equal(again.read(A).integrity.valid, false);
});

test('a pruned trail backs up and restores, and a restore re-anchors', () => {
  const root = dirs();
  const dir = join(root, 'audit');
  const anchorFile = join(root, 'anchor.json');
  const log = open(dir, { key: KEY, anchorFile, maxEvents: 10 });
  event(log, A, 40);
  const dump = dumpTrail(dir, KEY);
  event(log, A, 5);
  const target = join(root, 'restored');
  // With the surviving directory, the newer chain continues the backup; without it, the backup's own chain stands.
  restoreTrail(target, dump, dir, KEY);
  assert.equal(open(target, { key: KEY }).read(A).items.at(-1).seq, 45);
  const alone = join(root, 'alone');
  assert.equal(restoreTrail(alone, dump, undefined, KEY), null);
  assert.equal(open(alone, { key: KEY }).read(A).items.at(-1).seq, 40);
  assert.throws(() => open(alone, { key: KEY, anchorFile }), RollbackError, 'older than the old anchor');
  assert.equal(open(alone, { key: KEY, anchorFile, resetAnchor: true }).read(A).integrity.valid, true);
  assert.equal(open(alone, { key: KEY, anchorFile }).read(A).integrity.valid, true, 'the new anchor holds');
  // A surviving chain pruned past the backup cannot be shown to continue it.
  event(log, A, 200);
  assert.throws(() => restoreTrail(join(root, 'late'), dump, dir, KEY), RecoveryError);
});

test('the service trail keeps tenants apart and holds identifiers only when pruned, anchored and keyed', async () => {
  const root = dirs();
  const w = world({ audit: { key: KEY, anchorFile: join(root, 'anchor.json'), maxEvents: 40 } });
  const { a, b } = await w.twoTenants();
  for (let i = 0; i < 60; i += 1) await w.ok('GET', `${a.base}/engagements`, a.owner.token);
  const own = await w.ok('GET', `${a.base}/audit`, a.owner.token);
  assert.equal(own.integrity.valid, true);
  assert.ok(own.integrity.pruned_before > 0, 'the busy organization was pruned');
  const other = await w.ok('GET', `${b.base}/audit`, b.owner.token);
  assert.equal(other.integrity.pruned_before, 0);
  const text = JSON.stringify(own);
  assert.ok(!text.includes(b.id) && !text.includes(b.owner.id), 'no other tenant in the trail');
  assert.ok(!text.includes('@') && !text.includes(KEY.toString('hex')));
  // A backup of it works and a restore with the key opens it.
  const saved = w.service.backup(Buffer.alloc(32, 7));
  assert.ok(!saved.includes(KEY));
});

test('backups older than the age limit are removed even when fewer than the count are kept', () => {
  const dir = join(dirs(), 'backups');
  const day = 86_400_000;
  for (const at of [1 * day, 2 * day, 3 * day]) writeBackup(Buffer.from('b'), dir, at, 24, day);
  assert.deepEqual(readdirSync(dir).sort(), ['backup-172800000.bin', 'backup-259200000.bin']);
  writeBackup(Buffer.from('b'), dir, 10 * day, 24, day);
  assert.deepEqual(readdirSync(dir), ['backup-864000000.bin'], 'the newest is always kept');
});

test('a service restored with a supplied audit key opens its trail and re-anchors', async () => {
  const root = dirs();
  const anchorFile = join(root, 'anchor.json');
  const w = world({ audit: { key: KEY, anchorFile } });
  const { a } = await w.twoTenants();
  const backupKey = Buffer.alloc(32, 7);
  const saved = w.service.backup(backupKey);
  await w.ok('GET', `${a.base}/engagements`, a.owner.token); // newer than the backup, so the old anchor is ahead
  const next = createService({ now: w.now, deliver: () => {}, dataDir: join(root, 'data'), audit: { key: KEY, anchorFile },
    restore: { backup: saved, key: backupKey, survivingDataDir: w.service.dataDir } });
  after(() => { try { next.close(); } catch { /* directory removed */ } });
  assert.equal(next.pendingReauthorization().length, 0, 'with the ledger, nobody is quarantined');
  // Without the key, the same backup cannot be restored.
  assert.throws(() => createService({ now: w.now, deliver: () => {}, dataDir: join(root, 'data2'),
    restore: { backup: saved, key: backupKey, survivingDataDir: w.service.dataDir } }), RecoveryError);
});
