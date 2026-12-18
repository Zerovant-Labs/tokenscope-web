// O15: encrypted local storage for synthetic artifacts, and short-lived,
// single-use permission to fetch one. Ciphers are Node's (OpenSSL).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GRANT_MS = 5 * 60_000;
export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
export const MAX_ORGANIZATION_BYTES = 50 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

export class IntegrityError extends Error {}

/*
 * Each artifact has its own AES-256-GCM key, held in memory only and versioned: rotating
 * gives it a new key and destroys the old one. Destroying the key makes the file
 * unreadable even if a copy of it survives. No key is in a backup or beside a file. The additional
 * data ties a file to its organization, record and digest, so one cannot be
 * passed off as another.
 */
export function createArtifactStore({ dir, now, maxOrganizationBytes = MAX_ORGANIZATION_BYTES }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const held = new Map();
  const bound = evidence => Buffer.from([evidence.organization_id, evidence.id, evidence.artifact_sha256, evidence.size_bytes].join('\n'));

  function seal(evidence, bytes) {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(bound(evidence));
    const sealed = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const file = join(dir, `${randomBytes(16).toString('hex')}.bin`);
    writeFileSync(file, sealed, { flag: 'wx', mode: 0o600 });
    return { file, key, iv, tag: cipher.getAuthTag() };
  }
  const usage = organizationId => [...held.values()].reduce((sum, a) => sum + (a.organizationId === organizationId ? a.size : 0), 0);
  const matches = (evidence, bytes) => bytes.length === evidence.size_bytes && digest(bytes) === evidence.artifact_sha256;

  function destroy(evidenceId) {
    const artifact = held.get(evidenceId);
    if (!artifact) return false;
    held.delete(evidenceId);
    artifact.key.fill(0);
    rmSync(artifact.file, { force: true });
    return true;
  }

  return {
    matches, destroy, usage,
    has: evidenceId => held.has(evidenceId),
    storedAt: evidenceId => held.get(evidenceId)?.storedAt,
    fits: (organizationId, size) => usage(organizationId) + size <= maxOrganizationBytes,
    // Names are random; nothing from a caller reaches the file system path.
    put(evidence, bytes, storedAt = now(), version = 1) {
      const sealed = seal(evidence, bytes);
      held.set(evidence.id, { organizationId: evidence.organization_id, ...sealed, size: bytes.length, storedAt, version });
    },
    // A new random key for one file: the new file is written and checked before the old key
    // and file are destroyed, so a failure leaves the file as it was. Returns the new version.
    rotate(evidence) {
      const old = held.get(evidence.id);
      if (!old) return null;
      const bytes = this.get(evidence); // throws IntegrityError, and nothing changes
      const sealed = seal(evidence, bytes);
      const next = { ...old, ...sealed, version: old.version + 1 };
      held.set(evidence.id, next);
      try {
        this.get(evidence);
      } catch (error) {
        held.set(evidence.id, old);
        next.key.fill(0);
        rmSync(next.file, { force: true });
        throw error;
      }
      old.key.fill(0);
      rmSync(old.file, { force: true });
      return next.version;
    },
    versionOf: evidenceId => held.get(evidenceId)?.version,
    get(evidence) {
      const artifact = held.get(evidence.id);
      if (!artifact) return null;
      try {
        const decipher = createDecipheriv('aes-256-gcm', artifact.key, artifact.iv, { authTagLength: 16 });
        decipher.setAAD(bound(evidence));
        decipher.setAuthTag(artifact.tag);
        const bytes = Buffer.concat([decipher.update(readFileSync(artifact.file)), decipher.final()]);
        if (matches(evidence, bytes)) return bytes;
      } catch { /* a changed, truncated or missing file */ }
      throw new IntegrityError('integrity check failed');
    },
    // Evidence whose content was stored at or before the given time.
    storedBy: (organizationId, time) => [...held].filter(([, a]) => a.organizationId === organizationId && a.storedAt <= time).map(([id]) => id),
    close() {
      for (const id of [...held.keys()]) destroy(id);
    },
  };
}

export function createArtifactAccess({ now }) {
  const tokens = new Map(); // token digest -> grant id; the token itself is not kept

  // Expired grants are removed; the audit trail keeps what happened to them.
  function sweep(bucket) {
    for (const [id, grant] of bucket.grant) if (now() >= grant.expires_at) bucket.grant.delete(id);
    for (const [key, held] of tokens) if (now() >= held.expires) tokens.delete(key);
  }

  return {
    sweep,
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
