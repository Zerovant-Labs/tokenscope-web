# Backup and recovery (O19)

Synthetic data only. This is an internal implementation, not an operated
service: nothing is backed up unless someone configures it on their own machine.

## Recovery objectives

**Internal test targets for synthetic data. They are not commitments to anyone**,
and production objectives are not decided.

| Objective | Target | How it is met or checked |
| --- | --- | --- |
| Recovery point | At most 1 hour of records and files | A scheduled backup every hour by default, when configured |
| Recovery time | Under 1 minute for the synthetic test set | `tests/restore.test.mjs` restores two organizations and a 5 MiB file and measures it |

The time does not include noticing the failure, finding the key or starting a
host, and was not measured at any larger size.

## What a backup holds

Organizations and their records, accounts (password hashes, second-factor
secrets and recovery code digests), stored files, deletion records and the audit
chains with their key. It is one AES-256-GCM message under a 32-byte key that you
supply and that is not stored with it. **Without that key the backup cannot be
read.** Sessions, invitations, pending enrollments and download grants are not
kept.

A backup fails, and says so, if a stored file or an audit chain does not verify.

## Taking backups

```sh
CUSTOMER_API_BACKUP_DIR=/path/to/backups \
CUSTOMER_API_BACKUP_KEY=<64 hex characters> \
node src/server.mjs
```

One backup is taken at start, then every `CUSTOMER_API_BACKUP_MS` (default one
hour). The newest 24 are kept. No HTTP route takes, reads or restores a backup.

**Deleted data stays in older backups** until they are removed: with the
defaults, up to about a day. An engagement that expires 30 days after closure
(O16, an internal default) can therefore remain in a backup for about a day more,
so its worst-case age there is about 31 days. Restoring such a backup removes it
again on the first run.

## Restoring

`createService({ dataDir, restore: { backup, key, survivingDataDir } })`, with
`dataDir` empty.

1. The backup is authenticated. A damaged one is refused.
2. With the old data directory, its audit chains are kept, including events newer
   than the backup, and its ledger is replayed: deletions, revoked memberships
   and consents, role changes, reviewer assignments, engagement status and
   replaced credentials. A chain that does not verify, or does not continue the
   backup's, stops the restore.
3. Without it, later withdrawals are unknown. The restore is refused unless
   `acceptWithoutLedger` is set, and then every consent is revoked and every
   reviewer unassigned.
4. Everyone signs in again. Someone whose credentials changed after the backup is
   sent a new invitation.

## Limits

- **Without the old directory**, memberships revoked, data deleted and
  credentials replaced since the backup come back.
- The ledger and audit key sit beside the data they protect, so whoever can write
  there can forge them.
- Records created after the backup are lost.
- There is no off-host copy, key rotation, or restore command; restoring is a
  call made by a developer.
- Backup of a large data set holds everything in memory at once.
