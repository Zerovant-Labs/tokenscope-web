# Viewing saved evidence in TokenScope Web

The **Saved evidence** section of the page reads files you already have. It
renders them in the browser tab. Opening a file sends no request, starts no
scan, batch or replay, and changes nothing on the machine that serves the page.

Open only evidence you are authorized to view.

## Opening files

1. Choose the reader under **Read as**. Many saved formats look alike, so the
   page does not guess.
2. Optionally enter the **Expected SHA-256** from a receipt you trust. A file
   with a different digest is rejected.
3. Choose one or more files. Each accepted file joins the list, identified by
   the SHA-256 of its bytes. A rejected file is named with the reason.

## Supported imports

| Read as | File | What the page checks |
| --- | --- | --- |
| Campaign | Saved campaign JSON | `schema_version` 1, run, scenario, trace and finding fields |
| Campaign report | Report JSON | `schema_version` 1, totals, run summaries and findings |
| Redacted report | Q22 redacted report | Declared kind, `schema_version` 1 and availability fields |
| Batch result | Batch output | `schema_version` 1, or an unversioned legacy result |
| PROFILE-1 declaration | Compatibility profile | Identity, digests, scope, validity and required properties |
| Issuer policy profile | Policy profile | Declaration, stances, checks and supported versions |
| Property catalog | Campaign property catalog | Per-property counts that add up to the required total |
| Compatibility report | Scoped report | A disposition that follows from its declaration and evidence |
| Framework assessment | Campaign compatibility assessment | Recorded assessment and property catalog; the declaration is not included |
| Corpus case | Regression case | Case and scenario fields; compared only with campaigns already open |
| Execution trace | Saved trace | `schema_version` 1, steps, accounts and coverage |
| VIEW-1 property projection | Saved projection | Recorded summary and positions; contradictions are flagged |
| Text report, Markdown report | Report export | Text content only |
| JUnit XML | Report export | Well-formed XML without a document type declaration |
| SARIF 2.1.0 | Report export | Version, runs and results |
| Job snapshot (OPS-1) | Snapshot saved under Local operations | Exact fields and the rules between them. Static: no updates and no controls |
| Portable evidence package | PROVENANCE-1 archive | Trusted digest, audience, member names, sizes and digests |

A file is limited to 32 MiB. The checks cover the fields the page reads. They
are not the full Framework validation, and they do not show who produced a file
or whether its contents are true.

No PDF summary is offered. None has been approved.

## Reading what you see

- **Unknown, unavailable, missing, absent and redacted** are different states.
  None of them means zero, none, or passed.
- Quantities are shown as exact integers in the units the file records.
- A finding records a property violation on observed state. It is not proof of
  exploitability.
- A compatibility disposition applies only to its declared target, runtime,
  issuer policy, properties and scope, and only while the declaration is valid.
- A batch result does not carry its check list. An empty finding list does not
  show that any check applied.

## Required properties

For a campaign or trace that declares required properties, the page recomputes
the producer's observation digest from the saved trace.

- If the digest matches, **Completeness** and **Satisfaction** are shown
  separately. A permitted exclusion, an inapplicable position that is not
  permitted, a missing position, an unknown verdict and a violation are listed
  apart.
- If it does not match, or the declaration is invalid, the recorded verdicts
  are withheld and the run is not shown as held.
- The page cannot check the digest without a secure context (HTTPS or a
  loopback address), or when a state value is not an integer. It says so and
  withholds the verdicts.

An inapplicable position with no recorded reason is not a permitted exclusion.
Campaigns saved before Framework `c263de2` record no reason, so they stay
incomplete. Opening them does not upgrade them; record the campaign again. A
`satisfied` declared scope does not mean that the campaign was accepted: runs
can still have unexpected outcomes, and this page reports no disposition for a
campaign.

Redacted reports, campaign reports and catalog files do not carry the
observations, so their statuses cannot be checked this way.

## Declaration identity

A required-property ledger can record the SHA-256 of the declaration it was run
against and a binding state.

| Shown | Meaning |
| --- | --- |
| Bound | The producer recorded that program, binary and build lock match. It is a recorded claim, not an acceptance. |
| Mismatched | A recorded identity differs from the declaration. |
| Unestablished | The identity needed for a binding is absent, ambiguous, unsupported or not recognized. |
| Historical | The ledger records no declaration. It does not acquire one. |

Mismatched and unestablished evidence is never shown as complete or satisfied. A recorded violation stays visible. For a trace, opening the exact
PROFILE-1 file first lets the page report a known conflict with it. The page
cannot run Framework validation, so it cannot accept a campaign.

## Saved observations and coverage

A trace shows the recorded steps, accounts, observations and logs. Observed
instruction locations are the indices that executed, per program binary. The
record states no total, so no coverage percentage exists. A binary whose digest
differs from the recorded provenance is marked. A truncated record says so, and
an absent record does not mean that nothing executed.

## VIEW-1 projections

A VIEW-1 file is a projection of another source. The page shows its recorded
values and replaces a positive summary with Unavailable when the recorded
positions contradict it. A consistent projection is still not authoritative
campaign acceptance. Check the source artifact against its declaration with the
product.

## Comparing saved files

Only two campaigns can be established as comparable, and only when their
recorded identities show it. Otherwise the page lists the identity issues and
shows no differences. Campaign reports, redacted reports, batch results and
compatibility reports are never established as eligible.

## Acceptance and limits

The product accepted its V08 and V09 evidence checks across CLI, TUI and Web,
using Web revision `d406fa4`
([record](https://github.com/Zerovant-Labs/tokenscope/blob/d60152337fc9b123d66d13ff27ffb353e7671ae1/docs/development-status.md)). A later Web revision
is not covered until the product adopts it. The recorded limits include:

- Legacy JUnit and the text report are not property gates.
- The browser comparison covers Chromium only, had no manual screen-reader pass
  and does not run in the product's hosted CI.

Later Firefox and WebKit test runs in this repository do not change that
record. No manual screen-reader pass has been made.

Importing a large file parses and checks it on the page's main thread, so the
tab does not respond until it finishes.

The `v0.2.0` product prerelease embeds Web revision `bbd298a`
([release record](https://github.com/Zerovant-Labs/tokenscope/blob/0bbca47280398b5270f4e0f7cb967ae2d9543e8b/docs/release-candidate.md)). Behavior described here
that is newer than that revision is not part of the release.

## Public and private use

The page is static and can be read by anyone who is given it. The files you open
are not part of it: they stay in your browser tab and are not uploaded. This is
not an evidence workspace with accounts, access control or tenant separation.
The server that delivers the page is a local tool; see the
[deployment boundary](../http-contract-v1.md#deployment-boundary).

## Safe viewing

Every string from a file is shown as text. Markup, links in Markdown and script
content are not interpreted. XML with a document type declaration is rejected.
Package member names are identifiers and are never used as file paths.

## Downloading

**Download original** saves the bytes you opened, unchanged, so their SHA-256
matches the one on screen. The page does not convert one format into another.
To render a campaign in another format, use `tokenscope report` from the
product.

## Privacy

- Files stay in the memory of the current tab. Reloading or closing the tab
  clears the list. Nothing is written to browser storage.
- **Redaction** shows what the format records. Only redacted reports state that
  detail was withheld. Treat every other file as private, including report
  exports, which can contain addresses, quantities, logs and reproduction
  commands.
- A redacted report still carries identifiers, digests, counts and ordering
  that can link it to other exports.
- A private package opens only after you confirm that you are authorized. The
  page cannot verify that authorization.
- A downloaded file is a new copy. Store and share it under the same rules as
  the source.
- The page requests its optional font stylesheet from Google Fonts when the
  network allows. No file content is part of that request.
