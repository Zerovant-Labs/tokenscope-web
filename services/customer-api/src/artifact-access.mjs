// O15, partial: short-lived permission to fetch one artifact. No bytes are held
// or served, so redeeming a grant yields the reference an artifact store would
// have to check, and nothing else.
import { createHash, randomBytes } from 'node:crypto';

export const GRANT_MS = 5 * 60_000;
const digest = value => createHash('sha256').update(value).digest('hex');

export function createArtifactAccess({ now }) {
  const tokens = new Map(); // token digest -> grant id; the token itself is not kept

  // Expired grants are removed; the audit trail keeps what happened to them.
  function sweep(bucket) {
    for (const [id, grant] of bucket.grant) if (now() >= grant.expires_at) bucket.grant.delete(id);
    for (const [key, held] of tokens) if (now() >= held.expires) tokens.delete(key);
  }

  return {
    sweep,
    held: () => tokens.size,
    // One evidence record, one account, one use.
    issue(bucket, accountId, evidence, id) {
      sweep(bucket);
      const token = randomBytes(32).toString('base64url');
      const grant = { id, organization_id: bucket.record.id, created_at: now(), engagement_id: evidence.engagement_id,
        evidence_id: evidence.id, account_id: accountId, artifact_sha256: evidence.artifact_sha256,
        expires_at: now() + GRANT_MS, status: 'active' };
      bucket.grant.set(id, grant);
      tokens.set(digest(token), { id, expires: grant.expires_at });
      return { grant, token };
    },
    // The grant behind a token, only in its own organization and for its own account.
    find(bucket, accountId, token) {
      sweep(bucket);
      const grant = bucket.grant.get(tokens.get(digest(token))?.id);
      return grant && grant.account_id === accountId && grant.status === 'active' ? grant : null;
    },
    consume(grant) {
      grant.status = 'used';
    },
  };
}
