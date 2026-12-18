# Route, role and acceptance reconciliation

Against `main` after this change. Agent-run; no independent human review is claimed. "Independent"
means the O09 evidence listed in [o09/README.md](o09/README.md); every test named below is
implementer-written. Synthetic data only.

## Routes against authorization, negative tests and evidence

Roles: O owner, M member, V viewer, R assigned staff reviewer, U unassigned staff reviewer, A staff
administrator, F another organization's owner, N no session. The matrix test runs every row below
for all eight callers.

| Route | Permitted | Negative tests (all callers unless noted) | Independent evidence |
| --- | --- | --- | --- |
| `POST /v1/enrollments`, `/confirm`, `/sessions`, `/staff/sessions`, `/recoveries` | public | `identity.test.mjs` (throttling, replay, expiry, recovery), `roles.test.mjs` (realm separation) | b5eeca5: sign-in, revocation |
| `POST /v1/sessions/oidc`, `/staff/sessions/oidc`, `/oidc/nonces` | public; account must be linked | `oidc.test.mjs`; matrix: 404 when unconfigured | none |
| `GET`, `DELETE /v1/session`; `GET /v1/sessions`; `DELETE /v1/sessions/{id}` | any session; own only | `management.test.mjs`; matrix incl. foreign session id | b5eeca5: terminated sessions |
| `GET /v1/operations` | A | `management.test.mjs`; matrix, all eight | none |
| `POST /v1/organizations` | A | matrix, all eight | b5eeca5 |
| `GET /v1/audit`, `/v1/deletions`, `/v1/deletions/{id}/audit` | A, with mfa | `audit-events.test.mjs`, `retention.test.mjs`; matrix | b5eeca5: deletion receipts |
| `GET`, `DELETE /v1/organizations/{org}` | R none; O/M/V/A read, O delete | `authorization.test.mjs`, `lifecycle.test.mjs`; matrix incl. wrong confirmation | b5eeca5 |
| Collections: list, create, read, update (13 kinds, incl. WEB17's three) | contract role table | `authorization.test.mjs`, `roles.test.mjs` (every kind x role x action, foreign ids, mixed references) | b5eeca5 for 10 kinds; **none for monitorevents, acknowledgments, preferences** |
| `PUT .../engagements/{id}/reviewers` | A | `roles.test.mjs`, `artifact-access.test.mjs`; matrix, all eight | b5eeca5 |
| `PUT`, `DELETE .../evidence/{id}/content` | O, M store; O destroy | `artifact-storage.test.mjs`; matrix | none (b5eeca5 had no files) |
| `POST .../downloads` | O, M, V, R, bound to one account | `artifact-access.test.mjs`, `concurrency-revocation.test.mjs`; matrix | b5eeca5 grants only |
| `GET .../export` | O, with mfa | `authorization.test.mjs`, `oidc.test.mjs` (single-factor refused); matrix | b5eeca5 |
| `DELETE .../engagements/{id}` | O, closed only | `retention.test.mjs`, matrix (active -> 409, others refused) | b5eeca5 |
| `GET /app/` and assets | public | `demo.test.mjs`, browser spec | none |

Gaps found in this pass, and what was done:

- No route or role combination in the table lacked a negative test once the matrix was added; the
  matrix found no mismatch with the contract. The cells it added are mainly the non-collection routes
  for roles that had no test: operations, deletions, content and reviewers for every non-permitted
  role, and the unassigned reviewer.
- The three monitoring collections were absent from the isolation matrix; they are in it now.
- The readiness page's "Events dropped: Never" was fixed text; it is computed now.
- Refused request bodies were not in the audit trail; they are, past authorization only.
- Concurrency: only interleaved reads were covered. `concurrency-revocation.test.mjs` adds fixed-order
  races for membership revocation, consent withdrawal, reviewer unassignment, and one-use tokens.

## W02 and WEB16 to WEB20, acceptance text against evidence

| Item | Accept when (execution plan) | Evidence | Open |
| --- | --- | --- | --- |
| W02 | Provider tests; evidence-only lifecycle; access denial; mock UI readiness | `lifecycle.test.mjs`, `retention.test.mjs`, `restore.test.mjs`, `production.test.mjs`; browser readiness view | Operational evidence is Master's; nothing is deployed |
| WEB16 | Organization and engagement scope, consent, inventory, submissions, review, retest status | browser spec: member, viewer, reviewed engagement, empty-state tests | Chromium and Firefox only; no screen-reader pass |
| WEB17 | Metadata history, changes, notice preferences, stale indicator, acknowledgment, no automatic retest | `monitoring.test.mjs`, browser monitoring test, Scan fixture `d4eb4ba9...` | Scan's events are imported by a person; nothing polls |
| WEB18 | Disposition, assignee, severity rationale, remediation evidence, retest decision, history | `lifecycle.test.mjs` (retest, assignee), browser failed-then-passed retest test | Human-approved retest only, by design |
| WEB19 | Roles, sessions, ownership, access, export, deletion | `management.test.mjs`, browser owner test, activity view test | Rests on partial O08, O09 |
| WEB20 | Readiness, quotas, audit policy, capacity, incidents, restricted staff access | `management.test.mjs`, browser staff test | Rests on partial O18. Defect found and fixed here: the page said events were "Never" dropped whatever the size limit had done; it now reports drops, the key source and the anchor. Backups show only when the last was taken |

Nothing here upgrades any item from partial. Acceptance for production remains with the owner and Master.
