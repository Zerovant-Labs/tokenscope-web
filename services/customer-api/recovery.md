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
hour). The newest 24 are kept, and none older than 2 days, so a slow schedule
cannot keep deleted data for longer; the newest is always kept. No HTTP route takes, reads or restores a backup.

**Deleted data stays in older backups** until they are removed: with the
defaults, up to about a day (never more than 2 days). An engagement that expires 30 days after closure
(O16, an internal default) can therefore remain in a backup for about a day more,
so its worst-case age there is about 31 days. Restoring such a backup removes it
again on the first run.

## Restoring

`createService({ dataDir, restore: { backup, key, survivingDataDir } })`, with
`dataDir` empty.
If the audit key is supplied (`audit: { key }`), the backup does not hold it and the
same key must be passed again, or the restore is refused. The audit anchor, if any,
is reset by a restore.

1. The backup is authenticated. A damaged one is refused.
2. With the old data directory, its audit chains are kept, including events newer
   than the backup, and its ledger is replayed: deletions, revoked memberships
   and consents, role changes, reviewer assignments, engagement status and
   replaced credentials. A chain that does not verify, or does not continue the
   backup's, stops the restore.
3. Without it, later withdrawals are unknown. The restore is refused unless
   `acceptWithoutLedger` is set, and then **it fails closed**: every consent is
   revoked, every reviewer unassigned, and **every account (customer and staff)
   is quarantined**. Nobody signs in until an operator reauthorizes them below.
   Retention keeps applying: closure times are kept, so an engagement already past
   30 days is removed on the first run.
4. With the ledger, everyone signs in again. Someone whose credentials changed after the backup is
   sent a new invitation.

## Reauthorizing after a restore without the ledger

A trusted operator, not a customer, does this, on the host, with no HTTP route.

1. `service.pendingReauthorization()` lists the quarantined accounts: account,
   realm, organization, staff role and address.
2. Confirm **outside this service** that each person should still have access: ask
   the organization's owner, or check your own record of who was removed after the
   backup. Do not reauthorize on the person's say-so alone.
3. `service.reauthorize(accountId)` for each confirmed account. It refuses a
   customer with no active membership in the restored records, and an account that
   is not waiting. It sends one new invitation and discards the old password,
   second factor and recovery codes, so the old credentials do not work again.
4. The person enrolls from the invitation and signs in. Consents stay revoked and
   reviewers stay unassigned until the customer's owner restores them.
5. A membership revoked after the backup is **not known** here. Only your
   confirmation in step 2 keeps that person out. An account disabled before the
   backup stays disabled.

Reauthorization is recorded in the audit trail as a reset.

## A restore that did not finish

If a restore stops part way (the backup loads but the service cannot start), the data directory holds `restore.partial`. Starting another restore there is refused with that reason. Decide that the first attempt is to be discarded, run `abandonInterruptedRestore(dataDir)`, then restore again. It removes only the `audit` and `artifacts` directories a restore wrote, and only where the marker exists. A directory with a live audit trail is never restored into.

## Limits

- **Without the old directory**, data deleted and records changed since the backup
  come back (retention removes what is already past its period), but no account
  signs in until an operator reauthorizes it. A person you wrongly confirm gets in.
- The ledger and audit key sit beside the data they protect, so whoever can write
  there can forge them.
- Records created after the backup are lost.
- There is no off-host copy, key rotation, or restore command; restoring is a
  call made by a developer.
- Backup of a large data set holds everything in memory at once.
