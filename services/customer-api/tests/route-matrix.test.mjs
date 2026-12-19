// O09: every route that is not a plain record collection, against every kind of caller.
// Expectations are written from contract.md's route and role tables, not from the service.
// A cell the contract leaves open accepts either refusal (403 or 404); a cell with no
// expectation is a destructive success path that other tests cover. The collection routes
// (create, list, read, update for each role) are in authorization.test.mjs and roles.test.mjs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { world } from './helpers.mjs';

const WHO = ['anon', 'owner', 'member', 'viewer', 'reviewer', 'unassigned', 'admin', 'foreign'];
const DENIED = [403, 404];
// Each row: label, method, path, body, and the expected status for the callers in WHO order.
// null: not exercised here because it succeeds and changes state.
const rows = ({ a, b }, ids) => {
  const A = a.base;
  const eng = a.records.engagements.id;
  const ev = a.records.evidence.id;
  // Routes outside any organization: staff administrators only, and everyone else is simply not permitted.
  const only = (who, status) => WHO.map(w => w === 'anon' ? 401 : who.includes(w) ? status : 403);
  return [
    ['whoami', 'GET', '/v1/session', undefined, WHO.map(w => w === 'anon' ? 401 : 200)],
    ['own sessions', 'GET', '/v1/sessions', undefined, WHO.map(w => w === 'anon' ? 401 : 200)],
    ['end a session that is not mine', 'DELETE', '/v1/sessions/ses_0000000000000000', undefined, WHO.map(w => w === 'anon' ? 401 : 404)],
    ['operational status', 'GET', '/v1/operations', undefined, only(['admin'], 200)],
    ['create an organization', 'POST', '/v1/organizations', { name: 'Matrix synthetic' }, WHO.map(w => w === 'anon' ? 401 : w === 'admin' ? 201 : 403)],
    ['events outside organizations', 'GET', '/v1/audit', undefined, only(['admin'], 200)],
    ['deletion list', 'GET', '/v1/deletions', undefined, only(['admin'], 200)],
    ['deletion audit, unknown', 'GET', '/v1/deletions/del_0000000000000000/audit', undefined, only(['admin'], 404)],
    ['organization', 'GET', A, undefined, WHO.map(w => w === 'anon' ? 401 : ['owner', 'member', 'viewer', 'admin'].includes(w) ? 200 : DENIED)],
    ['organization audit', 'GET', `${A}/audit`, undefined, WHO.map(w => w === 'anon' ? 401 : ['owner', 'admin'].includes(w) ? 200 : w === 'foreign' ? 404 : DENIED)],
    ['export', 'GET', `${A}/export`, undefined, WHO.map(w => w === 'anon' ? 401 : w === 'owner' ? 200 : w === 'foreign' ? 404 : DENIED)],
    ['assign reviewers', 'PUT', `${A}/engagements/${eng}/reviewers`, { reviewer_ids: [ids.reviewer] }, WHO.map(w => w === 'anon' ? 401 : w === 'admin' ? 200 : w === 'foreign' ? 404 : DENIED)],
    ['store content again', 'PUT', `${A}/evidence/${ev}/content`, Buffer.from('x'), WHO.map(w => w === 'anon' ? 401 : ['owner', 'member'].includes(w) ? 409 : w === 'foreign' ? 404 : DENIED)],
    ['destroy content', 'DELETE', `${A}/evidence/${ev}/content`, undefined, WHO.map(w => w === 'anon' ? 401 : w === 'owner' ? null : w === 'foreign' ? 404 : DENIED)],
    ['redeem an unknown token', 'POST', `${A}/downloads`, { token: 'x'.repeat(43) }, WHO.map(w => w === 'anon' ? 401 : ['owner', 'member', 'viewer', 'reviewer'].includes(w) ? 404 : w === 'foreign' ? 404 : DENIED)],
    ['delete an active engagement', 'DELETE', `${A}/engagements/${eng}`, undefined, WHO.map(w => w === 'anon' ? 401 : w === 'owner' ? 409 : w === 'foreign' ? 404 : DENIED)],
    ['delete the organization, wrong confirmation', 'DELETE', A, { confirm_organization_id: 'org_0000000000000000' }, WHO.map(w => w === 'anon' ? 401 : w === 'owner' ? 400 : w === 'foreign' ? 404 : DENIED)],
    ['federated sign-in, none configured', 'POST', '/v1/sessions/oidc', { organization_id: a.id, id_token: 'a.b.c', nonce: 'n' }, WHO.map(() => 404)],
    ['staff federated sign-in, none configured', 'POST', '/v1/staff/sessions/oidc', { id_token: 'a.b.c', nonce: 'n' }, WHO.map(() => 404)],
    ['nonce, none configured', 'POST', '/v1/oidc/nonces', undefined, WHO.map(() => 404)],
    ['identity providers, none configured: an empty list, not an error', 'GET', '/v1/oidc/providers', undefined, WHO.map(() => 200)],
    ['browser sign-in code exchange, none configured', 'POST', '/v1/oidc/callback', { issuer: 'https://idp.test', code: 'c', code_verifier: 'v'.repeat(43), redirect_uri: 'https://app.test/app/', nonce: 'n' }, WHO.map(() => 404)],
    ['an organization that does not exist', 'GET', '/v1/organizations/org_ffffffffffffffff', undefined, WHO.map(w => w === 'anon' ? 401 : 404)],
    ['an unknown collection', 'GET', `${A}/secrets`, undefined, WHO.map(w => w === 'anon' ? 401 : 404)],
    ['a path outside the API', 'GET', '/v1/other', undefined, WHO.map(w => w === 'anon' ? 401 : 404)],
  ];
};

test('every non-collection route gives each kind of caller the status the contract implies', async () => {
  const w = world();
  const all = await w.twoTenants();
  const { a, b, admin, reviewer, otherReviewer } = all;
  const callers = { anon: undefined, owner: a.owner.token, member: a.writer.token, viewer: a.viewer.token, reviewer: reviewer.token,
    unassigned: otherReviewer.token, admin: admin.token, foreign: b.owner.token };
  const mismatches = [];
  let cells = 0;
  for (const [label, method, path, body, expected] of rows(all, { reviewer: reviewer.id })) {
    for (const [index, who] of WHO.entries()) {
      const want = expected[index];
      if (want === null) continue;
      cells += 1;
      const [status, payload] = await w.call(method, path, callers[who], body);
      if (status >= 400) assert.deepEqual(Object.keys(payload ?? {}), ['error'], `${label} as ${who}`);
      const good = Array.isArray(want) ? want.includes(status) : status === want;
      if (!good) mismatches.push(`${label} as ${who}: ${status}, expected ${JSON.stringify(want)}`);
    }
  }
  assert.deepEqual(mismatches, []);
  assert.ok(cells > 150, `${cells} cells`);
});

test('every route the contract lists is exercised by some test, so a new route cannot arrive unexamined', () => {
  const contract = readFileSync(new URL('../contract.md', import.meta.url), 'utf8');
  const table = contract.slice(contract.indexOf('## Routes'), contract.indexOf('Collections:'));
  const documented = [...table.matchAll(/^\| `([^|]+?)` \|/gm)].map(m => m[1]);
  assert.ok(documented.length >= 18, 'the route table was found');
  const tests = readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('.mjs')).map(f => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n')
    + readFileSync(new URL('../../../tests/customer-workspace.spec.mjs', import.meta.url), 'utf8');
  // Distinctive fragments, one per documented route.
  const fragments = { '/v1/enrollments': '/v1/enrollments', '/v1/sessions': '/v1/sessions', '/v1/staff/sessions': '/v1/staff/sessions', '/v1/session': "'/v1/session'",
    '/v1/operations': '/v1/operations', '/app/': '/app/', '/v1/recoveries': '/v1/recoveries', '/v1/organizations': '/v1/organizations',
    '/reviewers': '/reviewers', '/content': '/content', '/downloads': '/downloads', '/export': '/export', '/deletions': '/v1/deletions', '/v1/audit': '/v1/audit',
    'monitorevents': 'monitorevents', 'acknowledgments': 'acknowledgments', 'preferences': 'preferences' };
  const missing = Object.entries(fragments).filter(([, fragment]) => !tests.includes(fragment)).map(([name]) => name);
  assert.deepEqual(missing, []);
  // And every route in the table is one of those, so adding a row means adding its fragment here.
  const known = ['enrollments', 'sessions', 'session', 'operations', 'app', 'recoveries', 'organizations', 'reviewers', 'content', 'downloads', 'export', 'deletions', 'audit',
    'monitorevents'];
  for (const route of documented) assert.ok(known.some(k => route.includes(k)), `an unexamined route: ${route}`);
});
