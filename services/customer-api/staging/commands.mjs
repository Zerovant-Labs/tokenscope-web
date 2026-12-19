// The commands that need the stack to be up: seed, link, check, and the fresh-host restore rehearsal.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { apiClient, peopleFile, readBack, seedCustomer } from './api-client.mjs';
import { L, PORTS, REALM, apiLog, backupKeys, hex, initPostgres, kill9, readSecret, say, sleep, startApi, startPostgres, stopOne } from './stack.mjs';
import { openDatabaseBackup, restoreDatabase } from '../src/db-backup.mjs';
import { openBaoTransit } from '../src/key-service.mjs';
import { directorySink, recoverFromSink } from '../src/production.mjs';
import { connect } from '../src/postgres.mjs';
import { createService } from '../src/server.mjs';
import { pilotFlow } from '../pilot/flow.mjs';
import { signedPair } from '../pilot/signing.mjs';
import { contentSha256, deliveryId, secretFrom, signBody } from '../src/monitor-receiver.mjs';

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
    { issuer, subject: all.keycloak.staff.id, organization_id: null, email: all.admin.email },
    ...(all.reviewer && all.keycloak.reviewer ? [{ issuer, subject: all.keycloak.reviewer.id, organization_id: null, email: all.reviewer.email }] : [])] }), { mode: 0o600 });
  await restartApi();
  const expected = all.reviewer && all.keycloak.reviewer ? 3 : 2;
  assertion(new RegExp(`Identity links: ${expected} applied`).test(apiLog().slice(-2000)), `the API applied ${expected} identity links`);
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


const REVIEWER_EMAIL = 'reviewer@staff.synthetic.test';
const option = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const fixtureFile = name => fileURLToPath(new URL(`../pilot/fixtures/${name}`, import.meta.url));

// A staff reviewer through the authorization model: the staff administrator invites (POST /v1/staff/accounts), the reviewer enrolls with
// a password and a TOTP, and a Keycloak user is linked to that account. Run again, it finds all of it in place.
async function ensureReviewer(api) {
  if (!people().read().reviewer) {
    const admin = await api.signIn('admin');
    const [status, made] = await api.call('POST', '/v1/staff/accounts', admin, { email: REVIEWER_EMAIL, role: 'staff_reviewer' });
    if (status !== 201) throw new Error(`the staff administrator could not invite the reviewer (${status} ${made?.error})`);
    await api.enroll('reviewer', REVIEWER_EMAIL, hex(12));
    const token = await api.signIn('reviewer');
    const me = await api.ok('GET', '/v1/session', token);
    const all = people().read();
    all.reviewer.id = me.account_id;
    people().write(all);
    say('  staff reviewer: invited by the staff administrator, enrolled with a password and a TOTP');
  }
  const { startRealm } = await import('../tests/real/keycloak-harness.mjs');
  const open = existing => startRealm({ url: `http://127.0.0.1:${PORTS.keycloak}`, envFile: join(L.config, 'keycloak.env'), name: REALM, existing });
  let all = people().read();
  if (!all.keycloak.reviewer) {
    const realm = await open(all.keycloak);
    await realm.user('reviewer', { otpSecret: hex(10) });
    all = people().read();
    all.keycloak = realm.users;
    people().write(all);
    say('  keycloak: user reviewer created (password and OTP)');
  }
  const linked = existsSync(join(L.config, 'links.json')) && JSON.parse(readFileSync(join(L.config, 'links.json'), 'utf8')).links.some(l => l.subject === all.keycloak.reviewer.id);
  if (!linked) await link();
  return people().read();
}

async function pilot() {
  if (!people().read().seed) throw new Error('run `seed` and `link` first: the pilot uses the seeded organization and its people');
  const api = client();
  let all = await ensureReviewer(api);
  const { startRealm } = await import('../tests/real/keycloak-harness.mjs');
  const realm = await startRealm({ url: `http://127.0.0.1:${PORTS.keycloak}`, envFile: join(L.config, 'keycloak.env'), name: REALM, existing: all.keycloak });
  const first = JSON.parse(readFileSync(option('--first', fixtureFile('pilot-report-1.json')), 'utf8'));
  const second = JSON.parse(readFileSync(option('--second', fixtureFile('pilot-report-2.json')), 'utf8'));
  const organizationId = all.seed.organization_id;
  const checks = [];
  const check = (ok, what) => { checks.push({ ok: !!ok, what }); say(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) throw new Error(`check failed: ${what}`); };

  // Real Keycloak sign-in for the customer, and for staff with the OTP step-up (a code works once, so each is a new step).
  const nonce = async () => (await api.ok('POST', '/v1/oidc/nonces')).nonce;
  async function customer() {
    const n = await nonce();
    const got = await realm.login('owner', { nonce: n });
    if (!got.idToken) throw new Error(got.refused);
    return (await api.ok('POST', '/v1/sessions/oidc', undefined, { id_token: got.idToken, nonce: n, organization_id: organizationId })).token;
  }
  // Keycloak accepts a one-time code once, so each step-up uses a window after the last one used (and waits for the clock if needed).
  async function staff(name, { stepUp = true } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const n = await nonce();
      let otpAt;
      if (stepUp) {
        const stored = people().read();
        const window = Math.max(Math.floor(Date.now() / 30_000) + 1, (stored.keycloak[name].lastOtpWindow ?? 0) + 1);
        while (window > Math.floor(Date.now() / 30_000) + 1) await sleep(1000);
        stored.keycloak[name].lastOtpWindow = window;
        people().write(stored);
        otpAt = window * 30_000 + 1000;
      }
      const got = await realm.login(name, { nonce: n, ...(stepUp && { acr: '2', otpAt }) });
      // A code already used by an earlier command in that window is refused once; the next window works.
      if (!got.idToken && stepUp && attempt < 1) { await sleep(31_000); continue; }
      if (!got.idToken) return [0, { error: got.refused }];
      return api.call('POST', '/v1/staff/sessions/oidc', undefined, { id_token: got.idToken, nonce: n });
    }
  }

  say('Sign-ins (the customer and the reviewer through Keycloak; the staff administrator with password and TOTP)');
  const owner = await customer();
  const [reviewerStatus, reviewerSession] = await staff('reviewer');
  check(reviewerStatus === 201, 'the reviewer signs in through Keycloak with the OTP step-up');
  const admin = await api.signIn('admin');
  const reviewer = reviewerSession.token;
  const reviewerId = people().read().reviewer.id;
  check((await api.ok('GET', '/v1/session', reviewer)).role === 'staff_reviewer', 'the session is a staff reviewer\'s');
  check([0, 401].includes((await staff('reviewer', { stepUp: false }))[0]), 'a password-only Keycloak sign-in of the reviewer is refused (no OTP step-up)');
  check((await api.call('POST', '/v1/staff/accounts', owner, { email: 'x@staff.synthetic.test', role: 'staff_reviewer' }))[0] === 403, 'a customer cannot invite staff');
  check((await api.call('POST', '/v1/staff/accounts', reviewer, { email: 'x@staff.synthetic.test', role: 'staff_reviewer' }))[0] === 403, 'a reviewer cannot invite staff');

  say('\nThe flow, against the running stack');
  const log = [];
  // Scan's own sample event for a subscription of this run, signed over the exact bytes with the secret the API was given.
  const sample = JSON.parse(readFileSync(fileURLToPath(new URL('../monitor/event-envelope.json', import.meta.url)), 'utf8'));
  const subscription = `staging-${hex(4)}`;
  const monitorSecret = secretFrom(readFileSync(join(L.config, 'monitor.secret')));
  const envelopeAt = sequence => {
    const event = { ...structuredClone(sample.event), subscription, sequence, address: first.report.scope.program_id };
    return { ...sample, delivery_id: deliveryId(event), content_sha256: contentSha256(event), event };
  };
  const monitor = { subscription, envelopes: [envelopeAt(1), envelopeAt(2)], async deliver(envelope) {
    const body = Buffer.from(JSON.stringify(envelope));
    const response = await fetch(`http://127.0.0.1:${PORTS.api}/v1/monitor/deliveries`, { method: 'POST', body, headers: { 'Content-Type': 'application/json',
      'X-TokenScope-Signature': signBody(monitorSecret, body), 'X-TokenScope-Delivery': envelope.delivery_id } });
    return [response.status, await response.json()];
  } };
  const { summary, ids } = await pilotFlow({ http: (m, p, t, b) => api.call(m, p, t, b), say, log, organizationId, reviewerId, first, second,
    signed: process.argv.includes('--unsigned') ? undefined : signedPair(first, second), monitor: process.argv.includes('--no-monitor') ? undefined : monitor,
    title: `Pilot staging ${new Date().toISOString().slice(0, 16)}Z`, tokens: { admin, owner, reviewer } });

  say('\nIsolation, live');
  const base = `/v1/organizations/${organizationId}`;
  const mine = (await api.ok('GET', `${base}/engagements`, reviewer)).items.map(e => e.id);
  check(mine.includes(ids.engagement_id) && mine.length < (await api.ok('GET', `${base}/engagements`, owner)).items.length, 'the reviewer lists only the engagement(s) assigned to them, not the seeded one');
  const page = (await api.ok('GET', '/v1/staff/assignments', reviewer)).items.find(i => i.engagement.id === ids.engagement_id);
  check(page && page.waiting.length === 0 && page.decisions.length === ids.review_ids.length + ids.retest_ids.length
    && page.decisions.every(d => d.by === reviewerId && d.why), 'the reviewer\'s page shows this engagement, nothing waiting, and each decision with who, when and why');
  check((await api.call('GET', '/v1/staff/assignments', owner))[0] === 403, 'a customer session cannot read the reviewer\'s page');
  const consents = (await api.ok('GET', `${base}/consents`, owner)).items.filter(c => c.engagement_id === ids.engagement_id && c.purpose === 'staff_review' && c.status === 'active');
  for (const c of consents) await api.ok('PATCH', `${base}/consents/${c.id}`, owner, { status: 'revoked' });
  const readable = async () => { const [status, body] = await api.call('GET', `${base}/pilotreports`, reviewer); return status === 200 ? body.items.filter(r => r.engagement_id === ids.engagement_id).length : 0; };
  check(await readable() === 0, 'with the staff_review consent revoked the reviewer reads no report of this engagement');
  check((await api.call('GET', `${base}/pilotreports/${ids.pilot_report_ids[0]}`, reviewer))[0] === 404, 'nor by identifier');
  await api.ok('POST', `${base}/consents`, owner, { engagement_id: ids.engagement_id, purpose: 'staff_review', expires_at: Date.now() + 86_400_000 });
  check(await readable() === 2, 'a new consent restores it');

  say('\nPersistence: the API is restarted and the records are read again from PostgreSQL');
  await restartApi();
  const owner2 = await customer();
  const read = async path => (await api.ok('GET', `${base}/${path}`, owner2)).items.filter(r => r.engagement_id === ids.engagement_id);
  const after = { pilotreports: (await read('pilotreports')).length, reviews: (await read('reviews')).length, remediations: (await read('remediations')).map(r => r.status), retests: (await read('retests')).map(r => r.decision) };
  check(!ids.monitoring || ((await read('monitorevents')).length === 2 && (await read('retestrequests')).every(r => r.state === 'approved_not_run')), 'the delivered monitor events and their decided retest requests survive the restart');
  if (ids.monitoring) {
    const [d1, a1] = await monitor.deliver(monitor.envelopes[0]);
    const [d2, a2] = await monitor.deliver(envelopeAt(9));
    const bad = await fetch(`http://127.0.0.1:${PORTS.api}/v1/monitor/deliveries`, { method: 'POST', body: JSON.stringify(monitor.envelopes[0]), headers: { 'Content-Type': 'application/json', 'X-TokenScope-Signature': `sha256=${'0'.repeat(64)}` } });
    check(d1 === 200 && a1.status === 'duplicate' && d2 === 202 && a2.status === 'gap' && a2.last_sequence === 2 && bad.status === 401, 'after the restart the receiver still knows sequence 2: a repeat is a duplicate, a skip is a gap, a bad signature is refused');
  }
  check(after.pilotreports === 2 && after.reviews === ids.review_ids.length && after.retests.length === ids.retest_ids.length && after.remediations.every(s => s === 'closed'), 'both reports, the review, the remediation and the retest survive the restart');
  const result = { ...summary, ...ids, live_checks: checks, after_restart: after };
  writeFileSync(join(L.home, 'pilot-result.json'), JSON.stringify(result, null, 1), { mode: 0o600 });
  say(`\nResult (identifiers and digests, no credentials): ${join(L.home, 'pilot-result.json')}`);
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 1));
}

export const commands = { seed, link, check, rehearse, pilot };
