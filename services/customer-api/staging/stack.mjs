// One scripted staging bring-up on one host, loopback only, disposable keys: PostgreSQL (built from a checksum-verified source
// tarball, TLS), OpenBao (server mode, file storage, initialised and unsealed here), Keycloak (with a JDK), and the customer API,
// from pinned downloads (sources.json). Then a seed, the link between Keycloak subjects and customer accounts, a sign-in check, and a
// fresh-host restore rehearsal. Everything lives under STAGING_HOME (default ~/.tokenscope-staging); `reset` removes only that.
// The library behind staging/bringup.mjs (the command line). Guide: staging/staging-bringup.md
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, cpus } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchVerified, extract, pinFor, platformKey, SOURCES } from './sources.mjs';

const hex = n => randomBytes(n).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SERVICE_DIR = fileURLToPath(new URL('..', import.meta.url));
const MARKER = '.tokenscope-staging';

export const REALM = 'tokenscope-staging';

export function layout(home = process.env.STAGING_HOME ?? join(homedir(), '.tokenscope-staging')) {
  const h = resolve(home);
  const p = (...parts) => join(h, ...parts);
  return { home: h, cache: process.env.STAGING_CACHE_DIR ? resolve(process.env.STAGING_CACHE_DIR) : p('cache'), tools: p('tools'), build: p('build'), config: p('config'), run: p('run'), backups: p('backups'),
    data: { api: p('data', 'api'), pg: p('data', 'pg'), bao: p('data', 'bao'), keycloak: p('data', 'keycloak') }, state: p('state.json'), report: p('rehearsal-report.json'), p };
}
const L = layout();

// The ports other things (the monitoring stack, the TLS front, Scan's sender) rely on. All bound to 127.0.0.1. Each has its own
// STAGING_PORT_<NAME>; STAGING_PORT_BASE=N places them all at N + the offset here (keep 20 free). The choice is saved in the run's
// config/ports.json at the first `up` and used by every later command, so several stacks with their own STAGING_HOME run side by side.
// name: [default, offset from STAGING_PORT_BASE]
const PORT_TABLE = {
  api: [41901, 0], keycloak: [41080, 1], keycloak_management: [41090, 2], openbao: [41200, 3], openbao_cluster: [41201, 4], postgres: [41432, 5],
};
export const portVariable = name => `STAGING_PORT_${name.toUpperCase()}`;
export function resolvePorts(env, saved = {}) {
  const port = (text, what) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(`${what} must be a port from 1024 to 65535`);
    return n;
  };
  const base = env.STAGING_PORT_BASE === undefined ? undefined : port(env.STAGING_PORT_BASE, 'STAGING_PORT_BASE');
  const ports = {};
  for (const [name, [standard, offset]] of Object.entries(PORT_TABLE)) {
    const variable = portVariable(name);
    const asked = env[variable] !== undefined ? port(env[variable], variable) : base !== undefined ? port(base + offset, `STAGING_PORT_BASE + ${offset}`) : undefined;
    // Issuers, links and configuration files carry the ports, so a home that has them does not change them.
    if (asked !== undefined && saved[name] !== undefined && asked !== saved[name]) throw new Error(`this STAGING_HOME was set up with ${name} on ${saved[name]}, not ${asked}; use another STAGING_HOME, or \`reset\` this one`);
    ports[name] = saved[name] ?? asked ?? (name === 'openbao_cluster' ? ports.openbao + 1 : standard);
  }
  const taken = Object.values(ports);
  if (new Set(taken).size !== taken.length) throw new Error('two services of this stack are given the same port');
  return ports;
}
const portsFile = join(L.config, 'ports.json');
export const PORTS = resolvePorts(process.env, existsSync(portsFile) ? JSON.parse(readFileSync(portsFile, 'utf8')) : {});

// A port held by someone else would let this stack's readiness checks succeed against their service, so nothing is started then.
const listening = port => new Promise(done => {
  const server = createServer().once('error', () => done(true)).once('listening', () => server.close(() => done(false)));
  server.listen(port, '127.0.0.1');
});
async function requireFreePorts() {
  const needed = { api: ['api'], keycloak: ['keycloak', 'keycloak_management'], openbao: ['openbao', 'openbao_cluster'], postgres: ['postgres'] };
  for (const [service, names] of Object.entries(needed)) {
    if (runningRecord(service)) continue;
    for (const name of names) {
      if (await listening(PORTS[name])) throw new Error(`port ${PORTS[name]} (${name}) is already in use by something this STAGING_HOME did not start; set ${portVariable(name)} or STAGING_PORT_BASE`);
    }
  }
}

function say(...a) { console.log(...a); }
function ensureHome() {
  for (const d of [L.home, L.cache, L.tools, L.build, L.config, L.run, L.backups, L.data.keycloak]) mkdirSync(d, { recursive: true, mode: 0o700 });
  writeFileSync(join(L.home, MARKER), 'created by staging/bringup.mjs; `reset` deletes this directory only\n', { flag: 'a' });
}
const readState = () => (existsSync(L.state) ? JSON.parse(readFileSync(L.state, 'utf8')) : { pids: {} });
const writeState = s => writeFileSync(L.state, JSON.stringify(s, null, 1), { mode: 0o600 });
const secret = (name, value) => { const f = join(L.config, name); writeFileSync(f, value, { mode: 0o600 }); chmodSync(f, 0o600); return f; };
const readSecret = name => readFileSync(join(L.config, name), 'utf8').trim();

/* ---- Tools ------------------------------------------------------------------------------------ */

const toolDir = name => join(L.tools, `${name}-${SOURCES.tools[name].version.replace('+', '_')}`);
export const toolPaths = () => {
  const dir = n => toolDir(n);
  const jdk = dir('jdk');
  const jdkHome = existsSync(join(jdk, 'Contents')) ? jdk : join(jdk, readdirSync(jdk).find(n => /^jdk/.test(n)) ?? '');
  const home = existsSync(join(jdkHome, 'Contents', 'Home')) ? join(jdkHome, 'Contents', 'Home') : jdkHome;
  const mac = existsSync(join(jdk, readdirSync(jdk).find(n => /^jdk/.test(n)) ?? '', 'Contents', 'Home'));
  return { jdkHome: mac ? join(jdk, readdirSync(jdk).find(n => /^jdk/.test(n)), 'Contents', 'Home') : home,
    keycloak: join(dir('keycloak'), `keycloak-${SOURCES.tools.keycloak.version}`), bao: join(dir('openbao'), 'bao'), pg: join(dir('postgresql'), 'install') };
};

async function fetchTool(name) {
  const pin = pinFor(name);
  const dir = toolDir(name);
  const done = join(dir, '.verified');
  if (existsSync(done) && readFileSync(done, 'utf8').trim() === pin.sha256) return say(`  ${name} ${pin.version}: present (verified ${pin.sha256.slice(0, 12)}…)`);
  rmSync(dir, { recursive: true, force: true });
  const file = join(L.cache, `${name}-${pin.sha256.slice(0, 16)}.${pin.format === 'zip' ? 'zip' : 'tar'}`);
  const got = await fetchVerified(pin, file);
  say(`  ${name} ${pin.version}: ${got.cached ? 'cached' : 'downloaded'}, SHA-256 ${pin.sha256.slice(0, 12)}… matches the pin`);
  extract(got.path, pin.format, dir);
  if (pin.kind === 'source') buildPostgres(dir);
  writeFileSync(done, pin.sha256);
}

function buildPostgres(dir) {
  const src = join(dir, readdirSync(dir).find(n => /^postgresql-/.test(n)));
  const prefix = join(dir, 'install');
  const env = { ...process.env };
  const brew = ['/opt/homebrew/opt/openssl@3', '/usr/local/opt/openssl@3'].find(existsSync);
  if (brew) Object.assign(env, { PKG_CONFIG_PATH: `${brew}/lib/pkgconfig`, CPPFLAGS: `-I${brew}/include`, LDFLAGS: `-L${brew}/lib` });
  say('  postgresql: building from source (a few minutes)');
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: src, env, stdio: ['ignore', 'ignore', 'inherit'] });
  run('./configure', [`--prefix=${prefix}`, '--with-ssl=openssl', '--without-icu', '--without-readline', '--without-zlib']);
  run('make', ['-j', String(Math.max(2, cpus().length - 1))]);
  run('make', ['install']);
  rmSync(src, { recursive: true, force: true });
}

async function fetchAll() {
  ensureHome();
  say(`Platform ${platformKey()}; sources pinned in staging/sources.json`);
  for (const name of ['openbao', 'jdk', 'keycloak', 'postgresql']) await fetchTool(name);
}

/* ---- Processes -------------------------------------------------------------------------------- */

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const commandOf = pid => { try { return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); } catch { return ''; } };

function launch(name, cmd, args, env, mark = cmd) {
  const state = readState();
  const old = state.pids[name];
  if (old && alive(old.pid) && commandOf(old.pid).includes(old.mark)) return say(`  ${name}: already running (pid ${old.pid})`);
  const log = openSync(join(L.run, `${name}.log`), 'a', 0o600);
  const child = spawn(cmd, args, { env, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  closeSync(log);
  state.pids[name] = { pid: child.pid, mark, started: Date.now() };
  writeState(state);
  say(`  ${name}: started (pid ${child.pid}), log run/${name}.log`);
}

// Stops only a process this script started: its pid and its command line must both match what was recorded.
async function stopOne(name, waitMs = 30_000) {
  const state = readState();
  const rec = state.pids[name];
  if (!rec) return;
  if (alive(rec.pid) && commandOf(rec.pid).includes(rec.mark)) {
    process.kill(rec.pid, 'SIGTERM');
    const until = Date.now() + waitMs;
    while (alive(rec.pid) && Date.now() < until) await sleep(200);
    if (alive(rec.pid)) { process.kill(rec.pid, 'SIGKILL'); while (alive(rec.pid)) await sleep(100); }
    say(`  ${name}: stopped (pid ${rec.pid})`);
  }
  delete state.pids[name];
  writeState(state);
}
const kill9 = async name => {
  const rec = readState().pids[name];
  if (rec && alive(rec.pid) && commandOf(rec.pid).includes(rec.mark)) { process.kill(rec.pid, 'SIGKILL'); while (alive(rec.pid)) await sleep(100); }
  const state = readState(); delete state.pids[name]; writeState(state);
};
async function until(check, what, tries = 300, ms = 500) {
  for (let i = 0; i < tries; i += 1) { try { if (await check()) return; } catch { /* not yet */ } await sleep(ms); }
  throw new Error(`${what} did not become ready; see run/ for its log`);
}

/* ---- PostgreSQL ------------------------------------------------------------------------------- */

const pgBin = name => join(toolPaths().pg, 'bin', name);
const baseEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'en_US.UTF-8' });

// A new cluster with new passwords and a new throwaway certificate. Roles: an administrator, and one role per database, none of
// them superusers. pg_hba.conf allows password (SCRAM) over TLS only, from loopback.
async function initPostgres() {
  const { connect } = await import('../src/postgres.mjs');
  const admin = hex(16);
  const pw = secret('pg-admin.password', admin);
  rmSync(L.data.pg, { recursive: true, force: true });
  execFileSync(pgBin('initdb'), ['-D', L.data.pg, '-U', 'tsadmin', '--auth=scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8'], { stdio: 'ignore', env: baseEnv() });
  const key = join(L.config, 'pg-server.key');
  const crt = join(L.config, 'pg-ca.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '30', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  chmodSync(key, 0o600);
  writeFileSync(join(L.data.pg, 'pg_hba.conf'), 'hostssl all all 127.0.0.1/32 scram-sha-256\nlocal all tsadmin scram-sha-256\n');
  await startPostgres();
  const client = await connect({ host: '127.0.0.1', port: PORTS.postgres, user: 'tsadmin', password: admin, database: 'postgres', tls: { ca: readFileSync(crt), servername: 'localhost' } });
  const apiPassword = hex(16);
  secret('pg-api.password', apiPassword);
  await client.exec(`CREATE ROLE tokenscope LOGIN PASSWORD '${apiPassword}'`);
  await client.exec('CREATE DATABASE tokenscope OWNER tokenscope');
  await client.close();
}

async function startPostgres() {
  const sock = L.p('run', 'pgsock');
  mkdirSync(sock, { recursive: true, mode: 0o700 });
  launch('postgres', pgBin('postgres'), ['-D', L.data.pg, '-c', `port=${PORTS.postgres}`, '-c', 'listen_addresses=127.0.0.1', '-c', `unix_socket_directories=${sock}`,
    '-c', 'ssl=on', '-c', `ssl_cert_file=${join(L.config, 'pg-ca.pem')}`, '-c', `ssl_key_file=${join(L.config, 'pg-server.key')}`, '-c', 'ssl_min_protocol_version=TLSv1.2',
    '-c', 'fsync=on', '-c', 'synchronous_commit=on'], baseEnv(), pgBin('postgres'));
  const { connect } = await import('../src/postgres.mjs');
  await until(async () => { const c = await connect({ host: '127.0.0.1', port: PORTS.postgres, user: 'tsadmin', password: readSecret('pg-admin.password'), database: 'postgres',
    tls: { ca: readFileSync(join(L.config, 'pg-ca.pem')), servername: 'localhost' } }); await c.close(); return true; }, 'postgres', 120);
}

/* ---- OpenBao ---------------------------------------------------------------------------------- */

const baoUrl = `http://127.0.0.1:${PORTS.openbao}`;
async function bao(method, path, body, token) {
  const r = await fetch(`${baoUrl}/v1/${path}`, { method, headers: { ...(token && { 'X-Vault-Token': token }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`openbao ${method} ${path.split('/').slice(0, 2).join('/')} -> ${r.status}`);
  return text ? JSON.parse(text) : null;
}

// Server mode with integrated (raft) storage, the only durable storage this OpenBao version offers, so the Transit key (and with it every wrapped data key) survives a restart of OpenBao. One unseal
// key share and the root token are written owner-only to config/: disposable development keys, not a key ceremony.
async function startBao() {
  mkdirSync(L.data.bao, { recursive: true, mode: 0o700 });
  const conf = join(L.config, 'bao.hcl');
  writeFileSync(conf, `storage "raft" {\n path = "${L.data.bao}"\n node_id = "staging-1"\n}\nlistener "tcp" {\n address = "127.0.0.1:${PORTS.openbao}"\n cluster_address = "127.0.0.1:${PORTS.openbao_cluster}"\n tls_disable = true\n}\napi_addr = "${baoUrl}"\ncluster_addr = "http://127.0.0.1:${PORTS.openbao + 1}"\nui = false\n`, { mode: 0o600 });
  launch('openbao', toolPaths().bao, ['server', `-config=${conf}`], baseEnv(), toolPaths().bao);
  await until(async () => (await fetch(`${baoUrl}/v1/sys/health?uninitcode=200&sealedcode=200`)).status === 200, 'openbao', 120);
  const health = await (await fetch(`${baoUrl}/v1/sys/health?uninitcode=200&sealedcode=200`)).json();
  const initFile = join(L.config, 'bao-init.json');
  if (!health.initialized) {
    const init = await bao('PUT', 'sys/init', { secret_shares: 1, secret_threshold: 1 });
    secret('bao-init.json', JSON.stringify({ unseal_key: init.keys[0], root_token: init.root_token }));
  }
  const { unseal_key: key, root_token: root } = JSON.parse(readFileSync(initFile, 'utf8'));
  if ((await (await fetch(`${baoUrl}/v1/sys/health?uninitcode=200&sealedcode=200`)).json()).sealed) await bao('PUT', 'sys/unseal', { key });
  await until(async () => (await fetch(`${baoUrl}/v1/sys/health`)).status === 200, 'openbao unseal', 60);
  await configureBao(root);
}

async function configureBao(root) {
  const mounts = (await bao('GET', 'sys/mounts', undefined, root)).data;
  if (!mounts['transit/']) await bao('POST', 'sys/mounts/transit', { type: 'transit' }, root);
  if (!mounts['secret/']) await bao('POST', 'sys/mounts/secret', { type: 'kv', options: { version: '2' } }, root);
  try { await bao('GET', 'transit/keys/artifacts', undefined, root); } catch { await bao('POST', 'transit/keys/artifacts', {}, root); }
  // The keys the service reads: audit-chain key(s) and the backup key. Created once; never overwritten.
  let present = true;
  try { await bao('GET', 'secret/data/tokenscope/keys', undefined, root); } catch { present = false; }
  // A new key-value mount upgrades itself for a moment after it is mounted and answers 400 meanwhile (seen on a fresh host): wait for it.
  for (let tries = 0; !present; tries += 1) {
    try {
      await bao('POST', 'secret/data/tokenscope/keys', { data: { audit: { keys: { k1: hex(32) }, current: 'k1' }, backup: hex(32) } }, root);
      present = true;
    } catch (error) {
      if (tries >= 30) throw error;
      await sleep(500);
    }
  }
  await bao('PUT', 'sys/policies/acl/tokenscope', { policy: [
    'path "secret/data/tokenscope/keys" { capabilities = ["read"] }',
    'path "transit/encrypt/artifacts" { capabilities = ["update"] }',
    'path "transit/decrypt/artifacts" { capabilities = ["update"] }',
    'path "transit/keys/artifacts" { capabilities = ["read"] }'].join('\n') }, root);
  // A token limited to that policy for the service, replaced when it is missing or no longer valid.
  const file = join(L.config, 'bao.token');
  let valid = false;
  if (existsSync(file)) { try { valid = !!(await bao('GET', 'auth/token/lookup-self', undefined, readSecret('bao.token'))); } catch { /* replaced below */ } }
  if (!valid) secret('bao.token', (await bao('POST', 'auth/token/create', { policies: ['tokenscope'], no_default_policy: true, no_parent: true, period: '720h', display_name: 'tokenscope-api' }, root)).auth.client_token);
}

// The backup key and the audit key, read from OpenBao with the root token held in config/ (operator tooling only).
export async function backupKeys() {
  const { root_token: root } = JSON.parse(readFileSync(join(L.config, 'bao-init.json'), 'utf8'));
  const data = (await bao('GET', 'secret/data/tokenscope/keys', undefined, root)).data.data;
  return { backup: Buffer.from(data.backup, 'hex'), audit: { keys: Object.fromEntries(Object.entries(data.audit.keys).map(([k, v]) => [k, Buffer.from(v, 'hex')])), current: data.audit.current } };
}

/* ---- Keycloak --------------------------------------------------------------------------------- */

const kcUrl = `http://127.0.0.1:${PORTS.keycloak}`;
async function startKeycloak() {
  const t = toolPaths();
  if (!existsSync(join(L.config, 'keycloak.env'))) secret('keycloak.env', `KC_ADMIN=tsadmin\nKC_ADMIN_PW=${hex(16)}\n`);
  const env = Object.fromEntries(readSecret('keycloak.env').split('\n').filter(Boolean).map(l => l.split('=')));
  launch('keycloak', join(t.keycloak, 'bin', 'kc.sh'), ['start-dev', '--http-host=127.0.0.1', `--http-port=${PORTS.keycloak}`, `--http-management-port=${PORTS.keycloak_management}`,
    '--health-enabled=true', '--metrics-enabled=true', '--hostname-strict=false'],
  { ...baseEnv(), JAVA_HOME: t.jdkHome, KC_BOOTSTRAP_ADMIN_USERNAME: env.KC_ADMIN, KC_BOOTSTRAP_ADMIN_PASSWORD: env.KC_ADMIN_PW, KC_HOME_DIR: join(L.data.keycloak) }, t.keycloak);
  await until(async () => (await fetch(`${kcUrl}/realms/master`)).ok, 'keycloak', 240, 1000);
}

// The realm, its two-level sign-in flow, its public PKCE clients and three synthetic people, created once. Passwords are generated and
// kept in config/people.json (owner-only) and never printed.
async function provisionRealm() {
  const { startRealm } = await import('../tests/real/keycloak-harness.mjs');
  const { peopleFile } = await import('./api-client.mjs');
  const people = peopleFile(join(L.config, 'people.json'));
  const all = people.read();
  if (all.keycloak) return say('  keycloak realm: already provisioned');
  const realm = await startRealm({ url: kcUrl, envFile: join(L.config, 'keycloak.env'), name: REALM });
  await realm.user('owner');
  await realm.user('staff', { otpSecret: hex(10) });
  await realm.user('stranger');
  all.keycloak = realm.users;
  people.write(all);
  say(`  keycloak realm ${REALM}: created, clients ${realm.client} and ${realm.other}, users owner, staff, stranger`);
}

/* ---- The customer API ------------------------------------------------------------------------- */

export function apiEnvironment({ links = existsSync(join(L.config, 'links.json')) } = {}) {
  const env = {
    CUSTOMER_API_PROFILE: 'development', CUSTOMER_API_PORT: String(PORTS.api), CUSTOMER_API_DATA_DIR: L.data.api,
    CUSTOMER_API_OPENBAO_ADDR: baoUrl, CUSTOMER_API_OPENBAO_TOKEN_FILE: join(L.config, 'bao.token'), CUSTOMER_API_OPENBAO_KV_PATH: 'tokenscope/keys',
    CUSTOMER_API_OPENBAO_TRANSIT_KEY: 'artifacts', CUSTOMER_API_KEYSERVICE_DEV: '1',
    CUSTOMER_API_BACKUP_SINK: L.backups, CUSTOMER_API_BACKUP_MS: '3600000',
    CUSTOMER_API_POSTGRES_HOST: '127.0.0.1', CUSTOMER_API_POSTGRES_PORT: String(PORTS.postgres), CUSTOMER_API_POSTGRES_DATABASE: 'tokenscope', CUSTOMER_API_POSTGRES_USER: 'tokenscope',
    CUSTOMER_API_POSTGRES_PASSWORD_FILE: join(L.config, 'pg-api.password'), CUSTOMER_API_POSTGRES_CA_FILE: join(L.config, 'pg-ca.pem'), CUSTOMER_API_POSTGRES_SERVERNAME: 'localhost',
    CUSTOMER_API_MONITOR_SECRET_FILE: join(L.config, 'monitor.secret'), CUSTOMER_API_OUTBOX_FILE: join(L.config, 'outbox.jsonl'), CUSTOMER_API_METRICS_TOKEN_FILE: join(L.config, 'metrics.token'), CUSTOMER_API_BOOTSTRAP_STAFF: join(L.config, 'bootstrap.json'),
  };
  if (existsSync(join(L.config, 'oidc.json'))) env.CUSTOMER_API_OIDC_CONFIG = join(L.config, 'oidc.json');
  if (links) env.CUSTOMER_API_OIDC_LINKS = join(L.config, 'links.json');
  return env;
}

function writeApiFiles() {
  if (!existsSync(join(L.config, 'metrics.token'))) secret('metrics.token', hex(16));
  if (!existsSync(join(L.config, 'monitor.secret'))) secret('monitor.secret', hex(32));
  if (!existsSync(join(L.config, 'bootstrap.json'))) secret('bootstrap.json', JSON.stringify({ staff: [{ email: 'admin@staff.synthetic.test' }] }));
  if (existsSync(join(L.home, 'config', 'people.json')) && !existsSync(join(L.config, 'oidc.json'))) {
    secret('oidc.json', JSON.stringify({ issuers: { [`${kcUrl}/realms/${REALM}`]: { audience: 'tokenscope-customer', discover: true, development: true, realms: ['customer', 'staff'], mfaAcr: ['2'] } } }));
  }
}

const runningRecord = name => { const rec = readState().pids[name]; return rec && alive(rec.pid) && commandOf(rec.pid).includes(rec.mark) ? rec : null; };

// A process already running keeps its pid and its data: it is only asked whether it is ready (authenticated, as the monitoring
// stack will ask). A new process is waited for by its start-up log line, which a running one never writes again.
async function startApi({ waitMs = 120_000 } = {}) {
  writeApiFiles();
  const existing = runningRecord('api');
  if (existing) {
    let last = 'no answer';
    const ready = async () => {
      const r = await fetch(`http://127.0.0.1:${PORTS.api}/v1/health/ready`, { headers: { Authorization: `Bearer ${readSecret('metrics.token')}` } }).catch(() => null);
      last = r ? `status ${r.status}` : 'no answer';
      return r?.status === 200;
    };
    await until(ready, 'the running API', Math.max(1, Math.round(waitMs / 250)), 250).catch(() => { throw new Error(`the API already running (pid ${existing.pid}) is not ready: ${last}`); });
    return say(`  api: already running (pid ${existing.pid}), ready; its data and process were left alone`);
  }
  mkdirSync(L.data.api, { recursive: true, mode: 0o700 });
  const log = join(L.run, 'api.log');
  const before = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
  // The extra argument names this stack in the process list: every stack of one checkout runs the same file.
  launch('api', process.execPath, [join(SERVICE_DIR, 'src', 'server.mjs'), `--staging-home=${L.home}`], { ...baseEnv(), ...apiEnvironment() }, `--staging-home=${L.home}`);
  await until(() => {
    const text = readFileSync(log, 'utf8').slice(before);
    if (/Not started\./.test(text)) throw new Error(`the API did not start: ${text.split('\n').filter(l => /Not started/.test(l) || /^ - /.test(l)).join(' ')}`);
    return /Synthetic customer API on/.test(text);
  }, 'the API', 240, 250);
}
export const apiLog = () => readFileSync(join(L.run, 'api.log'), 'utf8');

/* ---- Commands --------------------------------------------------------------------------------- */

async function up() {
  ensureHome();
  await requireFreePorts();
  writeFileSync(portsFile, JSON.stringify(PORTS, null, 1), { mode: 0o600 });
  await fetchAll();
  say('Starting');
  if (!existsSync(L.data.pg)) await initPostgres(); else await startPostgres();
  await startBao();
  await startKeycloak();
  await provisionRealm();
  await startApi();
  say('Up. `node staging/bringup.mjs ports` lists the ports; `status` checks each service.');
}

async function down() {
  for (const name of ['api', 'keycloak', 'openbao', 'postgres']) await stopOne(name);
}

function reset() {
  if (!existsSync(join(L.home, MARKER))) throw new Error(`${L.home} was not created by this script; nothing was deleted`);
  const state = readState();
  for (const [name, rec] of Object.entries(state.pids)) if (alive(rec.pid) && commandOf(rec.pid).includes(rec.mark)) throw new Error(`${name} is still running; run \`down\` first`);
  for (const entry of readdirSync(L.home)) if (entry !== 'cache') rmSync(join(L.home, entry), { recursive: true, force: true });
  say(`Removed everything under ${L.home} except the verified download cache (delete cache/ by hand to drop it).`);
}

function ports() {
  say('All services listen on 127.0.0.1 only.');
  say(`  STAGING_HOME        ${L.home}`);
  say(`  customer API        http://127.0.0.1:${PORTS.api}         GET /v1/health/live, /v1/health/ready, /v1/metrics (Bearer token from config/metrics.token)`);
  say(`  monitor deliveries  POST http://127.0.0.1:${PORTS.api}/v1/monitor/deliveries   shared secret file ${join(L.config, 'monitor.secret')}`);
  say(`  Keycloak            http://127.0.0.1:${PORTS.keycloak}        realm ${REALM}; management (health + metrics): http://127.0.0.1:${PORTS.keycloak_management}/health/ready, /metrics`);
  say(`  OpenBao             http://127.0.0.1:${PORTS.openbao}        GET /v1/sys/health (no token); cluster ${PORTS.openbao_cluster}`);
  say(`  PostgreSQL          127.0.0.1:${PORTS.postgres}          TLS only (SCRAM); no exporter is run`);
  say(`  config and secrets  ${L.config} (owner-only files; not printed)`);
  say(`  to choose           STAGING_HOME, STAGING_CACHE_DIR, STAGING_PORT_BASE, ${Object.keys(PORTS).map(portVariable).join(', ')}`);
}

async function status() {
  const check = async (name, url, good = [200], headers = {}) => { try { const r = await fetch(url, { headers }); say(`  ${name.padEnd(20)} ${good.includes(r.status) ? 'ok' : `answered ${r.status}`}`); } catch { say(`  ${name.padEnd(20)} down`); } };
  await check('customer API live', `http://127.0.0.1:${PORTS.api}/v1/health/live`);
  await check('customer API ready', `http://127.0.0.1:${PORTS.api}/v1/health/ready`, [200], { Authorization: `Bearer ${readSecret('metrics.token')}` });
  await check('openbao', `${baoUrl}/v1/sys/health`);
  await check('keycloak realm', `${kcUrl}/realms/${REALM}`);
  await check('keycloak ready', `http://127.0.0.1:${PORTS.keycloak_management}/health/ready`);
  const state = readState();
  say(`  PostgreSQL pid ${state.pids.postgres?.pid && alive(state.pids.postgres.pid) ? state.pids.postgres.pid : 'not running'}`);
}

export { ports, status, reset, L, up, down, fetchAll, startApi, stopOne, kill9, startPostgres, initPostgres, startBao, startKeycloak, provisionRealm, secret, readSecret, say, sleep, hex, alive };

