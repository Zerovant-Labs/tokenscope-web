#!/usr/bin/env node
// A scripted walkthrough of the pilot review states over real HTTP on loopback, in one process, with synthetic accounts that exist
// only while it runs (nothing is printed that signs in). Usage:
//   node pilot/walkthrough.mjs [--first FILE] [--second FILE] [--json]
// FILE is a pilot-report.json written by tokenscope-scan-pilot (default: the fixtures beside this file). The second report must be for
// a different observed program digest. Steps: load the first report into an engagement, review its finding, record a remediation, load
// the second report, submit it as the fix evidence, record the retest, and show the refusals that keep a retest honest.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { totpAt } from '../src/identity.mjs';
import { createHttpServer, createService } from '../src/server.mjs';
import { pilotFlow } from './flow.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const first = load(option('--first', `${fixtures}pilot-report-1.json`));
const second = load(option('--second', `${fixtures}pilot-report-2.json`));
const asJson = args.includes('--json');
const PASSWORD = `walkthrough-${Math.random().toString(16).slice(2)}-synthetic`;
const log = [];
const say = text => { if (!asJson) console.log(text); };

const offset = -20 * 60_000; // seeded a little in the past, so no one-time code is the current one later
const outbox = [];
const service = createService({ now: () => Date.now() + offset, deliver: message => outbox.push(message), providerStatus: { source: 'synthetic', ready: true } });
const server = createHttpServer(service);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const step = (title) => say(`\n== ${title}`);

async function http(method, path, token, body) {
  const response = await fetch(`${origin}${path}`, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return [response.status, await response.json().catch(() => null)];
}
const ok = async (...a) => { const [s, p] = await http(...a); say(`   ${a[0]} ${a[1].replace(/(org|eng)_[0-9a-f]{16}/g, '$1_…')} -> ${s}`); if (s >= 300) throw new Error(`unexpected ${s}: ${p?.error}`); return p; };
const code = (secret, ahead) => totpAt(secret, Math.floor((Date.now() + offset) / 30_000) + ahead);
async function person(email, organizationId) {
  const message = outbox.at(-1);
  const { enrollment_id, totp_secret: secret } = await ok('POST', '/v1/enrollments', undefined, { token: message.token, password: PASSWORD });
  const { account_id: id } = await ok('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(secret, 0) });
  const { token } = await ok('POST', organizationId ? '/v1/sessions' : '/v1/staff/sessions', undefined, { email, password: PASSWORD, totp: code(secret, 1), ...(organizationId && { organization_id: organizationId }) });
  return { id, token };
}

try {
  step('Setup: a staff administrator, a staff reviewer, an organization with an owner and a member (synthetic)');
  service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const admin = await person('admin@staff.test');
  service.identity.invite({ email: 'reviewer@staff.test', staffRole: 'staff_reviewer' });
  const reviewer = await person('reviewer@staff.test');
  const { id: org } = await ok('POST', '/v1/organizations', admin.token, { name: 'Pilot walkthrough (synthetic)' });
  const base = `/v1/organizations/${org}`;
  await ok('POST', `${base}/memberships`, admin.token, { email: 'owner@walkthrough.test', role: 'owner' });
  const owner = await person('owner@walkthrough.test', org);
  await ok('POST', `${base}/memberships`, owner.token, { email: 'member@walkthrough.test', role: 'member' });
  const member = await person('member@walkthrough.test', org);
  const { summary, ids } = await pilotFlow({ http, say, log, now: () => Date.now() + offset, organizationId: org, reviewerId: reviewer.id, first, second,
    tokens: { admin: admin.token, owner: owner.token, member: member.token, reviewer: reviewer.token } });
  if (asJson) console.log(JSON.stringify({ ...summary, ...ids }, null, 1));
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  service.close();
}
