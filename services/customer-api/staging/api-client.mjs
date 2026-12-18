// A small client for the running customer API, used by the bring-up to seed and to check the stack. Synthetic people only.
// Each person's TOTP counter is kept (a code works once), and the people file is owner-only and never printed.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { totpAt } from '../src/identity.mjs';

export const PASSWORD_LENGTH = 24;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function peopleFile(path) {
  const read = () => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
  return { read, write(value) { writeFileSync(path, JSON.stringify(value, null, 1), { mode: 0o600 }); chmodSync(path, 0o600); } };
}

export function apiClient({ port, outbox, people }) {
  const base = `http://127.0.0.1:${port}`;
  async function call(method, path, token, body) {
    const bytes = Buffer.isBuffer(body);
    const response = await fetch(`${base}${path}`, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' }) }, body: bytes ? body : body && JSON.stringify(body) });
    const text = await response.text();
    return [response.status, text && /json/.test(response.headers.get('content-type') ?? '') ? JSON.parse(text) : text || null];
  }
  async function ok(method, path, token, body) {
    const [status, payload] = await call(method, path, token, body);
    if (status >= 300) throw new Error(`${method} ${path.replace(/[0-9a-f]{32}/g, '<id>')}: ${status} ${payload?.error ?? ''}`);
    return payload;
  }
  // A code works once, so the next one is the counter after the last one used (waiting for the clock if needed).
  async function nextCode(name) {
    for (;;) {
      const all = people.read();
      const person = all[name];
      const current = Math.floor(Date.now() / 30_000);
      const counter = Math.max((person.last ?? -1) + 1, current - 1);
      if (counter <= current + 1) { person.last = counter; people.write(all); return totpAt(person.secret, counter); }
      await sleep(1000);
    }
  }
  const invitationFor = email => {
    const lines = readFileSync(outbox, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(m => m.email === email);
    if (!lines.length) throw new Error(`no invitation for ${email}`);
    return lines.at(-1);
  };
  async function enroll(name, email, password) {
    const { token, organizationId } = invitationFor(email);
    const { enrollment_id, totp_secret } = await ok('POST', '/v1/enrollments', undefined, { token, password });
    const all = people.read();
    all[name] = { email, organizationId, password, secret: totp_secret };
    people.write(all);
    await ok('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: await nextCode(name) });
  }
  async function signIn(name) {
    const person = people.read()[name];
    const body = { email: person.email, password: person.password, totp: await nextCode(name), ...(person.organizationId && { organization_id: person.organizationId }) };
    return (await ok('POST', person.organizationId ? '/v1/sessions' : '/v1/staff/sessions', undefined, body)).token;
  }
  return { call, ok, enroll, signIn, base,
    sha256: bytes => createHash('sha256').update(bytes).digest('hex') };
}

// The synthetic customer: a staff admin invited through the outbox, an organization, an owner and a writer, an engagement with consent,
// and one evidence file. Returns what a restore must bring back.
export async function seedCustomer({ client, people, hex }) {
  const { ok, enroll, signIn, sha256 } = client;
  const fresh = () => hex(PASSWORD_LENGTH / 2);
  await enroll('admin', 'admin@staff.synthetic.test', fresh());
  const admin = await signIn('admin');
  const org = await ok('POST', '/v1/organizations', admin, { name: 'Synthetic Staging Org' });
  const base = `/v1/organizations/${org.id}`;
  await ok('POST', `${base}/memberships`, admin, { email: 'owner@staging.synthetic.test', role: 'owner' });
  await enroll('owner', 'owner@staging.synthetic.test', fresh());
  const owner = await signIn('owner');
  await ok('POST', `${base}/memberships`, owner, { email: 'writer@staging.synthetic.test', role: 'member' });
  await enroll('writer', 'writer@staging.synthetic.test', fresh());
  const writer = await signIn('writer');
  const now = Date.now();
  const engagement = await ok('POST', `${base}/engagements`, owner, { title: 'staging engagement', authorization_reference: 'synthetic-auth-1',
    target_program_id: '11111111111111111111111111111111', not_before: now - 1000, not_after: now + 30 * 86_400_000 });
  await ok('PATCH', `${base}/engagements/${engagement.id}`, owner, { status: 'active' });
  await ok('POST', `${base}/consents`, owner, { engagement_id: engagement.id, purpose: 'import_evidence', expires_at: now + 86_400_000 });
  const revision = await ok('POST', `${base}/revisions`, writer, { engagement_id: engagement.id, source_revision: 'a'.repeat(40), elf_sha256: 'b'.repeat(64) });
  const profile = await ok('POST', `${base}/profiles`, writer, { engagement_id: engagement.id, profile_id: 'synthetic', profile_version: '1', declaration_sha256: 'c'.repeat(64) });
  const content = Buffer.from('synthetic staging artifact\n'.repeat(40));
  const evidence = await ok('POST', `${base}/evidence`, writer, { engagement_id: engagement.id, revision_id: revision.id, profile_record_id: profile.id,
    kind: 'campaign', artifact_sha256: sha256(content), size_bytes: content.length });
  await ok('PUT', `${base}/evidence/${evidence.id}/content`, writer, content);
  const all = people.read();
  all.seed = { organization_id: org.id, engagement_id: engagement.id, evidence_id: evidence.id, evidence_sha256: sha256(content) };
  people.write(all);
  return all.seed;
}

// What the owner can read: engagement titles, evidence ids, and the SHA-256 of the evidence file read back through a download grant.
export async function readBack({ client, people }) {
  const { ok, signIn, base: origin } = client;
  const { organization_id: org, evidence_id: evidence } = people.read().seed;
  const base = `/v1/organizations/${org}`;
  const token = await signIn('owner');
  const engagements = (await ok('GET', `${base}/engagements`, token)).items.map(e => e.title).sort();
  const items = (await ok('GET', `${base}/evidence`, token)).items.map(e => e.id);
  const grant = await ok('POST', `${base}/grants`, token, { evidence_id: evidence });
  const download = await fetch(`${origin}${base}/downloads`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: grant.token }) });
  const file = download.status === 200 ? client.sha256(Buffer.from(await download.arrayBuffer())) : `download answered ${download.status}`;
  return { engagements, evidence: items, file_sha256: file };
}
