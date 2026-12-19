// O09: every access decision. Anything not listed here is denied.
const ALL = ['owner', 'member', 'viewer'];
const WRITERS = ['owner', 'member'];

// resource type -> action -> roles that may take it.
export const POLICY = Object.freeze({
  organization: { read: [...ALL, 'staff_admin'], create: ['staff_admin'], update: ['owner'] },
  membership: { read: ['owner'], create: ['owner', 'staff_admin'], update: ['owner'] },
  engagement: { read: [...ALL, 'staff_reviewer'], create: WRITERS, update: ['owner'] },
  reviewers: { update: ['staff_admin'] },
  consent: { read: ALL, create: ['owner'], update: ['owner'] },
  revision: { read: [...ALL, 'staff_reviewer'], create: WRITERS },
  profile: { read: [...ALL, 'staff_reviewer'], create: WRITERS },
  evidence: { read: [...ALL, 'staff_reviewer'], create: WRITERS },
  review: { read: [...ALL, 'staff_reviewer'], create: ['staff_reviewer'] },
  remediation: { read: [...ALL, 'staff_reviewer'], create: WRITERS, update: WRITERS },
  // Deciding whether a fix held is the reviewer's, not the customer's.
  retest: { read: [...ALL, 'staff_reviewer'], create: ['staff_reviewer'] },
  // WEB17: change history imported from Scan, who acknowledged it, and each person's own notice settings.
  monitorevent: { read: ALL, create: WRITERS },
  acknowledgment: { read: ALL, create: WRITERS },
  preference: { read: ALL, create: ALL, update: ALL },
  // Scan's pilot report, imported as recorded by whoever may import evidence; reviewers read it like evidence.
  pilotreport: { read: [...ALL, 'staff_reviewer'], create: WRITERS },
  // The signers an organization trusts for Scan's signed reports; the owner registers them.
  signerset: { read: ALL, create: ['owner'] },
  // A program's monitor subscription at Scan, tied to one engagement, and the retest requests its events raise for a person to approve or decline.
  monitorsubscription: { read: ALL, create: WRITERS },
  retestrequest: { read: ALL, update: WRITERS },
  // A request for help, written by the customer for staff: the one customer-authored record a staff administrator reads, and only this one.
  supportrequest: { read: [...ALL, 'staff_admin'], create: WRITERS, update: [...WRITERS, 'staff_admin'] },
  // The engagement report assembled from records the caller may already read.
  report: { read: ALL },
  // Readiness, quota and audit status: counts and identifiers, never content.
  operations: { read: ['staff_admin'] },
  subscription: { read: ['owner', 'staff_admin'], create: ['staff_admin'], update: ['staff_admin'] },
  audit: { read: ['owner', 'staff_admin'] },
  // Whoever may read evidence may ask to fetch it; only an owner sees or revokes all grants.
  grant: { create: [...ALL, 'staff_reviewer'], read: ['owner'], update: ['owner'] },
  // Taking all data out, or destroying it, is the customer's alone.
  export: { read: ['owner'] },
  data: { delete: ['owner'] },
  // Uploading the bytes of an evidence record.
  content: { create: WRITERS },
});

export const consentActive = (bucket, engagementId, purpose, at) => [...bucket.consent.values()]
  .some(c => c.engagement_id === engagementId && c.purpose === purpose && c.status === 'active' && at < c.expires_at);

// A reviewer reaches an engagement only while assigned to it, it is not closed,
// and the customer's review consent is in force.
export function reviewable(bucket, engagementId, accountId, at) {
  const engagement = bucket.engagement.get(engagementId);
  return !!engagement && engagement.status === 'active' && engagement.reviewer_ids.includes(accountId)
    && consentActive(bucket, engagementId, 'staff_review', at);
}

// The role this principal holds toward one organization, or null for none.
export function roleIn(principal, bucket) {
  if (principal.realm === 'staff') return principal.staffRole;
  if (principal.organizationId !== bucket.record.id) return null;
  const membership = [...bucket.membership.values()].find(m => m.account_id === principal.accountId && m.status === 'active');
  return membership ? membership.role : null;
}

/*
 * 'hidden'    answer as if nothing exists, so another tenant learns nothing;
 * 'forbidden' the principal may see this organization but not take this action;
 * 'allow'.
 * engagementId is the engagement of the record, or of the record to be created.
 */
export function decide({ principal, bucket, type, action, engagementId, at }) {
  if (!bucket) return 'hidden';
  const role = roleIn(principal, bucket);
  if (!role) return 'hidden';
  if (role === 'staff_reviewer') {
    const assigned = [...bucket.engagement.keys()].filter(id => reviewable(bucket, id, principal.accountId, at));
    if (!assigned.length || (engagementId && !assigned.includes(engagementId))) return 'hidden';
  }
  return POLICY[type]?.[action]?.includes(role) ? 'allow' : 'forbidden';
}
