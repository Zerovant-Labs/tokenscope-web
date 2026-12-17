// A local demonstration with synthetic accounts and engagements, for exploring
// the workspace by hand. It runs only when started on purpose (`npm run demo`):
// the service itself seeds nothing. Everything lives in a temporary directory and
// is gone when the process stops.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { POLICY, totpAt } from './identity.mjs';
import { createHttpServer, createService, LOOPBACK } from './server.mjs';

export const base32 = hex => {
  let bits = '';
  for (const byte of Buffer.from(hex, 'hex')) bits += byte.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g).map(chunk => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(chunk.padEnd(5, '0'), 2)]).join('');
};

export async function seedDemo() {
  // Seeding happens a little in the past, so that no one-time code used here is
  // still the current one when someone signs in.
  let offset = -20 * 60_000;
  const outbox = [];
  const service = createService({ now: () => Date.now() + offset, deliver: message => outbox.push(message),
    providerStatus: { source: 'synthetic', ready: true } });
  const password = `demo-${randomBytes(12).toString('hex')}`;
  const now = () => Date.now() + offset;
  const call = async (method, path, token, body) => (await service.handle({ method, path, token, body }))[1];
  const code = (secret, ahead) => totpAt(secret, Math.floor(now() / POLICY.totpStepMs) + ahead);

  async function account(label, email, organizationId) {
    const message = outbox.at(-1);
    const { enrollment_id, totp_secret: secret } = await call('POST', '/v1/enrollments', undefined, { token: message.token, password });
    const { account_id: id } = await call('POST', '/v1/enrollments/confirm', undefined, { enrollment_id, totp: code(secret, 0) });
    const { token } = await call('POST', organizationId ? '/v1/sessions' : '/v1/staff/sessions', undefined,
      { email, password, totp: code(secret, 1), ...(organizationId && { organization_id: organizationId }) });
    return { label, email, id, secret, token, organizationId };
  }
  async function staff(label, email, staffRole) {
    service.identity.invite({ email, staffRole });
    return account(label, email);
  }
  const admin = await staff('Staff administrator', 'admin@staff.test', 'staff_admin');
  const reviewer = await staff('Staff reviewer', 'reviewer@staff.test', 'staff_reviewer');
  const { id: organization } = await call('POST', '/v1/organizations', admin.token, { name: 'Synthetic Demo Co' });
  const root = `/v1/organizations/${organization}`;
  async function member(label, role, by) {
    const email = `${role}@demo.test`;
    await call('POST', `${root}/memberships`, by.token, { email, role });
    return account(label, email, organization);
  }
  const owner = await member('Owner', 'owner', admin);
  const writer = await member('Member', 'member', owner);
  const viewer = await member('Viewer', 'viewer', owner);
  const post = (collection, user, body) => call('POST', `${root}/${collection}`, user.token, body);
  const patch = (path, user, body) => call('PATCH', `${root}/${path}`, user.token, body);
  const day = 86_400_000;

  async function engagement(title, reference) {
    const made = await post('engagements', owner, { title, authorization_reference: reference,
      target_program_id: '11111111111111111111111111111111', not_before: now() - day, not_after: now() + 30 * day });
    await patch(`engagements/${made.id}`, owner, { status: 'active' });
    await post('consents', owner, { engagement_id: made.id, purpose: 'import_evidence', expires_at: now() + 30 * day });
    const revision = await post('revisions', writer, { engagement_id: made.id, source_revision: `synthetic-${reference}`,
      elf_sha256: createHash('sha256').update(reference).digest('hex') });
    return { id: made.id, revision: revision.id };
  }
  async function submit(target, kind, name) {
    const bytes = Buffer.from(JSON.stringify({ synthetic: true, name }));
    const evidence = await post('evidence', writer, { engagement_id: target.id, revision_id: target.revision, kind,
      artifact_sha256: createHash('sha256').update(bytes).digest('hex'), size_bytes: bytes.length });
    await call('PUT', `${root}/evidence/${evidence.id}/content`, writer.token, bytes);
    return evidence.id;
  }

  const escrow = await engagement('Escrow review (demo)', 'demo-escrow');
  await post('consents', owner, { engagement_id: escrow.id, purpose: 'staff_review', expires_at: now() + 30 * day });
  const first = await submit(escrow, 'campaign', 'before the fix');
  const fixed = await submit(escrow, 'campaign', 'after the fix');
  await call('PUT', `${root}/engagements/${escrow.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] });
  const review = await post('reviews', reviewer, { engagement_id: escrow.id, evidence_id: first, disposition: 'confirmed',
    note: 'Deposit credits more than the vault receives', severity: 'high', severity_rationale: 'Synthetic: withdrawals could exceed the vault.' });
  const fix = await post('remediations', writer, { engagement_id: escrow.id, review_id: review.id,
    note: 'Credit the amount received, net of the transfer fee', assignee_id: writer.id });
  await patch(`remediations/${fix.id}`, writer, { evidence_id: fixed, status: 'fix_submitted' });
  // Scan's approved synthetic monitor events: a program that changed after the report was saved.
  const events = JSON.parse(readFileSync(new URL('../../../tests/fixtures/monitoring/events.json', import.meta.url), 'utf8')).events;
  const imported = [];
  for (const event of events) imported.push(await post('monitorevents', writer, { engagement_id: escrow.id, event }));
  await post('acknowledgments', owner, { monitor_event_id: imported[1].id, note: 'Redeploy expected; report to be refreshed' });
  await post('preferences', owner, { engagement_id: escrow.id, kinds: ['metadata_changed'] });
  await engagement('New engagement (demo)', 'demo-new');
  const finished = await engagement('Finished engagement (demo)', 'demo-finished');
  await submit(finished, 'report', 'finished');
  await patch(`engagements/${finished.id}`, owner, { status: 'closed' });
  await post('subscriptions', admin, { plan: 'evaluation' });

  const users = [owner, writer, viewer, reviewer, admin];
  for (const user of users) await call('DELETE', '/v1/session', user.token);
  offset = 0;
  return { service, organization, password, users: users.map(({ token, ...user }) => user) };
}

function codes(users) {
  const counter = Math.floor(Date.now() / POLICY.totpStepMs);
  return users.map(u => `  ${u.label.padEnd(20)} ${u.email.padEnd(22)} code ${totpAt(u.secret, counter)}`).join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { service, organization, password, users } = await seedDemo();
  const port = Number(process.env.CUSTOMER_API_DEMO_PORT || 41901);
  createHttpServer(service).listen(port, LOOPBACK, () => {
    console.log(`DEMONSTRATION with synthetic data only. Nothing here is a customer service.

Open  http://${LOOPBACK}:${port}/app/

Organization ID  ${organization}   (tick "Staff account" for the two staff users)
Password         ${password}   (all accounts, new each run)

For an authenticator app, the secrets are:
${users.map(u => `  ${u.email.padEnd(22)} ${base32(u.secret)}`).join('\n')}

One-time codes right now (each works once; press Enter for new ones):
${codes(users)}`);
  });
  process.stdin.on('data', () => console.log(`\n${codes(users)}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { service.close(); process.exit(0); });
}
