// Local end-to-end: the real Scan sender (tokenscope-scan-monitor deliver) against this repo's receiver. Synthetic data, loopback, random ports,
// a temporary directory; nothing outside it is touched and no other process is stopped.
// Usage: node scripts/scan-delivery-e2e.mjs <tokenscope-scan-monitor binary> <scan fixtures/monitoring directory>
// Scenarios: delivery and replay; an unregistered subscription (404); refused sources (429); the sender killed mid-run; the receiver down, then back.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';
import { secretFrom } from '../services/customer-api/src/monitor-receiver.mjs';
import { totpAt } from '../services/customer-api/src/identity.mjs';

const [bin, fixtures] = process.argv.slice(2);
if (!bin || !fixtures) { console.error('usage: scan-delivery-e2e.mjs <monitor binary> <fixtures/monitoring>'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 'scan-e2e-'));
const secretFile = join(dir, 'secret.txt');
copyFileSync(join(fixtures, 'synthetic-secret.txt'), secretFile);
chmodSync(secretFile, 0o600);
const wrongFile = join(dir, 'wrong.txt');
writeFileSync(wrongFile, 'a-different-synthetic-secret-of-32-bytes-or-more', { mode: 0o600 });
const PASSWORD = 'synthetic-password-only';
const failures = [];
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failures.push(name); };

// A fresh receiver with one organization, one active engagement and, unless told otherwise, subscription sub-1 registered.
async function stack({ register = true, delayMs = 0 } = {}) {
  let skew = -600_000;
  const code = (s, ahead = 0) => totpAt(s, Math.floor((Date.now() + skew) / 30_000) + ahead);
  const outbox = [];
  const service = createService({ now: () => Date.now() + skew, deliver: m => outbox.push(m), monitorSecret: secretFrom(readFileSync(secretFile)) });
  const realHandle = service.handle.bind(service);
  service.handle = async r => { if (delayMs && r.path === '/v1/monitor/deliveries') await new Promise(x => setTimeout(x, delayMs)); return realHandle(r); };
  const call = async (method, path, token, body) => (await realHandle({ method, path, token, body }))[1];
  const enroll = async m => {
    const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: m.token, password: PASSWORD });
    await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
    return { email: m.email, secret: totp_secret };
  };
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await enroll(outbox.at(-1));
  const staff = (await call('POST', '/v1/staff/sessions', undefined, { email: admin.email, password: PASSWORD, totp: code(admin.secret, 1) })).token;
  const org = (await call('POST', '/v1/organizations', staff, { name: 'Scan e2e synthetic organization' })).id;
  await call('POST', `/v1/organizations/${org}/memberships`, staff, { email: 'owner@tenant.test', role: 'owner' });
  const owner = await enroll(outbox.at(-1));
  const t = (await call('POST', '/v1/sessions', undefined, { organization_id: org, email: owner.email, password: PASSWORD, totp: code(owner.secret, 1) })).token;
  const e = await call('POST', `/v1/organizations/${org}/engagements`, t, { title: 'Scan e2e engagement', authorization_reference: 'synthetic-e2e',
    target_program_id: '11111111111111111111111111111112', not_before: Date.now() + skew - 1000, not_after: Date.now() + skew + 30 * 86_400_000 });
  await call('PATCH', `/v1/organizations/${org}/engagements/${e.id}`, t, { status: 'active' });
  if (register) await call('POST', `/v1/organizations/${org}/monitorsubscriptions`, t, { engagement_id: e.id, subscription: 'sub-1' });
  let server, port = 0;
  const start = async () => {
    server = createHttpServer(service);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
  };
  const stop = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  await start();
  return { start, stop, url: () => `http://127.0.0.1:${port}/v1/monitor/deliveries`,
    sequences: async () => ((await call('GET', `/v1/organizations/${org}/monitorevents`, t)).items ?? []).map(i => i.event.sequence).sort((a, b) => a - b),
    close: async () => { await stop(); service.close(); } };
}

let counter = 0;
// One sender run on its own copy of Scan's state file. Asynchronous: the receiver runs in this process and keeps answering.
function sender(url, { secret = secretFile, state = join(dir, `state-${++counter}.json`), consumer = 'web-local' } = {}) {
  try { copyFileSync(join(fixtures, 'state.json'), state); } catch { /* the file is kept when it already exists */ }
  const child = spawn(bin, ['deliver', '--state', state, '--consumer', consumer, '--url', url, '--secret-file', secret]);
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const done = new Promise(resolve => child.on('close', (status, signal) => {
    let json = null;
    try { json = JSON.parse(out); } catch { /* killed before it printed */ }
    resolve({ status, signal, json });
  }));
  return { child, done, state };
}
const fresh = (state) => { try { return readFileSync(state); } catch { return null; } };

try {
  // 1. Delivery, then a replay on the same state.
  let s = await stack();
  const first = await sender(s.url()).done;
  check('delivers 5 events, exit 0', first.status === 0 && first.json?.delivered === 5, JSON.stringify(first));
  check('the receiver stored sequences 1 to 5 once', (await s.sequences()).join() === '1,2,3,4,5');
  const again = await sender(s.url(), { state: join(dir, 'state-replay.json') }).done; // a new state file resends everything: replays are deduplicated
  check('a full replay is deduplicated, exit 0', again.status === 0 && (await s.sequences()).length === 5, JSON.stringify(again));
  await s.close();

  // 2. A subscription that was never registered: refused, not retried.
  s = await stack({ register: false });
  const missing = await sender(s.url()).done;
  check('an unregistered subscription stops the sender (exit 6, rejected 404)', missing.status === 6 && missing.json?.failure?.kind === 'rejected' && missing.json.failure.status === 404, JSON.stringify(missing));
  check('nothing is stored for it', (await s.sequences()).length === 0);
  await s.close();

  // 3. Twenty refused signatures from one source, then the right secret from the same source is refused too.
  s = await stack();
  let last;
  for (let i = 0; i < 21; i += 1) last = await sender(s.url(), { secret: wrongFile }).done;
  check('a wrong secret is refused (exit 6, rejected)', last.status === 6 && last.json?.failure?.kind === 'rejected', JSON.stringify(last));
  const blocked = await sender(s.url()).done;
  check('the source is then refused with 429', blocked.status === 6 && blocked.json?.failure?.status === 429, JSON.stringify(blocked));
  check('nothing was stored while refused', (await s.sequences()).length === 0);
  await s.close();

  // 4. The sender is killed mid-run; a new run on the same state finishes without duplicates.
  s = await stack({ delayMs: 400 });
  const stateFile = join(dir, 'state-kill.json');
  const victim = sender(s.url(), { state: stateFile });
  while ((await s.sequences()).length < 2) await new Promise(r => setTimeout(r, 50));
  victim.child.kill('SIGKILL');
  const killed = await victim.done;
  const stored = (await s.sequences()).length;
  check('the sender was killed with events delivered and some pending', killed.signal === 'SIGKILL' && stored >= 2 && stored < 5, `${killed.signal} ${stored}`);
  const resumed = await sender(s.url(), { state: stateFile }).done;
  check('the next run completes (exit 0)', resumed.status === 0 && resumed.json?.state === 'complete', JSON.stringify(resumed));
  check('every event is stored exactly once after recovery', (await s.sequences()).join() === '1,2,3,4,5');
  await s.close();

  // 5. The receiver is down: the sender stops as unavailable and loses nothing; when it returns the next run completes.
  s = await stack();
  await s.stop();
  const stateDown = join(dir, 'state-down.json');
  const down = await sender(s.url(), { state: stateDown }).done;
  check('a receiver that is down stops the sender (exit 6, unavailable)', down.status === 6 && down.json?.failure?.kind === 'unavailable', JSON.stringify(down));
  await s.start();
  const back = await sender(s.url(), { state: stateDown }).done;
  check('the receiver back: the run completes with all 5 stored', back.status === 0 && (await s.sequences()).join() === '1,2,3,4,5', JSON.stringify(back));
  await s.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures.length ? `FAIL: ${failures.length} check(s)` : 'PASS: every scenario');
process.exit(failures.length ? 1 : 0);
