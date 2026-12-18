# O09 verification package for a fresh reviewer

Contract first. Read [contract.md](../../contract.md) (routes, roles, identity policy) and the
[schema](../../schemas/customer-metadata-v1.json) before the code or the tests, and design
cases from them. Synthetic data only; nothing here contacts a service.

## Evidence so far

| Evidence | Revision | Kind | What it covered |
| --- | --- | --- | --- |
| o09-isolation tests, 9 HTTP scenarios (426 assertions, 220 requests) | `b5eeca5` | Independent, AI | Organization scope, membership, reviewers, grants, export, deletion; metadata-only service. Stored with the owner as `tokenscope-evidence/o09-b5eeca5-acf581e` |
| External sandbox verification (787 assertions, 431 requests) | `dc8e4a9` | Independent, as reported by the owner | Not available to Web; its scope is as the owner stated it |
| Service tests (`tests/*.test.mjs`) and browser spec | each revision | **Implementer-written**, not independent | Everything else below |

## Changed since `dc8e4a9`: the part with no independent evidence

Review these first. Each row is a behavior to try from the contract alone.

| Area | Behavior to attack |
| --- | --- |
| Audit | Rejected request bodies are recorded only past authorization; a head one event behind is repaired, two is not; keys rotate with sealed epochs and a missing key fails closed |
| Federated sign-in | Tokens from a configured issuer only; customers by default, staff only if listed; organization list; no org or role claim is read; an account must be linked and active; missing assurance is refused; single-factor sessions are refused for export, deletion, membership and reviewer changes, subscriptions and staff actions |
| Sessions | Unlinking or resetting ends federated sessions; revocation under simultaneous requests |
| Files | Per-file key rotation keeps bytes readable; a damaged file is reported, never replaced |
| Recovery | A restore that stops part way is refused until abandoned; restore never writes into a directory holding a trail; a restored service keeps tenants apart; backups through a sink are read back |
| Configuration | A production profile missing TLS, a key file, a sink or an anchor does not start |

## Fixtures

`node verification/o09/fixtures.mjs` starts a synthetic service on loopback with two
organizations of the same shape, each with an owner, a member, a viewer, an assigned and an
unassigned staff reviewer, a staff administrator, an engagement with evidence, a stored
file, a review, a remediation, a retest and monitoring records. It prints (after one line of test-runner noise) a JSON manifest of base
URLs, identifiers and session tokens and runs until interrupted. Tokens are synthetic and die
with the process. The fixtures are the implementer's: a reviewer may create their own through
the enrollment routes, which is the stronger check.

## Route and role reconciliation

[reconciliation.md](../reconciliation.md) lists every route and the tests that touch it.
`tests/route-matrix.test.mjs` runs every non-collection route against eight kinds of caller
(anonymous, owner, member, viewer, assigned reviewer, unassigned reviewer, administrator,
another organization's owner) with expectations written from the contract. It found no
mismatch. A route added to the contract's table without a matching entry there fails.
