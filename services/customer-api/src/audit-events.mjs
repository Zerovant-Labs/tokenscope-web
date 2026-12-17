// O17: who did what, to which engagement, when, and how it ended. An event is
// built from the fields below only, so record contents, free text, addresses,
// digests and tokens cannot reach the trail.
export const DISPOSITIONS = Object.freeze(['allowed', 'denied', 'rejected']);
const ACTIONS = ['create', 'read', 'list', 'update', 'delete', 'redeem', 'export'];
export const MAX_EVENTS = 10_000;

const idOrNull = (value, prefix = '[a-z]{3}') => typeof value === 'string' && new RegExp(`^${prefix}_[0-9a-f]{16}$`).test(value) ? value : null;

export function createAuditLog({ now, newId, max = MAX_EVENTS }) {
  return function record(bucket, { principal, action, type, id, engagementId, outcome }) {
    if (!ACTIONS.includes(action) || !DISPOSITIONS.includes(outcome) || !/^[a-z]{1,32}$/.test(type)) {
      throw new Error('unrecognized audit event');
    }
    bucket.audit.push(Object.freeze({ id: newId('aud'), organization_id: bucket.record.id, created_at: now(),
      actor_id: idOrNull(principal?.accountId, 'acc'), realm: principal?.realm === 'staff' ? 'staff' : 'customer',
      action, resource_type: type, resource_id: idOrNull(id), engagement_id: idOrNull(engagementId, 'eng'), outcome }));
    if (bucket.audit.length > max) bucket.audit.shift();
  };
}
