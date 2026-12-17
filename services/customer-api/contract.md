# Customer metadata service, v1 (proposed)

A06, O08 and O09 under planning revision TS-R2-7CB93BB6-P01, implemented under
the owner's
[sequencing adjustment](https://github.com/Zerovant-Labs/tokenscope/pull/104):
internal work with **synthetic data only**. O15 to O17 follow under the same
adjustment. **O08, O09, O15 and O16 are partial**; see [Not met](#not-met).

**This is not a customer service.** It is deployed nowhere and accepts no
customer. Nothing here claims customer-service, deployment or isolation
acceptance, and no customer activation is authorized.

## Boundary

- Separate from the local TokenScope HTTP provider. No route, process, code or
  data is shared with it, and the Web page does not call this service.
- Metadata only. Evidence is recorded as a SHA-256, size and kind. No artifact
  bytes are accepted or served, including through a download grant.
- No route starts, schedules or triggers a job. Evidence is imported by a
  person into an open engagement with import consent in force.
- State is in memory and is lost on exit. The server listens on `127.0.0.1` and
  answers only loopback `Host` names.
- Addresses must use a `.test`, `.example` or `.invalid` domain. This stops an
  accidental real address. It does not show that other fields are synthetic.

Record and request shapes are in
[customer-metadata-v1.json](schemas/customer-metadata-v1.json), which the server
validates requests against. Times are Unix milliseconds.

## Routes

All bodies are JSON, at most 64 KiB. Authenticated requests send
`Authorization: Bearer <session token>`.

| Route | Purpose |
| --- | --- |
| `POST /v1/enrollments`, `/v1/enrollments/confirm` | Redeem an invitation, set a password, confirm a second factor |
| `POST /v1/sessions`, `/v1/staff/sessions` | Sign in a customer or a staff account |
| `DELETE /v1/session` | Sign out |
| `POST /v1/recoveries` | Replace a lost second factor with a recovery code |
| `POST /v1/organizations` | Staff administrator creates an organization |
| `GET /v1/organizations/{org}` | The organization |
| `GET`, `POST /v1/organizations/{org}/{collection}` | List or create |
| `GET`, `PATCH /v1/organizations/{org}/{collection}/{id}` | Read or change one record |
| `PUT /v1/organizations/{org}/engagements/{id}/reviewers` | Assign reviewers |
| `POST /v1/organizations/{org}/downloads` | Redeem a download grant for an artifact reference |
| `GET /v1/organizations/{org}/export` | Export every record of the organization |
| `DELETE /v1/organizations/{org}/engagements/{id}` | Delete a closed engagement and its records |
| `DELETE /v1/organizations/{org}` | Delete the organization and its accounts; the body confirms its ID |
| `GET /v1/deletions` | Staff administrator lists what was deleted |

Collections: `memberships`, `engagements`, `consents`, `revisions`, `profiles`,
`evidence`, `reviews`, `remediations`, `subscriptions`, `grants` and `audit`
(read only).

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
| Subscription | R | | | | C R U |
| Audit | R | | | | R |
| Download grant | C R U | C | C | C | |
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

## Download grants (O15, partial)

- A grant covers one evidence record, for the account that asked, once, for five
  minutes. Its token is returned once and stored only as a digest.
- Redeeming checks everything again: the grant, the account's right to read that
  evidence, and import consent. Revoking any of these denies the download.
- The answer is the recorded digest, size and kind, with `content: "not stored"`.

## Export and deletion (O16, partial)

- Only an owner exports or deletes. Staff cannot do either.
- An engagement must be closed before it is deleted. An organization must have no
  active engagement.
- Deleting an organization removes its records, audit trail, accounts, addresses
  and sessions.
- A deletion record remains: identifiers, time, actor and counts. No text,
  address or digest.
- **No retention period is set.** An automatic purge of closed engagements exists
  for tests and does nothing unless a period is configured. No route calls it.

## Audit (O17)

Each event is actor, action, resource, engagement, time and disposition:
`allowed`, `denied` (no permission) or `rejected` (permitted, refused by a
rule). It is built from those fields only, so it holds no names, addresses,
notes, digests or tokens. Reads, lists, changes, grants, redemptions, exports,
deletions and customer sign-ins are recorded per organization. A refused
cross-organization request is recorded in the caller's organization. The log
keeps the latest 10,000 events in memory.

## Not met

| Requirement | State |
| --- | --- |
| Reviewed identity provider (O08) | **Not met.** The provider here is local and synthetic. None is selected, reviewed or provisioned |
| Independent cross-tenant tests (O09) | **Not met.** The negative tests were written by the implementer |
| Security review | Not done |
| Operating policy | No invitation delivery, no identity check for an operator reset, no staff account lifecycle |
| Encryption at rest (O15) | **Not met.** Nothing is persisted and there is no key management |
| Encryption in transit (O15) | **Not met.** No TLS |
| Artifact content (O15) | **Not met.** No bytes are stored, so there is no download and no integrity check of content |
| Contractual retention (O16) | **Not met.** No approved text sets a period |
| Backup handling (O16) | **Not met.** There are no backups to handle |
| Durability | No database, backup or recovery |
| Partial requests | A download or deletion refused by permission is recorded; an invalid request body is not |
| Abuse limits | The source is the socket's peer address, so behind a proxy all callers share one source and its waits. A caller sharing the owner's source can delay the owner, and one who knows the password can delay them from anywhere, by up to 5 minutes at a time. Many sources are not limited in total, and each new one spends CPU on password hashing |
| Audit integrity | Not append-only or tamper-evident. Any user of an organization can push older events past the cap, more easily now that reads are recorded. Staff sign-ins, failed sign-ins and automatic purges are not recorded as events |
| Transport | No TLS. Loopback only |

## Run the tests

```sh
cd services/customer-api && npm test
```

Node.js 22 or later, with no dependencies.
