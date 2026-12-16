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
| Execution trace | Saved trace | `schema_version` 1, steps and accounts |
| PROFILE-1 declaration | Compatibility profile | Identity, digests, scope, validity and required properties |
| Issuer policy profile | Policy profile | Declaration, stances, checks and supported versions |
| Property catalog | Campaign property catalog | Per-property counts that add up to the required total |
| Compatibility report | Scoped report | A disposition that follows from its declaration and evidence |
| Text report, Markdown report | Report export | Text content only |
| JUnit XML | Report export | Well-formed XML without a document type declaration |
| SARIF 2.1.0 | Report export | Version, runs and results |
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

Redacted reports, campaign reports and catalog files do not carry the
observations, so their statuses cannot be checked this way.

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
