// A06: the customer control plane. Loopback only, synthetic data only, and it
// starts no jobs. Records are in memory unless a record store is given (PostgreSQL,
// src/record-store.mjs), which they are written through to; encrypted artifacts and
// the audit trail are files under one local data directory.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOidcBoundary, OidcError } from './oidc.mjs';
import { directorySink, fileKeyProvider, outboxDelivery, recoverFromSink, resolveKeys, secretFile, shipBackup, tlsOptions, validateConfiguration } from './production.mjs';
import { openBaoKeyProvider, openBaoTransit, tokenFromFile } from './key-service.mjs';
import { s3CredentialsFromFile, s3Sink } from './s3-sink.mjs';
import { discoverIssuers } from './keycloak.mjs';
import { createArtifactAccess, createArtifactStore, IntegrityError, MAX_ARTIFACT_BYTES, MAX_ORGANIZATION_BYTES } from './artifact-access.mjs';
import { createAuditTrail } from './audit-events.mjs';
import { abandonInterruptedRestore, DEFAULT_BACKUP_MS, RESTORE_MARKER, dumpTrail, openBackup, RecoveryError, restoreTrail, sealBackup, writeBackup } from './recovery.mjs';
import { consentActive, decide, reviewable, roleIn } from './authorization.mjs';
import { clientSource, parseTrusted } from './source.mjs';
import { verifyEnvelope } from './signed-report.mjs';
import { secretFrom, ack, contentSha256, deliveryId, EVENT_SCHEMA, freshnessOf, RETEST_SCHEMA, signatureValid } from './monitor-receiver.mjs';
import { AuthError, createIdentity, newId, POLICY } from './identity.mjs';
import { connect as connectPostgres } from './postgres.mjs';
import { postgresRecordStore } from './record-store.mjs';
import { shipDatabaseBackup } from './db-backup.mjs';
import { compare as comparePilot, normalize as normalizePilot } from './pilot-report.mjs';
import { countRecords, deleteEngagement, dueForDeletion, exportOrganization, retentionPolicy } from './retention.mjs';

export { abandonInterruptedRestore };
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
  profiles: 'profile', evidence: 'evidence', reviews: 'review', remediations: 'remediation', subscriptions: 'subscription', grants: 'grant', retests: 'retest',
  monitorevents: 'monitorevent', acknowledgments: 'acknowledgment', preferences: 'preference', pilotreports: 'pilotreport', signersets: 'signerset', monitorsubscriptions: 'monitorsubscription', retestrequests: 'retestrequest', supportrequests: 'supportrequest', audit: 'audit' };
const PREFIX = { membership: 'mem', engagement: 'eng', consent: 'con', revision: 'rev', profile: 'prf', evidence: 'evd',
  review: 'rvw', remediation: 'rem', subscription: 'sub', grant: 'grt', retest: 'rts', monitorevent: 'mev', acknowledgment: 'ack', preference: 'ntf', pilotreport: 'plt', signerset: 'sgn', monitorsubscription: 'msb', retestrequest: 'rtq', supportrequest: 'sup' };
const MAX_BODY = 64 * 1024;
const SIGNED_BASIS = 'the signature verifies against a signers file this organization registered: the holder of a listed key signed these bytes. It does not show that the key belongs to a real publisher or that the report is right';
const STEP_UP = new Set(['export.read', 'data.delete', 'membership.create', 'membership.update', 'reviewers.update',
  'subscription.create', 'subscription.update']);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const stop = (status, message) => { throw new HttpError(status, message); };
// A response body that is text, not JSON (the metrics exposition).
class PlainText { constructor(text) { this.text = text; } }
const notFound = () => stop(404, 'not found');

export function createService({ now = Date.now, deliver, maxThrottled, maxOrganizationBytes = MAX_ORGANIZATION_BYTES, dataDir, retention, restore, audit: auditOptions = {}, oidc, keyService, recordStore, probes, monitorSecret,
  providerStatus = { source: 'not connected' } } = {}) {
  const periods = retentionPolicy(retention);
  const directory = dataDir ?? mkdtempSync(join(tmpdir(), 'customer-api-'));
  const identity = createIdentity({ now, deliver, maxThrottled, observe });
  // The OIDC boundary exists only when an operator configured issuers. Nonces are ours,
  // single use and short lived, so a token cannot be replayed or made for another login.
  const boundary = oidc?.issuers ? createOidcBoundary({ issuers: oidc.issuers, now }) : null;
  const nonces = new Map();
  const NONCE_MS = 5 * 60_000;
  const MAX_NONCES = 1000;
  function newNonce() {
    if (!boundary) notFound();
    for (const [key, expires] of nonces) if (now() >= expires) nonces.delete(key);
    if (nonces.size >= MAX_NONCES) stop(429, 'too many pending sign-ins');
    const nonce = randomBytes(24).toString('base64url');
    nonces.set(nonce, now() + NONCE_MS);
    return { nonce };
  }
  const refreshedAt = new Map();
  async function refreshKeys(token) {
    const issuer = boundary.issuerOf(token);
    if (!issuer || !oidc.refresh || now() - (refreshedAt.get(issuer) ?? -Infinity) < 60_000) return false;
    refreshedAt.set(issuer, now());
    try {
      boundary.replaceKeys(issuer, await oidc.refresh(issuer));
      return true;
    } catch {
      return false;
    }
  }
  async function oidcSession(body, source, organizationId) {
    if (!boundary) notFound();
    const live = nonces.get(body.nonce) > now();
    nonces.delete(body.nonce); // spent whether or not the token checks out
    let who;
    try {
      if (!live) throw new Error('nonce');
      try {
        who = boundary.verifyIdToken(body.id_token, { nonce: body.nonce });
      } catch (error) {
        // An issuer that rotated its keys: read them again, at most once a minute each, and try once more.
        if (!(error instanceof OidcError) || error.message !== 'unknown key' || !(await refreshKeys(body.id_token))) throw error;
        who = boundary.verifyIdToken(body.id_token, { nonce: body.nonce });
      }
    } catch {
      return identity.refuseOidc(organizationId, source);
    }
    // The issuer must be allowed to vouch for this realm and organization, whatever the account is linked to.
    if (!boundary.permits(who.issuer, { realm: organizationId ? 'customer' : 'staff', organizationId })) return identity.refuseOidc(organizationId, source);
    return identity.loginOidc({ organizationId, ...who }, source);
  }
  // Every record lives in its organization's bucket and is looked up only there,
  // so a reference to another organization's record cannot resolve.
  const organizations = new Map();

  const access = createArtifactAccess({ now });
  const artifacts = createArtifactStore({ dir: join(directory, 'artifacts'), now, maxOrganizationBytes, keyService });
  const auditDir = join(directory, 'audit');
  // Restoring writes the trail first, so the service continues it.
  const restored = restore && openBackup(restore.backup, restore.key);
  let replay = null;
  const marker = join(directory, RESTORE_MARKER);
  if (restored) {
    // A directory that already holds an audit trail is a live service's: never touched. One
    // that a restore began in and did not finish is marked, and must be abandoned on purpose.
    if (existsSync(marker)) throw new RecoveryError('an earlier restore here did not finish; abandon it first');
    if (existsSync(auditDir) && readdirSync(auditDir).length) throw new RecoveryError('the audit directory is not empty');
    writeFileSync(marker, 'restore in progress\n', { flag: 'wx', mode: 0o600 });
    replay = restoreTrail(auditDir, restored.trail, restore.survivingDataDir && join(restore.survivingDataDir, 'audit'), auditOptions.keys ?? auditOptions.key);
    if (!replay && !restore.acceptWithoutLedger) throw new RecoveryError('without the old ledger, later withdrawals are unknown');
  }
  // A restore is an explicit operator act, so it re-anchors the log it restored.
  const trail = createAuditTrail({ dir: auditDir, now, newId, ...auditOptions, resetAnchor: !!restored });
  const ledger = trail.ledger;
  // What was deleted, by identifier and count only. It outlives the organization.
  const deletions = [];
  // Once an event cannot be written, nothing more is done: no unrecorded work.
  let unrecorded = false;
  function record(chain, event) {
    keep(() => trail.record(chain, event));
  }
  // What a later restore must not undo.
  function withdraw(type, organizationId, fields) {
    keep(() => ledger.add({ type, organization_id: organizationId, ...fields }));
  }
  function keep(write) {
    try {
      write();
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
    if (outcome === 'allowed' && ['enrollment', 'recovery', 'reset'].includes(kind)) withdraw('credentials', organizationId, { id: accountId });
    record(chain, { principal: { accountId }, realm, action, type: kind === 'signout' || kind === 'reset' ? 'session' : kind, outcome });
  }

  function authorize(principal, bucket, type, action, engagementId, operation = action) {
    const decision = decide({ principal, bucket, type, action, engagementId, at: now() });
    if (decision === 'allow') {
      // Staff, and the customer actions that cannot be undone or that widen access, need
      // multi-factor assurance. A session without a recorded level is treated as having none.
      if ((principal.realm === 'staff' || STEP_UP.has(`${type}.${action}`)) && principal.assurance !== 'mfa') {
        const home = principal.realm === 'customer' ? organizations.get(principal.organizationId) : bucket;
        if (home) audit(home, principal, operation, type, null, 'denied', known(home, engagementId));
        stop(403, 'multi-factor assurance required');
      }
      return;
    }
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
    if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
    const record = { id: newId('org'), created_at: now(), name: body.name };
    const bucket = emptyBucket(record);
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

  const MAX_HISTORY = 200;
  const change = (principal, fix) => ({ at: now(), actor_id: principal.accountId, status: fix.status,
    assignee_id: fix.assignee_id, evidence_id: fix.evidence_id });
  // Only an active owner or member of this organization can be given the work.
  function assignable(bucket, accountId) {
    if (accountId && ![...bucket.membership.values()].some(m => m.account_id === accountId && m.status === 'active' && m.role !== 'viewer')) {
      stop(409, 'not an active owner or member');
    }
  }

  // A retest of a pilot finding is a new assessment: its evidence is a pilot report for a changed program digest, loaded after the
  // one that was reviewed. It cannot pass while that report still lists the finding. Not listing it is not proof of a fix: that
  // judgment stays with the reviewer, who gives a rationale.
  function pilotRetestRules(bucket, fix, body) {
    const reviewed = bucket.review.get(fix.review_id);
    if (!reviewed?.finding_key) return;
    const newer = [...bucket.pilotreport.values()].find(p => p.evidence_id === fix.evidence_id);
    if (!newer) stop(409, 'a retest of a pilot finding needs a pilot report as the fix evidence');
    const older = bucket.pilotreport.get(reviewed.pilot_report_id);
    if (!older || newer.created_at < older.created_at || newer.id === older.id) stop(409, 'the fix evidence must be a pilot report loaded after the one that was reviewed');
    if (newer.report.observed_program_sha256 === older.report.observed_program_sha256) stop(409, 'the fix evidence is a report for the same program digest; a retest needs a changed one');
    if (body.decision === 'passed' && newer.report.findings.some(f => f.key === reviewed.finding_key)) stop(409, 'that report still lists the finding, so it cannot pass');
  }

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
      // A severity without its reason is not a reviewed severity.
      if (Boolean(body.severity) !== Boolean(body.severity_rationale)) stop(400, 'give a severity and its rationale together');
      // A review of a finding of a loaded pilot report names both the report and the finding, and the report's own evidence.
      if (Boolean(body.pilot_report_id) !== Boolean(body.finding_key)) stop(400, 'name the pilot report and the finding together');
      if (body.pilot_report_id) {
        const loaded = inEngagement(bucket.pilotreport, body.pilot_report_id, body.engagement_id);
        if (loaded.evidence_id !== body.evidence_id) stop(400, 'the evidence is not that pilot report\'s');
        if (!loaded.report.findings.some(f => f.key === body.finding_key)) stop(404, 'the report has no such finding');
      }
      return { ...body, severity: body.severity ?? null, severity_rationale: body.severity_rationale ?? null, reviewer_id: principal.accountId };
    },
    remediation: (principal, bucket, body) => {
      const reviewed = inEngagement(bucket.review, body.review_id, body.engagement_id);
      // Only a confirmed finding goes to remediation; one that was not confirmed or needs more evidence returns to review.
      if (reviewed.finding_key && !['confirmed', 'confirmed_with_qualification'].includes(reviewed.disposition)) stop(409, 'only a confirmed finding is remediated');
      assignable(bucket, body.assignee_id);
      const made = { ...body, assignee_id: body.assignee_id ?? null, evidence_id: null, status: 'open' };
      return { ...made, history: [change(principal, made)] };
    },
    retest: (principal, bucket, body) => {
      const fix = inEngagement(bucket.remediation, body.remediation_id, body.engagement_id);
      if (fix.status !== 'fix_submitted' || !fix.evidence_id) stop(409, 'no submitted fix with evidence to retest');
      if (fix.history.length >= MAX_HISTORY) stop(409, 'history is full');
      pilotRetestRules(bucket, fix, body);
      // A failed retest reopens the fix; a passed one closes it.
      const status = { passed: 'closed', failed: 'open' }[body.decision];
      if (status) {
        fix.status = status;
        fix.history.push(change(principal, fix));
      }
      return { ...body, evidence_id: fix.evidence_id, reviewer_id: principal.accountId };
    },
    // WEB17: Scan's monitor events, imported as recorded. Nothing here polls, notifies or retests.
    monitorevent: (principal, bucket, body) => {
      openEngagement(bucket, body.engagement_id);
      // One Scan state file per engagement: its sequence numbers are unique within it.
      // The same event again is a repeat; anything else under that number conflicts and is refused, not dropped.
      const same = [...bucket.monitorevent.values()].find(m => m.engagement_id === body.engagement_id && m.event.sequence === body.event.sequence);
      if (same) stop(409, isDeepStrictEqual(same.event, body.event) ? 'event already imported' : 'conflicting event for this sequence');
      return { engagement_id: body.engagement_id, imported_by: principal.accountId, event: body.event };
    },
    // Which of Scan's monitor subscriptions delivers to this engagement. A subscription id belongs to one engagement of one organization.
    monitorsubscription: (principal, bucket, body) => {
      openEngagement(bucket, body.engagement_id);
      for (const other of organizations.values()) {
        if ([...other.monitorsubscription.values()].some(m => m.subscription === body.subscription)) stop(409, 'that subscription is already registered');
      }
      if ([...bucket.monitorsubscription.values()].some(m => m.engagement_id === body.engagement_id)) stop(409, 'this engagement already has a subscription');
      return { ...body, registered_by: principal.accountId };
    },
    // Signers the organization trusts for Scan's signed reports: Scan's signers file as it is, synthetic only. A key listed again in a
    // later set replaces the earlier entry, which is how a key is revoked.
    signerset: (principal, bucket, body) => {
      const { document } = body;
      if (document.synthetic !== true) stop(400, 'only a synthetic signers file is accepted');
      const ids = document.keys.map(k => k.key_id);
      if (new Set(ids).size !== ids.length) stop(400, 'a key id is listed twice');
      for (const key of document.keys) {
        if (key.not_after !== null && key.not_after < key.not_before) stop(400, `key ${key.key_id} ends before it starts`);
        try { createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key.public_key, 'hex')]), format: 'der', type: 'spki' }); } catch { stop(400, `key ${key.key_id} is not an Ed25519 public key`); }
      }
      return { document, registered_by: principal.accountId };
    },
    // A request for help: what the customer wrote, who wrote it, and nothing attached. Staff answer it; they gain no other access by it.
    supportrequest: (principal, bucket, body) => {
      if (body.engagement_id && !bucket.engagement.has(body.engagement_id)) stop(400, 'unknown engagement');
      return { ...body, status: 'open', response: null, requested_by: principal.accountId, answered_by: null, answered_at: null };
    },
    // Scan's pilot report, imported as recorded. Nothing here runs a scan, scores or retests; see src/pilot-report.mjs.
    pilotreport: (principal, bucket, body) => {
      const engagement = openEngagement(bucket, body.engagement_id);
      if (!consentActive(bucket, body.engagement_id, 'import_evidence', now())) stop(409, 'no import consent in force');
      if (!body.document === !body.signed_document) stop(400, 'give either a document or a signed_document');
      // A signed envelope is checked against the signers this organization registered; a failed one is refused, never kept as unauthenticated.
      let authenticity = { status: 'unauthenticated', basis: 'the report carries no signature or provenance: its origin is as stated by whoever loaded it' };
      let envelope = null;
      if (body.signed_document) {
        const verdict = verifyEnvelope(body.signed_document, signerKeys(bucket), Math.floor(now() / 1000));
        if (verdict.state === 'rejected') stop(422, `the signed report is rejected: ${verdict.reason}`);
        envelope = body.signed_document;
        authenticity = { status: 'authenticated', key_id: verdict.key_id, signer: verdict.signer, signed_at: verdict.signed_at, verified_at: now(), basis: SIGNED_BASIS };
      }
      const { report, digest, error } = normalizePilot(envelope ? envelope.payload : body.document);
      if (error) stop(400, error);
      if (report.scope.program_id !== engagement.target_program_id) stop(409, 'the report is for a different program than the engagement');
      if (!report.scan_matches_scope) stop(409, 'the report\'s saved scan is not of the scoped program');
      if (!report.observed_program_sha256) stop(409, 'the report has no observed program digest, so it cannot be tied to a registered revision');
      const revision = [...bucket.revision.values()].find(r => r.engagement_id === engagement.id && r.elf_sha256 === report.observed_program_sha256);
      if (!revision) stop(409, 'register a revision with the report\'s observed program digest first');
      const loaded = [...bucket.pilotreport.values()].filter(p => p.engagement_id === engagement.id);
      if (loaded.some(p => p.report_sha256 === digest)) stop(409, 'this report is already loaded');
      const previous = loaded.at(-1);
      // Its own evidence record, so that reviews, fixes and retests refer to it as they do to any evidence.
      const evidence = { id: newId('evd'), organization_id: bucket.record.id, created_at: now(), engagement_id: engagement.id, revision_id: revision.id,
        profile_record_id: null, kind: 'report', artifact_sha256: digest, size_bytes: Buffer.byteLength(JSON.stringify(report)) };
      bucket.evidence.set(evidence.id, evidence);
      audit(bucket, principal, 'create', 'evidence', evidence.id, 'allowed', engagement.id);
      return { engagement_id: engagement.id, imported_by: principal.accountId, evidence_id: evidence.id, revision_id: revision.id, report_sha256: digest, report,
        authenticity, ...(envelope && { envelope }),
        compare: comparePilot(previous, report) };
    },
    acknowledgment: (principal, bucket, body) => {
      const event = bucket.monitorevent.get(body.monitor_event_id) || notFound();
      if ([...bucket.acknowledgment.values()].some(a => a.monitor_event_id === event.id)) stop(409, 'event already acknowledged');
      return { engagement_id: event.engagement_id, monitor_event_id: event.id, acknowledged_by: principal.accountId, note: body.note ?? '' };
    },
    preference: (principal, bucket, body) => {
      engagementFor(bucket, body.engagement_id);
      if ([...bucket.preference.values()].some(p => p.account_id === principal.accountId && p.engagement_id === body.engagement_id)) {
        stop(409, 'preferences already set');
      }
      return { ...body, account_id: principal.accountId };
    },
    subscription: (principal, bucket, body) => ({ ...body, status: 'active' }),
  };

  function create(principal, bucket, type, body) {
    authorize(principal, bucket, type, 'create', body.engagement_id);
    return attempt(principal, bucket, 'create', type, null, body.engagement_id, () => {
      const made = { id: newId(PREFIX[type]), organization_id: bucket.record.id, created_at: now(), ...PREPARE[type](principal, bucket, body) };
      bucket[type].set(made.id, made);
      audit(bucket, principal, 'create', type, made.id, 'allowed', type === 'engagement' ? made.id : made.engagement_id);
      return present(bucket, type, made);
    });
  }

  const engagementOf = (type, item) => type === 'engagement' ? item.id : item.engagement_id;

  // Every list route answers at most MAX_PAGE (500) records, in the order they were made, and says how many exist. `limit` asks for fewer;
  // `after` is the cursor of the last record already read. `next_after` (present only when more remain) is what to send next, and `total`
  // is how many records the caller can see. A call with neither parameter gets the first page, so a very large organization cannot make
  // one request read, serialize and send everything. The cursor is the record's own id where every record has one, otherwise an offset.
  const MAX_PAGE = 500;
  const cursorKey = item => item?.id ?? item?.account_id;
  function paged(items, query = {}) {
    const limit = query.limit === undefined ? MAX_PAGE : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) stop(400, 'invalid request');
    const byKey = items.every(item => typeof cursorKey(item) === 'string');
    let start = 0;
    if (query.after !== undefined) {
      if (byKey) {
        const at = items.findIndex(item => cursorKey(item) === query.after);
        if (at < 0) stop(400, 'invalid request');
        start = at + 1;
      } else {
        const offset = /^o(\d{1,9})$/.exec(String(query.after))?.[1];
        if (offset === undefined || Number(offset) > items.length) stop(400, 'invalid request');
        start = Number(offset);
      }
    }
    const page = items.slice(start, start + limit);
    const more = start + limit < items.length;
    return { items: page, total: items.length, ...(more && { next_after: byKey ? cursorKey(page.at(-1)) : `o${start + limit}` }) };
  }

  function list(principal, bucket, type) {
    authorize(principal, bucket, type, 'read', undefined, 'list');
    if (type === 'grant') access.sweep(bucket);
    let items = [...bucket[type].values()];
    if (roleIn(principal, bucket) === 'staff_reviewer') {
      items = items.filter(r => reviewable(bucket, engagementOf(type, r), principal.accountId, now()));
    }
    // Notice settings are personal, even to an owner.
    if (type === 'preference') items = items.filter(r => r.account_id === principal.accountId);
    audit(bucket, principal, 'list', type, null, 'allowed');
    return items.map(item => present(bucket, type, item));
  }

  /*
   * What a list call may ask for beyond paging, so a screen can work from one page instead of the whole list. Every refinement only narrows or
   * orders what this caller was already allowed to list: authorization and the reviewer's assignment filter come first.
   *   engagement_id=eng_...  records of one engagement          status=...   records with that status
   *   q=text                 case-insensitive text in the record (at most 100 characters)
   *   order=desc             newest first (the default is the order records were made)
   * monitor events also take kind=, address=, acknowledged=true|false, expand=acknowledgment (each event carries its acknowledgment or null)
   * and summary=1 (highest sequence, gaps, per-program totals and unacknowledged counts by kind, over the engagement's events before q, kind,
   * address and acknowledged narrowed them). Engagements also take notices=unset (those the caller has no notice settings for). The audit trail takes view=all|changes|refused and order=desc. An unknown name is a 400.
   */
  const REFINEMENTS = ['limit', 'after', 'engagement_id', 'status', 'q', 'order'];
  const EXTRA = { monitorevent: ['kind', 'address', 'acknowledged', 'expand', 'summary'], evidence: ['expand', 'summary', 'reviewed'], review: ['expand', 'summary', 'retest_status', 'latest', 'pilot'], pilotreport: ['expand'], engagement: ['notices'] };
  // Exact-match filters on a record's own fields, for the kinds of record that have them.
  const MATCHES = { consent: ['purpose'], evidence: ['kind', 'revision_id'], review: ['disposition', 'evidence_id', 'pilot_report_id', 'finding_key', 'severity'],
    remediation: ['review_id', 'assignee_id'], retest: ['remediation_id', 'decision'], monitorsubscription: ['subscription'], pilotreport: ['revision_id'], retestrequest: ['state'] };
  function refine(principal, bucket, type, items, query = {}) {
    const allowed = [...REFINEMENTS, ...(EXTRA[type] ?? []), ...(MATCHES[type] ?? [])];
    for (const name of Object.keys(query)) if (!allowed.includes(name)) stop(400, 'invalid request');
    const bad = () => stop(400, 'invalid request');
    if (query.engagement_id !== undefined) {
      if (!/^eng_[0-9a-f]{16}$/.test(query.engagement_id)) bad();
      items = items.filter(item => item.engagement_id === query.engagement_id);
    }
    if (query.status !== undefined) {
      if (!/^[a-z_]{1,32}$/.test(query.status)) bad();
      items = items.filter(item => item.status === query.status);
    }
    const extra = {};
    // notices=unset: the engagements this caller has chosen no notice settings for (their own preferences only), so a count is exact.
    if (type === 'engagement' && query.notices !== undefined) {
      if (query.notices !== 'unset') bad();
      const chosen = new Set([...bucket.preference.values()].filter(p => p.account_id === principal.accountId).map(p => p.engagement_id));
      items = items.filter(item => !chosen.has(item.id));
    }
    const acks = type === 'monitorevent' && (query.acknowledged !== undefined || query.expand !== undefined || query.summary !== undefined)
      ? new Map([...bucket.acknowledgment.values()].map(a => [a.monitor_event_id, a])) : null;
    if (type === 'monitorevent' && query.expand !== undefined && query.expand !== 'acknowledgment') bad();
    if (type === 'monitorevent' && query.expand) authorize(principal, bucket, 'acknowledgment', 'read', undefined, 'list');
    if (type === 'monitorevent' && query.summary !== undefined) {
      if (query.summary !== '1') bad();
      extra.summary = monitorSummary(items, acks);
    }
    for (const name of MATCHES[type] ?? []) {
      if (query[name] === undefined) continue;
      if (!/^[A-Za-z0-9_.:|-]{1,128}$/.test(query[name])) bad();
      items = items.filter(item => item[name] === query[name]);
    }
    if (type === 'pilotreport' && query.expand !== undefined) {
      if (query.expand !== 'revision') bad();
      items = items.map(report => ({ ...report, revision_label: bucket.revision.get(report.revision_id)?.source_revision ?? null }));
    }
    if (type === 'evidence' || type === 'review') {
      const found = findings(principal, bucket, type, items, query, extra);
      items = found.items;
    }
    if (type === 'monitorevent' && query.kind !== undefined) items = items.filter(item => item.event.kind === query.kind);
    if (type === 'monitorevent' && query.address !== undefined) items = items.filter(item => item.event.address === query.address);
    if (type === 'monitorevent' && query.acknowledged !== undefined) {
      if (!['true', 'false'].includes(query.acknowledged)) bad();
      items = items.filter(item => acks.has(item.id) === (query.acknowledged === 'true'));
    }
    if (query.q !== undefined) {
      if (typeof query.q !== 'string' || query.q.length > 100) bad();
      const needle = query.q.toLowerCase();
      items = items.filter(item => JSON.stringify(item).toLowerCase().includes(needle));
    }
    if (query.order !== undefined) {
      if (query.order !== 'desc' && query.order !== 'asc') bad();
      if (query.order === 'desc') {
        items = items.map((item, index) => [item, index]).sort(([a, i], [b, j]) => (b.created_at - a.created_at) || ((b.event?.sequence ?? 0) - (a.event?.sequence ?? 0)) || (j - i)).map(([item]) => item);
      }
    }
    if (type === 'monitorevent' && query.expand) items = items.map(item => ({ ...item, acknowledgment: acks.get(item.id) ? present(bucket, 'acknowledgment', acks.get(item.id)) : null }));
    return { items, extra };
  }
  // Where a fix stands, as a key. Only a recorded retest says that one passed. (The workspace words each key.)
  const standing = (fix, latest) => !fix ? 'no_remediation' : fix.status === 'fix_submitted' ? 'fix_submitted'
    : fix.status === 'closed' ? (latest?.decision === 'passed' ? 'retest_passed' : 'closed_not_retested')
      : fix.status === 'open' ? (latest?.decision === 'failed' ? 'retest_failed' : 'open') : 'unknown';
  const RETEST_STATUSES = ['no_remediation', 'fix_submitted', 'retest_passed', 'closed_not_retested', 'retest_failed', 'open', 'unknown'];
  const MAX_RETESTS_SHOWN = 50;
  // What the screens used to work out from the whole of the evidence, review, remediation and retest lists: each review's latest fix and
  // that fix's retests and where it stands, each evidence's latest review, and counts over the engagement. Worked out here, in this organization's
  // own records and over what this caller may list, so a page never has a wrong or partial state. `items` here are the ones before q/order/paging.
  function findings(principal, bucket, type, items, query, extra) {
    const newestOf = (list, match) => list.reduce((best, item) => match(item) && (!best || item.created_at > best.created_at) ? item : best, null);
    if (query.expand !== undefined && query.expand !== 'review' && query.expand !== 'finding') stop(400, 'invalid request');
    if (query.expand !== undefined && query.expand !== (type === 'evidence' ? 'review' : 'finding')) stop(400, 'invalid request');
    if (query.reviewed !== undefined && (type !== 'evidence' || !['true', 'false'].includes(query.reviewed))) stop(400, 'invalid request');
    if (query.retest_status !== undefined && !RETEST_STATUSES.includes(query.retest_status)) stop(400, 'invalid request');
    if (query.latest !== undefined && (type !== 'review' || query.latest !== 'finding')) stop(400, 'invalid request');
    if (query.pilot !== undefined && query.pilot !== '1') stop(400, 'invalid request');
    if (query.pilot) items = items.filter(r => r.finding_key);
    if (query.summary !== undefined && query.summary !== '1') stop(400, 'invalid request');
    const want = query.expand !== undefined || query.summary !== undefined || query.reviewed !== undefined || query.retest_status !== undefined;
    if (!want && query.latest === undefined) return { items };
    for (const t of type === 'evidence' ? ['review'] : ['evidence', 'remediation', 'retest']) authorize(principal, bucket, t, 'read', undefined, 'list');
    const scoped = query.engagement_id;
    const reviews = [...bucket.review.values()].filter(r => !scoped || r.engagement_id === scoped).map(r => present(bucket, 'review', r));
    const latestReview = new Map();
    for (const r of reviews) if (!latestReview.has(r.evidence_id) || r.created_at > latestReview.get(r.evidence_id).created_at) latestReview.set(r.evidence_id, r);
    if (type === 'evidence') {
      if (query.summary) extra.summary = { evidence: items.length, reviewed: items.filter(e => latestReview.has(e.id)).length, unreviewed: items.filter(e => !latestReview.has(e.id)).length };
      if (query.reviewed !== undefined) items = items.filter(e => latestReview.has(e.id) === (query.reviewed === 'true'));
      const revisionOf = id => bucket.revision.get(id)?.source_revision ?? null;
      if (query.expand) items = items.map(e => ({ ...e, revision_label: revisionOf(e.revision_id), review: latestReview.has(e.id) ? { id: latestReview.get(e.id).id, created_at: latestReview.get(e.id).created_at, disposition: latestReview.get(e.id).disposition } : null }));
      return { items };
    }
    if (query.latest) {
      const seen = new Map();
      for (const r of items) {
        const key = r.finding_key ? `${r.pilot_report_id}|${r.finding_key}` : r.id;
        if (!seen.has(key) || r.created_at > seen.get(key).created_at) seen.set(key, r);
      }
      items = items.filter(r => seen.get(r.finding_key ? `${r.pilot_report_id}|${r.finding_key}` : r.id) === r);
    }
    const remediations = [...bucket.remediation.values()].filter(r => !scoped || r.engagement_id === scoped);
    const retestsBy = new Map();
    for (const t of bucket.retest.values()) retestsBy.set(t.remediation_id, [...(retestsBy.get(t.remediation_id) ?? []), t]);
    const fixBy = new Map();
    for (const f of remediations) if (!fixBy.has(f.review_id) || f.created_at > fixBy.get(f.review_id).created_at) fixBy.set(f.review_id, f);
    const evidenceBy = new Map([...bucket.evidence.values()].filter(e => !scoped || e.engagement_id === scoped).map(e => [e.id, e]));
    const label = id => evidenceBy.has(id) ? `${evidenceBy.get(id).kind} ${evidenceBy.get(id).artifact_sha256.slice(0, 12)}` : 'None';
    const stateOf = r => { const fix = fixBy.get(r.id); return standing(fix, fix && retestsBy.get(fix.id)?.at(-1)); };
    if (query.summary) {
      const byStatus = Object.fromEntries(RETEST_STATUSES.map(k => [k, 0]));
      const byDisposition = {};
      for (const r of items) { byStatus[stateOf(r)] += 1; byDisposition[r.disposition] = (byDisposition[r.disposition] ?? 0) + 1; }
      extra.summary = { reviews: items.length, by_retest_status: byStatus, by_disposition: byDisposition,
        closed: byStatus.retest_passed + byStatus.closed_not_retested, open: items.length - byStatus.retest_passed - byStatus.closed_not_retested };
    }
    if (query.retest_status !== undefined) items = items.filter(r => stateOf(r) === query.retest_status);
    if (query.expand) {
      items = items.map(r => {
        const fix = fixBy.get(r.id) ?? null;
        const retests = fix ? (retestsBy.get(fix.id) ?? []) : [];
        const ids = new Set([r.evidence_id, fix?.evidence_id, ...(fix?.history ?? []).map(h => h.evidence_id), ...retests.map(t => t.evidence_id)].filter(Boolean));
        return { ...r, finding_title: r.finding_key ? (bucket.pilotreport.get(r.pilot_report_id)?.report?.findings?.find(f => f.key === r.finding_key)?.title ?? null) : null,
          evidence_sha256: evidenceBy.get(r.evidence_id)?.artifact_sha256 ?? null, retest_status: stateOf(r), fix: fix && present(bucket, 'remediation', fix),
          retests: retests.slice(-MAX_RETESTS_SHOWN).map(t => present(bucket, 'retest', t)), retest_count: retests.length, evidence_labels: Object.fromEntries([...ids].map(id => [id, label(id)])) };
      });
    }
    return { items };
  }
  // Scan's events of one engagement: one Scan state file, so sequence numbers form one series from 1.
  function monitorSummary(events, acks) {
    const seen = [...new Set(events.map(e => e.event.sequence))].sort((a, b) => a - b);
    const gaps = [];
    let next = 1;
    for (const n of seen) {
      if (n > next) gaps.push([next, n - 1]);
      next = n + 1;
    }
    const programs = new Map();
    for (const item of [...events].sort((a, b) => a.event.sequence - b.event.sequence)) {
      const key = `${item.event.cluster} ${item.event.subscription}`;
      const entry = programs.get(key) ?? { address: null, cluster: item.event.cluster, subscription: item.event.subscription, report_freshness: null, last_observed_slot: null, events: 0, unacknowledged: 0 };
      Object.assign(entry, { address: item.event.address, report_freshness: item.event.report_freshness, events: entry.events + 1 });
      if (item.event.observed_slot !== null && item.event.observed_slot !== undefined) entry.last_observed_slot = item.event.observed_slot;
      if (!acks.has(item.id)) entry.unacknowledged += 1;
      programs.set(key, entry);
    }
    const byKind = {};
    for (const item of events) if (!acks.has(item.id)) byKind[item.event.kind] = (byKind[item.event.kind] ?? 0) + 1;
    return { events: events.length, highest: seen.at(-1) ?? 0, gaps, programs: [...programs.values()], unacknowledged_by_kind: byKind };
  }

  // One engagement as a customer's report: what was loaded, assessed and not assessed, what was reviewed and why, what was fixed and retested.
  // Nothing here is computed beyond the records: no score, total, percentage or grade, and an item that was not assessed stays "unassessed".
  function engagementReport(principal, bucket, id) {
    authorize(principal, bucket, 'report', 'read');
    const engagement = bucket.engagement.get(id) || notFound();
    const mine = type => [...bucket[type].values()].filter(r => r.engagement_id === id).sort((a, b) => a.created_at - b.created_at);
    const pick = (record, keys) => Object.fromEntries(keys.filter(k => record[k] !== undefined).map(k => [k, record[k]]));
    const out = {
      schema: 'tokenscope-customer.engagement-report.v1', generated_at: now(), organization_id: bucket.record.id,
      engagement: pick(engagement, ['id', 'title', 'status', 'target_program_id', 'authorization_reference', 'not_before', 'not_after', 'closed_at']),
      consents: mine('consent').map(c => pick(c, ['id', 'purpose', 'status', 'expires_at', 'created_at'])),
      revisions: mine('revision').map(r => pick(r, ['id', 'source_revision', 'elf_sha256', 'created_at'])),
      evidence: mine('evidence').map(e => ({ ...pick(e, ['id', 'kind', 'artifact_sha256', 'size_bytes', 'revision_id', 'created_at']), file_stored: artifacts.has(e.id) })),
      pilot_reports: mine('pilotreport').map(raw => present(bucket, 'pilotreport', raw)).map(p => ({ id: p.id, loaded_at: p.created_at, evidence_id: p.evidence_id, report_sha256: p.report_sha256, authenticity: p.authenticity,
        scope: p.report.scope, observed_program_sha256: p.report.observed_program_sha256, retest: p.report.retest, compare: p.compare,
        items: p.report.items.map(i => ({ kind: i.kind, name: i.name, disposition: i.disposition, reason: i.reason })),
        findings: p.report.findings.map(f => ({ key: f.key, rule_id: f.rule_id, title: f.title, scan_severity: f.severity, instruction: f.instruction })) })),
      reviews: mine('review').map(r => pick(r, ['id', 'evidence_id', 'pilot_report_id', 'finding_key', 'disposition', 'severity', 'severity_rationale', 'note', 'reviewer_id', 'created_at'])),
      remediations: mine('remediation').map(r => ({ ...pick(r, ['id', 'review_id', 'status', 'evidence_id', 'note', 'created_at']), history: r.history })),
      retests: mine('retest').map(r => pick(r, ['id', 'remediation_id', 'decision', 'rationale', 'evidence_id', 'reviewer_id', 'created_at'])),
      statements: [
        'There is no score, total, percentage or grade in this report.',
        'An item listed as unassessed was not assessed: it is not a pass.',
        'A finding that a later report no longer lists is not thereby fixed; only a reviewer\'s retest decision closes a fix.',
        'Pilot reports are shown as unauthenticated: no signature or provenance accompanies them, and their origin is as stated by whoever loaded them.',
        'Synthetic data, for internal development. This is not a certification, an audit opinion or a statement that any program is secure.',
      ],
    };
    audit(bucket, principal, 'read', 'engagement', id, 'allowed', id);
    return out;
  }

  // The organization as a caller sees it: its profile, not the history of changes to it.
  const profileOf = bucket => { const { profile_changes: _history, ...profile } = bucket.record; return profile; };

  // The events and whether the chain still verifies; reading it is itself recorded.
  function history(principal, bucket, query) {
    authorize(principal, bucket, 'audit', 'read', undefined, 'list');
    flush();
    let { items, integrity } = trail.read(bucket.record.id);
    const view = query?.view ?? 'all';
    if (!['all', 'changes', 'refused'].includes(view) || (query?.order !== undefined && !['asc', 'desc'].includes(query.order))) stop(400, 'invalid request');
    if (view === 'changes') items = items.filter(e => !['read', 'list'].includes(e.action));
    if (view === 'refused') items = items.filter(e => e.outcome !== 'allowed');
    if (query?.order === 'desc') items = [...items].reverse();
    audit(bucket, principal, 'list', 'audit', null, 'allowed');
    return { ...paged(items, query), integrity };
  }

  function find(principal, bucket, type, id, action) {
    // Decide on the organization first, so an outsider cannot probe identifiers.
    authorize(principal, bucket, type, action);
    const item = bucket[type].get(id) || notFound();
    authorize(principal, bucket, type, action, engagementOf(type, item));
    if (type === 'preference' && item.account_id !== principal.accountId) notFound();
    return item;
  }

  // A pilot report is shown with its verdict checked again now: a key revoked since it was loaded is shown, not hidden. The stored envelope stays out.
  function present(bucket, type, item) {
    if (type === 'monitorsubscription') {
      const events = [...bucket.monitorevent.values()].filter(e => e.engagement_id === item.engagement_id && e.event.subscription === item.subscription);
      const address = events.at(-1)?.event.address ?? null;
      return { ...item, last_sequence: Math.max(0, ...events.map(e => e.event.sequence)), freshness: freshnessOf(item.subscription, address, events) };
    }
    if (type !== 'pilotreport') return item;
    const { envelope, ...rest } = item;
    if (!envelope) return rest;
    const again = verifyEnvelope(envelope, signerKeys(bucket), Math.floor(now() / 1000));
    return { ...rest, authenticity: { ...item.authenticity, current: again.state === 'authenticated' ? { state: 'authenticated' } : again } };
  }
  const signerKeys = bucket => {
    const latest = new Map();
    for (const set of [...bucket.signerset.values()].sort((a, b) => a.created_at - b.created_at)) for (const key of set.document.keys) latest.set(key.key_id, key);
    return [...latest.values()];
  };

  function read(principal, bucket, type, id) {
    const item = find(principal, bucket, type, id, 'read');
    audit(bucket, principal, 'read', type, id, 'allowed', engagementOf(type, item));
    return present(bucket, type, item);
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
      if (type === 'retestrequest') {
        if (item.state !== 'pending') stop(409, 'the request is already decided');
        Object.assign(body, { decided_by: identity.emailOf(principal.accountId), decided_at: now() });
      }
      if (type === 'supportrequest') {
        const staff = principal.realm === 'staff';
        // The customer closes their own request; staff answer it. Neither does the other's part.
        if (!staff && (body.response !== undefined || body.status !== 'closed')) stop(403, 'a customer can only close a request');
        if (staff && body.response === undefined && body.status !== 'closed') stop(400, 'an answer needs its text');
        if (staff && body.status === 'answered' && body.response === undefined) stop(400, 'an answer needs its text');
        if (item.status === 'closed') stop(409, 'the request is closed');
        if (staff && body.response !== undefined) Object.assign(body, { status: body.status ?? 'answered', answered_by: principal.accountId, answered_at: now() });
      }
      if (type === 'engagement' && item.status === 'closed') stop(409, 'engagement is closed');
      if (type === 'grant' && item.status !== 'active') stop(409, 'grant is no longer active');
      if (type === 'remediation') {
        assignable(bucket, body.assignee_id);
        if (body.evidence_id) inEngagement(bucket.evidence, body.evidence_id, item.engagement_id);
        if (item.history.length >= MAX_HISTORY) stop(409, 'history is full');
        const evidence = body.evidence_id === undefined ? item.evidence_id : body.evidence_id;
        if (body.status === 'fix_submitted' && !evidence) stop(409, 'a submitted fix needs its evidence');
      }
      Object.assign(item, body);
      if (type === 'engagement' && body.status === 'closed') item.closed_at = now();
      if (type === 'remediation') item.history.push(change(principal, item));
      if (type === 'membership') withdraw('membership', bucket.record.id, { id, role: item.role, status: item.status });
      if (type === 'consent') withdraw('consent', bucket.record.id, { id });
      if (type === 'engagement') withdraw('engagement', bucket.record.id, { id, status: item.status, closed_at: item.closed_at });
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
      withdraw('reviewers', bucket.record.id, { id, reviewer_ids: engagement.reviewer_ids });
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
      withdraw('content', bucket.record.id, { id });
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
    const exported = exportOrganization(bucket, now());
    // Notice settings are personal: an export holds the requester's own only.
    exported.records.preference = exported.records.preference.filter(p => p.account_id === principal.accountId);
    return { ...exported, artifacts: contents, audit: trail.read(bucket.record.id) };
  }

  function tombstone(principal, bucket, scope, engagementId, removed) {
    touched = true;
    deletions.push({ id: newId('del'), organization_id: bucket.record.id, created_at: now(),
      actor_id: principal?.accountId ?? null, scope, engagement_id: engagementId, removed,
      audit_head: trail.read(bucket.record.id).integrity.head });
  }

  // Destroys the stored bytes before the records that name them.
  function erase(bucket, engagementId) {
    withdraw('engagement_deleted', bucket.record.id, { id: engagementId });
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
      tombstone(principal, bucket, 'organization', null, countRecords(bucket));
      withdraw('organization_deleted', bucket.record.id, {});
      discard(bucket);
    });
  }

  function discard(bucket) {
    touched = true;
    for (const id of bucket.evidence.keys()) artifacts.destroy(id);
    // Revoked members' accounts are removed too.
    for (const member of bucket.membership.values()) identity.remove(member.account_id);
    organizations.delete(bucket.record.id);
  }

  /* ---- O19: backup and restore --------------------------------------- */
  // Operator actions with no HTTP route: a backup holds everything.
  let lastBackup = null;
  // Operator action, no HTTP route: every stored file under a new key. A file that fails its
  // integrity check is left as it is and reported, never replaced.
  function rotateArtifactKeys() {
    const report = { rotated: 0, failed: [] };
    for (const bucket of organizations.values()) {
      for (const evidence of bucket.evidence.values()) {
        if (!artifacts.has(evidence.id)) continue;
        try {
          const version = artifacts.rotate(evidence);
          record(bucket.record.id, { realm: 'system', action: 'update', type: 'content', id: evidence.id, engagementId: evidence.engagement_id, outcome: 'allowed' });
          if (version) report.rotated += 1;
        } catch (error) {
          if (!(error instanceof IntegrityError)) throw error;
          record(bucket.record.id, { realm: 'system', action: 'update', type: 'content', id: evidence.id, engagementId: evidence.engagement_id, outcome: 'rejected' });
          report.failed.push(evidence.id);
        }
      }
    }
    return report;
  }

  // Operator action: rotate every file's key, wrapping each new key before the old file goes.
  // One that cannot be wrapped is put back as it was.
  async function rotateArtifactKeysDurable() {
    const report = rotateArtifactKeys();
    const failed = [];
    for (const bucket of organizations.values()) {
      for (const evidence of bucket.evidence.values()) {
        try {
          await artifacts.commit(evidence.id);
        } catch {
          artifacts.rollback(evidence.id);
          failed.push(evidence.id);
        }
      }
    }
    return { ...report, rotated: report.rotated - failed.length, failed: [...report.failed, ...failed] };
  }
  // After a restore: every restored file's key is wrapped and written, so the files stay readable across the next restart.
  async function persistArtifactKeys() {
    for (const bucket of organizations.values()) for (const evidence of bucket.evidence.values()) await artifacts.commit(evidence.id);
  }
  // After a restart: the stored files whose wrapped keys unwrap are readable again.
  const reloadArtifacts = () => artifacts.reload();

  // The trusted recovery process: an operator who has confirmed, outside this service,
  // that the person should still have access. There is no HTTP route for it.
  const pendingReauthorization = () => identity.quarantined();
  function reauthorize(accountId) {
    const account = identity.quarantined().find(a => a.account_id === accountId);
    if (!account) throw new RecoveryError('the account is not awaiting reauthorization');
    if (account.organization_id) {
      const member = [...(organizations.get(account.organization_id)?.membership.values() ?? [])]
        .find(m => m.account_id === accountId && m.status === 'active');
      if (!member) throw new RecoveryError('the account has no active membership');
    }
    // A new invitation: the old password, second factor and recovery codes are gone.
    identity.operatorReset(accountId);
    return true;
  }

  function backup(key) {
    lastBackup = now();
    flush();
    record('system', { realm: 'system', action: 'backup', type: 'service', outcome: 'allowed' });
    const contents = [];
    for (const bucket of organizations.values()) {
      for (const evidence of bucket.evidence.values()) {
        // A damaged file fails the backup, so a gap is noticed while the old one exists.
        if (artifacts.has(evidence.id)) {
          contents.push({ evidence_id: evidence.id, organization_id: bucket.record.id,
            stored_at: artifacts.storedAt(evidence.id), content: artifacts.get(evidence).toString('base64') });
        }
      }
    }
    const saved = [...organizations.values()].map(({ record: organization, ...collections }) => ({ organization,
      records: Object.fromEntries(Object.entries(collections).filter(([name]) => name !== 'grant').map(([name, map]) => [name, [...map.values()]])) }));
    return sealBackup({ version: 1, taken_at: now(), organizations: saved, accounts: identity.snapshot(), deletions,
      contents, trail: dumpTrail(auditDir, auditOptions.keys ?? auditOptions.key) }, key);
  }

  const emptyBucket = organization => {
    const bucket = { record: organization };
    for (const type of Object.values(COLLECTIONS)) if (type !== 'audit') bucket[type] = new Map();
    return bucket;
  };

  function applyWithdrawal(entry) {
    const bucket = organizations.get(entry.organization_id);
    if (entry.type === 'credentials') return identity.operatorReset(entry.id);
    if (entry.type === 'staffaccount') return identity.disable(entry.id);
    if (!bucket) return;
    const item = map => bucket[map].get(entry.id);
    // Deletions made since the backup get their deletion records again.
    if (entry.type === 'organization_deleted') {
      tombstone(null, bucket, 'organization', null, countRecords(bucket));
      return discard(bucket);
    }
    if (entry.type === 'engagement_deleted') return tombstone(null, bucket, 'engagement', entry.id, erase(bucket, entry.id));
    if (entry.type === 'content') return artifacts.destroy(entry.id);
    if (entry.type === 'consent' && item('consent')) item('consent').status = 'revoked';
    if (entry.type === 'reviewers' && item('engagement')) item('engagement').reviewer_ids = [...entry.reviewer_ids];
    if (entry.type === 'engagement' && item('engagement')) Object.assign(item('engagement'), { status: entry.status, closed_at: entry.closed_at });
    if (entry.type === 'membership' && item('membership')) {
      Object.assign(item('membership'), { role: entry.role, status: entry.status });
      if (entry.status === 'revoked') identity.disable(item('membership').account_id);
    }
  }

  // Download grants are not restored: every one must be asked for again.
  function load(saved, withdrawn = replay) {
    identity.load(saved.accounts);
    deletions.push(...saved.deletions);
    for (const { organization, records } of saved.organizations) {
      const bucket = emptyBucket(organization);
      for (const [type, items] of Object.entries(records)) for (const item of items) bucket[type].set(item.id, item);
      organizations.set(organization.id, bucket);
    }
    for (const { evidence_id: id, organization_id: organizationId, stored_at: storedAt, content } of saved.contents) {
      artifacts.put(organizations.get(organizationId).evidence.get(id), Buffer.from(content, 'base64'), storedAt);
    }
    if (withdrawn) {
      for (const entry of withdrawn) applyWithdrawal(entry);
    } else {
      // What was withdrawn since is unknown, so access that depends on it is closed,
      // and no account signs in until an operator reauthorizes it (reauthorize below).
      identity.quarantineAll();
      for (const bucket of organizations.values()) {
        for (const consent of bucket.consent.values()) consent.status = 'revoked';
        for (const engagement of bucket.engagement.values()) engagement.reviewer_ids = [];
      }
    }
    record('system', { realm: 'system', action: 'restore', type: 'service', outcome: 'allowed' });
  }

  /* ---- WEB20: what a staff administrator may see of the whole service --- */
  function operations(principal) {
    if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
    if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
    flush();
    const chains = ['system', ...organizations.keys()].map(chain => ({ chain, ...trail.read(chain).integrity }));
    const invalid = chains.filter(c => !c.valid).map(c => c.chain);
    const tenants = [...organizations.values()].map(({ record: organization }) => ({ organization_id: organization.id,
      name: organization.name, bytes_stored: artifacts.usage(organization.id), byte_limit: maxOrganizationBytes }));
    // Refusals in the latest events outside any organization, by kind.
    const refusals = {};
    for (const event of trail.read('system').items.slice(-1000)) {
      if (event.outcome === 'denied') refusals[event.resource_type] = (refusals[event.resource_type] || 0) + event.count;
    }
    record('system', { principal, action: 'read', type: 'operations', outcome: 'allowed' });
    return { generated_at: now(), readiness: { status: invalid.length ? 'attention' : 'ready', audit_writable: !unrecorded },
      capacity: { organizations: tenants.length, bytes_stored: tenants.reduce((sum, t) => sum + t.bytes_stored, 0) }, quotas: tenants,
      audit_policy: { tamper_evident: true, events_dropped: chains.some(c => c.pruned_before > 0),
        key_ids: trail.ring.kids(), current_key_id: trail.currentKeyId(), key_supplied: !!(auditOptions.keys || auditOptions.key),
        anchored: !!auditOptions.anchorFile, retention_periods_ms: { closed_engagement: periods.closedEngagementMs ?? null,
        artifact: periods.artifactMs ?? null } },
      incidents: { invalid_audit_chains: invalid, refused_outside_organizations: refusals },
      backups: { last_taken_at: lastBackup }, provider: providerStatus };
  }

  // Runs before every request and on the server's timer. A closed engagement goes
  // 30 days after closure unless another period is configured; files have no
  // period of their own by default.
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

  /* ---- Health, readiness and metrics (off unless a monitoring token is configured) --------- */
  // Aggregate counts and gauges only. Labels come from fixed sets (route class, status class, backup kind), never from a request,
  // so no organization, engagement, account, subject or token can reach them.
  const WRITE_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
  const metrics = { started: now(), requests: new Map(), authFailures: 0, storeWriteFailures: 0, writeBuckets: WRITE_BUCKETS.map(() => 0), writeSum: 0, writeCount: 0,
    backups: { service: { ok: null, failedAt: null, failures: 0 }, database: { ok: null, failedAt: null, failures: 0 } }, replayed: null, quarantined: 0 };
  function observeWrite(seconds) {
    metrics.writeSum += seconds;
    metrics.writeCount += 1;
    WRITE_BUCKETS.forEach((limit, i) => { if (seconds <= limit) metrics.writeBuckets[i] += 1; });
  }
  const monitoringDigest = probes?.token && createHash('sha256').update(probes.token).digest();
  const monitoringAllowed = token => typeof token === 'string' && timingSafeEqual(createHash('sha256').update(token).digest(), monitoringDigest);
  const routeClass = path => path.startsWith('/v1/health/') ? 'health' : path === '/v1/metrics' ? 'metrics'
    : /^\/v1\/(staff\/)?sessions\/oidc$|^\/v1\/oidc\//.test(path) ? 'oidc' : /^\/v1\/(staff\/)?sessions|^\/v1\/session$/.test(path) ? 'session'
    : path.startsWith('/v1/enrollments') ? 'enrollment' : path.startsWith('/v1/recoveries') ? 'recovery'
    : /^\/v1\/organizations\/[^/]+\/(export|downloads|grants)/.test(path) ? 'data_access' : path.startsWith('/v1/organizations') ? 'organization'
    : /^\/v1\/(audit|deletions|operations)/.test(path) ? 'operator' : 'other';
  function count(request, status) {
    const key = `${routeClass(request.path ?? '')}\n${Math.floor(status / 100)}xx`;
    metrics.requests.set(key, (metrics.requests.get(key) ?? 0) + 1);
    if (status === 401) metrics.authFailures += 1;
  }
  // Called by whatever takes backups, with the kind ('service' or 'database') and whether it worked.
  function recordBackup(kind, ok) {
    const b = metrics.backups[kind];
    if (!b) throw new Error('unknown backup kind');
    if (ok) b.ok = now(); else { b.failedAt = now(); b.failures += 1; }
  }
  let readyAt = -Infinity;
  let readyCache = null;
  async function readiness() {
    if (now() - readyAt < 2000 && readyCache) return readyCache;
    const bounded = (work, ms = 3000) => Promise.race([Promise.resolve().then(work), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())]);
    const check = async (present, work) => !present ? 'off' : await bounded(work).then(r => (r === false ? 'failed' : 'ok'), () => 'failed');
    const checks = {
      store: await check(!!recordStore, async () => (recordStore.check ? recordStore.check() : true)),
      key_service: await check(!!keyService, () => keyService.verify()),
      audit: unrecorded ? 'failed' : 'ok',
      records_loaded: recordStore ? (storeReady ? 'ok' : 'failed') : 'off',
    };
    const age = b => ({ last_success_at: b.ok, last_failure_at: b.failedAt, failures: b.failures, age_ms: b.ok === null ? null : now() - b.ok });
    readyCache = { ready: Object.values(checks).every(v => v !== 'failed'), body: { status: '', checks, backups: { service: age(metrics.backups.service), database: age(metrics.backups.database) } } };
    readyCache.body.status = readyCache.ready ? 'ready' : 'not_ready';
    readyAt = now();
    return readyCache;
  }
  const fixed = n => Number.isInteger(n) ? String(n) : n.toFixed(6);
  function exposition() {
    const lines = [];
    const metric = (name, type, help, rows) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of rows) lines.push(`${name}${labels ? `{${labels}}` : ''} ${value}`);
    };
    const sorted = [...metrics.requests].sort(([a], [b]) => a.localeCompare(b));
    metric('tokenscope_requests_total', 'counter', 'Requests by route class and status class.', sorted.map(([k, v]) => { const [route, status] = k.split('\n'); return [`route_class="${route}",status_class="${status}"`, v]; }));
    metric('tokenscope_auth_failures_total', 'counter', 'Requests refused with 401.', [['', metrics.authFailures]]);
    metric('tokenscope_record_store_write_failures_total', 'counter', 'Record store writes that failed (the request got 503).', [['', metrics.storeWriteFailures]]);
    lines.push('# HELP tokenscope_record_store_write_seconds Time to save changed records to the record store.', '# TYPE tokenscope_record_store_write_seconds histogram');
    WRITE_BUCKETS.forEach((limit, i) => lines.push(`tokenscope_record_store_write_seconds_bucket{le="${limit}"} ${metrics.writeBuckets[i]}`));
    lines.push(`tokenscope_record_store_write_seconds_bucket{le="+Inf"} ${metrics.writeCount}`, `tokenscope_record_store_write_seconds_sum ${fixed(metrics.writeSum)}`, `tokenscope_record_store_write_seconds_count ${metrics.writeCount}`);
    const kinds = Object.entries(metrics.backups);
    metric('tokenscope_backup_last_success_timestamp_seconds', 'gauge', 'Unix time of the last successful backup, 0 if none yet.', kinds.map(([k, b]) => [`kind="${k}"`, b.ok === null ? 0 : fixed(b.ok / 1000)]));
    metric('tokenscope_backup_last_failure_timestamp_seconds', 'gauge', 'Unix time of the last failed backup, 0 if none.', kinds.map(([k, b]) => [`kind="${k}"`, b.failedAt === null ? 0 : fixed(b.failedAt / 1000)]));
    metric('tokenscope_backup_failures_total', 'counter', 'Backups that failed.', kinds.map(([k, b]) => [`kind="${k}"`, b.failures]));
    metric('tokenscope_ledger_replayed_entries', 'gauge', 'Withdrawals applied again from the ledger when records were loaded; -1 if records were not loaded from a store.', [['', metrics.replayed ?? -1]]);
    metric('tokenscope_records_quarantined', 'gauge', '1 if the audit trail did not continue the record store at start, so accounts wait for reauthorization.', [['', metrics.quarantined]]);
    metric('tokenscope_audit_writable', 'gauge', '1 while the audit trail can be written.', [['', unrecorded ? 0 : 1]]);
    metric('tokenscope_process_start_time_seconds', 'gauge', 'Unix time the service started.', [['', fixed(metrics.started / 1000)]]);
    return `${lines.join('\n')}\n`;
  }
  async function monitoringRoute({ path, token }) {
    if (path === '/v1/health/live') return [200, { status: 'ok' }];
    if (!monitoringAllowed(token)) throw new HttpError(401, 'authentication required');
    if (path === '/v1/health/ready') {
      const { ready, body } = await readiness();
      return [ready ? 200 : 503, body];
    }
    return [200, new PlainText(exposition())];
  }
  const MONITORING_PATHS = new Set(['/v1/health/live', '/v1/health/ready', '/v1/metrics']);
  async function handle(request) {
    let status = 500;
    try {
      const result = monitoringDigest && request.method === 'GET' && MONITORING_PATHS.has(request.path) ? await monitoringRoute(request)
        : request.method === 'POST' && request.path === '/v1/monitor/deliveries' ? await deliveryWithStore(request) : await handleWithStore(request);
      status = result[0];
      return result;
    } catch (error) {
      status = error instanceof AuthError ? 401 : error.status ?? 500;
      throw error;
    } finally {
      count(request, status);
    }
  }

  /* ---- Durable records: written through to a record store, if there is one --- */
  // Nothing here runs without a store. With one, every change a request made is saved before the caller is
  // answered, so an answer that says "done" is in the database. What a save does not cover: sessions, invitations
  // and pending enrollments (kept in memory only, as ever), the audit trail and stored files (their own files).
  const RECORD_KINDS = Object.values(COLLECTIONS).filter(type => type !== 'audit' && type !== 'grant');
  const persisted = new Map(); // coordinates of a row the store holds -> digest of its value
  const at = (organizationId, kind, id) => `${organizationId}\n${kind}\n${id}`;
  const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  let touched = false;
  let storeReady = !recordStore;
  let saving = Promise.resolve();
  let savedLedger = null;
  function* rowsOf(only) {
    yield { organization_id: '', kind: 'accounts', id: 'all', value: identity.snapshot() };
    yield { organization_id: '', kind: 'deletions', id: 'all', value: deletions };
    for (const [orgId, bucket] of organizations) {
      if (only && orgId !== only) continue;
      yield { organization_id: orgId, kind: 'organization', id: orgId, value: bucket.record };
      for (const kind of RECORD_KINDS) for (const [id, value] of bucket[kind]) yield { organization_id: orgId, kind, id, value };
    }
  }
  function changes(only) {
    const upserts = [];
    const seen = new Set();
    const digests = new Map();
    for (const row of rowsOf(only)) {
      const key = at(row.organization_id, row.kind, row.id);
      const digest = digestOf(row.value);
      seen.add(key);
      if (persisted.get(key) !== digest) { upserts.push(row); digests.set(key, digest); }
    }
    const removals = [];
    for (const key of persisted.keys()) {
      const [organizationId, kind, id] = key.split('\n');
      const inScope = only ? organizationId === only : true;
      if (inScope && organizationId !== '' && !seen.has(key)) removals.push({ organization_id: organizationId, kind, id });
    }
    return { upserts, removals, digests };
  }
  // Saves what changed, one save at a time. `only` limits the look to one organization (and the service's own rows).
  function settle(only) {
    if (!recordStore) return Promise.resolve();
    const work = saving.then(async () => {
      if (!storeReady) throw new HttpError(503, 'the record store has not been loaded');
      const { upserts, removals, digests } = changes(only);
      const ledgerPosition = trail.ledger.position();
      if (!upserts.length && !removals.length && ledgerPosition === savedLedger) return;
      const began = performance.now();
      try {
        await recordStore.save({ upserts, removals, ledger_position: ledgerPosition, saved_at: now() });
      } catch (error) {
        metrics.storeWriteFailures += 1;
        throw error;
      } finally {
        observeWrite((performance.now() - began) / 1000);
      }
      for (const [key, digest] of digests) persisted.set(key, digest);
      for (const { organization_id: o, kind, id } of removals) persisted.delete(at(o, kind, id));
      savedLedger = ledgerPosition;
      touched = false;
    });
    saving = work.catch(() => {});
    return work;
  }
  // Starts from what the store holds. A store that was written before the audit trail it is read with can be
  // behind it: withdrawals the ledger recorded since are applied again. A trail that is missing or does not
  // continue the store's is not trusted, and access that depended on later withdrawals is closed, as in a restore.
  async function loadRecords() {
    if (!recordStore) return { rows: 0 };
    if (restore) throw new RecoveryError('restore from a backup and a record store are two ways to start; use one');
    const report = await recordStore.open();
    const stored = await recordStore.load();
    if (!stored) {
      storeReady = true;
      await settle();
      return { rows: 0, ...report };
    }
    const saved = { accounts: [], deletions: [], organizations: [], contents: [] };
    const byOrganization = new Map();
    const holder = id => byOrganization.get(id) ?? (byOrganization.set(id, { organization: null, records: {} }), saved.organizations.push(byOrganization.get(id)), byOrganization.get(id));
    for (const { organization_id: orgId, kind, id, value } of stored.rows) {
      persisted.set(at(orgId, kind, id), digestOf(value));
      if (kind === 'accounts') saved.accounts = value;
      else if (kind === 'deletions') saved.deletions = value;
      else if (kind === 'organization') holder(orgId).organization = value;
      else (holder(orgId).records[kind] ??= []).push(value);
    }
    savedLedger = stored.ledger_position;
    const ledger = trail.read('ledger');
    const everyOrganizationHasHistory = saved.organizations.every(({ organization }) => trail.read(organization.id).integrity.count > 0);
    const continues = ledger.integrity.valid && trail.ledger.position() >= stored.ledger_position
      && (stored.ledger_position === 0 || ledger.items[stored.ledger_position - 1]?.seq === stored.ledger_position) && everyOrganizationHasHistory;
    const withdrawn = continues ? ledger.items.filter(entry => entry.seq > stored.ledger_position) : null;
    load(saved, withdrawn);
    Object.assign(metrics, { replayed: withdrawn?.length ?? 0, quarantined: continues ? 0 : 1 });
    storeReady = true;
    await settle();
    return { rows: stored.rows.length, replayed: withdrawn?.length ?? null, quarantined: !continues, ...report };
  }
  const organizationOf = path => /^\/v1\/organizations\/(org_[0-9a-f]{16})(\/|$)/.exec(path)?.[1];
  async function deliveryWithStore(request) {
    if (recordStore && !storeReady) throw new HttpError(503, 'the record store has not been loaded');
    tick();
    const result = receiveDelivery(request);
    // An acknowledgment that says accepted is sent only once the record is stored.
    if (recordStore && result[0] === 200 && result[1].status === 'accepted') {
      try { await settle(); } catch { throw new HttpError(503, 'the record store could not be written'); }
    }
    return result;
  }

  async function handleWithStore(request) {
    if (!recordStore) return handleRequest(request);
    let result;
    let failure = null;
    try {
      result = await handleRequest(request);
    } catch (error) {
      failure = error;
    }
    if (storeReady && (request.method !== 'GET' || touched)) {
      try {
        await settle(request.method === 'GET' ? undefined : organizationOf(request.path));
      } catch (error) {
        console.error(`Records not saved: ${error.message}`);
        // Memory has the change; the store does not yet. The next save sends it again.
        throw new HttpError(503, 'the record store could not be written');
      }
    } else if (!storeReady) throw new HttpError(503, 'the record store has not been loaded');
    if (failure) throw failure;
    return result;
  }

  /* ---- Operator paths for development and staging ------------------------ */
  // Neither has an HTTP route, and the entry point refuses both under the production profile. They exist because a
  // started service otherwise has no way to get its first staff account or to tie a federated identity to an account.
  // First staff invitation: only while no staff account has enrolled. Delivery is whatever `deliver` is (the outbox file).
  function bootstrapStaff(entries) {
    if (identity.enrolledStaff() > 0) return { invited: 0, skipped: 'a staff account already exists' };
    let invited = 0;
    for (const { email, role = 'staff_admin' } of entries) {
      if (typeof email !== 'string' || !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email) || role !== 'staff_admin') throw new RecoveryError('a bootstrap entry is an email address and the role staff_admin');
      if (identity.invite({ email, staffRole: role })) invited += 1;
    }
    record('system', { realm: 'system', action: 'create', type: 'bootstrap', outcome: 'allowed', count: Math.max(1, invited) });
    return { invited };
  }
  // Ties an issuer's subject to an account that already exists, found by organization and email. It never makes an account
  // and never changes what one may do. A configured issuer, an existing account and an unused subject are all required.
  function linkIdentities(entries) {
    const seen = new Set();
    for (const { issuer, subject, organization_id: organizationId = null, email } of entries) {
      const key = `${issuer}\n${subject}`;
      if (!oidc?.issuers || !Object.hasOwn(oidc.issuers, issuer)) throw new RecoveryError('a link names an issuer that is not configured');
      if (seen.has(key)) throw new RecoveryError('a subject is listed twice');
      seen.add(key);
      const account = identity.find(organizationId, email);
      if (!account) throw new RecoveryError('a link names an account that does not exist');
      if (account.status === 'invited' || account.status === 'disabled') throw new RecoveryError('a link names an account that is not active');
      try {
        identity.link(account.id, issuer, subject);
      } catch {
        throw new RecoveryError('a subject is already linked to another account');
      }
    }
    record('system', { realm: 'system', action: 'update', type: 'link', outcome: 'allowed', count: Math.max(1, entries.length) });
    return { linked: entries.length };
  }

  // No score, total or percentage: what is waiting, and what was decided. Access is the same test as every other read:
  // assigned, engagement open, review consent in force. A withdrawn consent or a closed engagement takes its decisions out of view too.
  function assignments(principal, query) {
    const at = now();
    const out = [];
    for (const bucket of organizations.values()) {
      for (const engagement of bucket.engagement.values()) {
        if (!reviewable(bucket, engagement.id, principal.accountId, at)) continue;
        const mine = type => [...bucket[type].values()].filter(r => r.engagement_id === engagement.id);
        const reports = mine('pilotreport');
        const reviews = mine('review');
        const fixes = mine('remediation');
        const retests = mine('retest');
        const reviewed = new Set(reviews.filter(r => r.pilot_report_id).map(r => `${r.pilot_report_id}/${r.finding_key}`));
        const waiting = [
          ...reports.flatMap(r => r.report.findings.filter(f => !reviewed.has(`${r.id}/${f.key}`))
            .map(f => ({ kind: 'review', pilot_report_id: r.id, evidence_id: r.evidence_id, finding_key: f.key, rule_id: f.rule_id, title: f.title }))),
          ...fixes.filter(f => f.status === 'fix_submitted' && f.evidence_id).map(f => ({ kind: 'retest', remediation_id: f.id, review_id: f.review_id, evidence_id: f.evidence_id })),
        ];
        const decisions = [
          ...reviews.map(r => ({ kind: 'review', id: r.id, at: r.created_at, by: r.reviewer_id, reviewer_email: identity.emailOf(r.reviewer_id), disposition: r.disposition, why: r.note,
            evidence_id: r.evidence_id, pilot_report_id: r.pilot_report_id ?? null, finding_key: r.finding_key ?? null })),
          ...retests.map(r => ({ kind: 'retest', id: r.id, at: r.created_at, by: r.reviewer_id, reviewer_email: identity.emailOf(r.reviewer_id), decision: r.decision, why: r.rationale,
            remediation_id: r.remediation_id, evidence_id: r.evidence_id })),
        ].sort((a, b) => b.at - a.at);
        out.push({ organization_id: bucket.record.id, organization_name: bucket.record.name, engagement: { id: engagement.id, title: engagement.title, status: engagement.status },
          pilot_reports: reports.length, waiting, decisions });
        audit(bucket, principal, 'list', 'engagement', null, 'allowed', engagement.id);
      }
    }
    return paged(out, query);
  }

  /* ---- Scan's monitor event delivery ----------------------------------------------------------- */
  // Authenticated by the shared secret, not by a session. Nothing is read from the body until its signature is good. The state a
  // receiver keeps (the last sequence and the digest of each delivery id) is read from the stored events, so a restart keeps it.
  const badSignatures = new Map();
  function receiveDelivery({ raw, signature, delivery, source = 'local' }) {
    if (!monitorSecret) return [503, ack('rejected', 0, 'this receiver is not configured')];
    const t = now();
    const recent = badSignatures.get(source);
    if (recent && recent.until > t && recent.count >= 20) return [429, ack('rejected', 0, 'too many refused deliveries from this source')];
    if (!Buffer.isBuffer(raw) || !signatureValid(monitorSecret, raw, signature)) {
      const entry = recent && recent.until > t ? recent : { count: 0, until: t + 300_000 };
      entry.count += 1;
      badSignatures.set(source, entry);
      if (badSignatures.size > 1000) badSignatures.delete(badSignatures.keys().next().value);
      record('system', { realm: 'system', action: 'create', type: 'monitordelivery', outcome: 'denied' });
      return [401, ack('rejected', 0, 'signature missing or invalid')];
    }
    let envelope;
    try { envelope = JSON.parse(raw.toString('utf8')); } catch { return [400, ack('rejected', 0, 'not a monitor event envelope')]; }
    const keys = ['authentication', 'content_sha256', 'delivery_id', 'event', 'explanation', 'retest_requires_human_approval', 'schema'];
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).sort().join() !== keys.join()) return [400, ack('rejected', 0, 'not a monitor event envelope')];
    if (envelope.schema !== EVENT_SCHEMA) return [400, ack('rejected', 0, 'unsupported schema')];
    if (!valid(schema.$defs.monitorevent_create.properties.event, envelope.event) || typeof envelope.explanation !== 'string' || envelope.explanation.length > 2000
      || envelope.retest_requires_human_approval !== true || !envelope.authentication || typeof envelope.authentication !== 'object') return [400, ack('rejected', 0, 'not a monitor event envelope')];
    const event = envelope.event;
    if (envelope.delivery_id !== deliveryId(event) || envelope.content_sha256 !== contentSha256(event) || (delivery !== undefined && delivery !== envelope.delivery_id)) {
      return [400, ack('rejected', 0, 'envelope does not match its event')];
    }
    let found;
    for (const bucket of organizations.values()) {
      const registered = [...bucket.monitorsubscription.values()].find(m => m.subscription === event.subscription);
      if (registered) found = { bucket, registered };
    }
    if (!found) return [404, ack('rejected', 0, 'no such subscription is registered')];
    const { bucket, registered } = found;
    const mine = [...bucket.monitorevent.values()].filter(e => e.engagement_id === registered.engagement_id && e.event.subscription === event.subscription);
    const last = Math.max(0, ...mine.map(e => e.event.sequence));
    const known = mine.find(e => e.event.sequence === event.sequence);
    if (known) {
      return (known.content_sha256 ?? contentSha256(known.event)) === envelope.content_sha256 ? [200, ack('duplicate', last)]
        : [409, ack('conflict', last, 'same delivery id with different content')];
    }
    if (event.sequence <= last) return [409, ack('conflict', last, 'sequence already passed under another id')];
    if (last !== 0 && event.sequence !== last + 1) return [202, ack('gap', last, 'events are missing before this one')];
    const engagement = bucket.engagement.get(registered.engagement_id);
    if (!engagement || engagement.status === 'closed') return [409, ack('conflict', last, 'the engagement is closed')];
    const made = { id: newId('mev'), organization_id: bucket.record.id, created_at: now(), engagement_id: registered.engagement_id, imported_by: `delivery:${event.subscription}`, event,
      delivery_id: envelope.delivery_id, content_sha256: envelope.content_sha256, explanation: envelope.explanation, authentication: envelope.authentication };
    bucket.monitorevent.set(made.id, made);
    record(bucket.record.id, { realm: 'system', action: 'create', type: 'monitorevent', id: made.id, engagementId: registered.engagement_id, outcome: 'allowed' });
    // An event that leaves the saved report stale or unknown asks a person whether to retest; nothing here runs one.
    if (event.report_freshness !== 'current') {
      const request = { id: newId('rtq'), organization_id: bucket.record.id, created_at: now(), engagement_id: registered.engagement_id, schema: RETEST_SCHEMA, request_id: envelope.delivery_id,
        subscription: event.subscription, monitor_event_id: made.id, state: 'pending', decided_by: null, decided_at: null };
      bucket.retestrequest.set(request.id, request);
      record(bucket.record.id, { realm: 'system', action: 'create', type: 'retestrequest', id: request.id, engagementId: registered.engagement_id, outcome: 'allowed' });
    }
    return [200, ack('accepted', event.sequence)];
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
    '/v1/sessions/oidc': ['oidc_session_create', async (b, source) => {
      const session = await oidcSession(b, source, b.organization_id);
      const bucket = organizations.get(b.organization_id);
      if (bucket) audit(bucket, { accountId: session.account_id, realm: 'customer' }, 'create', 'session', null, 'allowed');
      return session;
    }],
    '/v1/staff/sessions/oidc': ['oidc_staff_session_create', (b, source) => oidcSession(b, source, null)],
    // The browser's authorization-code sign-in: this service redeems the code (PKCE) at the issuer's own token endpoint, then treats the
    // ID token exactly as the two routes above do. Any failure is the same refusal as a bad token.
    '/v1/oidc/callback': ['oidc_callback_create', async (b, source) => {
      if (!boundary) notFound();
      const browser = oidc.issuers?.[b.issuer]?.browser;
      const entry = oidc.issuers?.[b.issuer];
      let idToken;
      try {
        if (!browser || !browser.redirect_uris.includes(b.redirect_uri)) throw new Error('not configured');
        const answer = await (oidc.fetch ?? globalThis.fetch)(browser.token_endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code: b.code, code_verifier: b.code_verifier, redirect_uri: b.redirect_uri,
            client_id: Array.isArray(entry.audience) ? entry.audience[0] : entry.audience }) });
        if (!answer.ok) throw new Error('refused');
        idToken = (await answer.json()).id_token;
        if (typeof idToken !== 'string') throw new Error('no id token');
      } catch {
        nonces.delete(b.nonce);
        return identity.refuseOidc(b.organization_id ?? null, source);
      }
      const session = await oidcSession({ id_token: idToken, nonce: b.nonce }, source, b.organization_id ?? null);
      const bucket = organizations.get(b.organization_id);
      if (bucket) audit(bucket, { accountId: session.account_id, realm: 'customer' }, 'create', 'session', null, 'allowed');
      return session;
    }],
    '/v1/enrollments': ['enrollment_create', b => identity.enroll(b)],
    '/v1/enrollments/confirm': ['enrollment_confirm', b => identity.confirm(b)],
    '/v1/recoveries': ['recovery_create', (b, source) => identity.recover(b, source)],
  };

  async function handleRequest({ method, path, token, body, source, query }) {
    // `invalid` is set once the caller is known, so a refused body can be recorded.
    let invalid = () => {};
    const checked = name => valid(schema.$defs[name], body) ? body : (invalid(name), stop(400, 'invalid request'));
    if (unrecorded) stop(503, 'the audit trail cannot be written');
    tick();
    if (method === 'POST' && path === '/v1/oidc/nonces') return [201, newNonce()];
    // Which identity providers the browser may send a person to. Public by nature; only addresses the operator configured.
    if (method === 'GET' && path === '/v1/oidc/providers') {
      if (!boundary) return [200, { items: [] }];
      return [200, { items: Object.entries(oidc.issuers).filter(([, e]) => e.browser).map(([issuer, e]) => ({ issuer, authorization_endpoint: e.browser.authorization_endpoint,
        client_id: Array.isArray(e.audience) ? e.audience[0] : e.audience, redirect_uris: e.browser.redirect_uris, realms: e.realms ?? ['customer'], mfa_acr: e.mfaAcr ?? [] })) }];
    }
    if (method === 'POST' && Object.hasOwn(PUBLIC, path)) {
      const [shape, run] = PUBLIC[path];
      return [201, await run(checked(shape), source)];
    }
    const principal = identity.authenticate(token);
    if (!principal) {
      tally('system', 'token', 'customer');
      stop(401, 'authentication required');
    }
    if (method === 'GET' && path === '/v1/session') {
      // What the workspace needs to know about its own user.
      const me = identity.describe(principal.accountId);
      const bucket = organizations.get(me.organization_id);
      return [200, { account_id: me.account_id, email: identity.emailOf(principal.accountId), realm: me.realm,
        organization_id: me.organization_id, role: bucket ? roleIn(principal, bucket) : me.staff_role }];
    }
    if (method === 'GET' && path === '/v1/sessions') return [200, paged(identity.sessionsOf(principal.accountId, token), query)];
    const session = /^\/v1\/sessions\/(ses_[0-9a-f]{16})$/.exec(path);
    if (method === 'DELETE' && session) {
      // Only one's own: another account's session is indistinguishable from none.
      if (!identity.endSession(principal.accountId, session[1])) notFound();
      return [204];
    }
    if (method === 'GET' && path === '/v1/operations') return [200, operations(principal)];
    // Rotates the record data key: a new key version, and every stored row sealed again under it, in one transaction on this service's own
    // store (so its view of the rows stays right). A staff administrator with a second factor only; on the record whether or not it worked.
    // The key itself is never in an answer or an event, only its version number is in the answer.
    if (method === 'POST' && path === '/v1/operations/data-key') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      if (!recordStore?.rotateKey) stop(409, 'no durable record store is configured');
      if (!storeReady) stop(503, 'the record store has not been loaded');
      let rotated;
      try {
        // In the same line as every save, so no save runs while the rows are being sealed again.
        const work = saving.then(() => recordStore.rotateKey());
        saving = work.catch(() => {});
        rotated = await work;
      } catch {
        record('system', { principal, action: 'update', type: 'datakey', outcome: 'rejected' });
        stop(503, 'the data key was not rotated');
      }
      record('system', { principal, action: 'update', type: 'datakey', outcome: 'allowed' });
      return [200, { version: rotated.version, rotated_at: now() }];
    }
    if (method === 'DELETE' && path === '/v1/session') {
      identity.logout(token);
      return [204];
    }
    if (method === 'POST' && path === '/v1/organizations') return [201, createOrganization(principal, checked('organization_create'))];
    // The reviewer's own work: engagements they are assigned to with the customer's review consent in force, what waits for a decision,
    // and the decisions they have recorded (who, when, why). Reading it is recorded in each organization it touches.
    if (method === 'GET' && path === '/v1/staff/assignments') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_reviewer') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      return [200, assignments(principal, query)];
    }
    if (path === '/v1/staff/accounts' && method === 'GET') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      record('system', { principal, action: 'list', type: 'staffaccount', outcome: 'allowed' });
      return [200, paged(identity.staffAccounts(), query)];
    }
    const staffAccount = /^\/v1\/staff\/accounts\/(acc_[0-9a-f]{16})$/.exec(path);
    if (staffAccount && method === 'PATCH') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      checked('staff_account_update');
      const target = identity.staffAccounts().find(a => a.account_id === staffAccount[1]) || notFound();
      if (target.account_id === principal.accountId) stop(409, 'an administrator cannot disable their own account');
      if (target.role === 'staff_admin' && target.status === 'active'
        && identity.staffAccounts().filter(a => a.role === 'staff_admin' && a.status === 'active').length < 2) stop(409, 'the last active administrator cannot be disabled');
      identity.disable(target.account_id);
      withdraw('staffaccount', null, { id: target.account_id });
      record('system', { principal, action: 'update', type: 'staffaccount', id: target.account_id, outcome: 'allowed' });
      return [200, { ...target, status: 'disabled' }];
    }
    // Requests for help from every organization, newest first: what the customer wrote and where it stands, nothing else of theirs.
    if (method === 'GET' && path === '/v1/staff/support') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      const items = [...organizations.values()].flatMap(b => [...b.supportrequest.values()].map(r => ({ organization_id: b.record.id, organization_name: b.record.name, ...r })))
        .sort((x, y) => y.created_at - x.created_at);
      record('system', { principal, action: 'list', type: 'supportrequest', outcome: 'allowed' });
      return [200, paged(items, query)];
    }
    // A staff administrator invites a staff reviewer (never another administrator). The invitation is delivered out of band, as every
    // invitation is; the reviewer enrolls with a password and a second factor, and reaches an engagement only once assigned to it.
    if (method === 'POST' && path === '/v1/staff/accounts') {
      if (principal.realm !== 'staff' || principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      const input = checked('staff_account_create');
      const accountId = identity.invite({ email: input.email, staffRole: input.role });
      if (!accountId) stop(409, 'already a staff account');
      record('system', { principal, action: 'create', type: 'staffaccount', id: accountId, outcome: 'allowed' });
      return [201, { account_id: accountId, email: input.email, role: input.role, status: 'invited' }];
    }
    // Events outside any organization, and what has been deleted: staff administrators only.
    const retained = /^\/v1\/deletions\/(del_[0-9a-f]{16})\/audit$/.exec(path);
    if (method === 'GET' && (path === '/v1/audit' || path === '/v1/deletions' || retained)) {
      if (principal.staffRole !== 'staff_admin') stop(403, 'not permitted');
      if (principal.assurance !== 'mfa') stop(403, 'multi-factor assurance required');
      flush();
      const chain = retained ? (deletions.find(d => d.id === retained[1]) || notFound()).organization_id : 'system';
      const raw = path === '/v1/deletions' ? { items: structuredClone(deletions) } : trail.read(chain);
      const payload = { ...raw, ...paged(raw.items, query) };
      record('system', { principal, action: 'list', type: path === '/v1/deletions' ? 'deletion' : 'audit', outcome: 'allowed' });
      return [200, payload];
    }
    const match = /^\/v1\/organizations\/(org_[0-9a-f]{16})(?:\/([a-z]+)(?:\/([a-z]{3}_[0-9a-f]{16})(\/reviewers|\/content|\/report)?)?)?$/.exec(path) || notFound();
    const [, organizationId, collection, id, part] = match;
    const bucket = organizations.get(organizationId);
    if (!collection) {
      if (method === 'DELETE') {
        authorize(principal, bucket, 'data', 'delete');
        removeOrganization(principal, bucket, checked('organization_delete'));
        return [204];
      }
      // The profile is the owners' to change: the name, two contact addresses, a locale and a time zone. Nothing else about the organization is
      // editable (its identifier, creation time and retention are fixed; an account's email is its identity). Each change is on the record by
      // the names of the fields it touched, never their values, and the owners read that history at /profilechanges.
      if (method === 'PATCH') {
        authorize(principal, bucket, 'organization', 'update');
        const input = checked('organization_update');
        if (input.name !== undefined) input.name = input.name.trim();
        if (input.name === '') stop(400, 'invalid request');
        if (typeof input.time_zone === 'string') {
          try { new Intl.DateTimeFormat('en', { timeZone: input.time_zone }); } catch { stop(400, 'invalid request'); }
        }
        const touched = Object.keys(input).filter(field => (bucket.record[field] ?? null) !== input[field]);
        for (const field of touched) bucket.record[field] = input[field];
        if (touched.length) bucket.record.profile_changes = [...(bucket.record.profile_changes ?? []), { at: now(), by: principal.accountId, fields: touched }].slice(-200);
        audit(bucket, principal, 'update', 'organization', organizationId, 'allowed');
        return [200, profileOf(bucket)];
      }
      if (method !== 'GET') notFound();
      authorize(principal, bucket, 'organization', 'read');
      audit(bucket, principal, 'read', 'organization', organizationId, 'allowed');
      // What the customer may know of how long records are kept; no other setting.
      return [200, { ...profileOf(bucket), retention: { closed_engagement_ms: periods.closedEngagementMs ?? null, artifact_ms: periods.artifactMs ?? null } }];
    }
    if (collection === 'profilechanges' && !id && method === 'GET') {
      authorize(principal, bucket, 'organization', 'update', undefined, 'list');
      audit(bucket, principal, 'list', 'organization', organizationId, 'allowed');
      return [200, paged((bucket.record.profile_changes ?? []).map((c, index) => ({ id: `chg_${index}`, ...c })).reverse(), query)];
    }
    if (collection === 'export' && !id && method === 'GET') return [200, exportData(principal, bucket)];
    if (collection === 'downloads' && !id && method === 'POST') {
      authorize(principal, bucket, 'grant', 'create', undefined, 'redeem');
      return [200, redeem(principal, bucket, checked('download_create'))];
    }
    const type = Object.hasOwn(COLLECTIONS, collection) ? COLLECTIONS[collection] : notFound();
    if (part === '/report') {
      if (method !== 'GET' || type !== 'engagement') notFound();
      return [200, engagementReport(principal, bucket, id)];
    }
    if (part === '/content') {
      if (type !== 'evidence') notFound();
      if (method === 'PUT') {
        const stored = upload(principal, bucket, id, body);
        // With a key service the file's key must be wrapped before the upload counts as stored.
        try {
          await artifacts.commit(id);
        } catch {
          artifacts.destroy(id);
          audit(bucket, principal, 'upload', 'content', id, 'rejected', bucket.evidence.get(id)?.engagement_id);
          stop(503, 'the key service is unavailable; nothing was stored');
        }
        return [201, stored];
      }
      if (method !== 'DELETE') notFound();
      removeContent(principal, bucket, id);
      return [204];
    }
    if (part) {
      if (method !== 'PUT' || type !== 'engagement') notFound();
      return [200, assignReviewers(principal, bucket, id, checked('reviewers_update'))];
    }
    if (method === 'GET' && type === 'audit') return [200, id ? notFound() : history(principal, bucket, query)];
    if (method === 'GET' && !id) {
      const { items, extra } = refine(principal, bucket, type, list(principal, bucket, type), query);
      return [200, { ...paged(items, query), ...extra }];
    }
    if (method === 'GET') return [200, read(principal, bucket, type, id)];
    // Authorization precedes validation, so an outsider learns nothing from either.
    // Set only here, and used only after authorize() has passed, so a caller with no role in an
    // organization cannot write to its trail with refused bodies.
    invalid = () => audit(bucket, principal, method === 'POST' ? 'create' : 'update', type, id ?? null, 'rejected');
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
    // A data directory the operator named is theirs: stopping must not delete what is stored in it.
    if (dataDir) artifacts.release(); else artifacts.close();
    if (!dataDir) rmSync(directory, { recursive: true, force: true });
  }

  if (restored) {
    load(restored);
    rmSync(marker, { force: true }); // only a restore that finished leaves the directory unmarked
  }

  return { identity, handle, purge, tick, close, backup, rotateAuditKey: kid => trail.rotate(kid), rotateArtifactKeys, rotateArtifactKeysDurable, persistArtifactKeys, reloadArtifacts, artifactKeyVersion: id => artifacts.versionOf(id), reauthorize, pendingReauthorization, dataDir: directory, loadRecords, settle, bootstrapStaff, linkIdentities, recordBackup };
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

// The workspace is served from the same origin, so no cross-origin access exists.
const APP = new Map([['/app/', ['index.html', 'text/html']], ['/app/main.mjs', ['main.mjs', 'text/javascript']],
  ['/app/engagements.mjs', ['engagements.mjs', 'text/javascript']], ['/app/remediation.mjs', ['remediation.mjs', 'text/javascript']],
  ['/app/monitoring.mjs', ['monitoring.mjs', 'text/javascript']], ['/app/federated.mjs', ['federated.mjs', 'text/javascript']], ['/app/notifications.mjs', ['notifications.mjs', 'text/javascript']], ['/app/settings.mjs', ['settings.mjs', 'text/javascript']], ['/app/readiness.mjs', ['readiness.mjs', 'text/javascript']],
  ['/app/kit.mjs', ['kit.mjs', 'text/javascript']], ['/app/intake.mjs', ['intake.mjs', 'text/javascript']], ['/app/pilot.mjs', ['pilot.mjs', 'text/javascript']], ['/app/reviewer.mjs', ['reviewer.mjs', 'text/javascript']], ['/app/support.mjs', ['support.mjs', 'text/javascript']], ['/app/report.mjs', ['report.mjs', 'text/javascript']]]);
const APP_POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function createHttpServer(service, { tls, trustedProxies = [] } = {}) {
  // Expiry and cleanup also happen while no request arrives.
  const timer = setInterval(() => {
    service.identity.sweep();
    service.tick();
    service.settle().catch(error => console.error(`Records not saved: ${error.message}`));
  }, POLICY.sweepMs).unref();
  // TLS is off unless the operator supplies options from tlsOptions(); the listener stays on loopback either way.
  return (tls ? createSecureServer : createServer)({ ...tls, requestTimeout: 10_000, headersTimeout: 10_000 }, async (request, response) => {
    let status;
    let payload;
    try {
      // A name other than loopback means a browser was led here, as by DNS rebinding.
      if (!/^(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/.test(request.headers.host || '')) stop(421, 'unknown host');
      const token = /^Bearer ([A-Za-z0-9_-]{1,128})$/.exec(request.headers.authorization || '')?.[1];
      const path = request.url.split('?', 1)[0];
      if (request.method === 'GET' && APP.has(path)) {
        const [file, type] = APP.get(path);
        const page = readFileSync(new URL(`../../../apps/customer/${file}`, import.meta.url));
        response.writeHead(200, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': APP_POLICY, 'Content-Type': `${type}; charset=utf-8` });
        return response.end(page);
      }
      let body;
      if (request.method === 'POST' && path === '/v1/monitor/deliveries') {
        // Scan's delivery is authenticated by its signature over the exact bytes, so the body is kept as bytes.
        const raw = await readBody(request, MAX_BODY, /^application\/json\s*(;|$)/i);
        [status, payload] = await service.handle({ method: 'POST', path, raw: raw ?? Buffer.alloc(0), signature: request.headers['x-tokenscope-signature'], delivery: request.headers['x-tokenscope-delivery'],
          source: clientSource(request.socket.remoteAddress, request.headers['x-forwarded-for'], trustedProxies) });
      } else if (request.method === 'PUT' && path.endsWith('/content')) {
        // Nothing large is read for a caller with no session.
        if (!service.identity.authenticate(token)) stop(401, 'authentication required');
        body = await readBody(request, MAX_ARTIFACT_BYTES, /^application\/octet-stream$/i);
      } else body = await readJson(request);
      if (status === undefined) [status, payload] = await service.handle({ method: request.method, path, token, body, query: Object.fromEntries(new URL(request.url, 'http://x').searchParams), source: clientSource(request.socket.remoteAddress, request.headers['x-forwarded-for'], trustedProxies) });
    } catch (error) {
      status = error instanceof AuthError ? 401 : error instanceof HttpError ? error.status : 500;
      payload = { error: status === 500 ? 'internal error' : error.message };
    }
    if (payload instanceof PlainText) {
      response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload.text) });
      return response.end(payload.text);
    }
    const bytes = Buffer.isBuffer(payload);
    // A length, not chunked encoding: a simple client (Scan's sender) reads everything after the headers as the body.
    const out = bytes ? payload : payload && Buffer.from(JSON.stringify(payload));
    response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(payload && { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json; charset=utf-8' }),
      ...(bytes && { 'Content-Disposition': 'attachment' }), 'Content-Length': out ? out.length : 0 });
    response.end(out);
  }).on('close', () => clearInterval(timer));
}

export const LOOPBACK = '127.0.0.1';

// CUSTOMER_API_AUDIT_KEY: one key. CUSTOMER_API_AUDIT_KEYS: {"k1": hex, "k2": hex} with
// CUSTOMER_API_AUDIT_KEY_CURRENT, to rotate. Keys come from the environment, never from files in the repository.
export function auditKeysFromEnvironment(env) {
  const hex = value => Buffer.from(value, 'hex');
  if (env.CUSTOMER_API_AUDIT_KEYS) {
    return { keys: Object.fromEntries(Object.entries(JSON.parse(env.CUSTOMER_API_AUDIT_KEYS)).map(([kid, value]) => [kid, hex(value)])),
      current: env.CUSTOMER_API_AUDIT_KEY_CURRENT };
  }
  return env.CUSTOMER_API_AUDIT_KEY ? { key: hex(env.CUSTOMER_API_AUDIT_KEY) } : {};
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const env = process.env;
  // A configuration that is contradictory, or that lacks what its profile requires, stops here.
  const problems = validateConfiguration(env);
  if (problems.length) {
    console.error(`Not started. The configuration has ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
  const period = name => env[name] === undefined ? undefined : Number(env[name]);
  const dataDir = env.CUSTOMER_API_DATA_DIR || fileURLToPath(new URL('../.data', import.meta.url));
  // Every integration below is off unless its variable is set. Keys, certificates and backups
  // are kept apart from the data directory, and the service refuses to start if they are not.
  const apart = [dataDir, env.CUSTOMER_API_BACKUP_SINK || env.CUSTOMER_API_BACKUP_DIR];
  // OpenBao: the same keys kept off the host, and a Transit key that wraps each stored file's key.
  const bao = env.CUSTOMER_API_OPENBAO_ADDR ? { address: env.CUSTOMER_API_OPENBAO_ADDR, token: tokenFromFile(env.CUSTOMER_API_OPENBAO_TOKEN_FILE, apart),
    development: env.CUSTOMER_API_KEYSERVICE_DEV === '1' } : null;
  const keyService = bao && env.CUSTOMER_API_OPENBAO_TRANSIT_KEY ? openBaoTransit({ ...bao, keyName: env.CUSTOMER_API_OPENBAO_TRANSIT_KEY }) : undefined;
  const provided = env.CUSTOMER_API_KEY_FILE
    ? await resolveKeys(fileKeyProvider({ file: env.CUSTOMER_API_KEY_FILE, dataDir, backupDir: env.CUSTOMER_API_BACKUP_SINK || env.CUSTOMER_API_BACKUP_DIR }))
    : bao ? await resolveKeys(openBaoKeyProvider({ ...bao, mount: env.CUSTOMER_API_OPENBAO_KV_MOUNT, path: env.CUSTOMER_API_OPENBAO_KV_PATH })) : null;
  // Federated sign-in is off unless an issuer file is given; the issuers are checked as the service starts.
  // An issuer marked "discover" has its keys read from its own discovery document (Keycloak or any OpenID provider).
  const oidc = env.CUSTOMER_API_OIDC_CONFIG ? await discoverIssuers(JSON.parse(readFileSync(env.CUSTOMER_API_OIDC_CONFIG, 'utf8')).issuers) : undefined;
  // Durable records: PostgreSQL over TLS, its password from a file kept apart, the data key wrapped by the key service.
  const pgConnect = env.CUSTOMER_API_POSTGRES_HOST ? (() => {
    const password = secretFile(env.CUSTOMER_API_POSTGRES_PASSWORD_FILE, { apart, what: 'the PostgreSQL password file' }).toString('utf8').trim();
    const ca = env.CUSTOMER_API_POSTGRES_CA_FILE ? readFileSync(env.CUSTOMER_API_POSTGRES_CA_FILE) : null;
    return () => connectPostgres({ host: env.CUSTOMER_API_POSTGRES_HOST, port: Number(env.CUSTOMER_API_POSTGRES_PORT || 5432), user: env.CUSTOMER_API_POSTGRES_USER,
      password, database: env.CUSTOMER_API_POSTGRES_DATABASE, development: env.CUSTOMER_API_POSTGRES_DEV === '1',
      ...(ca && { tls: { ca, servername: env.CUSTOMER_API_POSTGRES_SERVERNAME || env.CUSTOMER_API_POSTGRES_HOST } }) });
  })() : null;
  const recordStore = pgConnect ? postgresRecordStore({ keyService, connect: pgConnect }) : undefined;
  const backupKey = provided ? provided.backup : Buffer.from(env.CUSTOMER_API_BACKUP_KEY || '', 'hex');
  // The place backups are written to and, with CUSTOMER_API_RECOVER, read from.
  const s3Of = prefix => s3Sink({ endpoint: env.CUSTOMER_API_BACKUP_S3_ENDPOINT, bucket: env.CUSTOMER_API_BACKUP_S3_BUCKET, prefix,
    region: env.CUSTOMER_API_BACKUP_S3_REGION, development: env.CUSTOMER_API_BACKUP_S3_DEV === '1', ...s3CredentialsFromFile(env.CUSTOMER_API_BACKUP_S3_CREDENTIALS, apart) });
  const sinkOf = () => env.CUSTOMER_API_BACKUP_S3_ENDPOINT ? s3Of(env.CUSTOMER_API_BACKUP_S3_PREFIX) : directorySink(env.CUSTOMER_API_BACKUP_SINK, { dataDir });
  // The database's own backups sit beside the service's, under database/ (a folder of the sink or a prefix of the bucket).
  const databaseSinkOf = () => env.CUSTOMER_API_BACKUP_S3_ENDPOINT ? s3Of(`${env.CUSTOMER_API_BACKUP_S3_PREFIX ?? ''}database/`)
    : directorySink(join(env.CUSTOMER_API_BACKUP_SINK, 'database'), { dataDir });
  // Health, readiness and metrics are off unless a token is configured: an owner-only file, kept apart from the data, holding
  // 16 to 128 characters of letters, digits, - and _. It is separate from every session token.
  let probes;
  if (env.CUSTOMER_API_METRICS_TOKEN_FILE) {
    try {
      const token = secretFile(env.CUSTOMER_API_METRICS_TOKEN_FILE, { apart, what: 'the metrics token file' }).toString('utf8').trim();
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new RecoveryError('the metrics token is 16 to 128 letters, digits, - or _');
      probes = { token };
    } catch (error) {
      console.error(`Not started. ${error.message}.`);
      process.exit(1);
    }
  }
  // Scan's monitor event delivery is received only when a shared secret is configured: an owner-only file, kept apart from the data, of at least 32 bytes.
  let monitorSecret;
  if (env.CUSTOMER_API_MONITOR_SECRET_FILE) {
    try {
      monitorSecret = secretFrom(secretFile(env.CUSTOMER_API_MONITOR_SECRET_FILE, { apart, what: 'the monitor delivery secret file' }));
    } catch (error) {
      console.error(`Not started. ${error.message}.`);
      process.exit(1);
    }
  }
  // Development and staging only (refused under the production profile): invitations go to an owner-only file.
  let deliver;
  if (env.CUSTOMER_API_OUTBOX_FILE) {
    try {
      deliver = outboxDelivery(env.CUSTOMER_API_OUTBOX_FILE, { apart });
    } catch (error) {
      console.error(`Not started. ${error.message}.`);
      process.exit(1);
    }
  }
  const options = {
    dataDir, oidc, keyService, recordStore, deliver, probes, monitorSecret,
    audit: { ...(provided ? provided.audit : auditKeysFromEnvironment(env)),
      anchorFile: env.CUSTOMER_API_AUDIT_ANCHOR, maxEvents: period('CUSTOMER_API_AUDIT_MAX_EVENTS') },
    retention: { closedEngagementMs: period('CUSTOMER_API_CLOSED_ENGAGEMENT_MS'), artifactMs: period('CUSTOMER_API_ARTIFACT_MS') },
  };
  // Before anything is wrapped under it: a misspelled Transit key name would otherwise be created by the first wrap.
  if (keyService) {
    try {
      await keyService.verify();
    } catch (error) {
      console.error(`Not started. ${error.message}.`);
      process.exit(1);
    }
  }
  let service;
  if (env.CUSTOMER_API_RECOVER === 'latest') {
    // A new host: the newest backup is restored into the empty data directory, and what was withdrawn since is applied from the old ledger.
    try {
      const recovered = await recoverFromSink({ sink: sinkOf(), key: backupKey, createService, options, survivingDataDir: env.CUSTOMER_API_SURVIVING_DATA_DIR,
        acceptWithoutLedger: env.CUSTOMER_API_RECOVER_WITHOUT_LEDGER === '1' });
      service = recovered.service;
      console.log(`Recovered from ${recovered.report.backup}: ${recovered.report.organizations} organization(s), ${recovered.report.files} file(s); ${recovered.report.accounts_awaiting} account(s) await reauthorization.`);
    } catch (error) {
      console.error(`Not started. ${error.message}.`);
      process.exit(1);
    }
  } else {
    service = createService(options);
  }
  // A stored file whose key cannot be unwrapped stops the start: nothing is served half restored.
  if (keyService) {
    if (recordStore) {
      try {
        const loaded = await service.loadRecords();
        console.log(`Records: ${loaded.rows} loaded from PostgreSQL${loaded.migrated?.length ? `, migrations ${loaded.migrated.join(', ')} applied` : ''}${loaded.quarantined ? '; the audit trail did not continue the store, so every account waits for an operator to reauthorize it' : ''}.`);
      } catch (error) {
        console.error(`Not started. ${error.message}.`);
        process.exit(1);
      }
    }
    const reloaded = await service.reloadArtifacts();
    if (reloaded.failed.length) {
      console.error(`Not started. ${reloaded.failed.length} stored file key${reloaded.failed.length === 1 ? '' : 's'} could not be unwrapped by the key service.`);
      process.exit(1);
    }
  }
  // Operator lists, applied once the stored records are loaded. A list that does not apply stops the start.
  const listOf = (file, name) => {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed?.[name])) throw new RecoveryError(`${file} holds a list called ${name}`);
    return parsed[name];
  };
  try {
    if (env.CUSTOMER_API_BOOTSTRAP_STAFF) {
      const done = service.bootstrapStaff(listOf(env.CUSTOMER_API_BOOTSTRAP_STAFF, 'staff'));
      console.log(done.skipped ? `Bootstrap not applied: ${done.skipped}.` : `Bootstrap: ${done.invited} staff invitation(s) written to the outbox.`);
    }
    if (env.CUSTOMER_API_OIDC_LINKS) console.log(`Identity links: ${service.linkIdentities(listOf(env.CUSTOMER_API_OIDC_LINKS, 'links')).linked} applied.`);
    await service.settle();
  } catch (error) {
    console.error(`Not started. ${error.message}.`);
    process.exit(1);
  }
  const interval = period('CUSTOMER_API_BACKUP_MS') ?? DEFAULT_BACKUP_MS;
  if (env.CUSTOMER_API_BACKUP_SINK || env.CUSTOMER_API_BACKUP_S3_ENDPOINT) {
    const sink = sinkOf();
    const take = () => shipBackup({ service, key: backupKey, sink, at: Date.now() })
      .then(r => { service.recordBackup('service', true); return r; }, error => { service.recordBackup('service', false); throw error; });
    await take(); // fails at start, not at the first interval, if the sink or key is wrong
    // A later failure is reported, never silent; the older backups are untouched by it.
    setInterval(() => take().catch(error => console.error(`Backup failed: ${error.message}`)), interval).unref();
  } else if (env.CUSTOMER_API_BACKUP_DIR) {
    const take = () => writeBackup(service.backup(backupKey), env.CUSTOMER_API_BACKUP_DIR, Date.now());
    take();
    setInterval(take, interval).unref();
  }
  // The record database is backed up on the same interval, sealed under the same backup key, beside the service's own backups.
  if (recordStore && (env.CUSTOMER_API_BACKUP_SINK || env.CUSTOMER_API_BACKUP_S3_ENDPOINT)) {
    const sink = databaseSinkOf();
    const take = () => shipDatabaseBackup({ connect: pgConnect, key: backupKey, sink, at: Date.now() })
      .then(r => { service.recordBackup('database', true); return r; }, error => { service.recordBackup('database', false); throw error; });
    await take();
    setInterval(() => take().catch(error => console.error(`Database backup failed: ${error.message}`)), interval).unref();
  }
  const tls = env.CUSTOMER_API_TLS_CERT || env.CUSTOMER_API_TLS_KEY
    ? tlsOptions({ cert: env.CUSTOMER_API_TLS_CERT, key: env.CUSTOMER_API_TLS_KEY, dataDir, backupDir: env.CUSTOMER_API_BACKUP_SINK || env.CUSTOMER_API_BACKUP_DIR }) : undefined;
  const port = Number(env.CUSTOMER_API_PORT || 41901);
  createHttpServer(service, { tls, trustedProxies: parseTrusted(env.CUSTOMER_API_TRUSTED_PROXIES) }).listen(port, LOOPBACK,
    () => console.log(`Synthetic customer API on ${tls ? 'https' : 'http'}://${LOOPBACK}:${port}. No accounts exist; no invitation is delivered.`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await service.settle().catch(() => {}); service.close(); process.exit(0); });
}
