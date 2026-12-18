// The commands that need the stack to be up: seed, link, check, and the fresh-host restore rehearsal.
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { apiClient, peopleFile, readBack, seedCustomer } from './api-client.mjs';
import { L, PORTS, REALM, apiLog, backupKeys, hex, initPostgres, kill9, readSecret, say, sleep, startApi, startPostgres, stopOne } from './stack.mjs';
import { openDatabaseBackup, restoreDatabase } from '../src/db-backup.mjs';
import { openBaoTransit } from '../src/key-service.mjs';
import { directorySink, recoverFromSink } from '../src/production.mjs';
import { connect } from '../src/postgres.mjs';
import { createService } from '../src/server.mjs';

const people = () => peopleFile(join(L.config, 'people.json'));
const client = () => apiClient({ port: PORTS.api, outbox: join(L.config, 'outbox.jsonl'), people: people() });
const issuer = `http://127.0.0.1:${PORTS.keycloak}/realms/${REALM}`;
const assertion = (ok, what) => { say(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) throw new Error(`check failed: ${what}`); };
const restartApi = async () => { await stopOne('api'); await startApi(); };

async function seed() {
  if (people().read().seed) return say('Already seeded.');
  const seeded = await seedCustomer({ client: client(), people: people(), hex });
  say(`Seeded: one organization with an owner and a writer, one engagement, one evidence file (${seeded.evidence_sha256.slice(0, 12)}…). Staff, owner and writer sign in with a password and a TOTP; the secrets are in config/people.json.`);
}

// Ties each Keycloak subject to an EXISTING account (matched by organization and e-mail), then restarts the API so the links apply.
async function link() {
  const all = people().read();
  if (!all.seed || !all.keycloak) throw new Error('run `up` and `seed` first');
  writeFileSync(join(L.config, 'links.json'), JSON.stringify({ links: [
    { issuer, subject: all.keycloak.owner.id, organization_id: all.seed.organization_id, email: all.owner.email },
    { issuer, subject: all.keycloak.staff.id, organization_id: null, email: all.admin.email }] }), { mode: 0o600 });
  await restartApi();
  assertion(/Identity links: 2 applied/.test(apiLog().slice(-2000)), 'the API applied 2 identity links');
}

async function check() {
  const all = people().read();
  const { startRealm } = await import('../tests/real/keycloak-harness.mjs');
  const realm = await startRealm({ url: `http://127.0.0.1:${PORTS.keycloak}`, envFile: join(L.config, 'keycloak.env'), name: REALM, existing: all.keycloak });
  const api = client();
  const base = `/v1/organizations/${all.seed.organization_id}`;
  const federated = async (name, path, extra = {}, login = {}) => {
    const { nonce } = await api.ok('POST', '/v1/oidc/nonces');
    const got = await realm.login(name, { nonce, ...login });
    if (!got.idToken) throw new Error(got.refused);
    return api.call('POST', path, undefined, { id_token: got.idToken, nonce, ...extra });
  };
  const [status, session] = await federated('owner', '/v1/sessions/oidc', { organization_id: all.seed.organization_id });
  assertion(status === 201, 'a linked customer signs in through Keycloak');
  assertion((await api.ok('GET', `${base}/engagements`, session.token)).items.length >= 1, 'the session reads that customer\'s own records');
  assertion((await api.call('GET', `${base}/export`, session.token))[0] === 403, 'a password-only Keycloak sign-in is single factor and is refused for export');
  assertion((await federated('stranger', '/v1/sessions/oidc', { organization_id: all.seed.organization_id }))[0] === 401, 'a valid Keycloak user with no link is refused');
  assertion((await federated('staff', '/v1/staff/sessions/oidc'))[0] === 401, 'staff with only a password is refused');
  const staff = await federated('staff', '/v1/staff/sessions/oidc', {}, { acr: '2', otpAt: Date.now() + 30_000 });
  assertion(staff[0] === 201, 'staff with the OTP step-up is accepted');
}

const newest = names => [...names].sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4))).at(-1);

// A host is lost: the database cluster and the API's data directory are deleted. OpenBao (the key service), Keycloak (identity) and
// the backup sink are separate and survive. A new cluster and a new data directory are made, the newest database backup is restored
// into the cluster, the newest service backup (audit trail, stored files) into the data directory, and the real API starts on both.
async function rehearse() {
  const all = people().read();
  if (!all.seed || !existsSync(join(L.config, 'links.json'))) throw new Error('run `up`, `seed` and `link` first');
  const report = { when: new Date().toISOString(), steps: {}, notes: [] };
  const api = client();
  const step = async (name, fn) => { const t = performance.now(); say(`${name}`); const r = await fn(); report.steps[name] = { ms: Math.round(performance.now() - t), ...(r && { result: r }) }; return r; };

  await step('1. take both backups (a restart; the service takes them at start, with nothing writing between)', async () => {
    await restartApi();
    const service = directorySink(L.backups);
    const database = directorySink(join(L.backups, 'database'));
    return { service_backups: service.list().length, database_backups: database.list().length };
  });
  const before = await readBack({ client: api, people: people() });
  const sealed = { service: newest(directorySink(L.backups).list()), database: newest(directorySink(join(L.backups, 'database')).list()) };

  await step('2. one more write, after the last backup (it is expected to be lost)', async () => {
    const token = await api.signIn('owner');
    const now = Date.now();
    await api.ok('POST', `/v1/organizations/${all.seed.organization_id}/engagements`, token, { title: 'written after the last backup', authorization_reference: 'synthetic-auth-9',
      target_program_id: '99999999999999999999999999999999', not_before: now - 1000, not_after: now + 86_400_000 });
  });

  await step('3. the host is lost: API killed, database stopped, cluster and API data directory deleted', async () => {
    await kill9('api');
    await stopOne('postgres');
    rmSync(L.data.pg, { recursive: true, force: true });
    rmSync(L.data.api, { recursive: true, force: true });
    for (const f of ['pg-admin.password', 'pg-api.password', 'pg-ca.pem', 'pg-server.key']) rmSync(join(L.config, f), { force: true });
    return { cluster_exists: existsSync(L.data.pg), data_dir_exists: existsSync(L.data.api) };
  });

  const keys = await backupKeys();
  await step('4. a new database cluster: new passwords, new throwaway certificate, empty database', async () => { await initPostgres(); });

  await step('5. restore the database backup from the sink (opened with the backup key from OpenBao)', async () => {
    const sink = directorySink(join(L.backups, 'database'));
    const snapshot = openDatabaseBackup(sink.get(sealed.database), keys.backup);
    const result = await restoreDatabase({ snapshot, connect: () => connect({ host: '127.0.0.1', port: PORTS.postgres, user: 'tokenscope', password: readSecret('pg-api.password'),
      database: 'tokenscope', tls: { ca: readFileSync(join(L.config, 'pg-ca.pem')), servername: 'localhost' } }) });
    return { backup: sealed.database, rows: result.records };
  });

  await step('6. restore the service backup (audit trail, stored files) into a new, empty data directory', async () => {
    const keyService = openBaoTransit({ address: `http://127.0.0.1:${PORTS.openbao}`, token: readSecret('bao.token'), development: true, keyName: 'artifacts' });
    const { service, report: r } = await recoverFromSink({ sink: directorySink(L.backups), key: keys.backup, createService,
      options: { dataDir: L.data.api, audit: keys.audit, keyService }, acceptWithoutLedger: true });
    service.close();
    return { backup: sealed.service, organizations: r.organizations, files: r.files, accounts_awaiting_in_the_throwaway_restore: r.accounts_awaiting };
  });

  await step('7. start the real API on the restored database and data directory', async () => { await startApi(); });
  const log = apiLog();
  const started = log.slice(log.lastIndexOf('Records:') - 10);
  report.api_log = started.split('\n').filter(l => /Records:|Identity links|quarantin|reauthoriz|Not started/.test(l));

  const after = await step('8. read it back as the owner (password + TOTP) and compare with before', async () => readBack({ client: api, people: people() }));
  const survived = after.engagements.includes('written after the last backup');
  await step('8b. a write after the restore is accepted and read back (the restored store and trail continue)', async () => {
    const token = await api.signIn('owner');
    const now = Date.now();
    await api.ok('POST', `/v1/organizations/${all.seed.organization_id}/engagements`, token, { title: 'written after the restore', authorization_reference: 'synthetic-auth-10',
      target_program_id: '10101010101010101010101010101010', not_before: now - 1000, not_after: now + 86_400_000 });
    const titles = (await api.ok('GET', `/v1/organizations/${all.seed.organization_id}/engagements`, token)).items.map(e => e.title);
    if (!titles.includes('written after the restore')) throw new Error('the write after the restore was not read back');
  });
  report.compare = { before, after, after_backup_write_survived: survived, lost_titles: before.engagements.filter(t => !after.engagements.includes(t)), extra_titles: after.engagements.filter(t => !before.engagements.includes(t)),
    same_file: before.file_sha256 === after.file_sha256, quarantined: /reauthoriz/.test(started) };
  const missing = report.compare.lost_titles;
  if (survived) throw new Error('the write made after the last backup survived, which a restore from that backup cannot explain');
  if (missing.length) throw new Error(`records from the backup are missing: ${missing.join(', ')}`);

  await step('9. Keycloak sign-in against the restored records', check);
  writeFileSync(L.report, JSON.stringify(report, null, 1), { mode: 0o600 });
  say(`\nReport (no secrets): ${L.report}`);
  say(JSON.stringify({ steps: Object.fromEntries(Object.entries(report.steps).map(([k, v]) => [k, v.ms])), compare: { same_file: report.compare.same_file, quarantined: report.compare.quarantined,
    before: before.engagements, after: after.engagements }, api_log: report.api_log }, null, 1));
}

export const commands = { seed, link, check, rehearse };
