// Health, readiness and metrics: off unless a monitoring token is configured; aggregate counts only, with no identifier of
// any organization, engagement, account or token anywhere in what they return.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memoryRecordStore } from '../src/record-store.mjs';
import { openBackup } from '../src/recovery.mjs';
import { world } from './helpers.mjs';

const TOKEN = 'monitoring-token-synthetic-0123456789';
const AUDIT = { key: Buffer.alloc(32, 1) };
const KEY = Buffer.alloc(32, 7);
const roots = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'health-')); roots.push(d); return d; };
after(() => roots.forEach(d => rmSync(d, { recursive: true, force: true })));
const get = (w, path, token) => w.call('GET', path, token);

test('off by default: with no monitoring token the three paths are not served', async () => {
  const w = world({ audit: AUDIT });
  for (const path of ['/v1/health/live', '/v1/health/ready', '/v1/metrics']) assert.equal((await get(w, path, TOKEN))[0], 401, path);
});

test('live needs no token and says nothing; ready and metrics need the monitoring token and not a session token', async () => {
  const w = world({ audit: AUDIT, probes: { token: TOKEN } });
  assert.deepEqual(await get(w, '/v1/health/live'), [200, { status: 'ok' }]);
  const all = await w.twoTenants();
  for (const path of ['/v1/health/ready', '/v1/metrics']) {
    assert.equal((await get(w, path))[0], 401, `${path} without a token`);
    assert.equal((await get(w, path, 'wrong-token-0123456789abcdef'))[0], 401, `${path} with a wrong token`);
    assert.equal((await get(w, path, all.admin.token))[0], 401, `${path} with a staff session token`);
    assert.equal((await get(w, path, TOKEN))[0], 200, `${path} with the monitoring token`);
  }
  // The monitoring token opens nothing else.
  assert.equal((await get(w, `${all.a.base}/engagements`, TOKEN))[0], 401);
  assert.equal((await get(w, '/v1/operations', TOKEN))[0], 401);
});

test('ready reports the store, the key service and the audit trail, and is 503 when one fails', async () => {
  let storeUp = true;
  let keysUp = true;
  const store = { ...memoryRecordStore(), check: async () => { if (!storeUp) throw new Error('down'); return true; } };
  const keyService = { verify: async () => { if (!keysUp) throw new Error('down'); return true; }, wrap: async b => b.toString('base64'), unwrap: async s => Buffer.from(s, 'base64') };
  const w = world({ audit: AUDIT, probes: { token: TOKEN }, recordStore: store, keyService });
  assert.equal((await get(w, '/v1/health/ready', TOKEN))[0], 503, 'records are not loaded yet');
  await w.service.loadRecords();
  w.advance(5000);
  const [status, body] = await get(w, '/v1/health/ready', TOKEN);
  assert.equal(status, 200);
  assert.deepEqual(body.checks, { store: 'ok', key_service: 'ok', audit: 'ok', records_loaded: 'ok' });
  assert.deepEqual(body.backups.service, { last_success_at: null, last_failure_at: null, failures: 0, age_ms: null });
  storeUp = false;
  w.advance(5000);
  const down = await get(w, '/v1/health/ready', TOKEN);
  assert.deepEqual([down[0], down[1].checks.store, down[1].status], [503, 'failed', 'not_ready']);
  storeUp = true;
  keysUp = false;
  w.advance(5000);
  assert.deepEqual((await get(w, '/v1/health/ready', TOKEN)).slice(0, 1), [503]);
  keysUp = true;
  w.advance(5000);
  w.service.recordBackup('service', true);
  const healed = await get(w, '/v1/health/ready', TOKEN);
  assert.equal(healed[0], 200);
  assert.equal(healed[1].backups.service.age_ms, 0);
});

const SAMPLE = /^([a-z_]+)(?:\{([^}]*)\})? (\S+)$/;
const parse = text => text.trim().split('\n').filter(l => !l.startsWith('#')).map(line => {
  const m = SAMPLE.exec(line);
  assert.ok(m, `a sample line: ${line}`);
  return { name: m[1], labels: Object.fromEntries((m[2] ?? '').split(',').filter(Boolean).map(p => p.split('=').map(x => x.replace(/^"|"$/g, '')))), value: Number(m[3]) };
});

test('the metrics are the documented set, with fixed label values, and carry no identifier from any organization', async () => {
  let failing = false;
  const inner = memoryRecordStore();
  const store = { ...inner, save: async input => { if (failing) throw new Error('database down'); return inner.save(input); } };
  const w = world({ audit: AUDIT, probes: { token: TOKEN }, recordStore: store });
  await w.service.loadRecords();
  const all = await w.twoTenants();
  await get(w, `${all.a.base}/engagements`, all.a.owner.token);
  await w.call('POST', '/v1/sessions', undefined, { email: 'nobody@tenant.test', organization_id: all.a.id, password: 'wrong-password-synthetic', totp: '000000' });
  failing = true;
  const refused = await w.call('POST', `${all.a.base}/engagements`, all.a.owner.token, { title: 'x', authorization_reference: 'synthetic-auth-9',
    target_program_id: '11111111111111111111111111111111', not_before: w.now() - 1000, not_after: w.now() + 86_400_000 });
  assert.equal(refused[0], 503);
  failing = false;
  w.service.recordBackup('database', false);
  w.service.recordBackup('service', true);

  const [status, text] = [200, (await w.service.handle({ method: 'GET', path: '/v1/metrics', token: TOKEN }))[1].text];
  assert.equal(status, 200);
  const samples = parse(text);
  const names = [...new Set(samples.map(s => s.name))].sort();
  assert.deepEqual(names, ['tokenscope_audit_writable', 'tokenscope_auth_failures_total', 'tokenscope_backup_failures_total', 'tokenscope_backup_last_failure_timestamp_seconds',
    'tokenscope_backup_last_success_timestamp_seconds', 'tokenscope_ledger_replayed_entries', 'tokenscope_process_start_time_seconds', 'tokenscope_record_store_write_failures_total',
    'tokenscope_record_store_write_seconds_bucket', 'tokenscope_record_store_write_seconds_count', 'tokenscope_record_store_write_seconds_sum', 'tokenscope_records_quarantined',
    'tokenscope_requests_total']);
  const value = (name, labels = {}) => samples.find(s => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v))?.value;
  assert.ok(value('tokenscope_requests_total', { route_class: 'organization', status_class: '2xx' }) > 10);
  assert.equal(value('tokenscope_requests_total', { route_class: 'organization', status_class: '5xx' }), 1);
  assert.ok(value('tokenscope_auth_failures_total') >= 1, 'the refused sign-in is counted');
  assert.equal(value('tokenscope_record_store_write_failures_total'), 1);
  assert.ok(value('tokenscope_record_store_write_seconds_count') > 10);
  assert.equal(value('tokenscope_record_store_write_seconds_bucket', { le: '+Inf' }), value('tokenscope_record_store_write_seconds_count'));
  assert.equal(value('tokenscope_backup_failures_total', { kind: 'database' }), 1);
  assert.equal(value('tokenscope_backup_failures_total', { kind: 'service' }), 0);
  assert.equal(value('tokenscope_backup_last_success_timestamp_seconds', { kind: 'service' }), w.now() / 1000);
  assert.equal(value('tokenscope_audit_writable'), 1);
  assert.equal(value('tokenscope_ledger_replayed_entries'), -1, 'records were not loaded from a stored copy');

  // Labels are drawn from fixed sets.
  const allowed = { route_class: new Set(['health', 'metrics', 'oidc', 'session', 'enrollment', 'recovery', 'data_access', 'organization', 'operator', 'other']),
    status_class: new Set(['2xx', '3xx', '4xx', '5xx']), kind: new Set(['service', 'database']), le: null };
  for (const { labels } of samples) for (const [k, v] of Object.entries(labels)) assert.ok(k in allowed && (!allowed[k] || allowed[k].has(v)), `${k}=${v}`);

  // Nothing from the seeded organizations, accounts, tokens or records appears in the metrics or in the readiness body.
  const snapshot = openBackup(w.service.backup(KEY), KEY);
  const secrets = new Set([TOKEN, all.admin.token, all.a.owner.token, all.b.owner.token, all.a.downloadToken, all.admin.email, all.a.owner.email, 'alpha', 'bravo', 'synthetic-auth']);
  for (const o of snapshot.organizations) {
    secrets.add(o.organization.id);
    secrets.add(o.organization.name);
    for (const items of Object.values(o.records)) for (const r of items) secrets.add(r.id);
  }
  for (const account of snapshot.accounts) { secrets.add(account.id); secrets.add(account.email); }
  const ready = JSON.stringify((await get(w, '/v1/health/ready', TOKEN))[1]);
  assert.ok(secrets.size > 40, `${secrets.size} identifiers to look for`);
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `metrics contain ${String(secret).slice(0, 12)}…`);
    assert.ok(!ready.includes(secret), `readiness contains ${String(secret).slice(0, 12)}…`);
  }
});

test('quarantine and replay after a start from a store are visible as gauges', async () => {
  const store = memoryRecordStore();
  const dataDir = dir();
  const first = world({ dataDir, audit: AUDIT, recordStore: store });
  await first.service.loadRecords();
  const all = await first.twoTenants();
  // The directory that survived continues the store: nothing to apply, no quarantine.
  const kept = world({ dataDir, audit: AUDIT, recordStore: store, probes: { token: TOKEN }, startAt: first.now() + 1000 });
  await kept.service.loadRecords();
  const again = parse((await kept.service.handle({ method: 'GET', path: '/v1/metrics', token: TOKEN }))[1].text);
  assert.equal(again.find(s => s.name === 'tokenscope_records_quarantined').value, 0);
  assert.equal(again.find(s => s.name === 'tokenscope_ledger_replayed_entries').value, 0);
  // A new directory does not: the trail is missing, so every account is held.
  const lost = world({ dataDir: dir(), audit: AUDIT, recordStore: store, probes: { token: TOKEN }, startAt: first.now() + 2000 });
  await lost.service.loadRecords();
  const text = parse((await lost.service.handle({ method: 'GET', path: '/v1/metrics', token: TOKEN }))[1].text);
  assert.equal(text.find(s => s.name === 'tokenscope_records_quarantined').value, 1);
  assert.ok(all.a.id);
});

// The entry point as a process: the token file is owner-only and well formed, and the endpoints answer over HTTP.
const ENTRY = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
async function start(env) {
  const child = spawn(process.execPath, [ENTRY], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  let poll;
  let limit;
  const state = await Promise.race([exited.then(code => ({ code })),
    new Promise(resolve => { poll = setInterval(() => { if (/Synthetic customer API on/.test(out)) resolve({ listening: true }); }, 50); }),
    new Promise(resolve => { limit = setTimeout(() => resolve({ timeout: true }), 15_000); })]);
  clearInterval(poll);
  clearTimeout(limit);
  return { ...state, output: () => out, async stop() { if (child.exitCode === null) { child.kill('SIGTERM'); await exited; } } };
}

test('as a process: the token file is checked, and live, ready and metrics answer over HTTP', async () => {
  const [data, d] = [dir(), dir()];
  const file = join(d, 'metrics.token');
  const env = { CUSTOMER_API_DATA_DIR: data, CUSTOMER_API_AUDIT_KEY: Buffer.alloc(32, 1).toString('hex'), CUSTOMER_API_PORT: '41978', CUSTOMER_API_METRICS_TOKEN_FILE: file };
  writeFileSync(file, TOKEN, { mode: 0o644 });
  chmodSync(file, 0o644);
  const wide = await start(env);
  assert.equal(wide.code, 1);
  assert.match(wide.output(), /readable by others/);
  writeFileSync(file, 'short', { mode: 0o600 });
  chmodSync(file, 0o600);
  const short = await start(env);
  assert.equal(short.code, 1);
  assert.match(short.output(), /16 to 128/);
  writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
  const up = await start(env);
  try {
    assert.equal(up.listening, true, up.output());
    const url = path => `http://127.0.0.1:41978${path}`;
    assert.deepEqual([(await fetch(url('/v1/health/live'))).status, await (await fetch(url('/v1/health/live'))).json()], [200, { status: 'ok' }]);
    assert.equal((await fetch(url('/v1/metrics'))).status, 401);
    const metrics = await fetch(url('/v1/metrics'), { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.match(await metrics.text(), /^# HELP tokenscope_requests_total/m);
    assert.equal((await fetch(url('/v1/health/ready'), { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
  } finally {
    await up.stop();
  }
});
