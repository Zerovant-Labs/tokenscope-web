// On-demand checks of the PostgreSQL record store against a REAL PostgreSQL, started here on loopback with a
// throwaway cluster and password and stopped and deleted afterwards. Run with `npm run test:real`; skipped when
// PostgreSQL is not installed; not part of `node --test`. Synthetic data only. The key service in these tests is a
// local stand-in unless a test says it is the real OpenBao Transit.
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openBaoTransit } from '../../src/key-service.mjs';
import { migrate, MIGRATIONS, MigrationError } from '../../src/migrate.mjs';
import { connect, PostgresError } from '../../src/postgres.mjs';
import { postgresRecordStore, RecordStoreError } from '../../src/record-store.mjs';
import { openBackup } from '../../src/recovery.mjs';
import { world } from '../helpers.mjs';
import { consistent } from './consistency.mjs';
import { createHarness, find, standInKeyService } from './services-harness.mjs';

const POSTGRES = find('postgres') && find('initdb');
const skip = !POSTGRES && 'PostgreSQL is not installed';
const harness = createHarness();
after(() => harness.stopAll());
const KEY = Buffer.alloc(32, 7);
const AUDIT = { key: Buffer.alloc(32, 1) };

let pg;
before(async () => { if (POSTGRES) pg = await harness.startPostgres(); });

// A fresh database in the shared cluster for each test, so tests do not see each other's rows.
let counter = 0;
async function database() {
  const name = `t${(counter += 1)}_${harness.hex(3)}`;
  const admin = await connect({ ...pg.options, database: 'postgres' });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const options = { ...pg.options, database: name };
  return { name, options, connect: () => connect(options), raw: () => connect(options) };
}
const storeOn = (db, keyService = standInKeyService()) => postgresRecordStore({ connect: db.connect, keyService });

const row = (kind, id, value, organization_id = 'org_0000000000000001') => ({ organization_id, kind, id, value });

test('the client authenticates with SCRAM-SHA-256, refuses a wrong password and refuses plain TCP off loopback', { skip }, async () => {
  const c = await connect(pg.options);
  assert.match((await c.query('SELECT version() AS v')).rows[0].v, /^PostgreSQL 1\d/);
  const typed = (await c.query('SELECT $1::bytea AS b, $2::bigint AS n, $3::text AS t, $4::boolean AS f', [Buffer.from([0, 255, 1]), 42, null, true])).rows[0];
  assert.deepEqual([typed.b, typed.n, typed.t, typed.f], [Buffer.from([0, 255, 1]), 42, null, true]);
  await assert.rejects(c.query('SELECT * FROM absent_table'), error => error instanceof PostgresError && error.code === '42P01');
  assert.equal((await c.query('SELECT 1 AS one')).rows[0].one, 1, 'the connection is usable after an error');
  await c.close();
  await assert.rejects(connect({ ...pg.options, password: 'wrong' }), error => error.code === '28P01');
  await assert.rejects(connect({ ...pg.options, host: '10.0.0.1', development: true }), /needs TLS/);
  await assert.rejects(connect({ ...pg.options, development: false }), /needs TLS/);
});

test('with TLS the client verifies the server certificate and negotiates TLS 1.2 or later', { skip }, async () => {
  const secure = await harness.startPostgres({ tls: true });
  const c = await secure.connection();
  const { rows: [session] } = await c.query('SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
  assert.equal(session.ssl, true);
  assert.match(session.version, /^TLSv1\.[23]$/);
  await c.close();
  // Without the certificate in its trust list the client refuses the server; nothing is sent.
  await assert.rejects(connect({ ...secure.options, database: secure.database, tls: { servername: 'localhost' } }), /self[- ]signed|certificate/i);
  await assert.rejects(connect({ ...secure.options, database: secure.database, tls: { ca: secure.options.tls.ca, servername: 'other.example' } }), /altnames|hostname|certificate/i);
  // A server that does not offer TLS is not talked to in the clear.
  await assert.rejects(connect({ ...pg.options, tls: { ca: secure.options.tls.ca, servername: 'localhost' } }), /does not offer TLS/);
  await secure.stop();
});

test('migrations apply once, in order, under a lock; a changed or unknown migration is refused', { skip }, async () => {
  const db = await database();
  const c = await db.raw();
  assert.deepEqual(await migrate(c), [1]);
  assert.deepEqual(await migrate(c), [], 'a second run applies nothing');
  const tables = (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1")).rows.map(r => r.table_name);
  assert.deepEqual(tables, ['data_keys', 'records', 'schema_migrations', 'store_state']);
  const edited = harness.tmp('migrations-');
  cpSync(MIGRATIONS, edited, { recursive: true });
  writeFileSync(join(edited, '001_records.sql'), `${readFileSync(join(edited, '001_records.sql'), 'utf8')}\n-- edited later\n`);
  await assert.rejects(migrate(c, edited), error => error instanceof MigrationError && /changed after it was applied/.test(error.message));
  const empty = harness.tmp('migrations-');
  await assert.rejects(migrate(c, empty), /which this build does not know/);
  // Two starters at once: one applies, the other waits for the lock and finds nothing to do.
  const other = await database();
  const [x, y] = [await other.raw(), await other.raw()];
  const applied = await Promise.all([migrate(x), migrate(y)]);
  assert.deepEqual(applied.map(a => a.length).sort(), [0, 1]);
  await Promise.all([c.close(), x.close(), y.close()]);
});

test('rows are sealed: no customer content in the database, and a moved, edited or foreign row is refused', { skip }, async () => {
  const db = await database();
  const keyService = standInKeyService();
  const store = storeOn(db, keyService);
  await store.open();
  assert.equal(await store.load(), null, 'a new database holds nothing');
  await store.save({ upserts: [row('organization', 'org_0000000000000001', { id: 'org_0000000000000001', name: 'Synthetic Alpha Org' }),
    row('engagement', 'eng_0000000000000001', { id: 'eng_0000000000000001', title: 'secret engagement title' }),
    row('engagement', 'eng_0000000000000002', { id: 'eng_0000000000000002', title: 'second engagement' }),
    row('accounts', 'all', [{ id: 'acc_1', email: 'someone@synthetic.test' }], '')], ledger_position: 3, saved_at: 99 });
  const raw = await db.raw();
  const dump = (await raw.query('SELECT sealed FROM records')).rows.map(r => r.sealed.toString('latin1')).join('');
  for (const secret of ['Synthetic Alpha', 'secret engagement', 'someone@synthetic']) assert.ok(!dump.includes(secret), `${secret} is not stored in the clear`);
  const wrapped = (await raw.query('SELECT wrapped FROM data_keys')).rows;
  assert.equal(wrapped.length, 1);
  assert.match(wrapped[0].wrapped, /^standin:/, 'the data key is stored only wrapped');
  const reader = storeOn(db, keyService);
  await reader.open();
  const loaded = await reader.load();
  assert.deepEqual(loaded.rows.map(r => `${r.kind}:${r.id}`), ['organization:org_0000000000000001', 'engagement:eng_0000000000000001', 'engagement:eng_0000000000000002', 'accounts:all'],
    'rows come back in the order they were first written');
  assert.deepEqual([loaded.ledger_position, loaded.saved_at], [3, 99]);

  // Swapping two rows' sealed bytes: each is bound to its own coordinates, so both are refused.
  const [a, b] = (await raw.query("SELECT id, sealed FROM records WHERE kind = 'engagement' ORDER BY id")).rows;
  await raw.query("UPDATE records SET sealed = $2 WHERE id = $1 AND kind = 'engagement'", [a.id, b.sealed]);
  const reload = async (service = keyService) => { const s = storeOn(db, service); await s.open(); return s.load(); };
  await assert.rejects(reload(), /damaged, moved or sealed under another key/);
  await raw.query("UPDATE records SET sealed = $2 WHERE id = $1 AND kind = 'engagement'", [a.id, a.sealed]);
  // An older revision number is refused too (the revision is bound into the seal).
  await raw.query("UPDATE records SET revision = revision + 1 WHERE kind = 'accounts'");
  await assert.rejects(reload(), RecordStoreError);
  await raw.query("UPDATE records SET revision = revision - 1 WHERE kind = 'accounts'");
  // Another key service cannot open the data key.
  await assert.rejects(reload(standInKeyService()), /./);
  await raw.close();
});

test('one save is all or nothing, and a second writer is refused', { skip }, async () => {
  const db = await database();
  const keyService = standInKeyService();
  const first = storeOn(db, keyService);
  await first.open();
  await first.load();
  await first.save({ upserts: [row('organization', 'org_0000000000000001', { id: 'org_0000000000000001' })], ledger_position: 1, saved_at: 1 });
  // A save in which one row cannot be written (no organization) leaves the database exactly as it was.
  await assert.rejects(first.save({ upserts: [row('engagement', 'eng_0000000000000009', { a: 1 }), { organization_id: null, kind: 'x', id: 'y', value: {} }], ledger_position: 2, saved_at: 2 }), /null value/);
  const raw = await db.raw();
  assert.equal((await raw.query('SELECT count(*)::int AS n FROM records')).rows[0].n, 1, 'the first row of the failed save was rolled back');
  assert.deepEqual((await raw.query('SELECT generation, ledger_position FROM store_state')).rows[0], { generation: 1, ledger_position: 1 });
  await first.save({ upserts: [row('engagement', 'eng_0000000000000009', { a: 1 })], ledger_position: 2, saved_at: 2 });

  // A second service on the same database: its first save would overwrite, so it is refused.
  const second = storeOn(db, keyService);
  await second.open();
  await second.load();
  await first.save({ upserts: [row('engagement', 'eng_0000000000000009', { a: 2 })], ledger_position: 3, saved_at: 3 });
  await assert.rejects(second.save({ upserts: [row('engagement', 'eng_0000000000000009', { a: 3 })], ledger_position: 3, saved_at: 4 }), /another writer/);
  // And the first one's later saves still work: the refusal changed nothing.
  await first.save({ upserts: [row('engagement', 'eng_0000000000000009', { a: 4 })], ledger_position: 4, saved_at: 5 });
  const check = storeOn(db, keyService);
  await check.open();
  assert.deepEqual((await check.load()).rows.find(r => r.id === 'eng_0000000000000009').value, { a: 4 });
  await raw.close();
});

test('rotating the data key seals every row again, and the old key is not needed afterwards', { skip }, async () => {
  const db = await database();
  const keyService = standInKeyService();
  const store = storeOn(db, keyService);
  await store.open();
  await store.load();
  await store.save({ upserts: [row('organization', 'org_0000000000000001', { id: 'org_0000000000000001', note: 'before' })], ledger_position: 1, saved_at: 1 });
  assert.deepEqual(await store.rotateKey(), { version: 2 });
  await store.save({ upserts: [row('engagement', 'eng_0000000000000001', { after: true })], ledger_position: 2, saved_at: 2 });
  const raw = await db.raw();
  assert.deepEqual((await raw.query('SELECT kind, key_version FROM records ORDER BY position')).rows.map(r => r.key_version), [2, 2]);
  const fresh = storeOn(db, keyService);
  await fresh.open();
  assert.equal((await fresh.load()).rows.length, 2);
  await raw.close();
});

test('a staff administrator rotates the data key of a running service: rows are sealed again, the service keeps writing, and a restart reads them', { skip }, async () => {
  const db = await database();
  const dataDir = harness.tmp('data-');
  const keyService = standInKeyService();
  const first = await started(db, { dataDir, keyService });
  const all = await first.w.twoTenants();
  const raw = await db.raw();
  const before = (await raw.query('SELECT DISTINCT key_version FROM records')).rows.map(r => r.key_version);
  assert.deepEqual(before, [1]);
  const rotated = await first.w.ok('POST', '/v1/operations/data-key', all.admin.token);
  assert.equal(rotated.version, 2);
  assert.deepEqual((await raw.query('SELECT DISTINCT key_version FROM records')).rows.map(r => r.key_version), [2]);
  // The same running service writes on, under the new key, with no refused save.
  const added = await first.w.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'after rotation', authorization_reference: 'synthetic-auth-9',
    target_program_id: '44444444444444444444444444444444', not_before: first.w.now() - 1000, not_after: first.w.now() + 86_400_000 });
  await first.w.ok('PATCH', all.a.base, all.a.owner.token, { name: 'Renamed after rotation' });
  assert.deepEqual((await raw.query('SELECT DISTINCT key_version FROM records')).rows.map(r => r.key_version), [2]);
  // A restart from the database sees both the write and the rename, and the key is on the record, not in it.
  const second = await started(db, { dataDir, keyService, startAt: first.w.now() + 1000 });
  await second.w.signIn(all.a.owner);
  assert.ok((await second.w.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items.some(e => e.id === added.id));
  assert.equal((await second.w.ok('GET', all.a.base, all.a.owner.token)).name, 'Renamed after rotation');
  const events = (await second.w.ok('GET', '/v1/audit', (await second.w.signIn(all.admin)).token)).items.filter(e => e.resource_type === 'datakey');
  assert.deepEqual(events.map(e => [e.action, e.outcome]), [['update', 'allowed']]);
  await raw.close();
});

// What must hold in any state the store returns: every record's references resolve inside its own organization.
const stateOf = (service, key = KEY) => {
  const { organizations, accounts, deletions } = openBackup(service.backup(key), key);
  return { organizations, accounts, deletions };
};

// A service on the real database, started the way main does: store first, then the service loads from it.
async function started(db, { dataDir, keyService, startAt, user } = {}) {
  const store = storeOn(db, keyService);
  const w = world({ dataDir, audit: AUDIT, recordStore: store, startAt });
  const report = await w.service.loadRecords();
  return { w, store, report };
}

test('restore consistency: after a restart and after the database itself is crashed, every acknowledged record is back and consistent', { skip }, async () => {
  const db = await database();
  const dataDir = harness.tmp('data-');
  const keyService = standInKeyService();
  const first = await started(db, { dataDir, keyService });
  assert.equal(first.report.rows, 0);
  const all = await first.w.twoTenants();
  const before = stateOf(first.w.service);
  assert.deepEqual(consistent(before), []);
  assert.equal(before.organizations.length, 2);

  // The process is lost; a new one starts from the database and the surviving directory.
  const second = await started(db, { dataDir, keyService, startAt: first.w.now() + 1000 });
  assert.equal(second.report.quarantined, false);
  assert.equal(second.report.replayed, 0, 'nothing was withdrawn since the last save');
  assert.deepEqual(stateOf(second.w.service), before, 'every organization, account and deletion record is identical');
  // And it works: a customer signs in with the stored credentials and reads their own records.
  await second.w.signIn(all.a.owner);
  const engagements = await second.w.ok('GET', `${all.a.base}/engagements`, all.a.owner.token);
  assert.equal(engagements.items.length, 1);

  // A write made now, then the database is killed without a clean shutdown and brought back from its log.
  const added = await second.w.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'after the restart', authorization_reference: 'synthetic-auth-2',
    target_program_id: '22222222222222222222222222222222', not_before: second.w.now() - 1000, not_after: second.w.now() + 86_400_000 });
  await pg.crash();
  const third = await started(db, { dataDir, keyService, startAt: second.w.now() + 1000 });
  await third.w.signIn(all.a.owner);
  const after = (await third.w.ok('GET', `${all.a.base}/engagements`, all.a.owner.token)).items;
  assert.ok(after.some(e => e.id === added.id && e.title === 'after the restart'), 'a write that was acknowledged survived the crash');
  assert.deepEqual(consistent(stateOf(third.w.service)), []);
});

test('a revoked membership stays revoked across a data key rotation and a restart from the database', { skip }, async () => {
  const db = await database();
  const dataDir = harness.tmp('data-');
  const keyService = standInKeyService();
  const first = await started(db, { dataDir, keyService });
  const all = await first.w.twoTenants();
  const members = (await first.w.ok('GET', `${all.a.base}/memberships`, all.a.owner.token)).items;
  const viewer = members.find(m => m.email === 'viewer@tenant.test');
  await first.w.ok('PATCH', `${all.a.base}/memberships/${viewer.id}`, all.a.owner.token, { status: 'revoked' });
  const [before] = await first.w.call('GET', `${all.a.base}/engagements`, all.a.viewer.token);
  assert.equal(before, 401, 'the revoked member is cut off at once');

  // The data key rotates: every row is sealed again under the new key and the revision of each row moves on.
  assert.deepEqual(await first.store.rotateKey(), { version: 2 });
  // The process is lost; a new one starts from the rotated rows and the surviving directory.
  const second = await started(db, { dataDir, keyService, startAt: first.w.now() + 1000 });
  assert.equal(second.report.quarantined, false);
  const stored = stateOf(second.w.service).organizations.find(o => o.organization.id === all.a.id).records.membership.find(m => m.id === viewer.id);
  assert.equal(stored.status, 'revoked', 'the revocation is in the rotated rows');
  const [after] = await second.w.call('POST', '/v1/sessions', undefined, { organization_id: all.a.id, email: 'viewer@tenant.test', password: 'synthetic-password-only', totp: '000000' });
  assert.notEqual(after, 201, 'the revoked member cannot sign in again');
  await second.w.signIn(all.a.owner);
  assert.equal((await second.w.ok('GET', `${all.a.base}/memberships`, all.a.owner.token)).items.find(m => m.id === viewer.id).status, 'revoked');
  assert.deepEqual(consistent(stateOf(second.w.service)), []);

  // Even a later write under the new key and another restart keep it so.
  await second.w.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'after the rotation', authorization_reference: 'synthetic-auth-3',
    target_program_id: '33333333333333333333333333333333', not_before: second.w.now() - 1000, not_after: second.w.now() + 86_400_000 });
  const third = await started(db, { dataDir, keyService, startAt: second.w.now() + 1000 });
  assert.equal(stateOf(third.w.service).organizations.find(o => o.organization.id === all.a.id).records.membership.find(m => m.id === viewer.id).status, 'revoked');
});

test('a withdrawal made while the database was down is applied again when records are loaded', { skip }, async () => {
  const db = await database();
  const dataDir = harness.tmp('data-');
  const keyService = standInKeyService();
  const first = await started(db, { dataDir, keyService });
  const all = await first.w.twoTenants();
  const consent = all.a.records.consents;
  // Revoke a consent while the database cannot be reached. The caller is told it was not saved.
  await pg.stop();
  const [status, payload] = await first.w.call('PATCH', `${all.a.base}/consents/${consent.id}`, all.a.owner.token, { status: 'revoked' });
  assert.deepEqual([status, payload.error], [503, 'the record store could not be written']);
  // The process is lost before the database comes back. The database still shows the consent active; the ledger knows better.
  await pg.restart();
  const second = await started(db, { dataDir, keyService, startAt: first.w.now() + 1000 });
  assert.ok(second.report.replayed >= 1, 'the ledger entry written after the last save is replayed');
  const stored = stateOf(second.w.service).organizations.find(o => o.organization.id === all.a.id).records.consent.find(c => c.id === consent.id);
  assert.equal(stored.status, 'revoked');
  // Without the surviving trail nothing is known about later withdrawals, so access is closed instead.
  const lost = await started(db, { dataDir: harness.tmp('empty-'), keyService, startAt: first.w.now() + 2000 });
  assert.equal(lost.report.quarantined, true);
  assert.ok(stateOf(lost.w.service).organizations.every(o => o.records.consent.every(c => c.status === 'revoked')));
});

test('the data key is wrapped by the real OpenBao Transit key, and the database alone opens nothing', { skip: skip || (!find('bao') && 'bao is not installed') }, async () => {
  const bao = await harness.startBao();
  const transit = () => openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: bao.transitKey });
  const db = await database();
  const store = storeOn(db, transit());
  await store.open();
  await store.load();
  await store.save({ upserts: [row('organization', 'org_0000000000000001', { id: 'org_0000000000000001', name: 'Synthetic Alpha Org' })], ledger_position: 0, saved_at: 1 });
  const raw = await db.raw();
  const { wrapped } = (await raw.query('SELECT wrapped FROM data_keys')).rows[0];
  assert.match(wrapped, /^vault:v1:/);
  const again = storeOn(db, transit());
  await again.open();
  assert.equal((await again.load()).rows[0].value.name, 'Synthetic Alpha Org');
  // A different Transit key (or a revoked token) cannot unwrap it, so the rows stay closed.
  await assert.rejects((async () => { const s = storeOn(db, openBaoTransit({ address: bao.address, token: harness.hex(16), development: true, keyName: bao.transitKey })); await s.open(); })(), /status 403|refused/);
  await raw.close();
});
