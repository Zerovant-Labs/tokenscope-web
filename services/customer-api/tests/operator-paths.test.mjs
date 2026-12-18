// The development and staging operator paths: a first staff invitation, a file that receives invitations, and links from a
// federated identity to an existing account. Each has no HTTP route, is off by default, and is refused under the production profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { outboxDelivery, validateConfiguration } from '../src/production.mjs';
import { world } from './helpers.mjs';

const roots = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'operator-')); roots.push(d); return d; };
after(() => roots.forEach(d => rmSync(d, { recursive: true, force: true })));
const AUDIT = { key: Buffer.alloc(32, 1) };
const ISS = 'https://idp.synthetic.test';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const issuers = { [ISS]: { audience: 'synthetic-client', realms: ['customer', 'staff'], jwks: { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1' }] } } };

test('all three are off by default and refused under the production profile', () => {
  assert.deepEqual(validateConfiguration({}), []);
  for (const name of ['CUSTOMER_API_OUTBOX_FILE', 'CUSTOMER_API_BOOTSTRAP_STAFF', 'CUSTOMER_API_OIDC_LINKS']) {
    const problems = validateConfiguration({ CUSTOMER_API_PROFILE: 'production', [name]: '/etc/x.json' });
    assert.ok(problems.some(p => p.includes(`production does not take ${name}`)), `${name}: ${JSON.stringify(problems)}`);
  }
  assert.ok(validateConfiguration({ CUSTOMER_API_BOOTSTRAP_STAFF: '/x.json' }).some(p => /needs CUSTOMER_API_OUTBOX_FILE/.test(p)));
  assert.ok(validateConfiguration({ CUSTOMER_API_OIDC_LINKS: '/x.json' }).some(p => /needs CUSTOMER_API_OIDC_CONFIG/.test(p)));
  assert.ok(validateConfiguration({ CUSTOMER_API_OUTBOX_FILE: 'relative.jsonl' }).some(p => /absolute path/.test(p)));
});

test('the outbox is created owner-only, an existing wider one is refused, and only invitation lines are written to it', () => {
  const [d, data] = [dir(), dir()];
  const file = join(d, 'outbox.jsonl');
  const deliver = outboxDelivery(file, { apart: [data] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  deliver({ email: 'a@staff.test', organizationId: null, token: 'tok-1' });
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).token), ['tok-1']);
  assert.equal(statSync(file).mode & 0o777, 0o600, 'appending keeps it owner-only');
  chmodSync(file, 0o644);
  assert.throws(() => outboxDelivery(file, { apart: [data] }), /readable by others/);
  assert.throws(() => outboxDelivery(join(data, 'inside.jsonl'), { apart: [data] }), /kept apart/);
  assert.throws(() => outboxDelivery('relative', {}), /absolute/);
});

test('bootstrap invites staff once, only while no staff account has enrolled, and is audited', async () => {
  const w = world({ audit: AUDIT });
  const { outbox } = w;
  assert.throws(() => w.service.bootstrapStaff([{ email: 'not an address' }]), /email address/);
  assert.throws(() => w.service.bootstrapStaff([{ email: 'x@staff.test', role: 'staff_reviewer' }]), /staff_admin/);
  assert.deepEqual(w.service.bootstrapStaff([{ email: 'first@staff.test' }]), { invited: 1 });
  assert.equal(outbox.length, 1);
  // Not yet enrolled: running it again only re-sends the same invitation, it does not add another account.
  assert.deepEqual(w.service.bootstrapStaff([{ email: 'first@staff.test' }]), { invited: 1 });
  assert.equal(w.service.identity.enrolledStaff(), 0);
  const first = await w.enroll(outbox.at(-1));
  assert.equal(w.service.identity.enrolledStaff(), 1);
  // Once a staff account exists the list is ignored, whatever it names.
  assert.deepEqual(w.service.bootstrapStaff([{ email: 'second@staff.test' }]), { invited: 0, skipped: 'a staff account already exists' });
  assert.equal(outbox.length, 2, 'nothing new was invited');
  // The audit trail shows the bootstrap.
  const admin = await w.signIn(first);
  const [, trail] = await w.call('GET', '/v1/audit', admin.token);
  // Each application is on record (the run before enrollment and its repeat); the ignored run after enrollment is not an application.
  assert.equal(trail.items.filter(e => e.resource_type === 'bootstrap').length, 2);
});

test('links tie an issuer and subject only to an existing, active account found by organization and email', async () => {
  const w = world({ audit: AUDIT, oidc: { issuers } });
  const all = await w.twoTenants();
  const a = { issuer: ISS, subject: 'sub-owner-a', organization_id: all.a.id, email: all.a.owner.email };
  assert.throws(() => w.service.linkIdentities([{ ...a, issuer: 'https://elsewhere.test' }]), /issuer that is not configured/);
  assert.throws(() => w.service.linkIdentities([{ ...a, email: 'nobody@tenant.test' }]), /does not exist/);
  assert.throws(() => w.service.linkIdentities([a, a]), /listed twice/);
  // The same address in another organization is another account: matching is by organization and email.
  assert.deepEqual(w.service.linkIdentities([a]), { linked: 1 });
  assert.throws(() => w.service.linkIdentities([{ ...a, organization_id: all.b.id, email: all.b.owner.email }]), /already linked to another account/);
  // A subject linked to one account is not moved to another by a later list.
  assert.deepEqual(w.service.linkIdentities([a]), { linked: 1 }, 'the same link again is harmless');
  // An invited or disabled account is refused: a link grants no privilege, and never creates an account.
  w.service.identity.invite({ organizationId: all.a.id, email: 'pending@tenant.test', staffRole: null });
  assert.throws(() => w.service.linkIdentities([{ issuer: ISS, subject: 'sub-p', organization_id: all.a.id, email: 'pending@tenant.test' }]), /not active/);
  const count = w.service.identity.snapshot().length;
  assert.throws(() => w.service.linkIdentities([{ issuer: ISS, subject: 'sub-x', organization_id: all.a.id, email: 'ghost@tenant.test' }]), /does not exist/);
  assert.equal(w.service.identity.snapshot().length, count, 'no account was created');
  // Without OIDC configured nothing can be linked.
  assert.throws(() => world({ audit: AUDIT }).service.linkIdentities([a]), /not configured/);
});

// The entry point as a process: a refused start, and an invitation that reaches the file and nothing else.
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
const hex = byte => Buffer.alloc(32, byte).toString('hex');

test('as a process: production refuses them, a wide outbox is refused, and the token reaches the file and nothing else', async () => {
  const [data, d] = [dir(), dir()];
  const bootstrap = join(d, 'bootstrap.json');
  writeFileSync(bootstrap, JSON.stringify({ staff: [{ email: 'first@staff.test' }] }));
  const outbox = join(d, 'outbox.jsonl');
  const env = { CUSTOMER_API_DATA_DIR: data, CUSTOMER_API_AUDIT_KEY: hex(1), CUSTOMER_API_PORT: '41977' };
  const refused = await start({ ...env, CUSTOMER_API_PROFILE: 'production', CUSTOMER_API_OUTBOX_FILE: outbox });
  assert.equal(refused.code, 1);
  assert.match(refused.output(), /production does not take CUSTOMER_API_OUTBOX_FILE/);
  assert.ok(!existsSync(outbox), 'nothing was created');

  writeFileSync(outbox, '', { mode: 0o644 });
  chmodSync(outbox, 0o644);
  const wide = await start({ ...env, CUSTOMER_API_OUTBOX_FILE: outbox, CUSTOMER_API_BOOTSTRAP_STAFF: bootstrap });
  assert.equal(wide.code, 1);
  assert.match(wide.output(), /readable by others/);
  rmSync(outbox);

  const ok = await start({ ...env, CUSTOMER_API_OUTBOX_FILE: outbox, CUSTOMER_API_BOOTSTRAP_STAFF: bootstrap });
  try {
    assert.equal(ok.listening, true, ok.output());
    assert.match(ok.output(), /Bootstrap: 1 staff invitation\(s\) written to the outbox/);
    assert.equal(statSync(outbox).mode & 0o777, 0o600);
    const [line] = readFileSync(outbox, 'utf8').trim().split('\n');
    const { token } = JSON.parse(line);
    assert.ok(token && token.length >= 16);
    assert.ok(!ok.output().includes(token), 'the token is not in the log');
  } finally {
    await ok.stop();
  }
});
