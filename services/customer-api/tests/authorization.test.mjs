// Negative tests for tenant isolation. The expected table is written out here
// rather than imported, so a widened policy fails.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { schema, valid } from '../src/server.mjs';
import { world } from './helpers.mjs';

const COLLECTIONS = ['memberships', 'engagements', 'consents', 'revisions', 'profiles', 'evidence', 'reviews', 'remediations', 'subscriptions', 'grants', 'retests',
  'monitorevents', 'acknowledgments', 'preferences'];
const UPDATES = { memberships: { role: 'viewer' }, engagements: { status: 'closed' }, consents: { status: 'revoked' },
  remediations: { status: 'closed' }, subscriptions: { status: 'ended' }, grants: { status: 'revoked' }, preferences: { kinds: [] } };
const createBody = (tenant, collection) => {
  const { engagements, revisions, profiles, evidence, reviews } = tenant.records;
  const engagement_id = engagements.id;
  return {
    memberships: { email: 'intruder@tenant.test', role: 'owner' },
    engagements: { title: 't', authorization_reference: 'r', target_program_id: 'p', not_before: 0, not_after: 4_000_000_000_000 },
    consents: { engagement_id, purpose: 'staff_review', expires_at: 4_000_000_000_000 },
    revisions: { engagement_id, source_revision: 's', elf_sha256: 'e'.repeat(64) },
    profiles: { engagement_id, profile_id: 'p', profile_version: '1', declaration_sha256: 'e'.repeat(64) },
    evidence: { engagement_id, revision_id: revisions.id, profile_record_id: profiles.id, kind: 'trace', artifact_sha256: 'e'.repeat(64), size_bytes: 1 },
    reviews: { engagement_id, evidence_id: evidence.id, disposition: 'confirmed', note: 'n' },
    remediations: { engagement_id, review_id: reviews.id, note: 'n' },
    subscriptions: { plan: 'evaluation' },
    grants: { evidence_id: evidence.id },
    retests: { engagement_id, remediation_id: tenant.records.remediations.id, decision: 'passed', rationale: 'n' },
    monitorevents: { engagement_id, event: { ...structuredClone(tenant.records.monitorevents.event), sequence: 98 } },
    acknowledgments: { monitor_event_id: tenant.records.monitorevents.id },
    preferences: { engagement_id, kinds: [] },
  }[collection];
};

// Every operation on one tenant, as [method, path, body].
function operations(tenant) {
  const list = [['GET', tenant.base], ['GET', `${tenant.base}/audit`], ['GET', `${tenant.base}/export`],
    ['POST', `${tenant.base}/downloads`, { token: tenant.downloadToken }],
    ['DELETE', tenant.base, { confirm: tenant.id }], ['DELETE', `${tenant.base}/engagements/${tenant.records.engagements.id}`]];
  for (const collection of COLLECTIONS) {
    const item = `${tenant.base}/${collection}/${tenant.records[collection].id}`;
    list.push(['GET', `${tenant.base}/${collection}`], ['GET', item], ['POST', `${tenant.base}/${collection}`, createBody(tenant, collection)]);
    if (UPDATES[collection]) list.push(['PATCH', item, UPDATES[collection]]);
  }
  list.push(['PUT', `${tenant.base}/engagements/${tenant.records.engagements.id}/reviewers`, { reviewer_ids: [] }]);
  return list;
}

describe('tenant isolation', () => {
  let w, admin, reviewer, otherReviewer, a, b;
  before(async () => {
    w = world({ monitoring: true });
    ({ admin, reviewer, otherReviewer, a, b } = await w.twoTenants());
  });
  const snapshot = async tenant => {
    const all = {};
    for (const collection of COLLECTIONS) {
      all[collection] = (await w.ok('GET', `${tenant.base}/${collection}`, tenant.owner.token)).items;
    }
    return structuredClone(all);
  };

  test('every record matches its schema and every collection is covered', async () => {
    const records = await snapshot(a);
    const names = { memberships: 'membership', engagements: 'engagement', consents: 'consent', revisions: 'revision', profiles: 'profile',
      evidence: 'evidence', reviews: 'review', remediations: 'remediation', subscriptions: 'subscription', grants: 'grant', retests: 'retest',
      monitorevents: 'monitorevent', acknowledgments: 'acknowledgment', preferences: 'preference', audit: 'audit' };
    records.audit = (await w.ok('GET', `${a.base}/audit`, a.owner.token)).items;
    for (const [collection, items] of Object.entries(records)) {
      assert.ok(items.length, collection);
      for (const item of items) assert.ok(valid(schema.$defs[names[collection]], item), `${collection} ${JSON.stringify(item)}`);
    }
    assert.ok(valid(schema.$defs.organization, await w.ok('GET', a.base, a.owner.token)));
    const recorded = Object.keys(schema.$defs).filter(n => !/_(create|update|confirm|delete)$/.test(n));
    // Deletion records are outside any organization; retention.test.mjs checks them.
    assert.deepEqual(recorded.sort(), ['deletion', 'organization', ...Object.values(names)].sort());
  });

  test('no role of one tenant can reach anything of another', async () => {
    const before = await snapshot(a);
    for (const [who, user] of [['owner', b.owner], ['member', b.writer], ['viewer', b.viewer], ['reviewer', otherReviewer]]) {
      for (const [method, path, body] of operations(a)) {
        const [status, payload] = await w.call(method, path, user.token, body);
        assert.deepEqual([status, payload], [404, { error: 'not found' }], `${who} ${method} ${path}`);
      }
    }
    assert.deepEqual(await snapshot(a), before);
  });

  test('another tenant’s identifiers do not resolve inside your own', async () => {
    const before = await snapshot(a);
    for (const collection of COLLECTIONS) {
      const path = `${b.base}/${collection}/${a.records[collection].id}`;
      assert.equal((await w.call('GET', path, b.owner.token))[0], 404, collection);
      if (UPDATES[collection] && collection !== 'subscriptions') {
        assert.equal((await w.call('PATCH', path, b.owner.token, UPDATES[collection]))[0], 404, collection);
      }
    }
    // References in a new record: each foreign identifier in turn, the rest valid.
    for (const [collection, user, field, source] of [
      ['consents', b.owner, 'engagement_id', 'engagements'], ['revisions', b.writer, 'engagement_id', 'engagements'],
      ['profiles', b.writer, 'engagement_id', 'engagements'], ['evidence', b.writer, 'engagement_id', 'engagements'],
      ['evidence', b.writer, 'revision_id', 'revisions'], ['evidence', b.writer, 'profile_record_id', 'profiles'],
      ['reviews', otherReviewer, 'evidence_id', 'evidence'], ['remediations', b.writer, 'review_id', 'reviews'],
    ]) {
      const body = { ...createBody(b, collection), [field]: a.records[source].id };
      assert.equal((await w.call('POST', `${b.base}/${collection}`, user.token, body))[0], 404, `${collection}.${field}`);
    }
    assert.equal((await w.call('PUT', `${b.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [] }))[0], 404);
    assert.deepEqual(await snapshot(a), before);
  });

  test('the same address in two tenants is two unrelated accounts', async () => {
    assert.notEqual(a.owner.id, b.owner.id);
    const [status] = await w.call('GET', a.base, b.owner.token);
    assert.equal(status, 404);
  });

  test('a refused cross-tenant request is recorded in the caller’s own audit only', async () => {
    await w.call('GET', `${a.base}/evidence`, b.viewer.token);
    const mine = (await w.ok('GET', `${b.base}/audit`, b.owner.token)).items.at(-1);
    assert.deepEqual([mine.actor_id, mine.outcome, mine.resource_type], [b.viewer.id, 'denied', 'evidence']);
    const theirs = JSON.stringify((await w.ok('GET', `${a.base}/audit`, a.owner.token)).items);
    assert.ok(!theirs.includes(b.viewer.id) && !theirs.includes(b.owner.id));
  });

  // Within one organization: which collections each role may list and create.
  test('roles get least privilege', async () => {
    const probe = async (user, method, collection) => (await w.call(method, `${a.base}/${collection}`, user.token,
      method === 'POST' ? {} : undefined))[0];
    const allowed = async (user, method) => {
      const out = [];
      for (const collection of [...COLLECTIONS, 'audit']) {
        if (collection === 'audit' && method === 'POST') continue;
        // An empty body is refused as invalid only after authorization passes.
        const status = await probe(user, method, collection);
        assert.ok([200, 400, 403, 404].includes(status), `${method} ${collection} ${status}`);
        if (status === 200 || status === 400) out.push(collection);
      }
      return out;
    };
    const shared = ['engagements', 'consents', 'revisions', 'profiles', 'evidence', 'reviews', 'remediations'];
    const after = ['retests', 'monitorevents', 'acknowledgments', 'preferences']; // listed after subscriptions and grants
    const work = ['engagements', 'revisions', 'profiles', 'evidence', 'remediations'];
    for (const [who, user, read, create] of [
      ['owner', a.owner, ['memberships', ...shared, 'subscriptions', 'grants', ...after, 'audit'], ['memberships', 'engagements', 'consents', 'revisions', 'profiles', 'evidence', 'remediations', 'grants', 'monitorevents', 'acknowledgments', 'preferences']],
      ['member', a.writer, [...shared, ...after], [...work, 'grants', 'monitorevents', 'acknowledgments', 'preferences']],
      ['viewer', a.viewer, [...shared, ...after], ['grants', 'preferences']],
      ['reviewer', reviewer, ['engagements', 'revisions', 'profiles', 'evidence', 'reviews', 'remediations', 'retests'], ['reviews', 'grants', 'retests']],
      ['admin', admin, ['subscriptions', 'audit'], ['memberships', 'subscriptions']],
    ]) {
      assert.deepEqual(await allowed(user, 'GET'), read, `${who} read`);
      assert.deepEqual(await allowed(user, 'POST'), create, `${who} create`);
    }
  });

  test('staff administrators seat only a first owner and read no engagement data', async () => {
    const add = role => w.call('POST', `${a.base}/memberships`, admin.token, { email: 'extra@tenant.test', role });
    assert.equal((await add('owner'))[0], 403);
    assert.equal((await add('member'))[0], 403);
    for (const collection of ['engagements', 'evidence', 'reviews', 'consents', 'memberships']) {
      assert.equal((await w.call('GET', `${a.base}/${collection}/${a.records[collection].id}`, admin.token))[0], 403, collection);
    }
  });

  test('a reviewer sees one assigned engagement only while consent stands', async () => {
    const second = await w.ok('POST', `${a.base}/engagements`, a.owner.token, createBody(a, 'engagements'));
    await w.ok('PATCH', `${a.base}/engagements/${second.id}`, a.owner.token, { status: 'active' });
    const get = id => w.call('GET', `${a.base}/engagements/${id}`, reviewer.token);
    assert.equal((await get(second.id))[0], 404);
    const items = (await w.ok('GET', `${a.base}/engagements`, reviewer.token)).items;
    assert.deepEqual(items.map(e => e.id), [a.records.engagements.id]);
    assert.equal((await w.call('PUT', `${a.base}/engagements/${second.id}/reviewers`, admin.token, { reviewer_ids: [reviewer.id] }))[0], 409);
    assert.equal((await w.call('PUT', `${a.base}/engagements/${a.records.engagements.id}/reviewers`, admin.token, { reviewer_ids: [a.owner.id] }))[0], 400);
    await w.ok('PATCH', `${a.base}/consents/${a.reviewConsent.id}`, a.owner.token, { status: 'revoked' });
    for (const collection of ['engagements', 'evidence', 'reviews']) {
      assert.equal((await w.call('GET', `${a.base}/${collection}/${a.records[collection].id}`, reviewer.token))[0], 404, collection);
    }
  });

  test('evidence needs an open engagement and consent in force', async () => {
    const post = () => w.call('POST', `${b.base}/evidence`, b.writer.token, createBody(b, 'evidence'));
    await w.ok('PATCH', `${b.base}/consents/${b.records.consents.id}`, b.owner.token, { status: 'revoked' });
    assert.deepEqual(await post(), [409, { error: 'no import consent in force' }]);
    await w.ok('PATCH', `${b.base}/engagements/${b.records.engagements.id}`, b.owner.token, { status: 'closed' });
    assert.deepEqual(await post(), [409, { error: 'engagement is not open' }]);
  });

  test('there is no route that starts a job or stores an artifact', async () => {
    for (const path of ['jobs', 'runs', 'campaigns', 'scans', 'artifacts']) {
      assert.equal((await w.call('POST', `${a.base}/${path}`, a.owner.token, {}))[0], 404, path);
    }
  });
});
