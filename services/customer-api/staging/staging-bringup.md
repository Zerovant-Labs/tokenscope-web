# Staging bring-up and fresh-host restore rehearsal

One scripted bring-up of **PostgreSQL, OpenBao, Keycloak and the customer API** on one host, from checksum-verified downloads, then a restore of an
encrypted backup onto a fresh database cluster and data directory. Loopback only, synthetic data, disposable keys and a throwaway certificate.
It is a rehearsal of the wiring and the recovery steps, **not a deployment**: no real host, certificate, account, customer or paid service, and no external review.
(`staging.md` is the earlier wiring runbook; this adds the bring-up from sources and the restore on a new host.)

```sh
cd services/customer-api
export STAGING_HOME=$HOME/.tokenscope-staging      # default; everything lives under it
node staging/bringup.mjs up          # download + verify + build, start all four, provision the realm
node staging/bringup.mjs seed        # synthetic organization, owner, writer, engagement, one evidence file
node staging/bringup.mjs link        # tie the Keycloak subjects to those accounts (restarts the API)
node staging/bringup.mjs check       # sign-in through Keycloak: 6 positive and negative checks
node staging/bringup.mjs rehearse    # the fresh-host restore (below); writes rehearsal-report.json (no secrets)
node staging/bringup.mjs status | ports | down | reset
```

Needs: Node 22, `tar`, `unzip`, `openssl`, a C compiler and `make` plus OpenSSL headers (PostgreSQL is built from source with TLS; Homebrew `openssl@3` is found
automatically). First `up` downloads about 430 MB and compiles PostgreSQL (a few minutes). Run so far on **macOS arm64 only**; `linux-x64` is pinned but was never run.

## Sources and checksums

`staging/sources.json` pins every download by SHA-256; `staging/sources.mjs` verifies it **before** unpacking, deletes a file that does not match, re-hashes a cached
file before trusting it, and refuses an archive entry that is absolute or climbs out with `..` (`tests/staging-sources.test.mjs`, no network).

| Tool | Version | Pinned against |
| --- | --- | --- |
| PostgreSQL (source, built here) | 17.12 | `.sha256` on ftp.postgresql.org |
| OpenBao | 2.7.4 | the release `checksums.txt` |
| Temurin JDK (for Keycloak) | 21.0.13.1+2 | Adoptium's API |
| Keycloak | 26.8.3 | the published `.sha1` (Keycloak publishes no SHA-256; ours was computed from a download whose SHA-1 matched) |

Not done, and not claimed: the **signatures** (OpenBao's gpg/sigstore, Temurin's) are not verified, so the pins say "this is the file the publisher's page listed on 2026-12-19", not "signed by the publisher".
**MinIO is not used**: the project is archived and `dl.min.io` answers `410 Gone` (checked 2026-12-19), so there is no source to verify. Backups go to the directory sink (`CUSTOMER_API_BACKUP_SINK`); the S3 adapter stays covered by `npm run test:real`, which uses a MinIO already on the machine.

## Ports and endpoints (all `127.0.0.1`)

Browser tests and the mock preview use a different mechanism: `PREVIEW_PORT=N` fixes the preview port, and without it each run asks the operating system for a free one (`scripts/preview-port.mjs`), so concurrent Playwright runs and agents never collide. The staging stack ports below are separate and stay environment-configurable.

Several stacks can run on one host, each with its own `STAGING_HOME` and ports. Set `STAGING_PORT_BASE=N` (uses N to N+5; keep 20 free) or any of `STAGING_PORT_API`, `_KEYCLOAK`, `_KEYCLOAK_MANAGEMENT`, `_OPENBAO`, `_OPENBAO_CLUSTER`, `_POSTGRES`. The ports are saved in `config/ports.json` at the first `up` and later commands use them without the variables; asking for different ones on the same home is refused. `up` starts nothing if a port it needs is held by a process this home did not start. `down` stops only processes recorded in this home's `state.json` whose command line names this home. `STAGING_CACHE_DIR` shares one verified download cache between homes. `bringup.mjs ports` prints the effective values, the monitor delivery URL and the secret file.

The default ports:

| Service | Port | For the monitoring stack and the TLS front |
| --- | --- | --- |
| Customer API | 41901 | `GET /v1/health/live` (no auth); `GET /v1/health/ready` and `GET /v1/metrics` with `Authorization: Bearer <config/metrics.token>`; contract in `monitoring.md` |
| Keycloak | 41080 | realm `tokenscope-staging`, issuer `http://127.0.0.1:41080/realms/tokenscope-staging`; plain http (`start-dev`) |
| Keycloak management | 41090 | `GET /health/ready`, `GET /metrics` (Prometheus) |
| OpenBao | 41200 (cluster 41201) | `GET /v1/sys/health` (no token) |
| PostgreSQL | 41432 | TLS only, SCRAM; **no exporter runs**, so database metrics are not published |

Secrets are owner-only files under `$STAGING_HOME/config/` (never printed, never in the repository, never in an argument list); logs are in `run/`. A scan of the logs and the report for every secret value found none. Keycloak's bootstrap admin and the database passwords are passed to Keycloak/PostgreSQL as environment or files of this user only: disposable, not a model for production.

## What each piece is

- **PostgreSQL**: new cluster with a `tsadmin` administrator and a `tokenscope` role that owns only the `tokenscope` database (no superuser); `pg_hba.conf` accepts only TLS from loopback; throwaway self-signed certificate (the CA file the API verifies against).
- **OpenBao**: server mode with integrated (raft) storage, initialised with one unseal share (written to `config/bao-init.json`), unsealed by the script on every start. Holds the KV secret (`audit` keys and `backup` key) and the Transit key `artifacts`. The API gets a token limited to reading that secret and encrypting/decrypting with that key. *OpenBao 2.7.4 does not offer `file` storage, so a first attempt failed; dev mode is not used because its Transit key would not survive a restart.*
- **Keycloak**: `start-dev` on its embedded database (not PostgreSQL), so the identity provider is independent of the database host that the rehearsal destroys. Realm `tokenscope-staging` with a two-level browser flow (password, then OTP at level 2 = `acr` 2), public clients `tokenscope-customer` and `tokenscope-other` (PKCE S256), and users `owner`, `staff` (with an OTP secret) and `stranger`.
- **Customer API**: `node src/server.mjs`, profile `development`, the environment in `staging/stack.mjs` `apiEnvironment()` (same variables as `staging.env.example`).

## Wiring Keycloak sign-in to customer records

Federated sign-in never creates an account or widens a role. A Keycloak subject reaches customer records only through a **link** to an account that already exists and is active.

1. **Issuer** (`config/oidc.json`, `CUSTOMER_API_OIDC_CONFIG`): `{"issuers": {"<issuer URL>": {"audience": "tokenscope-customer", "discover": true, "development": true, "realms": ["customer","staff"], "mfaAcr": ["2"]}}}`. `audience` is the client id the token was issued to; `discover` reads the realm's keys from its discovery document; `development` allows plain http and is refused by the production profile; `mfaAcr` names the `acr` values that count as multi-factor.
2. **Accounts first**: staff are invited into the outbox file (`bootstrap.json`; invitations are files, not e-mail), a staff admin enrolls (password + TOTP), creates the organization and invites the owner, who enrolls. `seed` does this.
3. **Links** (`config/links.json`, `CUSTOMER_API_OIDC_LINKS`): `{"links": [{"issuer", "subject": <Keycloak user id>, "organization_id": <id or null for staff>, "email": <the account's e-mail>}]}`. Applied at each start; a link to a missing or inactive account, an unknown issuer, or a subject listed twice stops the start. `link` writes it from the ids Keycloak assigned.
4. **Sign-in**: the client runs the authorization-code flow with PKCE and a nonce obtained from `POST /v1/oidc/nonces`, then posts `{id_token, nonce, organization_id}` to `POST /v1/sessions/oidc` (customers) or `{id_token, nonce}` to `POST /v1/staff/sessions/oidc` (staff). `check` drives this against the real realm with form posts, no browser.
5. **Assurance**: a password-only Keycloak sign-in is single factor; a customer session made from it is refused for export (403), staff are refused outright without the OTP step-up (`acr_values=2`).

## Repeated `up`

`up` can be run again on a running stack: services already running keep their process and data. The API in particular is not waited for by a start-up log line
(a running one never writes it again) but asked, with the metrics token, whether `GET /v1/health/ready` answers 200; if it does not within two minutes the command fails and says which pid is not ready.
(`tests/staging-startup.test.mjs`, no real services.)

## Pilot review states

The pilot-report review path (load a Scan pilot report, review its findings, remediate, load a second report for a changed program digest, retest) is described in `contract.md`
(WEB22) and scripted two ways, both through the same function (`pilot/flow.mjs`): in-process over loopback HTTP, `node pilot/walkthrough.mjs [--json]`, and on the RUNNING stack:

```
node staging/bringup.mjs pilot [--first FILE --second FILE] [--json]
```

On the stack it (1) has the seeded staff administrator invite a staff reviewer (`POST /v1/staff/accounts`, staff administrators only, role `staff_reviewer` only; bootstrap is unchanged), enrolls the
reviewer with a password and a TOTP, creates the matching Keycloak user (password and OTP) and links it (`link` is re-run, now with three links); (2) signs the reviewer in through Keycloak with
the OTP step-up and the owner through Keycloak, and checks that a password-only Keycloak sign-in of the reviewer is refused; (3) runs the flow (engagement, import and review consent, two revisions,
assignment by the staff administrator, report 1, the reviewer's decision, remediation, report 2, the refusal of report 1 as fix evidence, the retest decision); (4) checks isolation live (the reviewer
lists only assigned engagements; revoking the review consent removes the engagement from the reviewer at once, a new consent restores it; the reviewer's page `GET /v1/staff/assignments` shows
decisions with who and why); (5) restarts the API and reads every record again from PostgreSQL. Each run adds one new engagement; the reviewer and the Keycloak user are created once.
The identifiers and digests of the last run (no credentials) are written to `<home>/pilot-result.json` (owner-only), the same fields as `walkthrough.mjs --json` plus `live_checks` and `after_restart`.

Not provided: a browser sign-in button in the customer workspace (the workspace still uses the service's own password + TOTP sign-in; the federated flow above is the API), a production way to provision staff, an e-mail channel, TLS in front of any of it.

## The fresh-host restore rehearsal (`rehearse`)

Disaster modelled: the **database host and the API's data directory are lost together**. OpenBao (the key service), Keycloak and the backup sink are separate and survive.

1. Restart the API: at start it writes a service backup (audit trail, stored files) and a database backup, one after the other, with nothing writing between.
2. One more write is made after those backups (expected to be lost).
3. The API is killed, PostgreSQL stopped, the cluster directory and the API data directory deleted, and the database passwords and certificate deleted.
4. A **new** cluster is made: new passwords, new certificate, empty database.
5. The newest database backup is opened with the backup key read from OpenBao and restored into the empty database (`restoreDatabase`).
6. The newest service backup is restored into a new, empty data directory (`recoverFromSink`), re-wrapping every file key under Transit.
7. The real API starts on both.
8. As the owner (password + TOTP): the engagements read back equal those at backup time, the file's SHA-256 is unchanged, the write made after the backup is **absent**, and a new write is accepted and read back.
9. The six Keycloak sign-in checks pass against the restored records, with the same Keycloak subjects.

**Result (2026-12-19, macOS arm64, this machine):** all nine steps passed twice; no account was quarantined; the start log read `Records: 10 loaded from PostgreSQL` and `Identity links: 2 applied`. Steps 4–7 (new cluster to a running API) took 1.4 to 1.9 s across the two runs; the minutes in the step list are waiting for the next valid TOTP code. This times the software's own steps on a small synthetic set; it says nothing about a production recovery time.

### What it proves, and what it does not

Proves: a database and data directory rebuilt from only the sink, the backup key and the key service give back the records, the stored file and working sign-in (password and Keycloak); the loss is exactly the writes since the last backup; the pinned downloads are verified before use; the stack restarts cold from its saved state.

Does not prove, and is not claimed:
- **Recovery of OpenBao itself.** The rehearsal assumes the key service survives. If OpenBao's storage is lost, the Transit key is lost and **every backup is unreadable**; a raft snapshot of OpenBao, kept apart, is required and not exercised here.
- **Recovery of Keycloak** (its realm lives in its own embedded database; nothing here backs it up).
- A way to take a backup on demand: there is none (no HTTP route); the rehearsal restarts the API. The restore commands are the library functions called by `commands.mjs`, not a hardened operator tool.
- That a service backup and a database backup taken at different moments restore consistently: the rehearsal takes them back to back. A restore where the trail does not continue the store quarantines every account (existing behaviour, not exercised here).
- Linux, TLS in front of the API, a production Keycloak/OpenBao/PostgreSQL, signatures of the downloads, load, or any external review.
