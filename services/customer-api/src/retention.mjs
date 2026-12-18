// O16: export, deletion and expiry of synthetic data. O23 Gate A approved, for
// internal synthetic engineering only, a default of 30 days after an engagement
// is closed. Production retention is not decided. Stored files go with their
// engagement; no separate file period is set unless configured.
export const DEFAULT_CLOSED_ENGAGEMENT_MS = 30 * 86_400_000;

// Everything recorded for one organization. Identity secrets are not records.
export function exportOrganization(bucket, at) {
  const records = {};
  for (const [name, value] of Object.entries(bucket)) {
    if (value instanceof Map) records[name] = [...value.values()];
  }
  return structuredClone({ exported_at: at, organization: bucket.record, records, audit: bucket.audit });
}

// Removes an engagement and everything recorded under it. Returns counts by type.
export function deleteEngagement(bucket, engagementId) {
  const removed = {};
  for (const [name, map] of Object.entries(bucket)) {
    if (!(map instanceof Map)) continue;
    for (const [id, record] of map) {
      if (record.engagement_id === engagementId || (name === 'engagement' && id === engagementId)) {
        map.delete(id);
        removed[name] = (removed[name] || 0) + 1;
      }
    }
  }
  return removed;
}

export const countRecords = bucket => Object.fromEntries(Object.entries(bucket)
  .filter(([, value]) => value instanceof Map && value.size).map(([name, map]) => [name, map.size]));

// Closed engagements older than the period. With no period, nothing is due.
export function dueForDeletion(bucket, at, closedEngagementMs) {
  if (!Number.isSafeInteger(closedEngagementMs)) return [];
  return [...bucket.engagement.values()]
    .filter(e => e.status === 'closed' && at - e.closed_at >= closedEngagementMs).map(e => e.id);
}

// A configured period replaces the default; none is ever longer by omission.
export function retentionPolicy({ closedEngagementMs = DEFAULT_CLOSED_ENGAGEMENT_MS, artifactMs, ...unknown } = {}) {
  const periods = { closedEngagementMs, artifactMs };
  if (Object.keys(unknown).length || Object.values(periods).some(p => p !== undefined && !(Number.isSafeInteger(p) && p > 0))) {
    throw new Error('retention periods are positive whole milliseconds');
  }
  return Object.freeze(periods);
}
