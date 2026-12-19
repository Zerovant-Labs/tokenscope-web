// A staff account disabled after a backup stays disabled when the service is restored from it (the ledger replays the disablement).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createService } from '../src/server.mjs';
import { world } from './helpers.mjs';

const KEY = Buffer.alloc(32, 9);

test('a staff account disabled since the backup is disabled again after the restore', async () => {
  const w = world();
  const admin = await w.staff('admin@staff.test', 'staff_admin');
  const reviewer = await w.staff('reviewer@staff.test', 'staff_reviewer');
  await w.signIn(admin);
  const saved = w.service.backup(KEY);
  await w.ok('PATCH', `/v1/staff/accounts/${reviewer.id}`, admin.token, { status: 'disabled' });
  const dataDir = mkdtempSync(join(tmpdir(), 'staff-restore-'));
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const next = createService({ now: w.now, deliver: () => {}, dataDir, restore: { backup: saved, key: KEY, survivingDataDir: w.service.dataDir } });
  after(() => { try { next.close(); } catch { /* directory already removed */ } });
  const status = id => next.identity.staffAccounts().find(a => a.account_id === id)?.status;
  assert.equal(status(reviewer.id), 'disabled');
  assert.notEqual(status(admin.id), 'disabled');
});
