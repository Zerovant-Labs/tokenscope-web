// O16: export, deletion and expiry of synthetic data. No approved text sets a
// retention period, so none is configured here, and there are no backups.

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

// Periods are configured, never assumed: production retention is not decided.
export function retentionPolicy({ closedEngagementMs, artifactMs, ...unknown } = {}) {
  const periods = { closedEngagementMs, artifactMs };
  if (Object.keys(unknown).length || Object.values(periods).some(p => p !== undefined && !(Number.isSafeInteger(p) && p > 0))) {
    throw new Error('retention periods are positive whole milliseconds');
  }
  return Object.freeze(periods);
}
