# O09 synthetic tenant isolation verification

## Pre-run design

Derived from [the contract](contract.md) and its linked v1 schema before
inspecting service code or existing tests. Exercise HTTP with real sessions.
Use separate synthetic organizations A and B with distinct marker data, the
same owner email and different accounts. Use an additional engagement in A
to separate organization access from engagement access. Pair refusals with
successful controls using valid identifiers, bodies and live sessions.

Expect 404 and matching error bodies for a foreign and an absent organization,
403 for forbidden actions by a local role and 401 for terminated sessions.
For record lookups and business rules without a specified status, require a
documented refusal with only an error string. Check response data and effects
via subsequent API calls. A failed prerequisite or a server error cannot count
as an authorization refusal.

| Case | Actions and expected outcomes |
| --- | --- |
| Scope | Compare owner reads, lists, writes, export and deletion for B and a missing organization. Try B record IDs in A paths and foreign references in local creates, including revision, profile, evidence and review links. Expect no returned foreign record or change in either tenant. Check refused cross-organization activity in the caller's audit only. |
| Membership | Exercise a permitted member write, demote to viewer and repeat on the same session. Revoke with two sessions and an outstanding grant. Both sessions and new sign-in must fail. Protect the last usable owner from demotion and revocation. Keep B accessible. |
| Review | Require assignment, active engagement and staff consent together. Test before assignment, without consent, while allowed, after unassignment, after consent withdrawal and after closure. Check filtered lists, direct reads, review creation and pending grants. Keep a sibling out of scope. Deny customer assignment and administrator access to protected records. |
| Artifacts | Deny a token to another account and tenant, then redeem once as the requester. Match metadata, allow no bytes, reject reuse, revocation and expiry. Withdraw import consent and retry import and outstanding redemption. |
| Export | Compare owner exports with seeded records. Exclude foreign data and grant secrets. Deny members, viewers, reviewers and administrators. |
| Deletion | Deny nonowners even when otherwise eligible, active engagement and organization deletion, and wrong confirmation. Delete a closed engagement and verify child removal and sibling survival. Delete A and check lost sessions, sign-in, organization visibility, B survival and administrator-only minimal deletion records. |

## Results on 2026-12-17

**9 of 9 new HTTP tests passed.** No unauthorized read, write, grant
redemption, export or deletion succeeded in these scenarios. The focused
suite also passed against a clean archive of the service at
`b5eeca516f59652fbc374a5f8522030afaf7bce9` with only the new test added.
The full customer API run passed 53 of 53 tests, including these nine, with
zero failures, cancellations or skips.

| Area | Observed behavior |
| --- | --- |
| Organization boundaries | Ten paired operations against B and a missing ID returned identical 404 errors. All 20 denials appeared in A's audit and none in B's. Ten collections rejected foreign record IDs under A. Mixed references and attempted updates returned 404. Exported records were unchanged. |
| Membership | Demotion turned a successful write into 403 on the same session. Revocation gave 401 on both sessions, pending redemption and fresh sign-in. The same address in B still worked. An invited owner who had yet to enroll could not replace the last usable owner. |
| Reviewers | Assignment without consent returned 409. Consent alone left records inaccessible. With assignment, only eligible records appeared. Unassignment, withdrawal and closure each blocked reads, review creation, grant issuance and pending redemption. With two other assignments still live, only the withdrawn engagement disappeared and both other grants worked. |
| Artifact grants | Another account or tenant received 404 without consuming the token. The requester received the expected metadata once. Replay, revocation and expiry returned 404. Withdrawing import consent blocked import and grant creation with 409 and redemption with 404. B's redemption still worked. |
| Export | Both owner exports contained the expected evidence and grants. The checks found no foreign markers, foreign record ownership or tested token values. Members, viewers, assigned reviewers and staff administrators received 403. |
| Deletion | Active resources returned 409 and wrong confirmation returned 400. Nonowners could not delete. Owner deletion of a closed engagement removed its dependent records and preserved the sibling. Deleting A invalidated all three tested sessions and blocked owner sign-in. B remained usable. Only the administrator among the tested callers could list the two deletion receipts. |

### Method and limits

The [test file](tests/o09-isolation.test.mjs) starts a fresh loopback server
per scenario. Setup uses the service factories, staff invitation hook, a
synthetic mailbox, an injected clock and the service's TOTP calculator.
Enrollment, sign-in, all authorization decisions and checks of resulting
state go through HTTP. No existing test helpers or browser tests are used.

The initial expectation for reviewers with no eligible engagement was 403 on
individual reads and an empty list. The service returned 404 for both. The
tests now check that exact response and separately verify filtered lists when
another assignment remains. The service also refused to assign a reviewer
before consent, so the withdrawal scenario starts with a valid assignment.

A preliminary run encountered concurrent storage changes in the working tree
and stopped at grant creation with 409 `no content stored`. Those changes were
absent from the final checkout and the archived revision. These results apply
only to the metadata-only service at the revision above.

This is automated, contract-first verification by an AI agent. Independent
human review and O09 acceptance remain open. The checks cover selected
sequential requests with synthetic data and local identity. They do not
establish isolation under concurrent requests, timing equivalence, physical
erasure, artifact byte handling, durable storage or deployment security.

Run from `services/customer-api` with Node.js 22 or later and permission to
listen on loopback.

```sh
node --test tests/o09-isolation.test.mjs
npm test
```
