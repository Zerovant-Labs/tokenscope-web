// O15, O17, O19: the interfaces a production deployment would plug into, all off unless
// an operator turns one on, and all runnable here against synthetic material only.
//  - TLS: certificate and key from files kept outside the data directory;
//  - key provider: where the audit keys and the backup key come from, kept apart from the data;
//  - backup sink: where encrypted backups go (another host or volume), checked after writing;
//  - recovery verification: a backup restored into a scratch directory and compared.
// Nothing here contacts a service, provisions anything or stores a key beside what it protects.
import { createHash } from 'node:crypto';
import { parseTrusted } from './source.mjs';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_BACKUP_MAX_AGE_MS, DEFAULT_BACKUPS_KEPT, openBackup, RecoveryError, sealBackup } from './recovery.mjs';
import { keyRing, verifyChain } from './audit-events.mjs';

export class ConfigurationError extends Error {}
const refuse = reason => { throw new ConfigurationError(reason); };
const inside = (parent, child) => {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

// A secret file must be a real file, owner-only, and away from every directory it protects.
export function secretFile(file, { apart = [], what }) {
  if (typeof file !== 'string' || !isAbsolute(file)) refuse(`${what} must be an absolute path`);
  let info;
  try {
    info = statSync(file);
  } catch {
    refuse(`${what} cannot be read`);
  }
  if (!info.isFile()) refuse(`${what} is not a file`);
  if (info.mode & 0o077) refuse(`${what} is readable by others; make it owner-only`);
  for (const dir of apart.filter(Boolean)) if (inside(dir, file)) refuse(`${what} is inside ${dir}, which it must be kept apart from`);
  return readFileSync(file);
}

// Development and staging only: invitations are written here instead of being sent, one JSON line each. The file is
// owner-only (created that way; an existing one with wider permissions is refused) and outside the data directory, and
// is the only place an invitation token goes: never a log line, a metric or a response.
export function outboxDelivery(file, { apart = [] } = {}) {
  if (typeof file !== 'string' || !isAbsolute(file)) refuse('the outbox file must be an absolute path');
  for (const dir of apart.filter(Boolean)) if (inside(dir, file)) refuse(`the outbox file is inside ${dir}, which it must be kept apart from`);
  if (existsSync(file)) {
    const info = statSync(file);
    if (!info.isFile()) refuse('the outbox file is not a file');
    if (info.mode & 0o077) refuse('the outbox file is readable by others; make it owner-only');
  } else {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  }
  return message => appendFileSync(file, `${JSON.stringify(message)}\n`, { mode: 0o600 });
}

/* ---- TLS ----------------------------------------------------------- */

// Options for https.createServer. TLS 1.2 or later; the key file is owner-only and not in the data directory.
export function tlsOptions({ cert, key, dataDir, backupDir } = {}) {
  if (!cert || !key) refuse('TLS needs both a certificate and a key');
  const apart = [dataDir, backupDir];
  const pem = secretFile(key, { apart, what: 'the TLS key' });
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem.toString('utf8'))) refuse('the TLS key is not a PEM private key');
  const chain = readFileSync(cert);
  if (!/-----BEGIN CERTIFICATE-----/.test(chain.toString('utf8'))) refuse('the TLS certificate is not a PEM certificate');
  return { cert: chain, key: pem, minVersion: 'TLSv1.2' };
}

/* ---- Keys ---------------------------------------------------------- */

const hex32 = (value, what) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) refuse(`${what} is 64 hexadecimal characters`);
  return Buffer.from(value, 'hex');
};

// A provider is { name, load() } and load() returns, possibly asynchronously,
// { audit: { keys: { kid: hex }, current }, backup: hex }. An adapter for a key management
// service implements the same two members; this one reads an owner-only file kept elsewhere.
export function fileKeyProvider({ file, dataDir, backupDir }) {
  return { name: 'file', load: () => {
    let parsed;
    try {
      parsed = JSON.parse(secretFile(file, { apart: [dataDir, backupDir], what: 'the key file' }).toString('utf8'));
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      refuse('the key file is not JSON');
    }
    return parsed;
  } };
}

// What the service and the backup writer are given. Checked here, so that a provider that
// returns something wrong stops the service from starting rather than weakening it.
export async function resolveKeys(provider) {
  if (typeof provider?.load !== 'function') refuse('a key provider has a load() function');
  const loaded = await provider.load();
  const kids = Object.keys(loaded?.audit?.keys ?? {});
  if (!kids.length) refuse('the provider returned no audit key');
  const keys = Object.fromEntries(kids.map(kid => {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) refuse('an audit key id is 1 to 32 letters, digits, - or _');
    return [kid, hex32(loaded.audit.keys[kid], `audit key ${kid}`)];
  }));
  const current = loaded.audit.current ?? (kids.length === 1 ? kids[0] : refuse('the provider names no current audit key'));
  if (!keys[current]) refuse('the current audit key is not among the keys');
  const backup = hex32(loaded.backup, 'the backup key');
  // One key for two purposes means a stolen backup key could also forge the log.
  for (const key of Object.values(keys)) if (key.equals(backup)) refuse('the backup key must differ from every audit key');
  if (new Set(Object.values(keys).map(k => k.toString('hex'))).size !== kids.length) refuse('audit keys must be distinct');
  return { audit: { keys, current }, backup, source: provider.name ?? 'unnamed' };
}

/* ---- Backup sinks -------------------------------------------------- */

// Which backups to drop: past the count, or older than the age limit. The newest is always kept.
export function expired(names, at, keep = DEFAULT_BACKUPS_KEPT, maxAgeMs = DEFAULT_BACKUP_MAX_AGE_MS) {
  const own = names.filter(n => /^backup-\d+\.bin$/.test(n)).sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4)));
  return own.slice(0, -1).filter((n, i) => i < own.length - keep || at - Number(n.slice(7, -4)) > maxAgeMs);
}

// A sink is { put(name, bytes), get(name), list(), remove(name) }. This one is a directory:
// a mounted volume or share on another host. An object store adapter implements the same four.
export function directorySink(dir, { dataDir } = {}) {
  if (dataDir && inside(dataDir, dir)) refuse('the backup directory is inside the data directory');
  if (dataDir && inside(dir, dataDir)) refuse('the data directory is inside the backup directory');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = name => {
    if (!/^backup-\d+\.bin$/.test(name)) refuse('not a backup name');
    return join(dir, name);
  };
  return {
    put: (name, bytes) => writeFileSync(at(name), bytes, { flag: 'wx', mode: 0o600, flush: true }),
    get: name => readFileSync(at(name)),
    list: () => readdirSync(dir).filter(n => /^backup-\d+\.bin$/.test(n)),
    remove: name => rmSync(at(name), { force: true }),
  };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Seals, writes, reads back and opens what was written, and only then applies retention, so a
// sink that lost or damaged the copy is noticed while the older backups still exist.
export async function shipBackup({ service, key, sink, at, keep, maxAgeMs }) {
  const sealed = service.backup(key);
  const name = `backup-${at}.bin`;
  await sink.put(name, sealed);
  const back = await sink.get(name);
  if (sha256(back) !== sha256(sealed)) throw new RecoveryError('the sink returned different bytes from those written');
  openBackup(back, key);
  const dropped = expired(await sink.list(), at, keep, maxAgeMs);
  for (const old of dropped) await sink.remove(old);
  return { name, bytes: sealed.length, sha256: sha256(sealed), dropped };
}

/* ---- Recovery verification ------------------------------------------ */

// Restores the newest backup, or the one named, into a scratch directory with no service
// running from it, and compares what came back with what the backup holds. Returns a report;
// ok is true only if every check holds. The scratch directory is always removed.
export async function verifyRecovery({ sink, name, key, auditKeys, createService }) {
  const chosen = name ?? (await sink.list()).sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4))).at(-1);
  if (!chosen) return { ok: false, backup: null, checks: { found: false } };
  const bytes = await sink.get(chosen);
  const snapshot = openBackup(bytes, key);
  const dir = mkdtempSync(join(tmpdir(), 'recovery-check-'));
  const checks = { opens: true, chains_verify: false, records_match: false, files_match: false, accounts_quarantined: false };
  try {
    const ring = keyRing(auditKeys.keys ?? auditKeys.key);
    checks.chains_verify = Object.entries(snapshot.trail.chains).every(([chain, f]) => verifyChain(chain, f.text, ring, f.head, f.base, f.epochs).integrity.valid);
    const restored = createService({ dataDir: dir, now: () => snapshot.taken_at, deliver: () => {}, audit: auditKeys,
      restore: { backup: bytes, key, acceptWithoutLedger: true } });
    try {
      const again = openBackup(restored.backup(key), key);
      const ids = s => s.organizations.map(o => [o.organization.id, ...Object.entries(o.records).flatMap(([t, items]) => items.map(i => `${t}:${i.id}`))]).flat().sort();
      checks.records_match = JSON.stringify(ids(snapshot)) === JSON.stringify(ids(again));
      const digests = s => s.contents.map(c => `${c.evidence_id}:${sha256(Buffer.from(c.content, 'base64'))}`).sort();
      const declared = snapshot.organizations.flatMap(o => o.records.evidence ?? []);
      checks.files_match = JSON.stringify(digests(snapshot)) === JSON.stringify(digests(again))
        && snapshot.contents.every(c => declared.find(e => e.id === c.evidence_id)?.artifact_sha256 === sha256(Buffer.from(c.content, 'base64')));
      // Without the ledger nobody is trusted until an operator says so: the safe state for a check.
      checks.accounts_quarantined = restored.identity.quarantined().length === snapshot.accounts.filter(a => a.status !== 'disabled').length;
    } finally {
      restored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { ok: Object.values(checks).every(Boolean), backup: chosen, taken_at: snapshot.taken_at, organizations: snapshot.organizations.length,
    files: snapshot.contents.length, checks };
}

// Starts a service from the newest backup in a sink (or the one named), in an empty data directory.
// The old directory's ledger, if it survives, replays what was withdrawn after the backup; without it
// the restore is refused unless the operator accepts that every account then waits for reauthorization.
// A backup that fails to open, or whose trail does not verify, never reaches a service. With a key
// service, every restored file's key is wrapped before this returns, so the next restart can read them.
export async function recoverFromSink({ sink, name, key, createService, options, survivingDataDir, acceptWithoutLedger = false }) {
  const chosen = name ?? (await sink.list()).sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4))).at(-1);
  if (!chosen) throw new RecoveryError('the sink holds no backup');
  const backup = await sink.get(chosen);
  const snapshot = openBackup(backup, key);
  const audit = options.audit ?? {};
  const ring = keyRing(audit.keys ?? audit.key);
  if (!Object.entries(snapshot.trail.chains).every(([chain, f]) => verifyChain(chain, f.text, ring, f.head, f.base, f.epochs).integrity.valid)) {
    throw new RecoveryError('the backup’s audit trail does not verify');
  }
  const service = createService({ ...options, restore: { backup, key, survivingDataDir, acceptWithoutLedger } });
  try {
    if (options.keyService) await service.persistArtifactKeys();
  } catch (error) {
    service.close();
    throw new RecoveryError(`restored, but the file keys could not be wrapped: ${error.message}`);
  }
  return { service, report: { backup: chosen, taken_at: snapshot.taken_at, organizations: snapshot.organizations.length, files: snapshot.contents.length,
    accounts_awaiting: service.pendingReauthorization().length } };
}

/* ---- Configuration -------------------------------------------------- */

// Internal objectives, not a promise to any customer: lose at most one hour of changes, restore within four hours.
export const RPO_MS = 3_600_000;
export const RTO_MS = 4 * 3_600_000;
const PERIODS = ['CUSTOMER_API_AUDIT_MAX_EVENTS', 'CUSTOMER_API_CLOSED_ENGAGEMENT_MS', 'CUSTOMER_API_ARTIFACT_MS', 'CUSTOMER_API_BACKUP_MS'];

// Everything wrong with an environment, before anything starts. An empty list means it may start.
// Any profile is checked for contradictions and for values that would silently become nonsense.
// CUSTOMER_API_PROFILE=production also requires each protection to be configured, so a missing
// one stops the service rather than leaving it running without it.
export function validateConfiguration(env) {
  const problems = [];
  const set = name => env[name] !== undefined && env[name] !== '';
  const absolute = name => set(name) && !isAbsolute(env[name]) && problems.push(`${name} must be an absolute path`);
  const profile = env.CUSTOMER_API_PROFILE ?? 'development';
  if (!['development', 'production'].includes(profile)) problems.push('CUSTOMER_API_PROFILE is development or production');
  for (const name of PERIODS) {
    if (!set(name)) continue;
    const n = Number(env[name]);
    if (!Number.isSafeInteger(n) || n < (name === 'CUSTOMER_API_AUDIT_MAX_EVENTS' ? 2 : 1)) problems.push(`${name} must be a whole number${name.endsWith('_EVENTS') ? ' of at least 2' : ' of milliseconds above 0'}`);
  }
  for (const name of ['CUSTOMER_API_DATA_DIR', 'CUSTOMER_API_KEY_FILE', 'CUSTOMER_API_BACKUP_SINK', 'CUSTOMER_API_BACKUP_DIR', 'CUSTOMER_API_AUDIT_ANCHOR',
    'CUSTOMER_API_TLS_CERT', 'CUSTOMER_API_TLS_KEY', 'CUSTOMER_API_OIDC_CONFIG']) absolute(name);
  if (set('CUSTOMER_API_PORT') && !(Number.isInteger(Number(env.CUSTOMER_API_PORT)) && Number(env.CUSTOMER_API_PORT) > 0 && Number(env.CUSTOMER_API_PORT) < 65536)) problems.push('CUSTOMER_API_PORT is a port number');
  if (set('CUSTOMER_API_TLS_CERT') !== set('CUSTOMER_API_TLS_KEY')) problems.push('CUSTOMER_API_TLS_CERT and CUSTOMER_API_TLS_KEY are set together or not at all');
  const raw = ['CUSTOMER_API_AUDIT_KEY', 'CUSTOMER_API_AUDIT_KEYS', 'CUSTOMER_API_BACKUP_KEY'].filter(set);
  if (set('CUSTOMER_API_KEY_FILE') && raw.length) problems.push(`CUSTOMER_API_KEY_FILE is set, so ${raw.join(', ')} must not be: there would be two sources of keys`);
  if (set('CUSTOMER_API_AUDIT_KEY') && set('CUSTOMER_API_AUDIT_KEYS')) problems.push('CUSTOMER_API_AUDIT_KEY and CUSTOMER_API_AUDIT_KEYS are both set');
  if (set('CUSTOMER_API_AUDIT_KEYS')) {
    try {
      const keys = JSON.parse(env.CUSTOMER_API_AUDIT_KEYS);
      if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) throw new Error('keys');
      if (!set('CUSTOMER_API_AUDIT_KEY_CURRENT') && Object.keys(keys).length > 1) problems.push('CUSTOMER_API_AUDIT_KEY_CURRENT names the key in use when there are several');
      if (set('CUSTOMER_API_AUDIT_KEY_CURRENT') && !Object.hasOwn(keys, env.CUSTOMER_API_AUDIT_KEY_CURRENT)) problems.push('CUSTOMER_API_AUDIT_KEY_CURRENT is not among CUSTOMER_API_AUDIT_KEYS');
      for (const value of Object.values(keys)) if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) problems.push('every key in CUSTOMER_API_AUDIT_KEYS is 64 hexadecimal characters');
    } catch {
      problems.push('CUSTOMER_API_AUDIT_KEYS is a JSON object of key ids to hexadecimal keys');
    }
  }
  for (const name of ['CUSTOMER_API_AUDIT_KEY', 'CUSTOMER_API_BACKUP_KEY']) {
    if (set(name) && !/^[0-9a-f]{64}$/i.test(env[name])) problems.push(`${name} is 64 hexadecimal characters`);
  }
  if (set('CUSTOMER_API_BACKUP_SINK') && set('CUSTOMER_API_BACKUP_DIR')) problems.push('CUSTOMER_API_BACKUP_SINK and CUSTOMER_API_BACKUP_DIR are both set; choose one');
  // A key service (OpenBao) is the other place keys can come from; it is checked as a whole.
  const bao = set('CUSTOMER_API_OPENBAO_ADDR');
  if (bao) {
    for (const name of ['CUSTOMER_API_OPENBAO_TOKEN_FILE', 'CUSTOMER_API_OPENBAO_KV_PATH']) if (!set(name)) problems.push(`${name} is needed with CUSTOMER_API_OPENBAO_ADDR`);
    if (set('CUSTOMER_API_KEY_FILE') || raw.length) problems.push('CUSTOMER_API_OPENBAO_ADDR is set, so CUSTOMER_API_KEY_FILE and the raw key variables must not be: there would be two sources of keys');
    let url = null;
    try { url = new URL(env.CUSTOMER_API_OPENBAO_ADDR); } catch { problems.push('CUSTOMER_API_OPENBAO_ADDR is not a URL'); }
    const dev = env.CUSTOMER_API_KEYSERVICE_DEV === '1';
    if (url && url.protocol !== 'https:' && !(dev && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
      problems.push('CUSTOMER_API_OPENBAO_ADDR must be https (http only for a loopback address with CUSTOMER_API_KEYSERVICE_DEV=1)');
    }
    if (dev && profile === 'production') problems.push('production does not take CUSTOMER_API_KEYSERVICE_DEV');
    absolute('CUSTOMER_API_OPENBAO_TOKEN_FILE');
  } else if (['CUSTOMER_API_OPENBAO_TOKEN_FILE', 'CUSTOMER_API_OPENBAO_KV_PATH', 'CUSTOMER_API_OPENBAO_TRANSIT_KEY'].some(set)) {
    problems.push('CUSTOMER_API_OPENBAO_ADDR is needed for the other CUSTOMER_API_OPENBAO_ variables');
  }
  // Proxies whose X-Forwarded-For is believed: exact addresses and IPv4 ranges.
  if (set('CUSTOMER_API_TRUSTED_PROXIES')) {
    try { parseTrusted(env.CUSTOMER_API_TRUSTED_PROXIES); } catch (error) { problems.push(`CUSTOMER_API_TRUSTED_PROXIES: ${error.message}`); }
  }
  // An object store is the other kind of off-host sink.
  const s3 = set('CUSTOMER_API_BACKUP_S3_ENDPOINT');
  if (s3) {
    for (const name of ['CUSTOMER_API_BACKUP_S3_BUCKET', 'CUSTOMER_API_BACKUP_S3_CREDENTIALS']) if (!set(name)) problems.push(`${name} is needed with CUSTOMER_API_BACKUP_S3_ENDPOINT`);
    if (set('CUSTOMER_API_BACKUP_SINK') || set('CUSTOMER_API_BACKUP_DIR')) problems.push('CUSTOMER_API_BACKUP_S3_ENDPOINT, CUSTOMER_API_BACKUP_SINK and CUSTOMER_API_BACKUP_DIR are alternatives; choose one');
    absolute('CUSTOMER_API_BACKUP_S3_CREDENTIALS');
    let url = null;
    try { url = new URL(env.CUSTOMER_API_BACKUP_S3_ENDPOINT); } catch { problems.push('CUSTOMER_API_BACKUP_S3_ENDPOINT is not a URL'); }
    const dev = env.CUSTOMER_API_BACKUP_S3_DEV === '1';
    if (url && url.protocol !== 'https:' && !(dev && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
      problems.push('CUSTOMER_API_BACKUP_S3_ENDPOINT must be https (http only for a loopback address with CUSTOMER_API_BACKUP_S3_DEV=1)');
    }
    if (dev && profile === 'production') problems.push('production does not take CUSTOMER_API_BACKUP_S3_DEV');
  } else if (['CUSTOMER_API_BACKUP_S3_BUCKET', 'CUSTOMER_API_BACKUP_S3_CREDENTIALS', 'CUSTOMER_API_BACKUP_S3_PREFIX', 'CUSTOMER_API_BACKUP_S3_REGION'].some(set)) {
    problems.push('CUSTOMER_API_BACKUP_S3_ENDPOINT is needed for the other CUSTOMER_API_BACKUP_S3_ variables');
  }
  // Durable records in PostgreSQL: its address, its password in a file kept apart, TLS, and a key service to wrap the data key.
  const pg = set('CUSTOMER_API_POSTGRES_HOST');
  if (pg) {
    for (const name of ['CUSTOMER_API_POSTGRES_DATABASE', 'CUSTOMER_API_POSTGRES_USER', 'CUSTOMER_API_POSTGRES_PASSWORD_FILE']) if (!set(name)) problems.push(`${name} is needed with CUSTOMER_API_POSTGRES_HOST`);
    absolute('CUSTOMER_API_POSTGRES_PASSWORD_FILE');
    absolute('CUSTOMER_API_POSTGRES_CA_FILE');
    if (set('CUSTOMER_API_POSTGRES_PORT') && !(Number.isInteger(Number(env.CUSTOMER_API_POSTGRES_PORT)) && Number(env.CUSTOMER_API_POSTGRES_PORT) > 0 && Number(env.CUSTOMER_API_POSTGRES_PORT) < 65536)) problems.push('CUSTOMER_API_POSTGRES_PORT is a port number');
    if (!bao || !set('CUSTOMER_API_OPENBAO_TRANSIT_KEY')) problems.push('CUSTOMER_API_POSTGRES_HOST needs the key service (CUSTOMER_API_OPENBAO_ADDR and CUSTOMER_API_OPENBAO_TRANSIT_KEY): the data key is stored only wrapped');
    const dev = env.CUSTOMER_API_POSTGRES_DEV === '1';
    const loopback = ['127.0.0.1', '[::1]', '::1', 'localhost'].includes(env.CUSTOMER_API_POSTGRES_HOST);
    if (!set('CUSTOMER_API_POSTGRES_CA_FILE') && !(dev && loopback)) problems.push('CUSTOMER_API_POSTGRES_CA_FILE is needed: PostgreSQL is reached over TLS (plain only on loopback with CUSTOMER_API_POSTGRES_DEV=1)');
    if (dev && profile === 'production') problems.push('production does not take CUSTOMER_API_POSTGRES_DEV');
    if (set('CUSTOMER_API_RECOVER')) problems.push('CUSTOMER_API_RECOVER and CUSTOMER_API_POSTGRES_HOST are two ways to start; choose one');
  } else if (['CUSTOMER_API_POSTGRES_PORT', 'CUSTOMER_API_POSTGRES_DATABASE', 'CUSTOMER_API_POSTGRES_USER', 'CUSTOMER_API_POSTGRES_PASSWORD_FILE', 'CUSTOMER_API_POSTGRES_CA_FILE', 'CUSTOMER_API_POSTGRES_SERVERNAME'].some(set)) {
    problems.push('CUSTOMER_API_POSTGRES_HOST is needed for the other CUSTOMER_API_POSTGRES_ variables');
  }
  // Development and staging mechanisms with no HTTP route: off unless set, and refused outright under the production profile.
  absolute('CUSTOMER_API_METRICS_TOKEN_FILE');
  absolute('CUSTOMER_API_MONITOR_SECRET_FILE');
  for (const name of ['CUSTOMER_API_OUTBOX_FILE', 'CUSTOMER_API_BOOTSTRAP_STAFF', 'CUSTOMER_API_OIDC_LINKS']) {
    absolute(name);
    if (set(name) && profile === 'production') problems.push(`production does not take ${name}: it is a development and staging mechanism`);
  }
  if (set('CUSTOMER_API_BOOTSTRAP_STAFF') && !set('CUSTOMER_API_OUTBOX_FILE')) problems.push('CUSTOMER_API_BOOTSTRAP_STAFF needs CUSTOMER_API_OUTBOX_FILE: the invitation has nowhere else to go');
  if (set('CUSTOMER_API_OIDC_LINKS') && !set('CUSTOMER_API_OIDC_CONFIG')) problems.push('CUSTOMER_API_OIDC_LINKS needs CUSTOMER_API_OIDC_CONFIG');
  const keyed = set('CUSTOMER_API_KEY_FILE') || bao;
  const backing = set('CUSTOMER_API_BACKUP_SINK') || set('CUSTOMER_API_BACKUP_DIR') || s3;
  if (backing && !keyed && !set('CUSTOMER_API_BACKUP_KEY')) problems.push('backups are on but there is no backup key');
  if (!backing && set('CUSTOMER_API_BACKUP_KEY') && !keyed) problems.push('CUSTOMER_API_BACKUP_KEY is set but no backup directory or sink is');
  for (const [dir, name] of [[env.CUSTOMER_API_DATA_DIR, 'the audit anchor']]) {
    if (dir && set('CUSTOMER_API_AUDIT_ANCHOR') && isAbsolute(env.CUSTOMER_API_AUDIT_ANCHOR) && inside(dir, env.CUSTOMER_API_AUDIT_ANCHOR)) problems.push(`${name} must be outside the data directory`);
  }
  for (const name of ['CUSTOMER_API_BACKUP_SINK', 'CUSTOMER_API_BACKUP_DIR']) {
    if (set(name) && set('CUSTOMER_API_DATA_DIR') && isAbsolute(env[name]) && (inside(env.CUSTOMER_API_DATA_DIR, env[name]) || inside(env[name], env.CUSTOMER_API_DATA_DIR))) problems.push(`${name} and the data directory must not contain each other`);
  }
  if (set('CUSTOMER_API_RECOVER')) {
    if (env.CUSTOMER_API_RECOVER !== 'latest') problems.push('CUSTOMER_API_RECOVER is latest, or unset');
    if (!(set('CUSTOMER_API_BACKUP_SINK') || s3)) problems.push('CUSTOMER_API_RECOVER needs a backup sink to read from');
    if (!set('CUSTOMER_API_SURVIVING_DATA_DIR') && env.CUSTOMER_API_RECOVER_WITHOUT_LEDGER !== '1') problems.push('CUSTOMER_API_RECOVER needs the old data directory (CUSTOMER_API_SURVIVING_DATA_DIR) or CUSTOMER_API_RECOVER_WITHOUT_LEDGER=1, which leaves every account waiting for an operator');
    if (set('CUSTOMER_API_SURVIVING_DATA_DIR') && env.CUSTOMER_API_RECOVER_WITHOUT_LEDGER === '1') problems.push('CUSTOMER_API_SURVIVING_DATA_DIR and CUSTOMER_API_RECOVER_WITHOUT_LEDGER are alternatives');
    absolute('CUSTOMER_API_SURVIVING_DATA_DIR');
    if (set('CUSTOMER_API_SURVIVING_DATA_DIR') && set('CUSTOMER_API_DATA_DIR') && env.CUSTOMER_API_SURVIVING_DATA_DIR === env.CUSTOMER_API_DATA_DIR) problems.push('recovery goes to an empty data directory, not the surviving one');
  } else if (set('CUSTOMER_API_SURVIVING_DATA_DIR') || set('CUSTOMER_API_RECOVER_WITHOUT_LEDGER')) {
    problems.push('CUSTOMER_API_RECOVER is needed for the other recovery variables');
  }
  if (profile === 'production') {
    const need = [['CUSTOMER_API_DATA_DIR', 'a data directory outside the source tree'], ['CUSTOMER_API_TLS_CERT', 'a TLS certificate'], ['CUSTOMER_API_TLS_KEY', 'a TLS key'],
      ['CUSTOMER_API_AUDIT_ANCHOR', 'an audit anchor kept elsewhere']];
    for (const [name, what] of need) if (!set(name)) problems.push(`production needs ${what}: ${name}`);
    if (!keyed) problems.push('production needs a key file kept apart from the data (CUSTOMER_API_KEY_FILE) or a key service (CUSTOMER_API_OPENBAO_ADDR)');
    if (!set('CUSTOMER_API_BACKUP_SINK') && !s3) problems.push('production needs an off-host backup sink: CUSTOMER_API_BACKUP_SINK or CUSTOMER_API_BACKUP_S3_ENDPOINT');
    // The internal recovery point objective is one hour, so backups are taken at least that often.
    if (set('CUSTOMER_API_BACKUP_MS') && Number(env.CUSTOMER_API_BACKUP_MS) > RPO_MS) problems.push(`CUSTOMER_API_BACKUP_MS above ${RPO_MS} would miss the one-hour recovery point objective`);
    if (raw.length) problems.push(`production takes keys from CUSTOMER_API_KEY_FILE, not ${raw.join(', ')}`);
    if (set('CUSTOMER_API_BACKUP_DIR')) problems.push('production ships backups to CUSTOMER_API_BACKUP_SINK, not a local CUSTOMER_API_BACKUP_DIR');
  }
  return problems;
}
