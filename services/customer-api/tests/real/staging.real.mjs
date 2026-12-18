// The loopback rehearsal of the staging configuration: the real entry point (`node src/server.mjs`) as a process, wired by
// tests/real/staging-config.mjs to a real OpenBao (dev), MinIO, PostgreSQL (TLS) and, when KEYCLOAK_URL and KEYCLOAK_ENV_FILE
// are set, a Keycloak that someone else runs. Synthetic data, throwaway credentials, loopback only. Run with `npm run test:real`;
// skipped when a binary is absent; the Keycloak step is skipped without KEYCLOAK_URL. Only processes started here are stopped.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { restoreDatabase, openDatabaseBackup } from '../../src/db-backup.mjs';
import { totpAt } from '../../src/identity.mjs';
import { s3Sink } from '../../src/s3-sink.mjs';
import { consistent } from './consistency.mjs';
import { startRealm } from './keycloak-harness.mjs';
import { createHarness, find, freePort, hex } from './services-harness.mjs';
import { stagingFiles } from './staging-config.mjs';

const missing = ['postgres', 'initdb', 'bao', 'minio'].filter(n => !find(n));
const skip = missing.length ? `${missing.join(', ')} not installed` : false;
const KEYCLOAK = process.env.KEYCLOAK_URL && process.env.KEYCLOAK_ENV_FILE ? { url: process.env.KEYCLOAK_URL, envFile: process.env.KEYCLOAK_ENV_FILE } : null;
const ENTRY = fileURLToPath(new URL('../../src/server.mjs', import.meta.url));
const PASSWORD = 'synthetic-staging-password';
const harness = createHarness();
const processes = [];
after(async () => {
  for (const p of processes) await p.stop('SIGKILL');
  await harness.stopAll();
});

const KEYS = { audit: { keys: { k1: hex(32) }, current: 'k1' }, backup: hex(32) };
let bao;
let minio;
let pg;
let configDir;
let dataDir;
let port;
let realm;
before(async () => {
  if (skip) return;
  bao = await harness.startBao({ keys: KEYS });
  minio = await harness.startMinio();
  pg = await harness.startPostgres({ tls: true });
  [configDir, dataDir, port] = [harness.tmp('staging-config-'), harness.tmp('staging-data-'), await freePort()];
});
const s3 = prefix => s3Sink({ endpoint: minio.endpoint, bucket: minio.bucket, prefix, accessKeyId: minio.user, secretAccessKey: minio.password, development: true });

// The service as a child process, started the way an operator would. Stopped only by its own handle.
async function launch(env) {
  const child = spawn(process.execPath, [ENTRY], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const handle = { pid: child.pid, output: () => out, exited,
    async stop(signal = 'SIGTERM') { if (child.exitCode === null && !child.signalCode) { child.kill(signal); return exited; } return exited; } };
  processes.push(handle);
  const state = await Promise.race([exited.then(r => ({ ended: r })), new Promise(resolve => {
    const t = setInterval(() => { if (/Synthetic customer API on/.test(out)) { clearInterval(t); resolve({ listening: true }); } }, 50);
    setTimeout(() => { clearInterval(t); resolve({ timeout: true }); }, 30_000);
  })]);
  assert.equal(state.listening, true, `the service did not start: ${out}`);
  return handle;
}

// A small HTTP client for the running service, with each person's TOTP counter tracked (a code works once).
async function call(method, path, token, body) {
  const bytes = Buffer.isBuffer(body);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }),
    ...(body && { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' }) }, body: bytes ? body : body && JSON.stringify(body) });
  const text = await response.text();
  return [response.status, text && /json/.test(response.headers.get('content-type') ?? '') ? JSON.parse(text) : text || null];
}
async function ok(method, path, token, body) {
  const [status, payload] = await call(method, path, token, body);
  assert.ok(status < 300, `${method} ${path}: ${status} ${payload?.error}`);
  return payload;
}
async function nextCode(user) {
  for (;;) {
    const current = Math.floor(Date.now() / 30_000);
    const counter = Math.max((user.last ?? -1) + 1, current - 1);
    if (counter <= current + 1) { user.last = counter; return totpAt(user.secret, counter); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
const invitationFor = email => JSON.parse(readFileSync(join(configDir, 'outbox.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.email === email).map(m => JSON.stringify(m)).at(-1));
async function enroll(email) {
  const { token, organizationId } = invitationFor(email);
  const { enrollment_id, totp_secret } = await ok('POST', '/v1/enrollments', undefined, { token, password: PASSWORD });
  const user = { email, organizationId, secret: totp_secret };
  await ok('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: await nextCode(user) });
  return user;
}
async function signIn(user) {
  const body = { email: user.email, password: PASSWORD, totp: await nextCode(user), ...(user.organizationId && { organization_id: user.organizationId }) };
  user.token = (await ok('POST', user.organizationId ? '/v1/sessions' : '/v1/staff/sessions', undefined, body)).token;
  return user;
}

const people = {};
const made = {};

test('the staging configuration starts: records migrated, first staff invited into the outbox only, backups in the store', { skip, timeout: 300_000 }, async () => {
  const env = stagingFiles({ dir: configDir, dataDir, port, bao, minio, pg, bootstrap: [{ email: 'admin@staff.synthetic.test' }] });
  const first = await launch(env);
  assert.match(first.output(), /Records: 0 loaded from PostgreSQL, migrations 1 applied/);
  assert.match(first.output(), /Bootstrap: 1 staff invitation\(s\) written to the outbox/);
  const { token } = invitationFor('admin@staff.synthetic.test');
  assert.ok(!first.output().includes(token), 'the invitation token is in the outbox file only');
  // Both backups were written at start, through the S3 adapter, to the paths the configuration names.
  assert.equal((await s3('staging/').list()).length, 1);
  assert.equal((await s3('staging/database/').list()).length, 1);
  assert.equal((await call('GET', '/app/'))[0], 200);
  made.env = env;
  made.first = first;
});

test('a customer workflow runs through the process: staff, organization, owner, writer, engagement, consent, evidence with a file', { skip, timeout: 300_000 }, async () => {
  people.admin = await signIn(await enroll('admin@staff.synthetic.test'));
  const org = await ok('POST', '/v1/organizations', people.admin.token, { name: 'Synthetic Staging Org' });
  made.org = org.id;
  const base = `/v1/organizations/${org.id}`;
  made.base = base;
  await ok('POST', `${base}/memberships`, people.admin.token, { email: 'owner@staging.synthetic.test', role: 'owner' });
  people.owner = await signIn(await enroll('owner@staging.synthetic.test'));
  await ok('POST', `${base}/memberships`, people.owner.token, { email: 'writer@staging.synthetic.test', role: 'member' });
  people.writer = await signIn(await enroll('writer@staging.synthetic.test'));
  const now = Date.now();
  const engagement = await ok('POST', `${base}/engagements`, people.owner.token, { title: 'staging engagement', authorization_reference: 'synthetic-auth-1',
    target_program_id: '11111111111111111111111111111111', not_before: now - 1000, not_after: now + 30 * 86_400_000 });
  made.engagement = engagement.id;
  await ok('PATCH', `${base}/engagements/${engagement.id}`, people.owner.token, { status: 'active' });
  await ok('POST', `${base}/consents`, people.owner.token, { engagement_id: engagement.id, purpose: 'import_evidence', expires_at: now + 86_400_000 });
  const revision = await ok('POST', `${base}/revisions`, people.writer.token, { engagement_id: engagement.id, source_revision: 'a'.repeat(40), elf_sha256: 'b'.repeat(64) });
  const profile = await ok('POST', `${base}/profiles`, people.writer.token, { engagement_id: engagement.id, profile_id: 'synthetic', profile_version: '1', declaration_sha256: 'c'.repeat(64) });
  const content = Buffer.from('synthetic staging artifact\n'.repeat(40));
  const evidence = await ok('POST', `${base}/evidence`, people.writer.token, { engagement_id: engagement.id, revision_id: revision.id, profile_record_id: profile.id,
    kind: 'campaign', artifact_sha256: createHash('sha256').update(content).digest('hex'), size_bytes: content.length });
  await ok('PUT', `${base}/evidence/${evidence.id}/content`, people.writer.token, content);
  made.evidence = evidence.id;
  made.sha = createHash('sha256').update(content).digest('hex');
  assert.equal((await ok('GET', `${base}/engagements`, people.owner.token)).items.length, 1);
  assert.ok(!made.first.output().includes(invitationFor('owner@staging.synthetic.test').token), 'no invitation token reached the log');
});

const reads = async user => {
  await signIn(user);
  const list = (await ok('GET', `${made.base}/engagements`, user.token)).items;
  const evidence = (await ok('GET', `${made.base}/evidence`, user.token)).items;
  return { engagements: list.map(e => e.title).sort(), evidence: evidence.map(e => e.id) };
};

test('the records survive the process being stopped and then killed; the stored file is still the same bytes', { skip, timeout: 300_000 }, async () => {
  assert.equal((await made.first.stop('SIGTERM')).code, 0);
  const second = await launch(made.env);
  assert.match(second.output(), /Records: \d+ loaded from PostgreSQL/);
  assert.match(second.output(), /Bootstrap not applied: a staff account already exists/);
  assert.ok(!/migrations 1 applied/.test(second.output()), 'the schema is already in place');
  assert.deepEqual(await reads(people.owner), { engagements: ['staging engagement'], evidence: [made.evidence] });
  // A write acknowledged now, then the process is killed without any chance to flush.
  const now = Date.now();
  const later = await ok('POST', `${made.base}/engagements`, people.owner.token, { title: 'written just before the kill', authorization_reference: 'synthetic-auth-2',
    target_program_id: '22222222222222222222222222222222', not_before: now - 1000, not_after: now + 86_400_000 });
  assert.equal((await second.stop('SIGKILL')).signal, 'SIGKILL');
  const third = await launch(made.env);
  made.third = third;
  const after = await reads(people.owner);
  assert.deepEqual(after.engagements, ['staging engagement', 'written just before the kill']);
  assert.ok(after.evidence.includes(made.evidence));
  made.later = later.id;
  // The file's key is wrapped by Transit, and the file reads back identical through a grant.
  const grant = await ok('POST', `${made.base}/grants`, people.owner.token, { evidence_id: made.evidence });
  const download = await fetch(`http://127.0.0.1:${port}${made.base}/downloads`, { method: 'POST',
    headers: { Authorization: `Bearer ${people.owner.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: grant.token }) });
  assert.equal(download.status, 200);
  assert.equal(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex'), made.sha);
});

test('health, readiness and metrics against the real services: ready follows the database down and back, and the failure is counted', { skip, timeout: 300_000 }, async () => {
  const probe = async path => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: 'Bearer staging-metrics-token-0123456789' } }); return [r.status, r.headers.get('content-type')?.startsWith('application/json') ? await r.json() : await r.text()]; };
  const metric = (text, name, labels = '') => Number(new RegExp(`^${name}${labels ? `\\{${labels}\\}` : ''} (\\S+)$`, 'm').exec(text)?.[1]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/health/live`)).status, 200);
  const up = await probe('/v1/health/ready');
  assert.deepEqual([up[0], up[1].checks], [200, { store: 'ok', key_service: 'ok', audit: 'ok', records_loaded: 'ok' }]);
  const text = (await probe('/v1/metrics'))[1];
  assert.ok(metric(text, 'tokenscope_backup_last_success_timestamp_seconds', 'kind="service"') > 0, 'the start-up service backup is recorded');
  assert.ok(metric(text, 'tokenscope_backup_last_success_timestamp_seconds', 'kind="database"') > 0, 'the start-up database backup is recorded');
  assert.ok(metric(text, 'tokenscope_record_store_write_seconds_count') > 0);
  assert.equal(metric(text, 'tokenscope_record_store_write_failures_total'), 0);
  // The database goes away: not ready, writes are refused, and the failure is counted.
  await pg.stop();
  const down = await probe('/v1/health/ready');
  assert.deepEqual([down[0], down[1].checks.store, down[1].checks.key_service], [503, 'failed', 'ok']);
  const now = Date.now();
  const during = await call('POST', `${made.base}/engagements`, people.owner.token, { title: 'during the outage', authorization_reference: 'synthetic-auth-4',
    target_program_id: '44444444444444444444444444444444', not_before: now - 1000, not_after: now + 86_400_000 });
  assert.deepEqual([during[0], during[1].error], [503, 'the record store could not be written']);
  assert.ok(metric((await probe('/v1/metrics'))[1], 'tokenscope_record_store_write_failures_total') >= 1);
  // It comes back: ready again, and the next write also saves the one that was refused.
  await pg.restart();
  await new Promise(resolve => setTimeout(resolve, 2100)); // readiness is cached for two seconds
  assert.equal((await probe('/v1/health/ready'))[0], 200);
  await ok('POST', `${made.base}/engagements`, people.owner.token, { title: 'after the outage', authorization_reference: 'synthetic-auth-5',
    target_program_id: '55555555555555555555555555555555', not_before: now - 1000, not_after: now + 86_400_000 });
  assert.deepEqual((await reads(people.owner)).engagements, ['after the outage', 'during the outage', 'staging engagement', 'written just before the kill']);
});

test('the database is lost with its host: restored from the S3 store, the service starts on it, and what was written after the backup is gone', { skip, timeout: 300_000 }, async () => {
  assert.equal((await made.third.stop('SIGTERM')).code, 0);
  // The last backup was taken when the third process started: the write just before the kill is older than it, so it survives;
  // this write comes after it and will not.
  const fourth = await launch(made.env);
  const now = Date.now();
  await signIn(people.owner);
  await ok('POST', `${made.base}/engagements`, people.owner.token, { title: 'after the last backup', authorization_reference: 'synthetic-auth-3',
    target_program_id: '33333333333333333333333333333333', not_before: now - 1000, not_after: now + 86_400_000 });
  await fourth.stop('SIGKILL');
  await pg.stop();
  harness.rmCluster(pg);
  pg = await harness.startPostgres({ tls: true });
  const sink = s3('staging/database/');
  const newest = (await sink.list()).sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4))).at(-1);
  const result = await restoreDatabase({ connect: () => pg.connection(), snapshot: openDatabaseBackup(await sink.get(newest), Buffer.from(KEYS.backup, 'hex')) });
  assert.ok(result.records > 5, `${result.records} rows restored`);
  made.env = stagingFiles({ dir: configDir, dataDir, port, bao, minio, pg, bootstrap: [{ email: 'admin@staff.synthetic.test' }] });
  const fifth = await launch(made.env);
  made.fifth = fifth;
  assert.match(fifth.output(), /Records: \d+ loaded from PostgreSQL/);
  assert.ok(!/await reauthorization/.test(fifth.output()), 'the surviving trail continued the store');
  const restored = await reads(people.owner);
  assert.deepEqual(restored.engagements, ['after the outage', 'during the outage', 'staging engagement', 'written just before the kill']);
  // The surviving data directory still holds the file, whose wrapped key opens under Transit: the record store was the only thing lost.
  const grant = await ok('POST', `${made.base}/grants`, people.owner.token, { evidence_id: made.evidence });
  const download = await fetch(`http://127.0.0.1:${port}${made.base}/downloads`, { method: 'POST',
    headers: { Authorization: `Bearer ${people.owner.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: grant.token }) });
  assert.equal(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex'), made.sha);
});

test('Keycloak: federated sign-in against a real realm through the running service, with linked accounts only', { skip: skip || (!KEYCLOAK && 'KEYCLOAK_URL is not set'), timeout: 300_000 }, async () => {
  realm = await startRealm(KEYCLOAK);
  after(() => realm.stop());
  await realm.user('owner');
  await realm.user('staff', { otpSecret: 'abcdefghij0123456789' });
  await realm.user('stranger');
  await made.fifth.stop('SIGTERM');
  const links = [{ issuer: realm.issuer, subject: realm.users.owner.id, organization_id: made.org, email: 'owner@staging.synthetic.test' },
    { issuer: realm.issuer, subject: realm.users.staff.id, organization_id: null, email: 'admin@staff.synthetic.test' }];
  const env = stagingFiles({ dir: configDir, dataDir, port, bao, minio, pg, keycloak: { issuer: realm.issuer, client: realm.client }, links });
  const sixth = await launch(env);
  assert.match(sixth.output(), /Identity links: 2 applied/);
  const federated = async (name, path, extra = {}, login = {}) => {
    const { nonce } = await ok('POST', '/v1/oidc/nonces');
    const got = await realm.login(name, { nonce, ...login });
    assert.ok(got.idToken, got.refused);
    return call('POST', path, undefined, { id_token: got.idToken, nonce, ...extra });
  };
  const [status, session] = await federated('owner', '/v1/sessions/oidc', { organization_id: made.org });
  assert.equal(status, 201);
  assert.equal((await ok('GET', `${made.base}/engagements`, session.token)).items.length, 2);
  assert.deepEqual(await call('GET', `${made.base}/export`, session.token), [403, { error: 'multi-factor assurance required' }], 'a password-only Keycloak login is single factor');
  assert.equal((await federated('stranger', '/v1/sessions/oidc', { organization_id: made.org }))[0], 401, 'a valid token for an unlinked person');
  assert.equal((await federated('staff', '/v1/staff/sessions/oidc'))[0], 401, 'staff with only a password is refused');
  const staff = await federated('staff', '/v1/staff/sessions/oidc', {}, { acr: '2', otpAt: Date.now() + 30_000 });
  assert.equal(staff[0], 201, 'staff with the OTP step-up is accepted');
  const operations = await call('GET', '/v1/operations', staff[1].token);
  assert.equal(operations[0], 200);
  assert.deepEqual(operations[1].audit_policy.tamper_evident, true);
  await sixth.stop('SIGTERM');
});
