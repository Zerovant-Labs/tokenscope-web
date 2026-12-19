# Backup and recovery (O19)

Synthetic data only. This is an internal implementation, not an operated
service: nothing is backed up unless someone configures it on their own machine.

## Recovery objectives

**Internal test targets for synthetic data. They are not commitments to anyone**,
and production objectives are not decided.

| Objective | Target | How it is met or checked |
| --- | --- | --- |
| Recovery point | At most 1 hour of records and files | A scheduled backup every hour by default, when configured; the production profile refuses `CUSTOMER_API_BACKUP_MS` above one hour |
| Recovery time | Under 1 minute for the synthetic test set | `tests/restore.test.mjs` restores two organizations and a 5 MiB file and measures it |

Two further internal targets: restoration within **4 hours** (`RTO_MS`), and availability of
**99.5%** measured by whoever operates it. Nothing here measures availability, the 4 hours
is a target never demonstrated at scale, and none of the three is offered to a customer.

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

## Off-host target: an S3-compatible object store

`src/s3-sink.mjs` is a sink with the same four members as the directory sink, each returning a
promise. Set `CUSTOMER_API_BACKUP_S3_ENDPOINT`, `_BUCKET`, `_CREDENTIALS` (an owner-only JSON file of
`access_key_id` and `secret_access_key`, kept apart from the data) and optionally `_PREFIX` and `_REGION`.
The endpoint must be https; plain http works only for loopback with `CUSTOMER_API_BACKUP_S3_DEV=1`,
which production refuses. Backups are sealed with AES-256-GCM under the backup key **before** they
leave the host, so the store holds nothing readable; the sink adds no keys. Objects are written once
(`If-None-Match: *`), read back and opened after each write, and trimmed only after that succeeds.
A corrupted, truncated, replaced or foreign backup fails to open and is never restored.

What was exercised: signing against the published AWS Signature Version 4 `get-vanilla` vector, and the
sink over real HTTP against an **in-process fake** object store that verifies signatures with its own
code (`tests/fakes/s3.mjs`, `tests/s3-sink.test.mjs`). **No MinIO or S3 service was run**, so behaviour
against a real store (addressing, conditional writes, clock skew, large objects) is unverified.

## Keys in an OpenBao key service

`src/key-service.mjs` reads the audit and backup keys from a KV v2 secret (`CUSTOMER_API_OPENBAO_ADDR`,
`_TOKEN_FILE`, `_KV_PATH`, optional `_KV_MOUNT`), and wraps each stored file's key with a Transit key
(`_TRANSIT_KEY`), writing it beside the file only in wrapped form. After a restart `reloadArtifacts` makes
those files readable again; a key that will not unwrap stops the start. Request shapes follow the OpenBao API
documentation. Exercised only against an **in-process fake** (`tests/fakes/openbao.mjs`); **no OpenBao
instance was run**. Records are still in memory, so this restores readable files, not records.

## What a restart loses, and recovering from the sink

**Today, a plain restart loses every record, account and session** (they are in memory). The audit trail and the
encrypted files stay on disk, and with a key service the files' wrapped keys do too, but nothing names them.
Persisting records continuously (a write on every change, with crash consistency) is not implemented: it would change every
write path, and the internal one-hour recovery point is met by the hourly backups instead.

What does exist is recovery of **records, accounts, files and the audit trail together** from a backup, tested in
`tests/restore.test.mjs` and, from an off-host sink with a key service, in `tests/recover-from-sink.test.mjs`.
`CUSTOMER_API_RECOVER=latest` starts the service from the newest backup in the sink into an **empty** data directory:

- with `CUSTOMER_API_SURVIVING_DATA_DIR` (the old directory), the withdrawals made after the backup are replayed
  (a deleted file, a revoked membership, a withdrawn consent stay gone) and accounts keep their credentials;
- without it, the operator must say `CUSTOMER_API_RECOVER_WITHOUT_LEDGER=1`, and every account then waits for an operator to reauthorize it;
- a backup that does not open, whose audit trail does not verify, or whose files' keys cannot be wrapped under the key
  service never reaches a running service; each restored file's key is wrapped before start, so the next restart can read it.

Exercised against a fake object store and a fake OpenBao only. Not exercised: a real sink, a real key service, a cold start on another host.

## Real-service runs

`npm run test:real` (on demand; not part of `node --test` or CI) starts `bao server -dev` and `minio server` on
loopback with random throwaway credentials and temporary directories, runs the OpenBao key provider, Transit wrapping,
the S3 sink, the corrupted-backup rejection and the combined recovery against them, then stops what it started and
deletes the directories. It is skipped when a binary is absent. Last run: OpenBao 2.7.4 and MinIO RELEASE.2025-10-15,
6 of 6 passed. Findings from real servers: OpenBao creates a missing Transit key on encrypt, so `verify()` reads the key
first and the service refuses to start without it.

Keycloak is included when `KEYCLOAK_URL` (a loopback Keycloak the operator already runs) and `KEYCLOAK_ENV_FILE` (a file holding
`KC_ADMIN` and `KC_ADMIN_PW`, read at run time and never printed) are set; otherwise its five tests are skipped. The tests
create a throwaway realm with a two-level login flow (password at level 1, OTP at level 2), two public clients and synthetic
users, drive the browser authorization-code flow with PKCE and a nonce over HTTP, and delete the realm afterwards. Last run:
Keycloak 26.8.3 in `start-dev` mode over http, 5 of 5 passed (11 of 11 with the other services). Observed: the realm's ID token
carries `acr` "1" after a password and "2" after the OTP step-up, no `amr`; a user without an OTP cannot reach level 2. Not
shown by this run: TLS to Keycloak, a production realm, brute-force detection or session limits, a token whose session was
revoked after issue (the adapter does not ask the realm, so an ID token verifies until it expires, about five minutes).

## Durable records (PostgreSQL)

Records, accounts and deletion records can be written through to PostgreSQL. It is off unless `CUSTOMER_API_POSTGRES_HOST` is set;
without it the service is exactly as before (records in memory, gone on restart, recovered only from a backup).

- **Interface.** `src/record-store.mjs`: `open()`, `load()`, `save({ upserts, removals, ledger_position, saved_at })`, `close()`. One save is
  one atomic change. `memoryRecordStore()` is the reference implementation the PostgreSQL store is held to; the service's own working
  copy stays in memory either way and the store is written through to.
- **When it is written.** After every request that is not a read (and after a read that expired something), before the caller is answered.
  An answer that says "done" is in the database. If the database cannot be written the caller gets 503; the change is still in
  memory and the next save sends it again; a restart before that loses it, and a withdrawal in that window is applied again from the ledger (below).
  Each save looks at the organization in the request path (everything, for requests outside one), so its cost grows with that organization's records.
- **What is not in it.** Sessions, invitations and pending enrollments (memory only, as ever), the audit trail and the stored files (their own
  files under the data directory, backed up by the sink as before). A new host needs those too: `CUSTOMER_API_RECOVER=latest` or a surviving data directory.
- **Customer-data boundary.** Every record is sealed with AES-256-GCM under a data key, bound to its own organization, kind, id, revision and
  key version, so a row moved, edited or rolled back is refused. The data key is stored only wrapped by the OpenBao Transit key
  (`CUSTOMER_API_OPENBAO_TRANSIT_KEY`); the database alone opens nothing. Identifiers (organization, kind, id) are in the clear; content is not.
  `rotateKey()` adds a key version and seals every row again in one transaction. The operator reaches it through `POST /v1/operations/data-key` (staff administrator, second factor), which runs it in the service's own save line and writes an audit event; there is no offline command, so a rotation is never unrecorded.
- **One writer.** Each save moves a generation counter; a second service on the same database is refused on its first save. A save whose
  outcome is unknown (connection lost at commit) is resolved by a token the save wrote.
- **Starting.** The service loads the rows, then reads the audit ledger: entries newer than the store's `ledger_position` are applied again
  (consent revoked, membership revoked, deletions). If the audit trail is missing or does not continue the store's, nothing later is known:
  every account waits for an operator to reauthorize it, as after any restore without a ledger.
- **Schema and migrations.** `migrations/NNN_name.sql`, applied once each in order under an advisory lock by `src/migrate.mjs` when the service
  starts; a migration changed after it was applied, or one the build does not know, stops the start. Migrations are forward-only.
- **Connection.** `src/postgres.mjs` is a small client written to the protocol documentation (SCRAM-SHA-256 only, extended queries, TLS by
  SSLRequest with the server certificate verified, TLS 1.2 minimum). Plain TCP is only for loopback with `CUSTOMER_API_POSTGRES_DEV=1`, never in production.
  Settings: `CUSTOMER_API_POSTGRES_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_PASSWORD_FILE` (owner-only, outside the data directory), `_CA_FILE`, `_SERVERNAME`, `_DEV`;
  the key service settings are required with them.

Run against a real PostgreSQL 17.12 (Homebrew bottle; its source tarball's SHA-256 matches postgresql.org's published value, but the
binary was not rebuilt from it), loopback, throwaway cluster, `npm run test:real`: SCRAM login and a wrong password; TLS with a throwaway
self-signed certificate (verified, TLS 1.2+, untrusted and wrong-name certificates refused); migrations applied, repeated, drifted and run by two starters at
once; sealed rows (no content in the clear, a swapped, re-revisioned or foreign-keyed row refused); an atomic save and a refused second writer;
key rotation; the key wrapped by the real OpenBao Transit; a service restarted from the database, then the database killed with SIGKILL and
recovered from its write-ahead log, with every acknowledged write present and every cross-record reference intact; a withdrawal made while
the database was down applied again on restart. Not shown: a production PostgreSQL, TLS between the service and a production-issued certificate,
replication or failover, volumes beyond a few dozen rows, and a loss of the data directory with the database intact (the trail then does not continue, and accounts are held for reauthorization).

## Database backup and restore (PostgreSQL)

With PostgreSQL records, the service also backs the database up on the same interval as its own backups (`CUSTOMER_API_BACKUP_MS`, at most
one hour in the production profile): `src/db-backup.mjs` reads every row in one repeatable-read, read-only transaction (a single point in time
while writes continue), seals the archive under the backup key (AES-256-GCM; the rows inside are already sealed under the data key, and the data key
is wrapped by Transit), writes it write-once to the S3-compatible sink under `database/` (or `database/` inside a directory sink), reads it back, opens it, and only
then trims old ones. It does not replace the service backup, which also carries the audit trail and the stored files.

- **Restore** (`restoreDatabase`) writes a backup into an *empty* database, migrating it first, and refuses one that already holds records. It checks that the
  migrations the backup was made under are the ones this build has. Reading the records afterwards needs the same key service that wrapped the data key; a backup alone opens nothing.
- **Verify** (`verifyDatabaseBackup`) restores the newest backup into a scratch database and reads every record through the store, which opens every seal.
- **After a restore** the service starts on the restored database with the data directory that survived; withdrawals the ledger recorded after the backup are applied again.
  Records written after the last backup are not in the backup and are lost (below). With no surviving trail, accounts wait for reauthorization.

### Drill, 2026-12-18 (`npm run drill`, `tests/real/drill.real.mjs`)

Disaster modelled: the database host is lost with its data (process killed, data directory deleted); the service host and its data directory survive; the last database
backup in MinIO is all there is of the database. Real PostgreSQL 17.12 (TLS), MinIO RELEASE.2025-10-15 and OpenBao 2.7.4 on loopback, one Apple M2 (8 cores, 16 GiB), Node 22.
Dataset: 2 organizations, 600 engagements through the API plus 20,000 further sealed rows written to the store, 20,630 rows, 16.6 MB in the table.
Four runs (the first, then three more):

| Step | Measured |
| --- | --- |
| Backup: snapshot, seal, write to MinIO, read back, open (17.06 MB object) | 227–288 ms |
| Provision an empty TLS database (initdb + start; the variable part) | 2.1 s, then 4.8–4.9 s |
| Download the backup, open it | 16–18 ms, 26–32 ms |
| Restore into the new database | 1.75–1.80 s |
| Service starts: unwrap key, open 20,630 rows, replay the ledger | 278–295 ms |
| First authenticated read after the restore | 128–141 ms |
| **Whole recovery, database lost → first read** | **4.3 s, then 7.1–7.2 s** |
| One write-through request while a tenant grows from 25 to 300 engagements | p50 7 → 9 ms, p95 8 → 15 ms |

Checks that held in every run: 20,630 of 20,630 rows restored; no cross-record reference broken; the consent revoked after the backup was still revoked
(replayed from the surviving ledger); **all 25 writes made after the backup were missing** — that is what a database-only restore costs, and it is the whole of the recovery point.

What these numbers are and are not:
- **Local software time only.** They omit detecting the loss, deciding to restore, getting a real host, DNS or load balancer, a certificate, people, and the network
  between hosts. The 4-hour objective is internal; 7 seconds is not a claim that it is met in production, only that the software steps are not what would consume it at this size.
- **Small.** 16.6 MB; restore time grows with data (here ~1.8 s per 17 MB, inserted row by row in one transaction). Nothing here shows behavior at gigabytes.
- **RPO is the backup interval, not these runs.** The disaster came half a second after a backup, so few writes were at risk. A loss just before the next backup loses up to
  an interval of writes (1 hour at most under the production profile) plus the minutes a backup takes. Writes survive a database *crash* (the write-through save and WAL, shown in `postgres.real.mjs`); the backup is for losing the database.
- Variation: provisioning ranged 2.1–4.9 s between runs (key generation, `initdb`), the other steps varied by a few percent.

Revocation across key rotation (SM-W06): `tests/real/postgres.real.mjs` revokes a membership, rotates the record data key (every row sealed again, revisions moved on), loses the process and starts a new one from the database. The membership is still revoked, the member cannot sign in, records are consistent, and a later write under the new key and a further restart keep it so. Exercised against a real PostgreSQL with a stand-in key service; OpenBao Transit wrapping is covered by its own test.
