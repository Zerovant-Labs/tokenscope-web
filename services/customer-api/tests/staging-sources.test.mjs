// The pinned downloads of the staging bring-up: no network, no tools. A file that does not match its pin never survives.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SOURCES, SourceError, fetchVerified, pinFor, platformKey, unsafeEntry } from '../staging/sources.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = () => mkdtempSync(join(tmpdir(), 'sources-'));

test('every pin is an https URL with a 64-hex SHA-256, and the tools the bring-up needs are all pinned', () => {
  for (const name of ['jdk', 'keycloak', 'openbao', 'postgresql']) {
    const tool = SOURCES.tools[name];
    assert.ok(tool.version, name);
    for (const [key, pin] of Object.entries(tool.platforms)) {
      assert.match(pin.url, /^https:\/\//, `${name} ${key}`);
      assert.match(pin.sha256, /^[0-9a-f]{64}$/, `${name} ${key}`);
      assert.ok(['tar', 'zip'].includes(pin.format));
    }
  }
  assert.deepEqual(Object.keys(SOURCES.tools).sort(), ['jdk', 'keycloak', 'openbao', 'postgresql']);
  assert.ok(!JSON.stringify(SOURCES).includes('minio.RELEASE'), 'no unverifiable MinIO download is pinned');
});

test('a platform without a pin is refused by name; one with a pin resolves', () => {
  assert.throws(() => pinFor('openbao', 'plan9-mips'), error => error instanceof SourceError && /no pinned download for plan9-mips/.test(error.message));
  assert.throws(() => pinFor('nginx'), /not a known tool/);
  assert.equal(pinFor('openbao', 'darwin-arm64').version, '2.7.4');
  assert.equal(pinFor('keycloak', 'anything-at-all').format, 'zip');
  assert.match(platformKey(), /^[a-z0-9]+-[a-z0-9]+$/);
});

test('a download that matches is kept; one that does not is deleted and refused; a tampered cache is fetched again', async () => {
  const dir = scratch();
  try {
    const good = Buffer.from('the real bytes');
    const pin = { url: 'https://example.test/x', sha256: sha(good) };
    const dest = join(dir, 'x.bin');
    let fetches = 0;
    const serve = bytes => async (_url, to) => { fetches += 1; writeFileSync(to, bytes); };
    assert.equal((await fetchVerified(pin, dest, serve(good))).cached, false);
    assert.equal((await fetchVerified(pin, dest, serve(good))).cached, true);
    assert.equal(fetches, 1);
    writeFileSync(dest, 'tampered after download');
    assert.equal((await fetchVerified(pin, dest, serve(good))).cached, false, 'the cache is hashed again, not trusted');
    assert.equal(readFileSync(dest, 'utf8'), 'the real bytes');
    const other = join(dir, 'y.bin');
    await assert.rejects(fetchVerified(pin, other, serve(Buffer.from('substituted'))), error => error instanceof SourceError && /does not match its pinned SHA-256/.test(error.message));
    assert.ok(!existsSync(other) && !existsSync(`${other}.${process.pid}.part`), 'nothing is left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('archive entries that climb out of their folder, or are absolute, are unsafe', () => {
  for (const bad of ['/etc/passwd', '../x', 'a/../../x', 'a/..', 'a\\b', 'a\0b']) assert.equal(unsafeEntry(bad), true, JSON.stringify(bad));
  for (const fine of ['bin/kc.sh', 'keycloak-26.8.3/lib/a..b.jar', './bin/x', 'jdk/Contents/Home/bin/java']) assert.equal(unsafeEntry(fine), false, fine);
});
