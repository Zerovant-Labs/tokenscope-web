# Customer metadata service, v1 (proposed)

A06, O08 and O09 under planning revision TS-R2-7CB93BB6-P01, implemented under
the owner's
[sequencing adjustment](https://github.com/Zerovant-Labs/tokenscope/pull/104):
internal work with **synthetic data only**. O15 to O17 follow under the same
adjustment, with the owner's extension of A06 to **local synthetic artifact
storage**. O19, W02 and WEB16, then WEB18, WEB19, WEB20 and WEB17, follow under
later sequencing extensions.
**O08, O09, O15 and O16 are partial**, and what builds on them inherits that; see
[Not met](#not-met).

**This is not a customer service.** It is deployed nowhere and accepts no
customer. Nothing here claims customer-service, deployment or isolation
acceptance, and no customer activation is authorized.

## Operating policy

O23 Gate A is approved for **internal synthetic engineering** only. Under it the
service, O19 recovery, the W02 lifecycle evidence and the WEB16 to WEB20 workspace
are accepted as development and test work. That approval does not allow real
customer data, any external service, a hosted deployment, customer onboarding or
a public claim about retention. Each of those still needs its own decision, and
Master accepts operational evidence before any external activation.

## Boundary

- Separate from the local TokenScope HTTP provider. No route, process, code or
  data is shared with it, and `web.html` does not call this service. Its only
  page is the [workspace](#workspace-web16) it serves itself.
- Evidence is a record (SHA-256, size, kind) and, optionally, the bytes it
  names: at most 5 MiB a file and 50 MiB an organization, **synthetic files
  only**. Nothing checks that a file is synthetic.
- Storage is local. There is no external storage and no hosted execution.
- No route starts, schedules or triggers a job. Evidence is imported by a
  person into an open engagement with import consent in force.
- Records and encryption keys are in memory and are lost on exit. Encrypted
  files and the audit trail are in one local data directory. The server listens
  on `127.0.0.1` and answers only loopback `Host` names.
- Addresses must use a `.test`, `.example` or `.invalid` domain. This stops an
  accidental real address. It does not show that other fields are synthetic.

Record and request shapes are in
[customer-metadata-v1.json](schemas/customer-metadata-v1.json), which the server
validates requests against. Times are Unix milliseconds.

## Paging

Every list route (the collections above, `/v1/sessions`, `/v1/staff/accounts`, `/v1/staff/assignments`, `/v1/staff/support`, `/v1/audit`, `/v1/deletions`, and each organization's `/audit`) answers a page: `{items, total, next_after?}`, in the order the records were made. The page is at most **500** records. `?limit=N` (1 to 500) asks for fewer; `?after=<cursor>` continues after the last record of the previous page. `total` is how many records the caller can see; `next_after` is present only when more remain and is the cursor to send next (a record's own id where every record has one, otherwise `o<offset>`). Collection lists also take narrowing and ordering on the service, so a screen works from a page rather than the whole list: `engagement_id`, `status`, `q` (text, at most 100 characters, case-insensitive) and `order=desc|asc`; monitor events additionally `kind`, `address`, `acknowledged=true|false`, `expand=acknowledgment` (each event carries its acknowledgment or `null`) and `summary=1` (`summary`: `events`, `highest`, `gaps`, `programs[]` with `events`, `unacknowledged`, `report_freshness` and `last_observed_slot`, and `unacknowledged_by_kind`, computed over the engagement's events before `q`, `kind`, `address` and `acknowledged` narrow them). An organization's `/audit` takes `view=all|changes|refused` and `order`. `total` counts what matches. Exact-match filters on a record's own fields: `consents` `purpose`; `evidence` `kind`, `revision_id`; `reviews` `disposition`, `evidence_id`, `pilot_report_id`, `finding_key`, `severity`; `remediations` `review_id`, `assignee_id`; `retests` `remediation_id`, `decision`; `monitorsubscriptions` `subscription`; `pilotreports` `revision_id`; `retestrequests` `state`. `engagements` take `notices=unset` (those the caller has chosen no notice settings for; `total` is the exact count).

Finding state is worked out by the service, in the one organization and over what the caller may list, so a page never carries a partial or wrong state. `evidence?expand=review` adds `review` (the latest review of each evidence: `id`, `created_at`, `disposition`, or `null`) and `revision_label`; `evidence?reviewed=true|false` narrows to the reviewed or unreviewed; `evidence?summary=1` adds `summary: {evidence, reviewed, unreviewed}`. `reviews?expand=finding` adds to each review `evidence_sha256`, `finding_title` (of its pilot finding), `fix` (its latest remediation, with history, or `null`), `retests` (that fix's latest 50 retest decisions) with `retest_count`, `evidence_labels` (a name for each evidence record the finding refers to) and `retest_status`, one of `no_remediation`, `fix_submitted`, `retest_passed` (closed by a passed retest), `closed_not_retested`, `retest_failed` (reopened), `open`, `unknown`. `reviews?retest_status=` narrows by that key, `reviews?pilot=1` to reviews of a pilot finding, `reviews?latest=finding` to the newest review of each pilot finding, and `reviews?summary=1` adds `summary: {reviews, by_retest_status, by_disposition, closed, open}`, counted over the matching reviews before `q` and paging. `pilotreports?expand=revision` adds `revision_label`. These agree with what the workspace used to work out from the whole lists (the tests compare them), and `engagement_id` or an id from another organization finds nothing in this one. The workspace reads each list as one page and fetches the next page when a table or "Show more" control asks; no screen reads a list in full.

These only narrow what the caller may already list, so authorization is unchanged; an unknown parameter or value is 400. A call with no parameters is unchanged except that it is cut at 500 and says so by `next_after`; other fields of a response (for the audit routes, `integrity`) are kept. A `limit` outside 1 to 500, or an `after` that names nothing the caller can see, is 400.

## Routes

Bodies are JSON, at most 64 KiB, except file content. Authenticated requests send
`Authorization: Bearer <session token>`.

| Route | Purpose |
| --- | --- |
| `POST /v1/enrollments`, `/v1/enrollments/confirm` | Redeem an invitation, set a password, confirm a second factor |
| `POST /v1/sessions`, `/v1/staff/sessions` | Sign in a customer or a staff account |
| `GET`, `DELETE /v1/session` | Who is signed in and in what role; sign out |
| `GET /v1/sessions`, `DELETE /v1/sessions/{id}` | List and end one’s own sessions |
| `GET /v1/operations` | Staff administrator: readiness, quotas, audit policy, incident indicators |
| `POST /v1/operations/data-key` | Staff administrator with a second factor: add a record data key version and seal every stored row again under it, in one transaction on the service's own store and in the same line as its saves. Answers `{version, rotated_at}` and nothing else (never a key). 409 with no durable record store; 503 `the data key was not rotated` if the store refused (no detail is passed on). On the record as `update datakey`, `allowed` or `rejected`. |
| `GET /app/` | The engagement workspace, without sign-in; its data needs one |
| `POST /v1/recoveries` | Replace a lost second factor with a recovery code |
| `POST /v1/organizations` | Staff administrator creates an organization |
| `GET /v1/organizations/{org}` | The organization, with `retention`: the closed-engagement and stored-file periods in milliseconds, each `null` when none applies. Nothing else of the retention or audit policy is returned to customers |
| `GET`, `POST /v1/organizations/{org}/{collection}` | List or create |
| `GET`, `PATCH /v1/organizations/{org}/{collection}/{id}` | Read or change one record |
| `PUT /v1/organizations/{org}/engagements/{id}/reviewers` | Assign reviewers |
| `PUT /v1/organizations/{org}/evidence/{id}/content` | Store the file, as `application/octet-stream` |
| `DELETE /v1/organizations/{org}/evidence/{id}/content` | Destroy the stored file |
| `POST /v1/organizations/{org}/downloads` | Redeem a download grant for the file |
| `GET /v1/organizations/{org}/export` | Export every record of the organization |
| `DELETE /v1/organizations/{org}/engagements/{id}` | Delete a closed engagement and its records |
| `DELETE /v1/organizations/{org}` | Delete the organization and its accounts; the body confirms its ID |
| `GET /v1/deletions`, `/v1/deletions/{id}/audit` | Staff administrator: what was deleted, and its audit trail |
| `GET /v1/audit` | Staff administrator: events outside any organization |
| `GET`, `POST /v1/organizations/{org}/monitorevents`; `acknowledgments`; `preferences` | Monitoring history, acknowledgments and a person's own notice settings (WEB17) |
| `GET`, `POST /v1/organizations/{org}/pilotreports` | Scan's pilot report, loaded into an engagement and read back with its comparison (WEB22) |
| `GET /v1/organizations/{org}/engagements/{id}/report` | The engagement report: loaded, assessed, unassessed, reviewed, fixed, retested, with its statements of what it is not (WEB25) |
| `POST /v1/organizations/{org}/supportrequests` | A request for help (WEB24; the staff routes are listed in that section) |
| `PATCH /v1/organizations/{org}` | An owner edits the organization profile: any of `name` (1 to 200, trimmed, not blank), `contact_email` and `notification_email` (synthetic addresses ending .test, .example or .invalid, or `null`), `locale` (for example `en-GB`, or `null`) and `time_zone` (an IANA name such as `Europe/London`, or `null`); at least one field. Answers the organization record. Identifier, creation time and retention are fixed, and an account's email is its identity. On the record as `update organization`; a refused attempt is recorded as denied. |
| `GET /v1/organizations/{org}/profilechanges` | An owner reads the profile's change history, newest first and paged: `{id, at, by, fields}` where `fields` names what changed. Values are never in it. A change that sets a field to the value it already had is not an entry. |

Collections: `memberships`, `engagements`, `consents`, `revisions`, `profiles`,
`evidence`, `reviews`, `remediations`, `retests`, `subscriptions`, `grants`,
`pilotreports`, `supportrequests` and `audit` (read only).

Errors are `{"error": "..."}` with `400`, `401`, `403`, `404`, `409`, `413`,
`415`, `421` or `500`.

## Roles and authorization

C is create, R is read, U is update. An empty cell is denied.

| Record | Owner | Member | Viewer | Staff reviewer | Staff administrator |
| --- | --- | --- | --- | --- | --- |
| Organization | R | R | R | | C R |
| Membership | C R U | | | | C, first owner only |
| Engagement | C R U | C R | R | R | |
| Reviewer assignment | | | | | U |
| Consent | C R U | R | R | | |
| Revision, profile, evidence | C R | C R | R | R | |
| Review | R | R | R | C R | |
| Remediation | C R U | C R U | R | R | |
| Retest decision | R | R | R | C R | |
| Pilot report | C R | C R | R | R | |
| Request for help | C R U (close) | C R U (close) | R | | R U (answer) |
| Operational status | | | | | R |
| Subscription | R | | | | C R U |
| Audit | R | | | | R |
| Download grant | C R U | C | C | C | |
| File content (store) | C | C | | | |
| Export, deletion | R, delete | | | | |

- A record belongs to one organization and is looked up only inside it. A
  reference to another organization's record does not resolve.
- A request for an organization the caller has no role in answers `404`, the
  same as an identifier that does not exist. A role that lacks the action inside
  its own organization answers `403`.
- A staff reviewer reaches an engagement only while assigned to it, while it is
  active and while `staff_review` consent is in force. All three are checked on
  every request.
- A staff administrator reads no engagement, evidence, review or consent.
- Roles and membership are read on every request, so a change applies at once.
- The last owner who can sign in cannot be removed or demoted.

## Identity policy

| Subject | Rule |
| --- | --- |
| Accounts | One organization each, or staff. The same address in two organizations is two accounts |
| Invitation | Single use, 24 hours, delivered out of band, never returned to the inviter |
| Password | 14 to 128 characters, stored as scrypt |
| MFA | TOTP required for every account. A code works once. No sign-in without it |
| Throttling | No account is locked. Waits start at 1 second, double, and never exceed 5 minutes; a refused attempt does not lengthen one |
| By source | Five failures for one account, or twenty across accounts, start the waits |
| By account | Five second-factor failures after the right password start waits that apply to every source |
| Cleanup | Expired sessions, invitations, enrollments and idle throttle records are removed; the throttle table holds at most 10,000 entries |
| Sessions | Opaque token, stored hashed. 15 minutes idle, 8 hours at most |
| Lost second factor | Password and one of eight single-use recovery codes, then new enrollment |
| Lost password | Operator reset, with no HTTP route |
| Revocation | Revoking a membership disables the account and ends its sessions |

## Configuration and production profile (O08, O15, O17, O19)

Every integration is off unless its variable is set. `validateConfiguration` checks the environment before anything starts, and the process exits with each problem listed if it fails: a period that is not a whole positive number; a relative path; a TLS certificate without a key; two sources of keys; a backup without a key, or a sink and a local directory together; a sink, or an anchor, inside the data directory; a key file readable by others or inside the data directory; an issuer that is not an https URL; an OpenBao address that is not https; an object store and a sink or local directory together. `CUSTOMER_API_PROFILE=production` additionally refuses to start without a data directory, TLS, a key file or key service, an off-host sink (directory or S3-compatible) and an anchor, refuses keys given in the environment, refuses development switches, and refuses a backup interval over one hour. TLS is 1.2 at minimum and negotiates 1.3 with a client that offers it.

An issuer marked `"discover": true` has its signing keys read from its own OpenID discovery document (a Keycloak realm, for example); its `iss` and key set origin are checked, a key set is re-read at most once a minute when a token names an unknown key, and `mfaAcr` lists the `acr` values that mean a second factor (Keycloak states the level it reached as `acr` and does not emit `amr` by default). `"development": true` allows plain http for a loopback issuer only. See [recovery.md](recovery.md) for the key service and object store. Nothing here provisions any of them, and the service still listens on loopback only.
A template is in `oidc-config.example.json`, and `node scripts/oidc-config.mjs --issuer ... --audience ... --origin ... --realms customer,staff --mfa-acr 2 --out DIR` writes `oidc.json`, an importable `keycloak-client.json` (public client, PKCE S256, exactly the listed redirect addresses) and `oidc.env`, after refusing a non-https address (http only for a loopback host with `--development`), a wildcard, credentials or a fragment in an address, a redirect outside the listed origins, and a staff realm without an `--mfa-acr`. It never reads or writes a secret: `--client-secret-file` takes an absolute path that is only copied into `oidc.env` as a path. It will not replace existing files without `--force`. Browser sign-in is off for an issuer until its entry carries `"redirect_uris": ["https://workspace.example/app/", …]`: exact addresses of the workspace page that the provider's client also lists. With `discover: true` the authorization and token endpoints come from the discovery document and must be on the issuer's origin; a static entry gives them as `"browser": {"authorization_endpoint", "token_endpoint", "redirect_uris"}`. The provider's client is a public client with PKCE (S256) and `standardFlowEnabled`; `client_id` is the entry's `audience`.

Issuers (`CUSTOMER_API_OIDC_CONFIG`, a JSON file of `{ "issuers": { "<https issuer>": { "audience", "jwks", "realms", "organizations" } } }`) vouch for customers only unless `staff` is listed in `realms`, and for one set of organizations if `organizations` is given. Tokens must carry an audience, an authorized party that is this service when there are several audiences, and a lifetime of at most ten minutes. Unlinking an account, or an operator reset, ends the sessions that came from federated sign-in.

## Federated sign-in and assurance (O08/O09)

A standards-based OpenID Connect boundary sits beside password and one-time-code sign-in. No identity provider is provisioned: it is configured with synthetic fixtures only, and nothing here contacts an external service.

- `POST /v1/oidc/nonces` returns a server-issued nonce, single use, valid five minutes, at most 1000 outstanding. Unconfigured, it is 404.
- Browser sign-in (authorization code with PKCE). `GET /v1/oidc/providers` lists, unauthenticated, only the issuers the operator gave `redirect_uris` for (and whose discovery document names an authorization and a token endpoint on the issuer's own origin): `{items:[{issuer, authorization_endpoint, client_id, redirect_uris, realms, mfa_acr}]}` (a staff sign-in adds `acr_values` = the first `mfa_acr` to the authorization request); with none configured it is 200 with an empty list (so the page's probe is not an error). The page sends the person to `authorization_endpoint` with `response_type=code`, `scope=openid`, a `state`, a server nonce and an S256 `code_challenge`, and keeps the verifier, nonce and state in `sessionStorage` only until they return (removed on return, success or not). `POST /v1/oidc/callback {issuer, code, code_verifier, redirect_uri, nonce, organization_id?}` (no `organization_id` is a staff sign-in) is answered 201 `{token, account_id}`. The service posts the code and verifier to the issuer's token endpoint itself (no redirects, 5 second limit, never to an address that is not on the issuer's origin), then verifies the ID token exactly as for `/v1/sessions/oidc`; the browser never calls the provider's token endpoint, so the page's `connect-src 'self'` is unchanged. A `redirect_uri` the operator did not list, an unknown issuer, a refused or reused code, and a bad token are the same 401 and count against the same per-source limits as any refused sign-in. The nonce is spent either way.
- `POST /v1/sessions/oidc` and `POST /v1/staff/sessions/oidc` take `id_token` and `nonce`. The token is checked for signature (RS256 with a 2048-bit or larger RSA key, or ES256 on P-256; the algorithm is tied to the key, and `none`, HMAC and mixed algorithms are refused), issuer, audience, expiry, issued-at, not-before (60 seconds of skew), nonce, and a 4096-byte limit.
- The token proves who the person is and how they signed in, and nothing else. Organization, role and group claims are never read. An account must have been linked by an operator (`identity.link`) to that issuer and subject, must be active, and must hold an active membership in the organization asked for; otherwise the answer is the same refusal as a bad token.
- Assurance comes from `amr`: `mfa`, `single`, or missing. Missing is refused. Staff sessions need `mfa`. Each session carries its assurance; a one-time-code sign-in is `mfa`.
- Step-up: export, deletion, membership changes, reviewer assignment, subscriptions and all staff actions need an `mfa` session. A single-factor session is refused with 403 and the refusal is audited.
- Links are held with the account and are removed when the account is removed or quarantined. A restore without the ledger drops them, so every federated user is refused until an operator links them again. This fails closed.
- Not covered: provisioning or rotating a real identity provider, key discovery over the network (keys are supplied), logout propagation, and human review of the boundary.

## Key rotation and interruption (O15/O17/O19)

- Audit keys have ids. `CUSTOMER_API_AUDIT_KEYS` is `{"k1":"<hex>","k2":"<hex>"}` and `CUSTOMER_API_AUDIT_KEY_CURRENT` names the one in use; `CUSTOMER_API_AUDIT_KEY` alone is key `k1`. Moving the current key writes, per chain, an epoch sealed by both the old and the new key over the last event, so the chain stays one verifiable chain. Every key an epoch names must stay available: if one is missing the service does not start (`KeyError`), and a chain without it does not verify. A rotation that is forged, moved, relabelled, dropped or reordered fails verification. The anchor, the pruning checkpoint and the recovery ledger are sealed and anchored under the same keys. Keys are supplied by the operator and never written beside the log or into a backup.
- Artifact keys are per file and versioned. `service.rotateArtifactKeys()` (operator, no HTTP route) rewrites every stored file under a new random key, checks it reads back, then destroys the old key and file. A file that fails its integrity check is reported, left as found and not replaced. Each rotation is in the organization's audit trail.
- A restore that stops part way leaves `restore.partial` in the data directory. A further restore there is refused until `abandonInterruptedRestore(dataDir)` clears what the restore wrote (and only that: it refuses a directory without the marker). A directory that already holds an audit trail is never restored into.

## Stored files and downloads (O15, partial)

- A file is stored once, into an open engagement with import consent in force,
  and only if its size and SHA-256 equal those on its evidence record.
- It is sealed with AES-256-GCM (Node's OpenSSL) under its own random key and
  IV, bound to its organization, record, digest and size. The key exists only in
  memory, so destroying it makes the file unreadable.
- Every read verifies the tag and the SHA-256. A changed, missing or swapped file
  is refused and recorded.
- A download grant covers one file, for the account that asked, once, for five
  minutes. Redeeming checks the grant, the right to read the evidence and import
  consent again, so revoking any of them denies the download.

## Export, deletion and expiry (O16, partial)

- Only an owner exports or deletes. Staff can do neither. An export holds the
  records, the files and the audit trail.
- An engagement must be closed before it is deleted; an organization must have no
  active engagement. Deleting destroys the files with their keys.
- Deleting an organization removes its records, accounts, addresses and sessions.
  Its audit trail, which holds identifiers only, is **kept**.
- **Default: 30 days after an engagement is closed** (O23 Gate A, approved for
  internal synthetic engineering only). The engagement, its records, its stored
  files and their keys are then removed, a deletion record is kept, and the purge
  is audited. An engagement that is not closed never expires. Production
  retention is **not decided**, and nothing here is a promise to any customer.
- Two periods can be configured: `closedEngagementMs` replaces the 30 days, and
  `artifactMs` removes a stored file earlier. **No file period is set by
  default.** The server reads `CUSTOMER_API_CLOSED_ENGAGEMENT_MS` and
  `CUSTOMER_API_ARTIFACT_MS`.
- **Restoration.** A restore keeps each engagement's closure time, so one already
  past its period is removed again on the first run, whether or not the old ledger
  is available. See [recovery.md](recovery.md) for how long backups hold it.
- Expiry is applied before every request and once a minute, and is recorded.

## Audit (O17)

Each event is actor, action, resource, engagement, time, count and disposition:
`allowed`, `denied` or `rejected` (permitted, refused by a rule). It is built from
those fields only: no names, addresses, notes, digests or tokens. Recorded:
reads, lists, changes, uploads, grants, redemptions, exports, deletions,
automatic purges, sign-ins, sign-outs, recovery, enrollment and operator reset,
for customers and staff, successful and failed. Throttled attempts, and ones
matching no account or session, are counted and written once a minute.

- **Tamper evidence.** Each organization has a chain, and one more holds events
  outside any. Every event carries an HMAC-SHA-256 over itself and the MAC before
  it, and a head file names the last. Editing, removing, reordering or truncating
  events fails verification, which every audit read reports.
- **No silent loss.** The service never rewrites events and drops one only by the
  bounded-growth rule below. If one cannot be written it answers `503` to everything
  after; the operation then in flight may already have taken effect.
- **Key kept apart (optional).** With `CUSTOMER_API_AUDIT_KEY` (64 hex characters)
  the key is supplied by the operator and is never written to the data directory
  or a backup; restoring then needs the same key. Without it the key stays beside
  the log, as before.
- **Rollback (optional).** With `CUSTOMER_API_AUDIT_ANCHOR` (a file **outside the
  data directory**, ideally on other storage) the newest event of every chain is
  recorded in a sealed file after each write. At start, a log or head put back to
  an older state, a chain removed, or a forged anchor stops the service. A restore
  is an explicit operator act, so it re-anchors.
- **Bounded growth.** A chain keeps at most `CUSTOMER_API_AUDIT_MAX_EVENTS` events
  (default 100000); the oldest are dropped in blocks behind a sealed checkpoint,
  and the rest verifies from it. Reads report `pruned_before`. **Dropped events are
  gone**, including from exports, so set the limit with the retention you owe.
  Another organization's chain is never affected, and events still hold
  identifiers only.
- Verify the files without the service:
  `node src/audit-events.mjs <data directory>/audit`.

The data directory is `.data` here, or `CUSTOMER_API_DATA_DIR`. Run one server
per directory.

## Backup and recovery (O19)

[recovery.md](recovery.md) states the synthetic recovery targets, what a backup
holds and how a restore keeps later deletions and withdrawals.

## Readiness and lifecycle (W02)

`tests/lifecycle.test.mjs` takes one synthetic engagement over HTTP from
onboarding through consent, submission, review, remediation, closure, export and
deletion, with the refusals expected along the way. There is no hosted
assessment execution: evidence is only ever imported.

**This is readiness for internal development, not for customers.** Acceptance of
operational evidence before any external activation belongs to Master and has not
happened.

## Workspace (WEB16)

`apps/customer/` shows one organization's engagements: authorized scope, consent
status, revision inventory, evidence submissions, report review and retest
status. Owners and members can submit a file to an active engagement. It is
served from this service only, under a content security policy that allows no
other origin. The session token stays in memory, so a reload signs out. Recorded
text is shown as text.

It does not enrol accounts. See Intake and consent (WEB21) below.

## Intake and consent (WEB21)

The workspace uses the existing routes; the service, its schema and its access rules are unchanged.

- **Start an engagement** (owner or member): title, authorization reference, target program identifier and a window of UTC dates, the end date's whole day included. It is created as a `draft`. Starting an engagement records no consent.
- **Activate** (owner only): a draft cannot take evidence. The owner confirms the authorization reference and window in a dialog; activating says so and gives no consent.
- **Consent** (owner only), per purpose (`import_evidence`, `staff_review`): nothing is pre-selected. The owner must choose how long it lasts (1, 7, 30 or 90 days) and tick that they are authorized to give it for the organization; the page says what the purpose allows and what withdrawing it stops. The consent record lists every consent given (when, expiry, in force, revoked or expired). The service records who took each step in the audit trail, which an owner can read.
- **Revoke** (owner only), after a confirmation that says what stops at once. Every consent in force for that purpose is revoked, so none is left allowing it. Revoking deletes nothing already imported; deletion is the Settings route once the engagement is closed. A new consent can be recorded afterwards.
- A member or viewer sees the consent record and is told that only an owner records or revokes consent. A reviewer sees no consent record, as before.
- **Register a revision** (owner or member, active engagement): source revision and a lower-case SHA-256 of the program ELF.

Not done: legal review of the consent wording, a customer-signed or countersigned consent, an email or notice of consent given or revoked, and a screen-reader pass. All data is synthetic.

## Remediation and retest (WEB18)

- A review may carry a severity, only together with its rationale.
- A fix is assigned to an active owner or member of the organization. It cannot be
  marked submitted without evidence from its own engagement.
- Only an assigned reviewer records a retest, on a submitted fix. `passed` closes
  it, `failed` reopens it, `inconclusive` leaves it. A customer may still close a
  fix, which the page reports as not retested.
- Every change to a fix is appended to its history, at most 200 entries; after
  that further changes are refused rather than old ones dropped.

## Pilot review states (WEB22)

Scan's pilot command (`tokenscope-scan-pilot`, Scan PR #32) writes `pilot-report.json`, schema `tokenscope-scan.pilot-report.v1`. This service
carries one through the engagement records it already has: intake and consent, the report as evidence, a review per finding, remediation, and
a retest. Nothing here runs a scan, scores, ranks or approves. Fixtures and the scripted walkthrough are in `pilot/` (`pilot/fixtures/README.md`).

**Load** `POST /v1/organizations/{org}/pilotreports` with `{"engagement_id", "document": <the pilot-report.json, as written>}`; owner or member, into an
open engagement with import consent in force. The body is validated against a closed schema (unknown fields, a score, or a status outside
`assessed`/`inconclusive`/`unassessed` is `400`). Refused with `409`: a report whose `scope.program_id` is not the engagement's target program; whose saved scan is not
of the scoped program (`scan_matches_scope` false); with no `observed_program_sha256`; for which no revision with that digest is registered in the engagement
(register one first); or that is already loaded. The record keeps the report as recorded (Scan's `rendered` text is dropped; it is derived), gives each finding a `key`
(a hash of its rule, instruction and title, so it survives a changed message or pointer), creates the report's own `evidence` record (`kind: report`, its SHA-256 over the canonical JSON,
no stored file) and stores a `compare` against the report loaded just before it:

| `compare` field | Meaning |
| --- | --- |
| `relation` | `no_previous_report`, `digest_unchanged`, `digest_changed` or `unknown`, from the two observed digests |
| `prior_matches` | whether this report's pinned prior digest is the previous report's observed digest (`null`: none pinned) |
| `agrees_with_report` | whether Scan's own `retest` word equals `relation` (`null`: cannot be said) |
| `findings` | `still_reported`, `no_longer_reported`, `new`: lists of finding keys |
| `items_changed` | items whose disposition changed between the two |

An item Scan did not assess stays `unassessed` everywhere (the page says "Not assessed"). There is no score, total or percentage in any record or page, and
**`no_longer_reported` does not mean fixed**: a later report may simply not assess it.

**Review** `POST .../reviews` as before, with optional `pilot_report_id` and `finding_key` (both or neither) and the report's `evidence_id`; the report and finding must exist in the
engagement (`404`). Dispositions now also include `confirmed_with_qualification` and `rejected_property_or_fixture`. **Remediation** of a review of a pilot finding is refused (`409`) unless its disposition is
`confirmed` or `confirmed_with_qualification` (a finding not confirmed returns to review). **Retest** (`POST .../retests`, assigned staff reviewer, unchanged) on a remediation of a pilot finding additionally needs
the fix evidence to be a pilot report loaded after the reviewed one (`409` otherwise), for a different observed program digest (`409`: a retest is a new assessment of a changed build), and `passed` is refused
(`409`) while that report still lists the finding. The reviewer still decides and gives a rationale; a passed retest says nothing about items the report did not assess.

### Reviewer provisioning and the reviewer's page (WEB23)

- `POST /v1/staff/accounts` `{email, role: 'staff_reviewer'}`: staff administrators only, with a second factor. A staff administrator cannot be created here (`400`), an existing address is `409`,
  an address that is not synthetic is `400`. The invitation goes out of band like every invitation (never back to the inviter); the reviewer enrolls with a password and TOTP. The event is on the system chain (`create staffaccount`).
  Reaching an engagement still takes an assignment by a staff administrator (`PUT .../reviewers`, second factor) and the customer's `staff_review` consent in force.
- `GET /v1/staff/assignments`: staff reviewers only, with a second factor (`403` otherwise, `401` unauthenticated). For each engagement the caller is assigned to, open, with review consent in force:
  `organization_id`, `organization_name`, `engagement{id,title,status}`, `pilot_reports` (a count), `waiting[]` (`kind: review` with `pilot_report_id`, `finding_key`, `rule_id`, `title`; `kind: retest` with
  `remediation_id`, `evidence_id`) and `decisions[]` (newest first: `kind`, `id`, `at`, `by`, `reviewer_email`, `disposition` or `decision`, `why`, record identifiers). No score, total or rate.
  Withdrawn consent, a closed engagement or an ended assignment takes the engagement and its decisions off the page at once; the records stay with the customer.
- The workspace has a "My review work" page for reviewers (the chooser stays the first page).
- `pilot/walkthrough.mjs --json` carries, besides the earlier fields, `organization_id`, `engagement_id`, `evidence[]` (`report`, `id`, `sha256` of the canonical report, `observed_program_sha256`, `pilot_report_id`),
  `pilot_report_ids`, `finding_keys`, `review_ids`, `remediation_ids`, `retest_ids`, `findings[]` (`key`, `rule_id`, `title`, `review_id`, `remediation_id`, `retest_id`, `final_status`) and `program_digests{first,second}`.

Not done: the report is not verified against Scan (no signature exists); notification of any state; legal or customer
review of the wording; a screen-reader pass; a finding present in neither report is not tracked. The existing `evidence` upload and download routes do not apply to these evidence records (no file is stored).

## Identity, access and support (WEB24)

Staff routes added in WEB23 and WEB24:

| Route | What it does |
| --- | --- |
| `GET`, `POST /v1/organizations/{org}/supportrequests`; `PATCH .../{id}` | A request for help written by the customer, answered by a staff administrator, closed by the customer (WEB24) |
| `GET`, `POST /v1/staff/accounts`; `PATCH /v1/staff/accounts/{id}` | Staff administrator: list staff accounts, invite a reviewer, disable an account (WEB23, WEB24) |
| `GET /v1/staff/assignments` | Staff reviewer: assigned engagements, what waits, decisions (WEB23) |
| `GET /v1/staff/support` | Staff administrator: requests for help from every organization |


- **Staff accounts.** `GET /v1/staff/accounts` (staff administrator, second factor): `account_id`, `email`, `role`, `status` of every staff account, never a credential. `PATCH /v1/staff/accounts/{id}`
  `{status: 'disabled'}`: ends the account's sessions at once, is refused for oneself and for the last active administrator (`409`), is `404` for a customer account, and is written to the recovery ledger
  so a restore from an older backup applies it again. A disabled address is invited afresh as a new account (`POST /v1/staff/accounts`). A disabled reviewer cannot be assigned. Every staff action needs a second factor.
- **A staff administrator is not a reviewer.** The administrator reads the organization record, the operational page, and requests for help; no evidence, review, report, file, engagement, consent or
  member list, and `GET /v1/staff/assignments` is `403`. Reaching an engagement takes the administrator's assignment of a reviewer *and* the customer's `staff_review` consent (tests: `consent-withdrawal`, `reviewer-access`).
- **Withdrawing consent** removes a reviewer's access to that engagement's records and files at once, including a download grant the reviewer had already asked for (`redeem` re-checks).
- **Requests for help.** `POST /v1/organizations/{org}/supportrequests` `{category: question|access|data_request|incident, subject (≤120), message (≤2000), engagement_id?}`; owner or member. Nothing is attached. The
  record has `status` (`open`, `answered`, `closed`), `response`, `requested_by`, `answered_by`, `answered_at`. A staff administrator answers with `PATCH {response}` (second factor; status becomes `answered`) and
  reads all organizations' requests at `GET /v1/staff/support`; the customer closes with `PATCH {status: 'closed'}`; a closed request is final (`409`). The administrator reads support requests and no other customer record.
  Requests are in the organization's export and go with the organization.
- **Proxy-aware limits.** Sign-in limits are per source. By default the source is the socket peer. With `CUSTOMER_API_TRUSTED_PROXIES` (a comma-separated list of addresses and IPv4 ranges, e.g. `127.0.0.1,10.1.0.0/16`)
  a request from one of those peers takes its source from `X-Forwarded-For`, read from the right, skipping trusted proxies; a header from any other peer, or one that does not parse, is ignored. The listener stays on loopback,
  so the proxy is a local one (a TLS terminator); it must keep a loopback `Host` header.
- Workspace: "Help from staff" for customers; the administrator's Operations page lists staff accounts (with Disable), the invitation of a reviewer, and requests for help with an answer form.

Not done: a staff invitation e-mail channel (delivery is still out of band), a customer-facing session list for an administrator, SMS or other factors, reviewer removal from assignments when disabled (the assignment stays but the account cannot sign in),
a human review of the wording shown to customers.

## The customer workspace, complete (WEB25)

How each part of the customer's workspace is met, and where its rules are written:

| Part | Where |
| --- | --- |
| Organization management, members, user settings, sessions | Settings (WEB19) |
| Engagement creation and management; authorized scope; closing | Intake and consent (WEB21) |
| Program and revision inventory | "Register a revision" and the revision inventory (WEB21); pilot reports must match a registered revision (WEB22) |
| Consent management | Consent records, grant and withdraw, with their effect on reviewer access (WEB21, WEB24) |
| Assessment submission | Evidence upload, and Scan's pilot report loaded as recorded (WEB22) |
| Evidence upload and access | Evidence, download grants (the existing routes) |
| Findings with severity explanations | Reviews carry a severity and its rationale; the pilot section and the report show both |
| Remediation tracking and retest requests | A customer submits a fix with its evidence (status `fix_submitted`), which is the request for a retest and is listed to the reviewer as waiting; only the reviewer's retest decision closes it (WEB18, WEB22) |
| Report exports | `GET .../engagements/{id}/report` (JSON, readable by owner, member and viewer; recorded on the trail) and, in the workspace, "Download report (JSON)" and "(text)"; the whole organization's records remain the owner's `export` |
| Monitoring subscriptions and notification preferences | Monitoring (WEB17) |
| Audit history | The owner's activity page |

The report has `schema: tokenscope-customer.engagement-report.v1` and carries engagement, consents, revisions, evidence (digest, size, whether a file is stored), each pilot report (scope, observed digest,
comparison, items with their disposition, findings) with its `authenticity`, reviews (disposition, severity, rationale), remediations with history, retests, and `statements`: no score; unassessed is not a pass;
a finding no longer listed is not fixed; pilot reports are unauthenticated; not a certification. It leaves out Scan's rendered text and every credential.

**Authenticity.** Each loaded pilot report has `authenticity: {status, basis}`. Scan defines no signature or provenance for `tokenscope-scan.pilot-report.v1`, so every report is `unauthenticated` and the
workspace and the report say so. When Scan defines one, a report that verifies will show `authenticated` with its basis; one that fails verification will be refused, never shown as authenticated.

**Waiting on Scan** (recorded, not guessed): the signature and provenance definition, and the final monitor-event schema with its HMAC-signed loopback delivery, idempotency key and acknowledgment of the last sequence.
The existing monitoring import stays as it is (events are imported by the customer from Scan's file).

Not done: renaming an organization; a notification when anything changes; a printable layout beyond the text download.

## Signed reports and Scan's monitor delivery (WEB26)

Built to Scan's merged contracts (Scan PR #33 and #34; Scan's fixtures and `docs/scanner.md` are the authority). Everything is synthetic.

**Signed-report verification.** `POST .../pilotreports` takes exactly one of `document` (unsigned, stored `unauthenticated`) or `signed_document` (the envelope `tokenscope-scan.signed-report.v1`: `schema`, `payload`, `provenance`, `signature`). The service verifies in-process with Node crypto (Ed25519 over the canonical JSON of the envelope without `signature`; `src/signed-report.mjs`) in Scan's order, against the signers the organization registered with `POST .../signersets` (owner only; `tokenscope-scan.signers.v1`, `synthetic: true` required, at most 20 keys; a key listed again in a newer file replaces its earlier entry, which is how a key is revoked). A rejected report is refused with 422 and `the signed report is rejected: <reason>` (`unknown_key`, `revoked_key`, `outside_key_period`, `payload_digest_mismatch`, `bad_signature`, `unsupported_version`, `unsupported_algorithm`, `malformed_envelope`) and nothing is stored. A document that claims to be authenticated is refused (400).

A stored report has `authenticity`: `{status: 'authenticated', key_id, signer, signed_at, verified_at, basis}` or `{status: 'unauthenticated', basis}`, and for a signed one `current`, the verdict now: `{state: 'authenticated'}` or `{state: 'rejected', reason}`, so a key revoked later shows. The workspace words the two differently (`Authenticated: signed by ...` / `Unauthenticated: ...`) and says `REJECTED NOW` when the key was revoked since. The engagement report carries the same fields and no envelope.

**Monitor-event receiver.** `POST /v1/monitor/deliveries` (no session; the exact body bytes are authenticated by `X-TokenScope-Signature: sha256=<HMAC-SHA256>` with the secret in `CUSTOMER_API_MONITOR_SECRET_FILE`, owner-only, at least 32 bytes after trimming, kept apart from the data; without it the route answers 503). The reply is Scan's acknowledgment `{status, last_sequence, reason?}`: `accepted` (200), `duplicate` (200, same delivery id and digest), `gap` (202, the receiver holds `last_sequence`), `conflict` (409: same id with other content, a sequence already passed, or a closed engagement), `rejected` (401 signature, 400 malformed or `content_sha256`/`delivery_id`/`X-TokenScope-Delivery` mismatch, 404 no such subscription, 429 a source that keeps sending bad signatures; refused deliveries are audited). The first event of a subscription may start at any sequence; after that each must be the last plus one.

A subscription (`POST .../monitorsubscriptions`, owner or member, `{engagement_id, subscription}`) belongs to one engagement of one organization and is unique across organizations, so a delivery is stored only for the tenant that registered it. Accepted events are stored as `monitorevents` (with `delivery_id`, `content_sha256`, `explanation`, `authentication`; the chain observation stays unauthenticated) in the same record store, so the receiver's state survives a restart. `GET .../monitorsubscriptions/{id}` adds `last_sequence` and `freshness` (`tokenscope-scan.monitor-freshness.v1`: never observed is `unknown`, never `current`). An event whose `report_freshness` is not `current` creates a `retestrequest` (`tokenscope-scan.retest-requests.v1`, state `pending`); an owner or member sets `approved_not_run` or `declined` once, recorded with who and when. Nothing runs a retest.

Tested against Scan's conformance cases (duplicate, gap, conflict, bad signature, malformed, restart) in `tests/monitor-delivery.test.mjs`, and signing cases (Scan's fixture, tamper, revoked, rotated, wrong period, unlisted) in `tests/signed-report.test.mjs` with Scan's synthetic seeds. `pilot/walkthrough.mjs` and `bringup.mjs pilot` sign with the two synthetic keys, deliver two events, approve their retest requests and, on the stack, repeat deliveries after a restart. Pilot result JSON adds `authenticity[]`, `signer_set_id` and `monitoring` (`--unsigned` and `--no-monitor` skip them).

Limits: the signers file is registered by the owner, so nothing here says a key belongs to a real publisher; `content_sha256` depends on the field order rebuilt from Scan's Rust struct (it matches Scan's fixture); an unsigned report already loaded blocks loading the same report signed (duplicate digest); the shared secret is one per deployment, not per subscription; deliveries are over loopback or the operator's TLS front, none from a real Scan deployment were received.

## Account settings (WEB19)

A user lists and ends their own sessions. An owner invites members, changes
roles, revokes members, exports the organization, closes and deletes
engagements, and deletes the organization. No invitation is delivered and the
page has no enrollment or password-change screen.

## Staff console (WEB20)

A staff administrator sees readiness, per-organization storage against quota, the
audit policy, incident indicators, events outside any organization and deletion
records; and can create organizations, invite a first owner, record a
subscription and assign reviewers. The response holds organization names,
identifiers and counts, never engagement, evidence or member data.

Provider status is a **synthetic input** or "not connected": the product
provider's readiness and metrics are not read. O18 is partial, with no alerting
or uptime monitoring, and this console inherits that.

## Local demonstration

```sh
cd services/customer-api && npm run demo
```

Creates synthetic accounts and sample engagements in a temporary directory and
prints how to sign in, with one-time codes (press Enter for new ones). It is off
by default: `npm start` seeds nothing, and only this command does. Stopping it
discards everything.

## Monitoring (WEB17)

The workspace shows the change history that Scan's read-only monitor recorded for
an engagement's programs. The input is Scan's **monitor events version 1**
(`tokenscope-scan:S11`, HANDOFF-1 in its `docs/scanner.md`), unchanged. The sample
used here is [tests/fixtures/monitoring/events.json](../../tests/fixtures/monitoring/events.json),
SHA-256 `d4eb4ba924c6acecc6e6821c599326958866a4f3e4fea987488bacd05af1d4b0`,
synthetic, and a test checks that digest.

| Record | Rule |
| --- | --- |
| `monitorevents` | An owner or member imports an event into an open engagement. It is stored exactly as Scan wrote it and validated against a closed schema. Events are never changed. Import **one Scan state file per engagement**: its sequence numbers are unique only within that file. The same event again answers `409 event already imported`. A different event under an imported sequence number answers `409 conflicting event for this sequence`; it is refused and reported, never dropped or substituted |
| `acknowledgments` | An owner or member acknowledges an event once, with an optional note. It changes nothing else |
| `preferences` | Each person chooses which event kinds need their attention in this workspace. Settings are personal: even an owner neither lists nor reads another account's |

- **Sequence and gaps.** Events may arrive in any order and in parts. The page
  shows the highest imported sequence and every missing range from 1, with a
  warning while any is missing, and says which gaps an import filled. Gaps are
  computed from the stored events, so they are never stale. A conflicting event
  is named in the import result so it can be investigated.
- **Stale reports.** The indicator is the `report_freshness` of the latest event
  for each program. `unknown` is shown as unknown, never as unchanged, and an
  engagement with no history says that this does not show a program is unchanged.
- **No retest.** Events carry `requires_human_approval`, and nothing here starts,
  schedules or approves a retest. A retest decision remains a staff reviewer's,
  under WEB18.
- **No polling or delivery.** The service reads no network and no Scan state file,
  and sends no email or other notice. Preferences only mark events inside the
  workspace.
- **Tenants.** All three records belong to one organization and one engagement,
  follow the same authorization as other records, and are exported and deleted
  with them.
- **Imports are trusted as recorded.** The service cannot confirm that an event
  came from a real monitor; it checks only its shape.
- **Live evidence is Scan's, and thin.** Scan recorded one read-only sample on
  public devnet (2026-12-17): recorded slots stayed within an independent
  finalized-slot bracket, an unchanged program stayed `current`, and an
  unreachable source gave one `unverifiable` event and left freshness `unknown`.
  No live change, lagging-node, rate-limit or mainnet case was exercised. Web ran
  no RPC calls and uses only the synthetic sample.
- **Unverifiable events.** They show "Not compared": no value was read, which is
  not the same as no change.

## Not met

| Requirement | State |
| --- | --- |
| Durable customer records | **Partly met, locally.** A database backup to the S3-compatible sink and a restore drill (RTO measured at 4–7 s locally at 16.6 MB, no production claim; RPO is the backup interval) are in `recovery.md`. A record-store interface with a PostgreSQL implementation (sealed rows, migrations, single writer, restore with ledger replay) was run against a real PostgreSQL 17.12 on loopback (`npm run test:real`). **Not** a production database: no replication or failover, no production TLS certificate, no capacity test; sessions, invitations and pending enrollments are still memory only. See `recovery.md` |
| Reviewed identity provider (O08) | **Not met.** Keycloak-shaped discovery, key refresh and `acr` assurance are implemented, tested in CI against an in-process fake realm (`tests/fakes/keycloak.mjs`), and run on demand against a real Keycloak 26.8.3 in dev mode on loopback (`npm run test:real` with `KEYCLOAK_URL`; see `recovery.md`). That run covers discovery, key rotation, the authorization-code flow with PKCE and a nonce, acr step-up, linked accounts only and the token refusals, with a throwaway realm and synthetic users. It is **not** a reviewed or provisioned provider: dev mode over http on loopback, no TLS, no production realm, no selection or review, and no login page of this service's own exists |
| Independent isolation verification (O09) | **Partial.** Independent AI-generated, contract-based tests passed against `b5eeca5` (426 assertions, 220 HTTP requests) and, as reported to Web by the owner, an external sandbox verification passed 787 assertions across 431 HTTP requests at `dc8e4a9`. Both were accepted as test evidence within the synthetic scope. Web holds the first report only ([package](verification/o09/README.md)); what the second covered is as the owner stated it. Everything after `dc8e4a9` (see the package) is covered only by Web's own agent-written tests. Human review and acceptance remain open |
| Security review | Not done |
| Operating policy | No invitation delivery, no identity check for an operator reset, no staff account lifecycle |
| Key management (O15) | **Interface only.** Audit keys have ids and rotate with continuity; artifact keys rotate per file; keys can come from an owner-only file kept apart from the data (`CUSTOMER_API_KEY_FILE`) or from an OpenBao KV secret, and each stored file's key can be wrapped by an OpenBao Transit key and reloaded after a restart. Exercised against an in-process fake only; **no OpenBao instance was run** and none is provisioned. Without a key service, artifact keys stay in process memory |
| Encryption in transit (O15) | **Interface only.** `CUSTOMER_API_TLS_CERT` and `_KEY` turn on TLS 1.2 or later from owner-only files kept outside the data directory; off by default, and the listener stays on loopback. No certificate is provisioned and nothing here proves a deployment's transport |
| Records at rest (O15) | Records are not persisted, so only files are encrypted |
| Contractual retention (O16) | **Internal default only.** 30 days after closure is adopted for synthetic data under O23 Gate A. No contract text, customer notice or production period exists |
| Backup handling (O16, O19) | Local backups, or a sink (`CUSTOMER_API_BACKUP_SINK`) that is read back and opened after each write, with at most 24 kept and none older than 2 days. `verifyRecovery` restores one into a scratch directory and compares it. An S3-compatible sink exists and was exercised against an in-process fake only; no object store was run or provisioned. Deleted data stays in older backups until they are removed |
| Recovery objectives (O19) | Internal synthetic targets only, checked at test size |
| Operational evidence (W02) | **Not accepted.** Nothing is deployed or operated |
| Workspace review (WEB16 to WEB20) | Tested by the implementer in Chromium only; no screen-reader pass |
| Production acceptance (WEB18 to WEB20) | **Not met.** WEB19 and WEB20 rest on partial O08 and O09, and WEB20 on partial O18 |
| Durability | Records survive a restart only by restoring a backup (`CUSTOMER_API_RECOVER=latest` does this from a sink; see [recovery.md](recovery.md)). After a crash, unreadable encrypted files remain on disk |
| Abuse limits | The source is the socket's peer address unless `CUSTOMER_API_TRUSTED_PROXIES` names the proxy in front (WEB24); without it, behind a proxy all callers share one source and its waits. A caller sharing the owner's source can delay the owner, and one who knows the password can delay them from anywhere, by up to 5 minutes at a time. Many sources are not limited in total, and each new one spends CPU on password hashing |
| Audit limits (O17) | By default the key sits beside the log, so anyone who can read the directory can forge a chain; a supplied key and an anchor on other storage close this only if the operator keeps them out of the same reach. Rollback is detected only with an anchor (which now covers the recovery ledger too). Keys rotate with continuity, but every old key must be kept as long as events under it remain. A crash between an event and its head is repaired only when exactly one sealed event is ahead. Events dropped by the growth limit are gone |
| Partial requests | An invalid request body is not recorded |
| Transport | No TLS. Loopback only |

## Run the tests

```sh
cd services/customer-api && npm test
```

Node.js 22 or later, with no dependencies.

A staging configuration and its loopback rehearsal are in [staging/staging.md](staging/staging.md). It is a rehearsal of the wiring on one host with dev instances, not a deployment.

Health, readiness and metrics endpoints (off unless a monitoring token is configured, aggregate and identifier-free): [monitoring.md](monitoring.md).
