# Staging configuration and loopback rehearsal

One host, everything on loopback, synthetic data only. This wires the customer API to Keycloak/OIDC, OpenBao, an S3-compatible store and
PostgreSQL. It is a **rehearsal of the wiring**, not a deployment: no real host, certificate, paid service or customer is involved, and nothing here has had external review.
`staging.env.example` is the environment; `tests/real/staging-config.mjs` builds the same thing for the rehearsal.

## A defect fixed in this change, and what it means for earlier runs

Before this change, stopping the service (`SIGTERM`, or any normal `close()`) **deleted every stored evidence file and its wrapped key** when `CUSTOMER_API_DATA_DIR` was set. It was found by this rehearsal. Any earlier run, rehearsal or demo that used a
named data directory and was stopped normally could have lost its stored files; records were memory-only before PostgreSQL, so the loss was not noticed. A service with a named data directory now only releases the keys it holds and deletes nothing
(`tests/stop-keeps-files.test.mjs`). Backups taken earlier still hold the files they were taken with.

## What each piece does

| Piece | Used for | Setting |
| --- | --- | --- |
| OpenBao KV v2 | audit keys and the backup key | `CUSTOMER_API_OPENBAO_ADDR`, `_TOKEN_FILE`, `_KV_PATH` |
| OpenBao Transit | wraps each stored file's key and the record database's data key | `CUSTOMER_API_OPENBAO_TRANSIT_KEY` (the service refuses to start if the key is absent) |
| S3-compatible store | service backups under `<prefix>`, database backups under `<prefix>database/`, written once, read back, then trimmed | `CUSTOMER_API_BACKUP_S3_*`, `CUSTOMER_API_BACKUP_MS` (at most one hour) |
| PostgreSQL over TLS | durable records, accounts, deletion records, sealed per row | `CUSTOMER_API_POSTGRES_*` |
| Keycloak | federated sign-in; `acr` 2 is multi-factor | `CUSTOMER_API_OIDC_CONFIG` (`discover: true`, `mfaAcr: ["2"]`; `redirect_uris` turns on the workspace's browser sign-in) |

Secrets are owner-only files outside the data directory (the service refuses wider permissions or a file inside the data directory). The loopback
`*_DEV=1` switches allow plain http to OpenBao and the object store; PostgreSQL is reached over TLS with its certificate verified; none of these switches is accepted by the production profile.

## Operator paths for development and staging only

A started service has no HTTP route to create its first staff account or to tie a Keycloak subject to an account. Three small mechanisms stand in, **all off unless set and all refused outright under `CUSTOMER_API_PROFILE=production`**:

- `CUSTOMER_API_OUTBOX_FILE`: invitations are written here (one JSON line each) instead of being sent. Created owner-only; an existing file with wider permissions, or one inside the data directory, stops the start. The invitation token goes to this file and nowhere else (not logs, metrics or responses).
- `CUSTOMER_API_BOOTSTRAP_STAFF`: `{"staff":[{"email":"…"}]}`. Invites a first `staff_admin`, only while no staff account has enrolled; every application is an audit event. It needs the outbox.
- `CUSTOMER_API_OIDC_LINKS`: `{"links":[{"issuer","subject","organization_id","email"}]}` (`organization_id: null` for staff). Ties an issuer's subject to an **existing, active** account matched by organization and email. It never creates an account or changes what one may do. An unconfigured issuer, a missing or inactive account, a subject listed twice or already linked to another account stops the start. Applied at each start, so a person who enrolls after the start is linked at the next one.

**Still missing, and not claimed:** a production route for provisioning staff accounts, an email channel for invitations, and an operator command for restoring the database (`restoreDatabase` in `src/db-backup.mjs` is the function; the rehearsal calls it).

## Rehearsal (`npm run test:real`, `tests/real/staging.real.mjs`)

Starts real OpenBao (dev), MinIO and PostgreSQL (TLS) with throwaway credentials, then runs `node src/server.mjs` as a child process from the staging environment. Keycloak is not started by the test: set `KEYCLOAK_URL` and `KEYCLOAK_ENV_FILE` (admin credentials read at run time, never printed) to include it. Steps:

1. Start: migration applied, first staff invited into the outbox, a service backup and a database backup written to the store.
2. Customer workflow through HTTP: staff, organization, owner, writer, engagement, consent, evidence with an uploaded file.
3. SIGTERM and restart; then a write, `SIGKILL` and restart: records present, the file's SHA-256 unchanged through a download grant.
4. The database host lost: a new database restored from the latest database backup in the store, the service started on it; the write made after that backup is gone, everything earlier and the file are intact.
5. Keycloak (when present): a realm with users, links applied at start, sign-in through the real realm; unlinked and password-only staff refused; staff with the OTP step-up accepted; a password-only customer is single-factor and refused for export.

Last run, 2026-12-18: 5 of 5 passed, including step 5 against Keycloak 26.8.3 (start-dev, loopback http) run by another session; the earlier runs without Keycloak passed 4 of 4.

What it does not show: TLS to the service (the TLS and metrics profile is separate work), a production Keycloak, OpenBao or MinIO (all dev instances), multiple hosts, real DNS or email, load, or any external review.
