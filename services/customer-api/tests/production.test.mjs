// O15, O17, O19: the production-facing interfaces, exercised with synthetic keys, certificates and sinks.
// None is on by default, and none contacts anything outside this machine.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createHttpServer, createService } from '../src/server.mjs';
import { ConfigurationError, directorySink, expired, fileKeyProvider, resolveKeys, shipBackup, tlsOptions, validateConfiguration, verifyRecovery } from '../src/production.mjs';
import { RecoveryError } from '../src/recovery.mjs';
import { world } from './helpers.mjs';

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'production-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const hex = byte => Buffer.alloc(32, byte).toString('hex');
const keyFile = (dir, body, mode = 0o600) => {
  const file = join(dir, 'keys.json');
  writeFileSync(file, JSON.stringify(body), { mode });
  chmodSync(file, mode);
  return file;
};
const GOOD = { audit: { keys: { k1: hex(1), k2: hex(2) }, current: 'k2' }, backup: hex(9) };

test('keys come from a provider kept apart from the data, and unsafe ones stop the service starting', async () => {
  const root = scratch();
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const loaded = await resolveKeys(fileKeyProvider({ file: keyFile(root, GOOD), dataDir }));
  assert.equal(loaded.audit.current, 'k2');
  assert.deepEqual(Object.keys(loaded.audit.keys), ['k1', 'k2']);
  assert.equal(loaded.backup.length, 32);
  const refuses = async (body, pattern) => assert.rejects(resolveKeys({ name: 'x', load: () => body }), pattern);
  await refuses({ ...GOOD, backup: hex(1) }, /differ from every audit key/);
  await refuses({ ...GOOD, audit: { keys: { k1: hex(1), k2: hex(1) }, current: 'k1' } }, /distinct/);
  await refuses({ ...GOOD, audit: { ...GOOD.audit, current: 'k3' } }, /current audit key/);
  await refuses({ ...GOOD, audit: { keys: { k1: hex(1), k2: hex(2) } } }, /no current/);
  await refuses({ ...GOOD, audit: { keys: { k1: 'short' }, current: 'k1' } }, /64 hexadecimal/);
  await refuses({ ...GOOD, audit: { keys: {}, current: 'k1' } }, /no audit key/);
  await refuses({ ...GOOD, backup: undefined }, /backup key/);
  await assert.rejects(resolveKeys({}), ConfigurationError);
  // The file: owner-only, absolute, a file, and not in the directories it protects.
  const load = (file, extra = {}) => resolveKeys(fileKeyProvider({ file, dataDir, ...extra }));
  await assert.rejects(load(keyFile(root, GOOD, 0o640)), /readable by others/);
  await assert.rejects(load('keys.json'), /absolute/);
  await assert.rejects(load(join(root, 'absent.json')), /cannot be read/);
  await assert.rejects(load(root), /not a file/);
  await assert.rejects(load(keyFile(dataDir, GOOD)), /inside .*data/);
  const beside = join(root, 'backups');
  mkdirSync(beside);
  await assert.rejects(load(keyFile(beside, GOOD), { backupDir: beside }), /inside/);
  writeFileSync(join(root, 'bad.json'), 'not json', { mode: 0o600 });
  await assert.rejects(load(join(root, 'bad.json')), /not JSON/);
});

test('the provider’s keys run a service, rotate it, and a backup shipped under them restores with them only', async () => {
  const root = scratch();
  // The operator supplies both keys before rotating, and starts on the first.
  const both = await resolveKeys({ name: 'synthetic', load: () => ({ ...GOOD, audit: { ...GOOD.audit, current: 'k1' } }) });
  const w = world({ audit: both.audit });
  const { a } = await w.twoTenants();
  w.service.rotateAuditKey('k2');
  const sink = directorySink(join(root, 'offhost'), { dataDir: w.service.dataDir });
  const shipped = await shipBackup({ service: w.service, key: both.backup, sink, at: 1000 });
  assert.match(shipped.name, /^backup-1000\.bin$/);
  assert.equal(sink.get(shipped.name).length, shipped.bytes);
  // Neither the audit keys nor the backup key are anywhere in the shipped bytes or beside them.
  for (const key of [...Object.values(both.audit.keys), both.backup]) assert.ok(!sink.get(shipped.name).includes(key));
  // The service now runs on k2, as the operator's configuration would then say.
  const running = { keys: both.audit.keys, current: 'k1' };
  const report = await verifyRecovery({ sink, key: both.backup, auditKeys: running, createService });
  assert.deepEqual(report.checks, { opens: true, chains_verify: true, records_match: true, files_match: true, accounts_quarantined: true });
  assert.equal(report.ok, true);
  assert.equal(report.backup, shipped.name);
  assert.ok(report.files >= 2 && report.organizations === 2);
  assert.ok(a.id);
  // The wrong backup key, or audit keys missing the rotated one, fail rather than report.
  await assert.rejects(verifyRecovery({ sink, key: Buffer.alloc(32, 5), auditKeys: running, createService }), RecoveryError);
  await assert.rejects(verifyRecovery({ sink, key: both.backup, auditKeys: { keys: { k2: both.audit.keys.k2 }, current: 'k2' }, createService }));
  // Nothing to verify is a failure, not a pass.
  const empty = directorySink(join(root, 'empty'));
  assert.deepEqual(await verifyRecovery({ sink: empty, key: both.backup, auditKeys: running, createService }), { ok: false, backup: null, checks: { found: false } });
});

test('a sink that loses or alters a backup is noticed before older backups are dropped', async () => {
  const root = scratch();
  const w = world();
  await w.twoTenants();
  const KEY = Buffer.alloc(32, 9);
  const sink = directorySink(join(root, 'sink'));
  for (const at of [1000, 2000, 3000]) await shipBackup({ service: w.service, key: KEY, sink, at, keep: 2, maxAgeMs: 10_000 });
  assert.deepEqual(sink.list().sort(), ['backup-2000.bin', 'backup-3000.bin'], 'count limit');
  await shipBackup({ service: w.service, key: KEY, sink, at: 20_000, keep: 24, maxAgeMs: 10_000 });
  assert.deepEqual(sink.list(), ['backup-20000.bin'], 'age limit; the newest always stays');
  const lossy = { ...sink, get: name => { const b = Buffer.from(sink.get(name)); b[b.length - 1] ^= 1; return b; } };
  await assert.rejects(shipBackup({ service: w.service, key: KEY, sink: lossy, at: 21_000 }), /different bytes/);
  assert.ok(sink.list().includes('backup-20000.bin'), 'the earlier backup was not dropped');
  assert.throws(() => sink.get('../../etc/passwd'), /not a backup name/);
  assert.throws(() => sink.put('backup-1.bin.sh', Buffer.alloc(1)), /not a backup name/);
  assert.deepEqual(expired(['backup-1.bin', 'notes.txt', 'backup-2.bin'], 3, 24, 1), ['backup-1.bin']);
  // A sink must not sit inside the data directory, or the other way round.
  assert.throws(() => directorySink(join(w.service.dataDir, 'backups'), { dataDir: w.service.dataDir }), /inside the data directory/);
  assert.throws(() => directorySink(join(w.service.dataDir, '..'), { dataDir: w.service.dataDir }), /inside the backup directory/);
  // A backup altered at rest fails verification rather than restoring.
  const name = sink.list()[0];
  const bytes = Buffer.from(sink.get(name));
  bytes[40] ^= 1;
  rmSync(join(root, 'sink', name));
  sink.put(name, bytes);
  await assert.rejects(verifyRecovery({ sink, key: KEY, auditKeys: { key: Buffer.alloc(32, 1) }, createService }), RecoveryError);
});

test('TLS is off by default, refuses an unsafe key file, and serves https from a synthetic certificate', async () => {
  const root = scratch();
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  chmodSync(key, 0o600);
  assert.throws(() => tlsOptions({ cert }), /both a certificate and a key/);
  chmodSync(key, 0o644);
  assert.throws(() => tlsOptions({ cert, key, dataDir }), /readable by others/);
  chmodSync(key, 0o600);
  assert.throws(() => tlsOptions({ cert, key, dataDir: root }), /inside/);
  writeFileSync(join(root, 'junk.pem'), 'x', { mode: 0o600 });
  assert.throws(() => tlsOptions({ cert, key: join(root, 'junk.pem'), dataDir }), /PEM private key/);
  assert.throws(() => tlsOptions({ cert: join(root, 'junk.pem'), key, dataDir }), /PEM certificate/);
  const options = tlsOptions({ cert, key, dataDir });
  assert.equal(options.minVersion, 'TLSv1.2');

  const service = createService({ dataDir, deliver: () => {} });
  const server = createHttpServer(service, { tls: options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  after(() => { server.closeAllConnections(); server.close(); try { service.close(); } catch { /* directory already removed */ } });
  const get = (path, extra = {}) => new Promise((resolve, reject) => {
    let protocol;
    const req = request({ host: '127.0.0.1', port: server.address().port, path, ca: readFileSync(cert), servername: 'localhost', checkServerIdentity: () => undefined, ...extra }, res => {
      protocol = res.socket.getProtocol();
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve([res.statusCode, text, protocol]));
    });
    req.on('error', reject);
    req.end();
  });
  const [status, , protocol] = await get('/v1/session');
  assert.equal(status, 401);
  // 1.3 is what a current client gets; 1.2 is the floor; older is refused.
  assert.equal(protocol, 'TLSv1.3');
  assert.equal((await get('/v1/session', { maxVersion: 'TLSv1.2' }))[2], 'TLSv1.2');
  await assert.rejects(get('/v1/session', { minVersion: 'TLSv1', maxVersion: 'TLSv1.1' }));
  // Plain text to the TLS port gets no answer.
  const plain = await fetch(`http://127.0.0.1:${server.address().port}/v1/session`).then(() => 'answered', () => 'refused');
  assert.equal(plain, 'refused');
});

test('configuration that is contradictory, or missing what production needs, is refused before anything starts', () => {
  const D = '/srv/synthetic/data';
  const ok = {};
  assert.deepEqual(validateConfiguration(ok), [], 'development with nothing set is allowed');
  const PROD = { CUSTOMER_API_PROFILE: 'production', CUSTOMER_API_DATA_DIR: D, CUSTOMER_API_TLS_CERT: '/etc/synthetic/c.pem', CUSTOMER_API_TLS_KEY: '/etc/synthetic/k.pem',
    CUSTOMER_API_KEY_FILE: '/etc/synthetic/keys.json', CUSTOMER_API_BACKUP_SINK: '/mnt/offhost/backups', CUSTOMER_API_AUDIT_ANCHOR: '/mnt/anchor/anchor.json' };
  assert.deepEqual(validateConfiguration(PROD), []);
  // Each protection missing is its own refusal, never a silent default.
  for (const name of Object.keys(PROD).filter(n => n !== 'CUSTOMER_API_PROFILE')) {
    const { [name]: gone, ...rest } = PROD;
    const problems = validateConfiguration(rest);
    assert.ok(problems.length > 0 && problems.some(p => p.includes(name)), `${name} missing: ${problems}`);
    assert.ok(gone);
  }
  const bad = (env, pattern) => assert.ok(validateConfiguration(env).some(p => pattern.test(p)), `${JSON.stringify(env)} -> ${validateConfiguration(env)}`);
  bad({ CUSTOMER_API_PROFILE: 'staging' }, /development or production/);
  bad({ CUSTOMER_API_BACKUP_MS: 'soon' }, /BACKUP_MS/);
  bad({ CUSTOMER_API_BACKUP_MS: '0' }, /BACKUP_MS/);
  bad({ CUSTOMER_API_AUDIT_MAX_EVENTS: '1' }, /at least 2/);
  bad({ CUSTOMER_API_CLOSED_ENGAGEMENT_MS: '-5' }, /CLOSED_ENGAGEMENT_MS/);
  bad({ CUSTOMER_API_DATA_DIR: 'relative/dir' }, /absolute/);
  bad({ CUSTOMER_API_TLS_CERT: '/etc/c.pem' }, /together or not at all/);
  bad({ CUSTOMER_API_TLS_KEY: '/etc/k.pem' }, /together or not at all/);
  bad({ ...PROD, CUSTOMER_API_AUDIT_KEY: hex(1) }, /two sources of keys/);
  bad({ ...PROD, CUSTOMER_API_AUDIT_KEY: hex(1) }, /production takes keys from/);
  bad({ CUSTOMER_API_AUDIT_KEY: 'zz' }, /64 hexadecimal/);
  bad({ CUSTOMER_API_AUDIT_KEY: hex(1), CUSTOMER_API_AUDIT_KEYS: '{}' }, /both set/);
  bad({ CUSTOMER_API_AUDIT_KEYS: 'not json' }, /JSON object/);
  bad({ CUSTOMER_API_AUDIT_KEYS: JSON.stringify({ k1: hex(1), k2: hex(2) }) }, /names the key in use/);
  bad({ CUSTOMER_API_AUDIT_KEYS: JSON.stringify({ k1: hex(1) }), CUSTOMER_API_AUDIT_KEY_CURRENT: 'k9' }, /not among/);
  bad({ CUSTOMER_API_AUDIT_KEYS: JSON.stringify({ k1: 'short' }) }, /64 hexadecimal/);
  bad({ CUSTOMER_API_BACKUP_DIR: '/mnt/b' }, /no backup key/);
  bad({ CUSTOMER_API_BACKUP_KEY: hex(1) }, /no backup directory or sink/);
  bad({ CUSTOMER_API_BACKUP_DIR: '/mnt/b', CUSTOMER_API_BACKUP_SINK: '/mnt/s', CUSTOMER_API_BACKUP_KEY: hex(1) }, /choose one/);
  bad({ ...PROD, CUSTOMER_API_BACKUP_DIR: '/mnt/b' }, /choose one|not a local/);
  bad({ CUSTOMER_API_DATA_DIR: D, CUSTOMER_API_AUDIT_ANCHOR: `${D}/anchor.json` }, /outside the data directory/);
  bad({ CUSTOMER_API_DATA_DIR: D, CUSTOMER_API_BACKUP_SINK: `${D}/backups`, CUSTOMER_API_KEY_FILE: '/k.json' }, /must not contain each other/);
  bad({ CUSTOMER_API_DATA_DIR: D, CUSTOMER_API_BACKUP_SINK: '/srv/synthetic', CUSTOMER_API_KEY_FILE: '/k.json' }, /must not contain each other/);
  // A development setup with the same protections is allowed to be partial.
  assert.deepEqual(validateConfiguration({ CUSTOMER_API_AUDIT_KEY: hex(1), CUSTOMER_API_BACKUP_DIR: '/mnt/b', CUSTOMER_API_BACKUP_KEY: hex(2) }), []);
});

test('the service process refuses to start on a bad or incomplete production configuration, and listens on nothing', () => {
  const root = scratch();
  const run = env => spawnSync(process.execPath, [new URL('../src/server.mjs', import.meta.url).pathname], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 });
  const incomplete = run({ CUSTOMER_API_PROFILE: 'production', CUSTOMER_API_DATA_DIR: join(root, 'data') });
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /Not started/);
  assert.match(incomplete.stderr, /production needs a TLS certificate/);
  assert.match(incomplete.stderr, /production needs an off-host backup sink/);
  assert.doesNotMatch(incomplete.stdout, /Synthetic customer API/);
  // Present but unusable is also a refusal: a key file readable by others, with nothing created.
  const keys = keyFile(root, GOOD, 0o644);
  const unsafe = run({ CUSTOMER_API_DATA_DIR: join(root, 'data2'), CUSTOMER_API_KEY_FILE: keys, CUSTOMER_API_BACKUP_SINK: join(root, 'sink') });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /readable by others/);
  assert.doesNotMatch(unsafe.stdout, /Synthetic customer API/);
  // A malformed issuer file stops it too.
  writeFileSync(join(root, 'oidc.json'), JSON.stringify({ issuers: { 'http://idp.synthetic.test': { audience: 'x', jwks: { keys: [{}] } } } }));
  const oidc = run({ CUSTOMER_API_DATA_DIR: join(root, 'data3'), CUSTOMER_API_OIDC_CONFIG: join(root, 'oidc.json') });
  assert.notEqual(oidc.status, 0);
  assert.match(oidc.stderr, /issuer/);
});

test('a key service, an object store and the recovery point objective are configured safely or not at all', () => {
  const PROD = { CUSTOMER_API_PROFILE: 'production', CUSTOMER_API_DATA_DIR: '/srv/synthetic/data', CUSTOMER_API_TLS_CERT: '/etc/synthetic/c.pem', CUSTOMER_API_TLS_KEY: '/etc/synthetic/k.pem',
    CUSTOMER_API_AUDIT_ANCHOR: '/mnt/anchor/anchor.json', CUSTOMER_API_OPENBAO_ADDR: 'https://bao.example.test:8200', CUSTOMER_API_OPENBAO_TOKEN_FILE: '/etc/synthetic/token',
    CUSTOMER_API_OPENBAO_KV_PATH: 'tokenscope/keys', CUSTOMER_API_OPENBAO_TRANSIT_KEY: 'artifacts', CUSTOMER_API_BACKUP_S3_ENDPOINT: 'https://s3.example.test',
    CUSTOMER_API_BACKUP_S3_BUCKET: 'synthetic-backups', CUSTOMER_API_BACKUP_S3_CREDENTIALS: '/etc/synthetic/s3.json' };
  assert.deepEqual(validateConfiguration(PROD), []);
  const only = (changes, pattern) => {
    const problems = validateConfiguration({ ...PROD, ...changes });
    assert.ok(problems.some(p => pattern.test(p)), `${JSON.stringify(changes)} -> ${problems}`);
  };
  only({ CUSTOMER_API_OPENBAO_ADDR: 'http://bao.example.test:8200' }, /must be https/);
  only({ CUSTOMER_API_OPENBAO_ADDR: 'http://127.0.0.1:8200', CUSTOMER_API_KEYSERVICE_DEV: '1' }, /production does not take CUSTOMER_API_KEYSERVICE_DEV/);
  only({ CUSTOMER_API_OPENBAO_TOKEN_FILE: '' }, /CUSTOMER_API_OPENBAO_TOKEN_FILE is needed/);
  only({ CUSTOMER_API_KEY_FILE: '/etc/synthetic/keys.json' }, /two sources of keys/);
  only({ CUSTOMER_API_AUDIT_KEY: 'a'.repeat(64) }, /two sources of keys|not CUSTOMER_API_AUDIT_KEY/);
  only({ CUSTOMER_API_BACKUP_S3_ENDPOINT: 'http://s3.example.test' }, /must be https/);
  only({ CUSTOMER_API_BACKUP_S3_BUCKET: '' }, /CUSTOMER_API_BACKUP_S3_BUCKET is needed/);
  only({ CUSTOMER_API_BACKUP_SINK: '/mnt/offhost' }, /alternatives/);
  only({ CUSTOMER_API_BACKUP_MS: String(3_600_001) }, /one-hour recovery point objective/);
  assert.deepEqual(validateConfiguration({ ...PROD, CUSTOMER_API_BACKUP_MS: '3600000' }), []);
  // Without either key source, or without an off-host sink, production does not start.
  const { CUSTOMER_API_OPENBAO_ADDR: a, CUSTOMER_API_OPENBAO_TOKEN_FILE: b, CUSTOMER_API_OPENBAO_KV_PATH: c, CUSTOMER_API_OPENBAO_TRANSIT_KEY: d, ...noKeys } = PROD;
  assert.ok(validateConfiguration(noKeys).some(p => /key file .* or a key service/.test(p)) && a && b && c && d);
  const { CUSTOMER_API_BACKUP_S3_ENDPOINT: e, CUSTOMER_API_BACKUP_S3_BUCKET: f, CUSTOMER_API_BACKUP_S3_CREDENTIALS: g, ...noSink } = PROD;
  assert.ok(validateConfiguration(noSink).some(p => /off-host backup sink/.test(p)) && e && f && g);
  // Development may use loopback http for both, only when it says so.
  const dev = { CUSTOMER_API_OPENBAO_ADDR: 'http://127.0.0.1:8200', CUSTOMER_API_OPENBAO_TOKEN_FILE: '/tmp/t', CUSTOMER_API_OPENBAO_KV_PATH: 'k', CUSTOMER_API_KEYSERVICE_DEV: '1',
    CUSTOMER_API_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:9000', CUSTOMER_API_BACKUP_S3_BUCKET: 'dev-backups', CUSTOMER_API_BACKUP_S3_CREDENTIALS: '/tmp/c.json', CUSTOMER_API_BACKUP_S3_DEV: '1' };
  assert.deepEqual(validateConfiguration(dev), []);
  assert.ok(validateConfiguration({ ...dev, CUSTOMER_API_KEYSERVICE_DEV: '' }).some(p => /must be https/.test(p)));
  assert.ok(validateConfiguration({ CUSTOMER_API_OPENBAO_KV_PATH: 'k' }).some(p => /CUSTOMER_API_OPENBAO_ADDR is needed/.test(p)));
});
