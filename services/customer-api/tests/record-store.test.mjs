// The record store seam, against the in-memory reference store (no database needed): records written through
// during a request, read back at start, the withdrawal ledger applied again where the store is behind it, and the
// default (no store) left as it was. The PostgreSQL store is held to the same behavior by tests/real/postgres.real.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scram } from '../src/postgres.mjs';
import { memoryRecordStore } from '../src/record-store.mjs';
import { openBackup, RecoveryError } from '../src/recovery.mjs';
import { world } from './helpers.mjs';

const roots = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'records-')); roots.push(d); return d; };
after(() => roots.forEach(d => rmSync(d, { recursive: true, force: true })));
const KEY = Buffer.alloc(32, 7);
const AUDIT = { key: Buffer.alloc(32, 1) };
const stateOf = service => { const { organizations, accounts, deletions } = openBackup(service.backup(KEY), KEY); return { organizations, accounts, deletions }; };

async function started({ store, dataDir, startAt } = {}) {
  const w = world({ dataDir, audit: AUDIT, recordStore: store, startAt });
  return { w, report: await w.service.loadRecords() };
}

test('without a store nothing changes: loading is a no-op and the service is as it was', async () => {
  const w = world({ audit: AUDIT });
  assert.deepEqual(await w.service.loadRecords(), { rows: 0 });
  await w.service.settle();
  const [status] = await w.call('POST', '/v1/organizations', undefined, { name: 'x' });
  assert.equal(status, 401);
});

test('records are written through before the answer, and a restart reads them back identically', async () => {
  const store = memoryRecordStore();
  const dataDir = dir();
  const first = await started({ store, dataDir });
  assert.equal(first.report.rows, 0);
  const all = await first.w.twoTenants();
  const before = stateOf(first.w.service);
  assert.equal(before.organizations.length, 2);

  const second = await started({ store, dataDir, startAt: first.w.now() + 1000 });
  assert.equal(second.report.quarantined, false);
  assert.equal(second.report.replayed, 0);
  assert.deepEqual(stateOf(second.w.service), before);
  await second.w.signIn(all.a.owner);
  assert.equal((await second.w.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items.length, 1);
  // Deleting is written through too: nothing deleted comes back.
  await second.w.ok('PATCH', `${all.a.base}/engagements/${all.a.records.engagements.id}`, all.a.owner.token, { status: 'closed' });
  await second.w.ok('DELETE', `${all.a.base}/engagements/${all.a.records.engagements.id}`, all.a.owner.token);
  const third = await started({ store, dataDir, startAt: second.w.now() + 1000 });
  const alpha = stateOf(third.w.service).organizations.find(o => o.organization.id === all.a.id);
  assert.deepEqual([alpha.records.engagement, alpha.records.evidence, alpha.records.review], [[], [], []]);
  assert.equal(stateOf(third.w.service).deletions.length, 1);
});

test('a store that cannot be written answers 503, reads still work, and the next save sends what was missed', async () => {
  const inner = memoryRecordStore();
  let down = false;
  const store = { ...inner, save: input => { if (down) throw new Error('database down'); return inner.save(input); } };
  const dataDir = dir();
  const first = await started({ store, dataDir });
  const all = await first.w.twoTenants();
  down = true;
  const [status, body] = await first.w.call('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'while down', authorization_reference: 'synthetic-auth-9',
    target_program_id: '33333333333333333333333333333333', not_before: first.w.now() - 1000, not_after: first.w.now() + 86_400_000 });
  assert.deepEqual([status, body.error], [503, 'the record store could not be written']);
  assert.equal((await first.w.call('GET', `${all.a.base}/engagements`, all.a.owner.token))[0], 200, 'reading does not need the store');
  down = false;
  assert.equal((await first.w.call('GET', `${all.a.base}/memberships`, all.a.owner.token))[0], 200);
  await first.w.ok('PATCH', `${all.a.base}/engagements/${all.a.records.engagements.id}`, all.a.owner.token, { status: 'active' });
  const second = await started({ store, dataDir, startAt: first.w.now() + 1000 });
  const titles = stateOf(second.w.service).organizations.find(o => o.organization.id === all.a.id).records.engagement.map(e => e.title);
  assert.ok(titles.includes('while down'), 'the change that was refused with 503 was saved by the next write');
});

test('a withdrawal the store missed is applied again from the ledger; without the ledger access is closed instead', async () => {
  const inner = memoryRecordStore();
  let down = false;
  const store = { ...inner, save: input => { if (down) throw new Error('database down'); return inner.save(input); } };
  const dataDir = dir();
  const first = await started({ store, dataDir });
  const all = await first.w.twoTenants();
  down = true;
  const [status] = await first.w.call('PATCH', `${all.a.base}/consents/${all.a.records.consents.id}`, all.a.owner.token, { status: 'revoked' });
  assert.equal(status, 503);
  down = false; // the database is back when the new process starts
  const second = await started({ store, dataDir, startAt: first.w.now() + 1000 });
  assert.equal(second.report.replayed, 1);
  const consent = id => stateOf(second.w.service).organizations.find(o => o.organization.id === all.a.id).records.consent.find(c => c.id === id);
  assert.equal(consent(all.a.records.consents.id).status, 'revoked');
  assert.equal(consent(all.a.reviewConsent.id).status, 'active', 'only what was withdrawn');

  const lost = await started({ store, dataDir: dir(), startAt: first.w.now() + 2000 });
  assert.equal(lost.report.quarantined, true);
  assert.ok(stateOf(lost.w.service).organizations.every(o => o.records.consent.every(c => c.status === 'revoked')));
  // Nobody signs in until an operator reauthorizes the accounts.
  const [refused] = await lost.w.call('POST', '/v1/sessions', undefined, { email: all.a.owner.email, organization_id: all.a.id, password: 'synthetic-password-only', totp: '000000' });
  assert.equal(refused, 401);
});

test('requests wait for the store to be loaded, and a store and a backup restore are not mixed', async () => {
  const w = world({ audit: AUDIT, recordStore: memoryRecordStore() });
  const [status, body] = await w.call('POST', '/v1/organizations', undefined, {});
  assert.deepEqual([status, body.error], [503, 'the record store has not been loaded']);
  const backup = world({ audit: AUDIT }).service.backup(KEY);
  const mixed = world({ audit: AUDIT, dataDir: dir(), recordStore: memoryRecordStore(), restore: { backup, key: KEY, acceptWithoutLedger: true } }).service;
  await assert.rejects(mixed.loadRecords(), RecoveryError);
});

test('SCRAM-SHA-256 matches the RFC 7677 example exchange', () => {
  const nonce = 'rOprNGfwEbeRWgbNEkqO';
  const exchange = scram('pencil', nonce, 'user');
  assert.equal(exchange.first, `n,,n=user,r=${nonce}`);
  const serverFirst = 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096';
  assert.equal(exchange.answer(serverFirst), 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=');
  exchange.verify('v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  assert.throws(() => exchange.verify('v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), /did not prove/);
  assert.throws(() => scram('pencil', nonce).answer('r=somebodyelse,s=AA==,i=4096'), /nonce/);
});

test('the PostgreSQL settings are checked as a whole before the service starts', async () => {
  const { validateConfiguration } = await import('../src/production.mjs');
  const baseline = { CUSTOMER_API_OPENBAO_ADDR: 'https://bao.example:8200', CUSTOMER_API_OPENBAO_TOKEN_FILE: '/run/secrets/bao', CUSTOMER_API_OPENBAO_KV_PATH: 'tokenscope/keys',
    CUSTOMER_API_OPENBAO_TRANSIT_KEY: 'artifacts' };
  const pg = { CUSTOMER_API_POSTGRES_HOST: 'db.example', CUSTOMER_API_POSTGRES_DATABASE: 'tokenscope', CUSTOMER_API_POSTGRES_USER: 'tokenscope',
    CUSTOMER_API_POSTGRES_PASSWORD_FILE: '/run/secrets/pg', CUSTOMER_API_POSTGRES_CA_FILE: '/etc/ssl/pg-ca.pem' };
  assert.deepEqual(validateConfiguration({ ...baseline, ...pg }), []);
  assert.deepEqual(validateConfiguration(baseline), [], 'off by default');
  const bad = (env, pattern) => assert.ok(validateConfiguration(env).some(p => pattern.test(p)), JSON.stringify(validateConfiguration(env)));
  bad({ CUSTOMER_API_POSTGRES_DATABASE: 'x' }, /CUSTOMER_API_POSTGRES_HOST is needed/);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_USER: '' }, /POSTGRES_USER is needed/);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_PASSWORD_FILE: 'pg' }, /absolute path/);
  bad({ ...pg }, /needs the key service/);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_CA_FILE: undefined }, /TLS/);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_HOST: 'db.example', CUSTOMER_API_POSTGRES_CA_FILE: undefined, CUSTOMER_API_POSTGRES_DEV: '1' }, /TLS/);
  assert.deepEqual(validateConfiguration({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_HOST: '127.0.0.1', CUSTOMER_API_POSTGRES_CA_FILE: undefined, CUSTOMER_API_POSTGRES_DEV: '1' }), []);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_DEV: '1', CUSTOMER_API_PROFILE: 'production' }, /production does not take CUSTOMER_API_POSTGRES_DEV/);
  bad({ ...baseline, ...pg, CUSTOMER_API_POSTGRES_PORT: '99999' }, /port number/);
  bad({ ...baseline, ...pg, CUSTOMER_API_RECOVER: 'latest' }, /two ways to start/);
});
