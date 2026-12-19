# Customer workspace: accessibility, reliability and evidence lifecycle

Scope: `apps/customer` (WEB16 to WEB20). The public page `web.html` is not part of this. Synthetic data only; no production integration is enabled, nothing the customer does starts an execution, and the page loads nothing from another origin and sends no analytics.

## Target

WCAG 2.2 level AA. Status of that claim: **automated and keyboard checks only.** No manual screen-reader pass has been done with NVDA, JAWS, VoiceOver or TalkBack, and none is claimed. Do not describe the workspace as conformant or screen-reader tested until one is recorded.

## What is checked by script (`tests/customer-workspace.spec.mjs`)

- Every visible control has an accessible name; no duplicate ids; no positive `tabindex`.
- Targets are at least 24 by 24 CSS pixels (2.5.8), including checkboxes.
- One `main`, one `h1`, no heading level skipped downwards.
- Every table is named, has column headers with `scope`, and fact lists use row headers.
- Scrolling regions are named and focusable.
- Text contrast of at least 4.5:1 and field and button borders of at least 3:1 (computed in the page).
- Keyboard: skip link, sign-in by Enter, focus moves to the organization heading after sign-in, to a panel heading after navigation, and to the engagement heading after selection; the current panel is `aria-current`.
- Dialogs: named, focus starts on Cancel, the page behind is inert, Escape closes, and focus returns to the opener.
- Results go to a polite status region and failures to an assertive alert region.

## Report preview and printing

The engagement report can be previewed in pages (200 lines, then "Show the remaining N lines") and printed; printing always takes the whole report and hides everything else (`@media print`). Checked on Chromium and WebKit by `tests/customer-workspace.spec.mjs` with `window.print` stubbed. Firefox could not be launched on the development machine (profile error at start), so it was not checked locally. Firefox is covered by the CI `firefox` job, which passed on the merged head of PR 55 (run 50463628205, merge commit ab14392). Chromium and WebKit were run locally.

## Large records

A table of more than 100 rows shows the first 100, says "Showing 100 of N rows." and offers "Show the remaining M rows" (a named button; Enter or Space works). After it, focus moves to the table's own scrolling region and the text says "Showing all N rows." The same cap applies to every table in the workspace. Checked with 200 imported monitoring events at 320 px in `tests/customer-large.spec.mjs` (no horizontal page scroll before or after).

## Scan delivery in the workspace

Each event in Change history has a Source column: delivered by Scan for a named subscription with its signature checked (and the delivery id), or imported by a named person. In both cases the chain observation inside is stated as not authenticated. `tests/customer-scan-delivery.spec.mjs` runs Scan's real sender (`SCAN_MONITOR_BIN`, `SCAN_FIXTURES`; skipped when unset, and not part of CI because CI does not build Scan) against the receiver and checks the subscription's highest sequence, "no gaps", five rows each from Scan, freshness stated as Scan states it, and that a second delivery under another consumer name adds nothing.

## Notifications

The Notifications panel lists, across every engagement the person can see, the monitoring events that match their own notice settings and are not acknowledged, and the retest requests waiting for a person. The navigation button carries the count. It is a list inside the workspace: no email or other delivery exists, and nothing runs a retest. An engagement with no settings from the person lists nothing and says so. Checked in `tests/customer-workspace.spec.mjs` (member with settings, viewer without).

## Not checked

Screen-reader output and reading order as heard, zoom beyond the 320 px reflow already tested, forced-colors mode, voice control, and browsers other than Chromium.

## Reliability rules

- One change is in flight at a time; a repeated press is ignored while it runs (`aria-disabled`, focus kept).
- A request that gets no answer is reported as unknown ("may or may not have been saved"), never as done or as not done. Reads time out after 20 s and uploads after 60 s.
- A change that saved but whose re-read failed says so, and keeps the old view marked out of date with Retry.
- An evidence record whose file did not upload is completed by submitting the same file again, not by a second record.
- A session that ends says so once, assertively, and returns focus to sign-in; late answers from a finished session are discarded.
- Loading, empty, refused (no Retry offered), unreachable and stale states each have their own text.

## Customer-facing lifecycle

- `GET /v1/organizations/{org}` returns `retention` (closed-engagement and stored-file periods only). Customers see when a closed engagement is scheduled for deletion, that the period is the internal synthetic-data one, and that no period for real data is decided.
- Deletion and closing are confirmed in a dialog that says what goes, what stays (backups, the activity log) and that deletion cannot be undone.
- Export shows preparing, saved, or failed, with counts, and does not call an export complete if a stored file failed its integrity check.
- Remediation shows time from review to fix, time since the last change, and the gap between history entries.
- Activity is phrased in words, can be filtered to changes or refused events, and shows identifiers only. Operations data, audit keys and chain heads, deletion tombstones and staff accounts are not shown to customers; a test asserts it.
