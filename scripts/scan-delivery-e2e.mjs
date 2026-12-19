// Local end-to-end: the real Scan sender (tokenscope-scan-monitor deliver) against this repo's receiver. Synthetic data, loopback, a random port,
// a temporary directory; nothing outside it is touched and no other process is stopped.
// Usage: node scripts/scan-delivery-e2e.mjs <tokenscope-scan-monitor binary> <scan fixtures/monitoring directory>
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer, createService } from '../services/customer-api/src/server.mjs';
import { secretFrom } from '../services/customer-api/src/monitor-receiver.mjs';
import { totpAt } from '../services/customer-api/src/identity.mjs';
import { readFileSync } from 'node:fs';

const [bin, fixtures] = process.argv.slice(2);
if (!bin || !fixtures) { console.error('usage: scan-delivery-e2e.mjs <monitor binary> <fixtures/monitoring>'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 'scan-e2e-'));
const secretFile = join(dir, 'secret.txt');
copyFileSync(join(fixtures, 'synthetic-secret.txt'), secretFile);
chmodSync(secretFile, 0o600);
copyFileSync(join(fixtures, 'state.json'), join(dir, 'state.json'));

const PASSWORD = 'synthetic-password-only';
let skew = -600_000;
const code = (s, ahead = 0) => totpAt(s, Math.floor((Date.now() + skew) / 30_000) + ahead);
const outbox = [];
const service = createService({ now: () => Date.now() + skew, deliver: m => outbox.push(m), monitorSecret: secretFrom(readFileSync(secretFile)) });
const server = createHttpServer(service);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
const enroll = async m => {
  const { enrollment_id, totp_secret } = await call('POST', '/v1/enrollments', undefined, { token: m.token, password: PASSWORD });
  await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(totp_secret) });
  return { email: m.email, secret: totp_secret };
};
let exitCode = 1;
try {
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
  await call('POST', `/v1/organizations/${org}/monitorsubscriptions`, t, { engagement_id: e.id, subscription: 'sub-1' });
  const url = `http://127.0.0.1:${server.address().port}/v1/monitor/deliveries`;
  // Asynchronous: the receiver runs in this process and must keep answering while the sender runs.
  const run = () => new Promise(resolve => {
    const child = spawn(bin, ['deliver', '--state', join(dir, 'state.json'), '--consumer', 'web-local', '--url', url, '--secret-file', secretFile]);
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  const first = await run();
  console.log('first run', first.status, first.stdout.trim().slice(0, 300), first.stderr.trim().slice(0, 300));
  const second = await run();
  console.log('second run', second.status, second.stdout.trim().slice(0, 300));
  const events = await call('GET', `/v1/organizations/${org}/monitorevents`, t);
  console.log('events stored', events.items?.length, 'sequences', (events.items ?? []).map(i => i.event.sequence).sort((a, b) => a - b).join(','));
  exitCode = first.status === 0 && second.status === 0 && events.items?.length === 5 ? 0 : 1;
  console.log(exitCode === 0 ? 'PASS: 5 events stored once, replay deduplicated' : 'FAIL');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(exitCode);
