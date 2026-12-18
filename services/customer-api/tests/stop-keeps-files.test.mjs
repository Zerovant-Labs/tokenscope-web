// Stopping a service must not destroy what it stored. Found by running the entry point under SIGTERM: closing the
// artifact store used to delete every stored file and its wrapped key, so a normal shutdown lost all evidence files.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openBaoTransit } from '../src/key-service.mjs';
import { createService } from '../src/server.mjs';
import { world } from './helpers.mjs';
import { fakeOpenBao } from './fakes/openbao.mjs';

test('a service that is stopped leaves its stored files readable by the next one on the same data directory', async () => {
  const bao = await fakeOpenBao();
  after(() => bao.close());
  const keyService = openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: 'artifacts' });
  const dataDir = mkdtempSync(join(tmpdir(), 'stop-'));
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = world({ dataDir, keyService });
  await first.twoTenants();
  const before = readdirSync(join(dataDir, 'artifacts')).sort();
  assert.ok(before.length >= 4, 'two files and their wrapped keys');
  first.service.close(); // what SIGTERM does
  assert.deepEqual(readdirSync(join(dataDir, 'artifacts')).sort(), before, 'nothing was deleted');
  const second = createService({ dataDir, keyService, now: first.now, deliver: () => {} });
  const report = await second.reloadArtifacts();
  assert.deepEqual([report.failed, report.restored.length], [[], 2]);
  second.close();
});

test('without a data directory the temporary directory is still removed when the service closes', () => {
  const w = world();
  const dir = w.service.dataDir;
  assert.ok(existsSync(dir));
  w.service.close();
  assert.ok(!existsSync(dir));
});
