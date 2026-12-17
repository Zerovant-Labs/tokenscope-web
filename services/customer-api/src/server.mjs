// A06: the customer control plane. Loopback only, synthetic data only, and it
// starts no jobs. Records are in memory; encrypted artifacts and the audit trail
// are files under one local data directory.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createArtifactAccess, createArtifactStore, IntegrityError, MAX_ARTIFACT_BYTES } from './artifact-access.mjs';
import { createAuditTrail } from './audit-events.mjs';
import { consentActive, decide, reviewable, roleIn } from './authorization.mjs';
import { AuthError, createIdentity, newId, POLICY } from './identity.mjs';
import { countRecords, deleteEngagement, dueForDeletion, exportOrganization, retentionPolicy } from './retention.mjs';

export const schema = JSON.parse(readFileSync(new URL('../schemas/customer-metadata-v1.json', import.meta.url), 'utf8'));

/* ---- Schema validation, for the keywords this schema uses ------------ */
const KEYWORDS = new Set(['type', 'enum', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems',
  'uniqueItems', 'required', 'properties', 'additionalProperties', 'minProperties']);
for (const [name, definition] of Object.entries(schema.$defs)) {
  (function check(node) {
    for (const key of Object.keys(node)) if (!KEYWORDS.has(key)) throw new Error(`${name}: unsupported schema keyword ${key}`);
    Object.values(node.properties || {}).forEach(check);
    if (node.items) check(node.items);
  })(definition);
}
const typeOf = v => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isSafeInteger(v) ? 'integer' : typeof v;
export function valid(node, value) {
  const type = typeOf(value);
  if (![node.type].flat().includes(type)) return false;
  if (node.enum && !node.enum.includes(value)) return false;
  if (type === 'string') {
    return value.length >= (node.minLength ?? 0) && value.length <= (node.maxLength ?? 256)
      && (!node.pattern || new RegExp(node.pattern).test(value));
  }
  if (type === 'integer') return value >= (node.minimum ?? -Infinity) && value <= (node.maximum ?? Infinity);
  if (type === 'array') {
    return value.length <= node.maxItems && (!node.uniqueItems || new Set(value).size === value.length)
      && value.every(item => valid(node.items, item));
  }
  if (type === 'object') {
    const keys = Object.keys(value);
    return keys.length >= (node.minProperties ?? 0) && node.required.every(key => Object.hasOwn(value, key))
      && keys.every(key => Object.hasOwn(node.properties, key) && valid(node.properties[key], value[key]));
  }
  return true;
}

/* ---- Service --------------------------------------------------------- */
const COLLECTIONS = { memberships: 'membership', engagements: 'engagement', consents: 'consent', revisions: 'revision',
  profiles: 'profile', evidence: 'evidence', reviews: 'review', remediations: 'remediation', subscriptions: 'subscription', grants: 'grant', audit: 'audit' };
const PREFIX = { membership: 'mem', engagement: 'eng', consent: 'con', revision: 'rev', profile: 'prf', evidence: 'evd',
  review: 'rvw', remediation: 'rem', subscription: 'sub', grant: 'grt' };
const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const stop = (status, message) => { throw new HttpError(status, message); };
const notFound = () => stop(404, 'not found');

export function createService({ now = Date.now, deliver, maxThrottled, maxOrganizationBytes, dataDir, retention } = {}) {
  const periods = retentionPolicy(retention);
  const directory = dataDir ?? mkdtempSync(join(tmpdir(), 'customer-api-'));
  const identity = createIdentity({ now, deliver, maxThrottled, observe });
  // Every record lives in its organization's bucket and is looked up only there,
  // so a reference to another organization's record cannot resolve.
  const organizations = new Map();

  const access = createArtifactAccess({ now });
  const artifacts = createArtifactStore({ dir: join(directory, 'artifacts'), now, maxOrganizationBytes });
  const trail = createAuditTrail({ dir: join(directory, 'audit'), now, newId });
  // What was deleted, by identifier and count only. It outlives the organization.
  const deletions = [];
  // Once an event cannot be written, nothing more is done: no unrecorded work.
  let unrecorded = false;
  function record(chain, event) {
    try {
      trail.record(chain, event);
    } catch (error) {
      unrecorded = true;
      throw error;
    }
  }
  const audit = (bucket, principal, action, type, id, outcome, engagementId) =>
    record(bucket.record.id, { principal, action, type, id, engagementId, outcome });
  // An engagement is named only if it is one of this organization's.
  const known = (bucket, id) => bucket.engagement.has(id) ? id : null;

  /*
   * Refusals that cost a caller nothing to repeat (throttled attempts, and ones
   * that match no account or session) are counted and written as one event a
   * minute, so a flood is on record without writing a line for each attempt.
   */
  const refused = new Map();
  let flushed = now();
  function flush() {
    flushed = now();
    for (const [key, entry] of refused) {
      refused.delete(key);
      record(entry.chain, entry);
    }
  }
  function tally(chain, type, realm) {
    const key = `${chain} ${type} ${realm}`;
    const entry = refused.get(key) || { chain, type, realm, action: 'authenticate', outcome: 'denied', count: 0 };
    entry.count += 1;
    refused.set(key, entry);
  }

  // Sign-ins, recovery, enrollment, sign-out and operator reset.
  function observe({ kind, accountId, organizationId, outcome, throttled }) {
    const chain = organizations.has(organizationId) ? organizationId : 'system';
    const realm = organizationId ? 'customer' : 'staff';
    if (throttled) return tally(chain, 'throttled', realm);
    if (outcome === 'denied' && !accountId) return tally(chain, kind, realm);
    const action = kind === 'signout' || kind === 'reset' ? kind : 'authenticate';
    record(chain, { principal: { accountId }, realm, action, type: kind === 'signout' || kind === 'reset' ? 'session' : kind, outcome });
  }

  function authorize(principal, bucket, type, action, engagementId, operation = action) {
    const decision = decide({ principal, bucket, type, action, engagementId, at: now() });
    if (decision === 'allow') return;
    // A customer's denial is recorded in the customer's own organization, so no
    // account identifier crosses a tenant boundary.
    const home = principal.realm === 'customer' ? organizations.get(principal.organizationId) : bucket;
    if (home) audit(home, principal, operation, type, null, 'denied', known(home, engagementId));
    if (decision === 'hidden') notFound();
    stop(403, 'not permitted');
  }
  // An authorized operation that a rule then refuses is recorded as rejected.
  function attempt(principal, bucket, action, type, id, engagementId, run) {
    try {
      return run();
    } catch (error) {
      if (error instanceof HttpError) audit(bucket, principal, action, type, id, 'rejected', known(bucket, engagementId));
      throw error;
    }
  }

  function createOrganization(principal, body) {
    if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
    const record = { id: newId('org'), created_at: now(), name: body.name };
    const bucket = { record, audit: [] };
    for (const type of Object.values(COLLECTIONS)) if (type !== 'audit') bucket[type] = new Map();
    organizations.set(record.id, bucket);
    audit(bucket, principal, 'create', 'organization', record.id, 'allowed');
    return record;
  }

  function invite(principal, bucket, body) {
    // Staff may seat only the first owner. After that the organization manages itself.
    const owners = [...bucket.membership.values()].filter(m => m.role === 'owner' && m.status === 'active');
    if (principal.realm === 'staff' && (body.role !== 'owner' || owners.length)) stop(403, 'not permitted');
    if ([...bucket.membership.values()].some(m => m.email === body.email && m.status === 'active')) stop(409, 'already a member');
    const accountId = identity.invite({ organizationId: bucket.record.id, email: body.email });
    if (!accountId) stop(409, 'already a member');
    return { account_id: accountId, email: body.email, role: body.role, status: 'active' };
  }

  function engagementFor(bucket, id) {
    return bucket.engagement.get(id) || notFound();
  }
  // Records are imported only into an engagement that is open now.
  function openEngagement(bucket, id) {
    const engagement = engagementFor(bucket, id);
    if (engagement.status !== 'active' || now() < engagement.not_before || now() >= engagement.not_after) stop(409, 'engagement is not open');
    return engagement;
  }
  const inEngagement = (map, id, engagementId) => map.get(id)?.engagement_id === engagementId ? map.get(id) : notFound();

  const PREPARE = {
    membership: invite,
    engagement: (principal, bucket, body) => {
      if (body.not_after <= body.not_before) stop(400, 'invalid window');
      return { ...body, status: 'draft', reviewer_ids: [], closed_at: null };
    },
    consent: (principal, bucket, body) => {
      engagementFor(bucket, body.engagement_id);
      if (body.expires_at <= now()) stop(400, 'consent already expired');
      return { ...body, status: 'active' };
    },
    revision: (principal, bucket, body) => (openEngagement(bucket, body.engagement_id), body),
    profile: (principal, bucket, body) => (openEngagement(bucket, body.engagement_id), body),
    evidence: (principal, bucket, body) => {
      openEngagement(bucket, body.engagement_id);
      if (!consentActive(bucket, body.engagement_id, 'import_evidence', now())) stop(409, 'no import consent in force');
      inEngagement(bucket.revision, body.revision_id, body.engagement_id);
      if (body.profile_record_id) inEngagement(bucket.profile, body.profile_record_id, body.engagement_id);
      return { ...body, profile_record_id: body.profile_record_id ?? null };
    },
    review: (principal, bucket, body) => {
      inEngagement(bucket.evidence, body.evidence_id, body.engagement_id);
      return { ...body, reviewer_id: principal.accountId };
    },
    remediation: (principal, bucket, body) => {
      inEngagement(bucket.review, body.review_id, body.engagement_id);
      return { ...body, status: 'open' };
    },
    subscription: (principal, bucket, body) => ({ ...body, status: 'active' }),
  };

  function create(principal, bucket, type, body) {
    authorize(principal, bucket, type, 'create', body.engagement_id);
    return attempt(principal, bucket, 'create', type, null, body.engagement_id, () => {
      const made = { id: newId(PREFIX[type]), organization_id: bucket.record.id, created_at: now(), ...PREPARE[type](principal, bucket, body) };
      bucket[type].set(made.id, made);
      audit(bucket, principal, 'create', type, made.id, 'allowed', type === 'engagement' ? made.id : made.engagement_id);
      return made;
    });
  }

  const engagementOf = (type, item) => type === 'engagement' ? item.id : item.engagement_id;

  function list(principal, bucket, type) {
    authorize(principal, bucket, type, 'read', undefined, 'list');
    if (type === 'grant') access.sweep(bucket);
    let items = [...bucket[type].values()];
    if (roleIn(principal, bucket) === 'staff_reviewer') {
      items = items.filter(r => reviewable(bucket, engagementOf(type, r), principal.accountId, now()));
    }
    audit(bucket, principal, 'list', type, null, 'allowed');
    return items;
  }

  // The events and whether the chain still verifies; reading it is itself recorded.
  function history(principal, bucket) {
    authorize(principal, bucket, 'audit', 'read', undefined, 'list');
    flush();
    const { items, integrity } = trail.read(bucket.record.id);
    audit(bucket, principal, 'list', 'audit', null, 'allowed');
    return { items, integrity };
  }

  function find(principal, bucket, type, id, action) {
    // Decide on the organization first, so an outsider cannot probe identifiers.
    authorize(principal, bucket, type, action);
    const item = bucket[type].get(id) || notFound();
    authorize(principal, bucket, type, action, engagementOf(type, item));
    return item;
  }

  function read(principal, bucket, type, id) {
    const item = find(principal, bucket, type, id, 'read');
    audit(bucket, principal, 'read', type, id, 'allowed', engagementOf(type, item));
    return item;
  }

  function update(principal, bucket, type, id, body) {
    const item = find(principal, bucket, type, id, 'update');
    return attempt(principal, bucket, 'update', type, id, engagementOf(type, item), () => {
      if (type === 'membership') {
        if (item.status === 'revoked') stop(409, 'membership is revoked');
        const losesOwner = item.role === 'owner' && (body.status === 'revoked' || (body.role && body.role !== 'owner'));
        // Another owner counts only once they can sign in.
        const another = [...bucket.membership.values()].some(m => m.id !== item.id && m.role === 'owner'
          && m.status === 'active' && identity.isActive(m.account_id));
        if (losesOwner && !another) stop(409, 'the last usable owner cannot be removed');
        if (body.status === 'revoked') identity.disable(item.account_id);
      }
      if (type === 'engagement' && item.status === 'closed') stop(409, 'engagement is closed');
      if (type === 'grant' && item.status !== 'active') stop(409, 'grant is no longer active');
      Object.assign(item, body);
      if (type === 'engagement' && body.status === 'closed') item.closed_at = now();
      audit(bucket, principal, 'update', type, id, 'allowed', engagementOf(type, item));
      return item;
    });
  }

  // Answers with the assignment only: a staff administrator reads no engagement.
  function assignReviewers(principal, bucket, id, body) {
    authorize(principal, bucket, 'reviewers', 'update');
    const engagement = engagementFor(bucket, id);
    return attempt(principal, bucket, 'update', 'reviewers', id, id, () => {
      if (body.reviewer_ids.length && !consentActive(bucket, id, 'staff_review', now())) stop(409, 'no review consent in force');
      if (!body.reviewer_ids.every(identity.isReviewer)) stop(400, 'not an active reviewer');
      engagement.reviewer_ids = [...body.reviewer_ids];
      audit(bucket, principal, 'update', 'reviewers', id, 'allowed', id);
      return { id, reviewer_ids: engagement.reviewer_ids };
    });
  }

  /* ---- O15: download grants ------------------------------------------ */
  // Evidence the principal may read now, under import consent still in force.
  function fetchable(principal, bucket, evidenceId) {
    const evidence = bucket.evidence.get(evidenceId) || notFound();
    authorize(principal, bucket, 'evidence', 'read', evidence.engagement_id);
    return evidence;
  }
  const consented = (bucket, evidence) => consentActive(bucket, evidence.engagement_id, 'import_evidence', now());

  function upload(principal, bucket, id, bytes) {
    authorize(principal, bucket, 'content', 'create', undefined, 'upload');
    const evidence = bucket.evidence.get(id) || notFound();
    return attempt(principal, bucket, 'upload', 'content', id, evidence.engagement_id, () => {
      openEngagement(bucket, evidence.engagement_id);
      if (!consented(bucket, evidence)) stop(409, 'no import consent in force');
      if (artifacts.has(id)) stop(409, 'content is already stored');
      if (!Buffer.isBuffer(bytes)) stop(415, 'send application/octet-stream');
      if (bytes.length > MAX_ARTIFACT_BYTES) stop(413, 'request too large');
      if (!artifacts.matches(evidence, bytes)) stop(400, 'content does not match the recorded size and digest');
      if (!artifacts.fits(bucket.record.id, bytes.length)) stop(409, 'storage quota reached');
      artifacts.put(evidence, bytes);
      audit(bucket, principal, 'upload', 'content', id, 'allowed', evidence.engagement_id);
      return { evidence_id: id, size_bytes: bytes.length, content: 'stored' };
    });
  }

  function removeContent(principal, bucket, id) {
    authorize(principal, bucket, 'data', 'delete');
    const evidence = bucket.evidence.get(id) || notFound();
    return attempt(principal, bucket, 'delete', 'content', id, evidence.engagement_id, () => {
      if (!artifacts.destroy(id)) stop(409, 'no content stored');
      audit(bucket, principal, 'delete', 'content', id, 'allowed', evidence.engagement_id);
    });
  }

  function grant(principal, bucket, body) {
    const evidence = fetchable(principal, bucket, body.evidence_id);
    return attempt(principal, bucket, 'create', 'grant', null, evidence.engagement_id, () => {
      if (!consented(bucket, evidence)) stop(409, 'no import consent in force');
      if (!artifacts.has(evidence.id)) stop(409, 'no content stored');
      const { grant: made, token } = access.issue(bucket, principal.accountId, evidence, newId(PREFIX.grant));
      audit(bucket, principal, 'create', 'grant', made.id, 'allowed', made.engagement_id);
      return { ...made, token };
    });
  }

  // Everything is checked again here: a grant gives nothing that has since been withdrawn.
  function redeem(principal, bucket, body) {
    authorize(principal, bucket, 'grant', 'create', undefined, 'redeem');
    const held = access.find(bucket, principal.accountId, body.token) || notFound();
    const evidence = fetchable(principal, bucket, held.evidence_id);
    const rejected = () => audit(bucket, principal, 'redeem', 'grant', held.id, 'rejected', held.engagement_id);
    if (!consented(bucket, evidence) || !artifacts.has(evidence.id)) {
      rejected();
      notFound();
    }
    access.consume(held);
    let bytes;
    try {
      bytes = artifacts.get(evidence);
    } catch (error) {
      if (!(error instanceof IntegrityError)) throw error;
      rejected();
      stop(409, error.message);
    }
    audit(bucket, principal, 'redeem', 'grant', held.id, 'allowed', held.engagement_id);
    return bytes;
  }

  /* ---- O16: export, deletion and expiry ------------------------------ */
  function exportData(principal, bucket) {
    authorize(principal, bucket, 'export', 'read', undefined, 'export');
    flush();
    const contents = [...bucket.evidence.values()].filter(e => artifacts.has(e.id)).map(evidence => {
      try {
        return { evidence_id: evidence.id, content_base64: artifacts.get(evidence).toString('base64') };
      } catch (error) {
        if (!(error instanceof IntegrityError)) throw error;
        audit(bucket, principal, 'export', 'content', evidence.id, 'rejected', evidence.engagement_id);
        return { evidence_id: evidence.id, error: error.message };
      }
    });
    audit(bucket, principal, 'export', 'export', null, 'allowed');
    return { ...exportOrganization(bucket, now()), artifacts: contents, audit: trail.read(bucket.record.id) };
  }

  function tombstone(principal, bucket, scope, engagementId, removed) {
    deletions.push({ id: newId('del'), organization_id: bucket.record.id, created_at: now(),
      actor_id: principal?.accountId ?? null, scope, engagement_id: engagementId, removed,
      audit_head: trail.read(bucket.record.id).integrity.head });
  }

  // Destroys the stored bytes before the records that name them.
  function erase(bucket, engagementId) {
    for (const evidence of bucket.evidence.values()) {
      if (evidence.engagement_id === engagementId) artifacts.destroy(evidence.id);
    }
    return deleteEngagement(bucket, engagementId);
  }

  function removeEngagement(principal, bucket, id) {
    authorize(principal, bucket, 'data', 'delete');
    const engagement = engagementFor(bucket, id);
    return attempt(principal, bucket, 'delete', 'engagement', id, id, () => {
      if (engagement.status !== 'closed') stop(409, 'close the engagement first');
      // Recorded while the engagement still exists to be named.
      audit(bucket, principal, 'delete', 'engagement', id, 'allowed', id);
      tombstone(principal, bucket, 'engagement', id, erase(bucket, id));
    });
  }

  function removeOrganization(principal, bucket, body) {
    authorize(principal, bucket, 'data', 'delete');
    return attempt(principal, bucket, 'delete', 'organization', bucket.record.id, null, () => {
      if (body.confirm !== bucket.record.id) stop(400, 'confirmation does not match');
      if ([...bucket.engagement.values()].some(e => e.status === 'active')) stop(409, 'close every engagement first');
      flush();
      // The organization's audit chain stays: it holds identifiers only.
      audit(bucket, principal, 'delete', 'organization', bucket.record.id, 'allowed');
      record('system', { principal, action: 'delete', type: 'organization', id: bucket.record.id, outcome: 'allowed' });
      for (const id of bucket.evidence.keys()) artifacts.destroy(id);
      // Revoked members' accounts are removed too.
      for (const member of bucket.membership.values()) identity.remove(member.account_id);
      tombstone(principal, bucket, 'organization', null, countRecords(bucket));
      organizations.delete(bucket.record.id);
    });
  }

  // Runs before every request and on the server's timer. With no periods
  // configured, which is the default, it removes nothing.
  function purge() {
    const purged = (bucket, type, id, engagementId) =>
      record(bucket.record.id, { realm: 'system', action: 'purge', type, id, engagementId, outcome: 'allowed' });
    for (const bucket of organizations.values()) {
      for (const id of dueForDeletion(bucket, now(), periods.closedEngagementMs)) {
        purged(bucket, 'engagement', id, id);
        tombstone(null, bucket, 'engagement', id, erase(bucket, id));
      }
      if (periods.artifactMs === undefined) continue;
      for (const id of artifacts.storedBy(bucket.record.id, now() - periods.artifactMs)) {
        purged(bucket, 'content', id, bucket.evidence.get(id)?.engagement_id);
        artifacts.destroy(id);
      }
    }
  }

  function tick() {
    if (unrecorded) return;
    purge();
    if (now() - flushed >= 60_000) flush();
  }

  /* ---- Routing ------------------------------------------------------- */
  const PUBLIC = {
    '/v1/sessions': ['session_create', async (b, source) => {
      const session = await identity.login(b, source);
      const bucket = organizations.get(b.organization_id);
      if (bucket) audit(bucket, { accountId: session.account_id, realm: 'customer' }, 'create', 'session', null, 'allowed');
      return session;
    }],
    '/v1/staff/sessions': ['staff_session_create', (b, source) => identity.login(b, source)],
    '/v1/enrollments': ['enrollment_create', b => identity.enroll(b)],
    '/v1/enrollments/confirm': ['enrollment_confirm', b => identity.confirm(b)],
    '/v1/recoveries': ['recovery_create', (b, source) => identity.recover(b, source)],
  };

  async function handle({ method, path, token, body, source }) {
    const checked = name => valid(schema.$defs[name], body) ? body : stop(400, 'invalid request');
    if (unrecorded) stop(503, 'the audit trail cannot be written');
    tick();
    if (method === 'POST' && Object.hasOwn(PUBLIC, path)) {
      const [shape, run] = PUBLIC[path];
      return [201, await run(checked(shape), source)];
    }
    const principal = identity.authenticate(token);
    if (!principal) {
      tally('system', 'token', 'customer');
      stop(401, 'authentication required');
    }
    if (method === 'DELETE' && path === '/v1/session') {
      identity.logout(token);
      return [204];
    }
    if (method === 'POST' && path === '/v1/organizations') return [201, createOrganization(principal, checked('organization_create'))];
    // Events outside any organization, and what has been deleted: staff administrators only.
    const retained = /^\/v1\/deletions\/(del_[0-9a-f]{16})\/audit$/.exec(path);
    if (method === 'GET' && (path === '/v1/audit' || path === '/v1/deletions' || retained)) {
      if (principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      flush();
      const chain = retained ? (deletions.find(d => d.id === retained[1]) || notFound()).organization_id : 'system';
      const payload = path === '/v1/deletions' ? { items: structuredClone(deletions) } : trail.read(chain);
      record('system', { principal, action: 'list', type: path === '/v1/deletions' ? 'deletion' : 'audit', outcome: 'allowed' });
      return [200, payload];
    }
    const match = /^\/v1\/organizations\/(org_[0-9a-f]{16})(?:\/([a-z]+)(?:\/([a-z]{3}_[0-9a-f]{16})(\/reviewers|\/content)?)?)?$/.exec(path) || notFound();
    const [, organizationId, collection, id, part] = match;
    const bucket = organizations.get(organizationId);
    if (!collection) {
      if (method === 'DELETE') {
        authorize(principal, bucket, 'data', 'delete');
        removeOrganization(principal, bucket, checked('organization_delete'));
        return [204];
      }
      if (method !== 'GET') notFound();
      authorize(principal, bucket, 'organization', 'read');
      audit(bucket, principal, 'read', 'organization', organizationId, 'allowed');
      return [200, bucket.record];
    }
    if (collection === 'export' && !id && method === 'GET') return [200, exportData(principal, bucket)];
    if (collection === 'downloads' && !id && method === 'POST') {
      authorize(principal, bucket, 'grant', 'create', undefined, 'redeem');
      return [200, redeem(principal, bucket, checked('download_create'))];
    }
    const type = Object.hasOwn(COLLECTIONS, collection) ? COLLECTIONS[collection] : notFound();
    if (part === '/content') {
      if (type !== 'evidence') notFound();
      if (method === 'PUT') return [201, upload(principal, bucket, id, body)];
      if (method !== 'DELETE') notFound();
      removeContent(principal, bucket, id);
      return [204];
    }
    if (part) {
      if (method !== 'PUT' || type !== 'engagement') notFound();
      return [200, assignReviewers(principal, bucket, id, checked('reviewers_update'))];
    }
    if (method === 'GET' && type === 'audit') return [200, id ? notFound() : history(principal, bucket)];
    if (method === 'GET') return [200, id ? read(principal, bucket, type, id) : { items: list(principal, bucket, type) }];
    // Authorization precedes validation, so an outsider learns nothing from either.
    if (method === 'POST' && !id && type !== 'audit') {
      authorize(principal, bucket, type, 'create');
      const input = checked(`${type}_create`);
      return [201, type === 'grant' ? grant(principal, bucket, input) : create(principal, bucket, type, input)];
    }
    if (method === 'DELETE' && id && type === 'engagement') {
      removeEngagement(principal, bucket, id);
      return [204];
    }
    if (method === 'PATCH' && id && schema.$defs[`${type}_update`]) {
      authorize(principal, bucket, type, 'update');
      return [200, update(principal, bucket, type, id, checked(`${type}_update`))];
    }
    notFound();
  }

  function close() {
    if (!unrecorded) flush();
    artifacts.close();
    if (!dataDir) rmSync(directory, { recursive: true, force: true });
  }

  return { identity, handle, purge, tick, close, dataDir: directory };
}

/* ---- HTTP ------------------------------------------------------------ */
async function readBody(request, limit, contentType) {
  if (Number(request.headers['content-length']) > limit) stop(413, 'request too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) stop(413, 'request too large');
    chunks.push(chunk);
  }
  if (!size) return undefined;
  if (!contentType.test(request.headers['content-type'] || '')) stop(415, 'unsupported content type');
  return Buffer.concat(chunks);
}
async function readJson(request) {
  const bytes = await readBody(request, MAX_BODY, /^application\/json\s*(;|$)/i);
  if (!bytes) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    stop(400, 'invalid request');
  }
}

export function createHttpServer(service) {
  // Expiry and cleanup also happen while no request arrives.
  const timer = setInterval(() => { service.identity.sweep(); service.tick(); }, POLICY.sweepMs).unref();
  return createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    let status;
    let payload;
    try {
      // A name other than loopback means a browser was led here, as by DNS rebinding.
      if (!/^(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/.test(request.headers.host || '')) stop(421, 'unknown host');
      const token = /^Bearer ([A-Za-z0-9_-]{1,128})$/.exec(request.headers.authorization || '')?.[1];
      const path = request.url.split('?', 1)[0];
      let body;
      if (request.method === 'PUT' && path.endsWith('/content')) {
        // Nothing large is read for a caller with no session.
        if (!service.identity.authenticate(token)) stop(401, 'authentication required');
        body = await readBody(request, MAX_ARTIFACT_BYTES, /^application\/octet-stream$/i);
      } else body = await readJson(request);
      [status, payload] = await service.handle({ method: request.method, path, token, body, source: request.socket.remoteAddress });
    } catch (error) {
      status = error instanceof AuthError ? 401 : error instanceof HttpError ? error.status : 500;
      payload = { error: status === 500 ? 'internal error' : error.message };
    }
    const bytes = Buffer.isBuffer(payload);
    response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(payload && { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json; charset=utf-8' }),
      ...(bytes && { 'Content-Disposition': 'attachment' }) });
    response.end(bytes ? payload : payload && JSON.stringify(payload));
  }).on('close', () => clearInterval(timer));
}

export const LOOPBACK = '127.0.0.1';

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const period = name => process.env[name] === undefined ? undefined : Number(process.env[name]);
  const service = createService({
    dataDir: process.env.CUSTOMER_API_DATA_DIR || fileURLToPath(new URL('../.data', import.meta.url)),
    retention: { closedEngagementMs: period('CUSTOMER_API_CLOSED_ENGAGEMENT_MS'), artifactMs: period('CUSTOMER_API_ARTIFACT_MS') },
  });
  createHttpServer(service).listen(41901, LOOPBACK,
    () => console.log(`Synthetic customer API on http://${LOOPBACK}:41901. No accounts exist; no invitation is delivered.`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { service.close(); process.exit(0); });
}
