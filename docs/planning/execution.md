# tokenscope-web execution plan

Planning revision `TS-R2-7CB93BB6-P01` · 34 owned IDs · 15 proposed batches. [Verified source tree](https://github.com/Zerovant-Labs/tokenscope-web/tree/30b4ca1334ba659ae47a0c058b00219bfd1c160a).

Own canonical `web.html`, deterministic Web build, consumer documentation and browser fixtures. Master serves the compiled-in Web bundle. The current providers are HTTP v1 and the documented saved formats. New customer-service paths in this plan are proposed. Use synthetic records, wait for A06 and policy handoffs, and keep public assets separate from customer storage. Submit browser evidence and the generated bundle checksum to M04.

Use the repository planning index for the authoritative master register and operator runbook. Each card has one writer. The lead dispatches at most two first-level component workers across the entire project. Within a repository serialize active write claims. Batch numbers identify packets; prerequisites and owner decisions control release of each card.

## Interfaces and acceptance

**HTTP-1 · Existing product HTTP provider and Web consumer** (Existing contract v1, unversioned routes). GET / and /index.html return identical HTML. GET /health supplies liveness. GET /api/scan and /api/scan.txt, POST /api/scan and POST /api/sbf-run retain existing shapes. The batch success envelope carries ok, cluster, program_id, output and sarif. OPTIONS returns 204. Keep documented 400/404/405, size limits and local-path restrictions. A future read-only provider change requires master acceptance and a versioned fixture before Web adoption.

**ARTIFACT-1 · Persisted campaigns, traces, findings, reports and corpus cases** (Existing schema_version 1). Readers check the artifact kind and its schema_version before interpreting the payload. A campaign contains target, seed and ordered RunRecord entries. A run may lack its trace on setup error. Report.runs contains summaries. Absent optional provenance or applicability remains unknown. Campaign and report IDs retain their existing meaning.

**VIEW-1 · Saved evidence projection and sample pack** (Proposed v1 under Q22/A04/Q21/F01). Use distinct campaign, report and batch input kinds and reference original IDs. Encode exact integer quantities as base-10 strings in the display projection, including values above 2^53−1, with sign, units and scale where applicable. Preserve legacy raw input. Distinguish observed, absent, redacted and unavailable. Generic screens read StepObservation/raw fields. Import performs validation and rendering only. F01 supplies checksummed legacy, missing, exact-amount, campaign, report and batch examples.

**SCAN-V1 · Scanner report carried by HTTP v1** (Existing ScanReport shape. SC01/SC02 document semantics and SC03/SC04 propose fixture set v1.). Preserve ScanStatus wire strings and null/absent distinctions. ProgramProfile carries loader, optional deployment slot and authority, SHA-256 and observed flags. Account presence and embedded bytecode references are observations. A missing autoscan or score yields unavailable evidence. Preserve returned statuses, limitations and eligible comparison scope. SC03 supplies mock success, unknown and unscored payloads plus a digest manifest. SC04 verifies them.

**PROFILE-1 · Scoped compatibility profile** (Proposed v1 under A03/Q23/X25/X26/X27). Key by profile ID/version, target/binary identity, runtime, declared issuer policy, required properties, scope, exclusions and validity. Dispositions are verified, restricted, unsupported, untested, inconclusive or failed. SC01 observations do not certify behavior. Accept X28 only against the accepted profile and property catalog.

**PROVENANCE-1 · Evidence identity and comparison** (Proposed v1 under E14/E15/F02). Tie saved observations to target/config/ELF/lock, producer revision, runtime identity, profile <ID,version> and limits. Compare only compatible saved inputs. Report mismatches and unknown identity before interpreting differences. E15 carries checksums and redaction state. F02 comparison cannot trigger replay.

**OBSERVATION-1 · Observed coverage and resource measurements** (Proposed v1 under Q14/E17). Bind observed locations to binary/runtime and include truncation and unavailable flags. No denominator is established. Resource fields include units and collection scope. Master determines external limits and enforcement.

**WEB-BUNDLE-1 · Embedded Web bundle** (Existing components.toml manifest_version 1). Web supplies accepted full revision, dist/web.html, its SHA256SUMS and browser receipt. Master verifies the digest before replacing integration/web/web.html and its sidecar. Consume canonical Web source only in Web.

**CUSTOMER-1 · Customer evidence and metadata boundary** (Proposed v1 at A06, contingent on O01/O23/A05). Define organization, membership, engagement, consent, revision, evidence, review, remediation, subscription and audit references. Scope access, retention, revocation and recovery to the accepted tenant policy. Use synthetic records for shared examples. W02 requires accepted access and lifecycle evidence. Real infrastructure, authorization and customer evidence stay in the approved private system.

**POLICY-1 · Owner policy and operational receipts** (Planning handoff format 1). Identify decision owner, scope, approval date, affected version and cleared evidence reference. Product liveness and the Docker smoke cannot satisfy service readiness or tenant-isolation acceptance. Actual disclosure, publication, private access and third-party engagement require the designated owner.

Use HANDOFF-1 for each producer receipt: qualified producer and consumer IDs, old and accepted revision, interface version, changed semantics, approved sample digest, verification URL, limits, compatibility/rollback, and reviewer. Each downstream card below lists its exact prerequisites. Review-only items receive no implementation assignment.

## Execution packets

### web-01 · v1 consumer fixtures

Assigned writer: **web-contract**. Queue: W01. Accept and release each deliverable independently.

#### W01 · Web consumer contract fixture adapter

P0 · delivery · web-contract. Original checklist assessment: PENDING / READY FOR ASSIGNMENT.

**Prerequisites** None in the approved index.

**Write claim** `tests/http-v1.json`, `tests/browser.spec.mjs`, `docs/http-contract-v1.md`

**Read interfaces** `web.html`, `scripts/build.mjs`

**Accept when** Specify fixture adapters for HTTP v1 scan and batch envelopes and the planned saved-campaign boundary. Cover missing fields, safe text and exact integers using reviewed local samples. Record which states require F01 or SC03.

**Handoff** HTTP-1 → `tokenscope-web:WEB03`, `tokenscope-web:WEB04`, `tokenscope-web:WEB05`, `tokenscope-web:WEB06`, `tokenscope-web:WEB10`.

### web-02 · Public site and delivery performance

Assigned writer: **web-public-ui**. Queue: WEB01 → WEB22. Accept and release each deliverable independently.

#### WEB01 · Company landing and service catalog

P1 · delivery · web-public-ui. Original checklist assessment: PARTIAL / READY FOR ASSIGNMENT.

**Prerequisites** None in the approved index.

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Clear service descriptions, supported scope, differentiators, evidence-based metrics, contact/engagement entry; no unsupported audit or customer claims.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB22 · Performance and frontend maintainability

P1 · delivery · web-public-ui. Original checklist assessment: PARTIAL / READY FOR ASSIGNMENT.

**Prerequisites** None in the approved index.

**Write claim** `web.html`, `scripts/build.mjs`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Separate CSS, view models and components if justified; keep existing landing visual assets where useful; reduce avoidable animation work and large-result rendering cost.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-03 · Metadata and comparison views

Assigned writer: **web-public-ui**. Queue: WEB03 → WEB04. Accept and release each deliverable independently.

#### WEB03 · Program metadata viewer

P1 · delivery · web-public-ui. Original checklist assessment: PARTIAL / WAIT.

**Prerequisites** `tokenscope-web:W01`, `tokenscope-scan:SC01`, `tokenscope-scan:SC03`

**Write claim** `web.html`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`

**Accept when** Account type, cluster, program digest, upgrade authority, loader, IDL summary, RPC error/unknown states. Label bytecode references as observations, not proof of actual use.

**Handoff** HTTP-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB04 · Existing comparison result semantics

P0 · delivery · web-public-ui. Original checklist assessment: PARTIAL / WAIT.

**Prerequisites** `tokenscope-web:W01`, `tokenscope-scan:SC02`

**Write claim** `web.html`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`

**Accept when** Distinguish scored, unscored, unsupported, informational notes, failed or absent evidence; replace universal-safety framing with scoped comparison result.

**Handoff** HTTP-1 → `tokenscope-web:WEB21`.

### web-04 · Batch and campaign import

Assigned writer: **web-public-ui**. Queue: WEB05 → WEB06. Accept and release each deliverable independently.

#### WEB05 · Batch evidence viewer

P0 · delivery · web-public-ui. Original checklist assessment: PARTIAL / WAIT.

**Prerequisites** `tokenscope-web:W01`, `tokenscope-framework:F01`

**Write claim** `web.html`, `tests/browser.spec.mjs`, `tests/evidence-v1.json` (proposed)

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Step outcomes, value flows, state/privilege observations, findings, raw JSON/SARIF; no false claim that configured checks all applied.

**Handoff** HANDOFF-1 → `tokenscope-web:WEB21`.

#### WEB06 · Campaign evidence library

P0 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:W01`, `tokenscope-framework:F01`

**Write claim** `web.html`, `tests/browser.spec.mjs`, `tests/evidence-v1.json` (proposed)

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Read-only import and list of saved authorized campaign artifacts, schema validation, target/seed/identity/status; no execution on import.

**Handoff** VIEW-1 → `tokenscope-web:WEB07`, `tokenscope-web:WEB08`, `tokenscope-web:WEB09`, `tokenscope-web:WEB12`, `tokenscope-web:WEB13`, `tokenscope-web:WEB14`, `tokenscope-web:WEB21`, `tokenscope-web:D07`.

### web-05 · Scenario, trace and finding views

Assigned writer: **web-public-ui**. Queue: WEB07 → WEB08 → WEB09. Accept and release each deliverable independently.

#### WEB07 · Campaign detail and scenarios

P0 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:Q21`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Filters, evidence completeness, ordered runs, scenario detail, status counts with unknowns visible.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB08 · Execution trace inspector

P0 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:Q21`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Generic and escrow observations, before/after data, status, logs, compute, observed CPI tree; no fabricated escrow metrics.

**Handoff** HANDOFF-1 → `tokenscope-web:WEB15`.

#### WEB09 · Finding/evidence detail

P0 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:Q21`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Stable finding identity, property, expected/observed values, evidence, severity, limitations, review status; no exploitability claim from a finding alone.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-06 · Compatibility and profile views

Assigned writer: **web-public-ui**. Queue: WEB10 → WEB11. Accept and release each deliverable independently.

#### WEB10 · Property and compatibility catalog

P0 · delivery · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope-web:W01`, `tokenscope-framework:Q23`, `tokenscope-framework:X26`

**Write claim** `web.html`, `tests/browser.spec.mjs`, `tests/profile-v1.json` (proposed)

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Required property status, applicability reasons, missing evidence, extension matrix and versioned policy.

**Handoff** HANDOFF-1 → `tokenscope:V08`, `tokenscope-web:WEB11`.

#### WEB11 · Compatibility profile reports

P1 · delivery · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope-web:WEB10`, `tokenscope-scan:X28`

**Write claim** `web.html`, `tests/browser.spec.mjs`, `tests/profile-v1.json` (proposed)

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Verified/restricted/unsupported/untested/inconclusive/failed summary, scope, runtime/binary identity and validity.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-07 · Saved report export and guide

Assigned writer: **web-public-ui**. Queue: WEB12 → D07. Accept and release each deliverable independently.

#### WEB12 · Report export library

P1 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:E15`, `tokenscope-framework:Q22`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Read/download authorized saved reports, JSON/text/Markdown/JUnit/SARIF, optional approved PDF summary; show redaction and checksum.

**Handoff** HANDOFF-1 → `tokenscope-web:D07`.

#### D07 · Web evidence viewer guide

P1 · documentation · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-web:WEB12`

**Write claim** `docs/guides/web-evidence.md` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Proposed `docs/guides/web-evidence.md`; supported imports, safe viewing, export and privacy.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-08 · Corpus, comparison and coverage views

Assigned writer: **web-public-ui**. Queue: WEB13 → WEB14 → WEB15. Accept and release each deliverable independently.

#### WEB13 · Regression corpus evidence

P1 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:F01`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Browse authorized stored cases, expected vs recorded results, provenance and case identity; no browser-triggered replay in initial scope.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB14 · Historical assessment comparison

P1 · delivery · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope-web:WEB06`, `tokenscope-framework:F02`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Compare saved reports only after checking target/profile/runtime compatibility; show changed, unknown or stale evidence.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB15 · Coverage evidence

P2 · delivery · web-public-ui. Original checklist assessment: NOT INTEGRATED / WAIT.

**Prerequisites** `tokenscope-web:WEB08`, `tokenscope-framework:Q14`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Display observed-location summaries, truncation and source identity; no coverage percentage without denominator.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-09 · Browser state and accessibility verification

Assigned writer: **web-verification**. Queue: WEB21 → V16. Accept and release each deliverable independently.

#### WEB21 · UI state and accessibility coverage

P0 · delivery · web-verification. Original checklist assessment: VERIFY / WAIT.

**Prerequisites** `tokenscope-web:WEB04`, `tokenscope-web:WEB05`, `tokenscope-web:WEB06`

**Write claim** `tests/browser.spec.mjs`, `tests/http-v1.json`, `tests/evidence-v1.json` (proposed), `playwright.config.mjs`

**Read interfaces** `web.html`, `docs/http-contract-v1.md`

**Accept when** Loading, empty, unavailable, denied, malformed, timeout, error, stale and success; keyboard support, contrast, mobile layouts, safe escaped logs and metadata.

**Handoff** HANDOFF-1 → `tokenscope:V09`, `tokenscope-web:V16`.

#### V16 · Browser regression suite

P0 · verification · web-verification. Original checklist assessment: PARTIAL / WAIT.

**Prerequisites** `tokenscope-web:WEB21`

**Write claim** `tests/browser.spec.mjs`

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Accept browser evidence from WEB21, including keyboard, viewport, malformed input and error-state coverage. The existing five Chromium cases are baseline. Share the suite and PR with WEB21.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-10 · Trust pages and deployment boundary

Assigned writer: **web-public-ui**. Queue: WEB02 → WEB23. Accept and release each deliverable independently.

#### WEB02 · Security and trust center

P0 · delivery · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope:O03`, `tokenscope:O07`, `tokenscope:R07`

**Write claim** `web.html`, `tests/browser.spec.mjs`

**Read interfaces** `docs/http-contract-v1.md`, `tests/http-v1.json`

**Accept when** Disclosure policy, methodology, limits, dependency exceptions, supported platforms, release/version evidence, data retention.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB23 · Site deployment policy

P0 · delivery · web-public-ui. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope:A05`, `tokenscope:O13`

**Write claim** `docs/deployment.md` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Static public company pages separate from private evidence workspace and local tool; no credentials or private data in public bundles.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-11 · Customer metadata contract

Assigned writer: **web-metadata-service**. Queue: A06. Accept and release each deliverable independently.

#### A06 · Customer control-plane schema and service boundary

P1 · architecture · web-metadata-service. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope:O01`, `tokenscope:O23`, `tokenscope:A05`

**Write claim** `services/customer-api/contract.md` (proposed), `services/customer-api/schemas/customer-metadata-v1.json` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Web owns proposed customer-only metadata service (services/customer-api/ is not yet implemented): organizations, membership, engagements, consent, revision/profile/evidence/review/remediation/subscription/audit records. Start with authorized imported evidence, no job-triggering APIs. Master owns operational policies, review and deployment acceptance. No existing local HTTP service transfer.

**Handoff** CUSTOMER-1 → `tokenscope-web:WEB16`, `tokenscope-web:WEB19`, `tokenscope-web:O08`, `tokenscope-web:O09`.

### web-12 · Identity and tenant authorization

Assigned writer: **web-metadata-service**. Queue: O08 → O09. Accept and release each deliverable independently.

#### O08 · Authentication and identity lifecycle

P0 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:A06`

**Write claim** `services/customer-api/src/identity.mjs` (proposed), `services/customer-api/tests/identity.test.mjs` (proposed), `services/customer-api/contract.md` (proposed), `services/customer-api/package.json` (proposed), `services/customer-api/src/server.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Reviewed identity provider, least privilege, account recovery, MFA policy and revocation; verify staff/customer separation.

**Handoff** CUSTOMER-1 → `tokenscope-web:WEB16`, `tokenscope-web:WEB19`, `tokenscope-web:W02`, `tokenscope-web:O09`.

#### O09 · Tenant isolation

P0 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O08`, `tokenscope-web:A06`

**Write claim** `services/customer-api/src/authorization.mjs` (proposed), `services/customer-api/tests/authorization.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Per-organization authorization on every resource and artifact; independent negative tests proving cross-tenant access is denied.

**Handoff** CUSTOMER-1 → `tokenscope:O22`, `tokenscope-web:WEB16`, `tokenscope-web:WEB19`, `tokenscope-web:W02`, `tokenscope-web:O15`, `tokenscope-web:O17`.

### web-13 · Artifact lifecycle and service readiness

Assigned writer: **web-metadata-service**. Queue: O15 → O16 → O17 → O19 → W02. Accept and release each deliverable independently.

#### O15 · Encryption and artifact access

P0 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O09`, `tokenscope-framework:Q22`

**Write claim** `services/customer-api/src/artifact-access.mjs` (proposed), `services/customer-api/tests/artifact-access.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Protect in transit and at rest, scoped downloads and expiry, revocation and integrity checks; test access denial.

**Handoff** CUSTOMER-1 → `tokenscope:O22`, `tokenscope:V19`, `tokenscope-web:W02`, `tokenscope-web:O16`.

#### O16 · Retention/deletion

P0 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O15`, `tokenscope:O23`

**Write claim** `services/customer-api/src/retention.mjs` (proposed), `services/customer-api/tests/retention.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Contractual retention and deletion policy, backup handling, audit trail, customer export/delete process.

**Handoff** CUSTOMER-1 → `tokenscope:O22`, `tokenscope:V19`, `tokenscope-web:W02`, `tokenscope-web:O17`, `tokenscope-web:O19`.

#### O17 · Audit logging

P0 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O09`, `tokenscope-web:O16`

**Write claim** `services/customer-api/src/audit-events.mjs` (proposed), `services/customer-api/tests/audit-events.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Record actor, action, engagement, timestamp and disposition for authorized business operations; redact sensitive details.

**Handoff** CUSTOMER-1 → `tokenscope:O22`, `tokenscope-web:WEB20`, `tokenscope-web:W02`.

#### O19 · Backup and recovery

P1 · delivery · web-metadata-service. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O16`

**Write claim** `services/customer-api/recovery.md` (proposed), `services/customer-api/tests/restore.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Tested restoration and defined recovery objectives for customer metadata and approved artifacts.

**Handoff** CUSTOMER-1 → `tokenscope:V23`.

#### W02 · Customer control-plane readiness gate

P0 · delivery · web-metadata-service. Original checklist assessment: PENDING / WAIT.

**Prerequisites** `tokenscope-web:O08`, `tokenscope-web:O09`, `tokenscope-web:O15`, `tokenscope-web:O16`, `tokenscope-web:O17`

**Write claim** `services/customer-api/contract.md` (proposed), `services/customer-api/tests/lifecycle.test.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Web owns customer metadata provider tests and authorized evidence-only lifecycle, access denial and mock UI readiness. Master accepts operational evidence before external activation. No hosted assessment execution.

**Handoff** CUSTOMER-1 → `tokenscope-web:WEB16`, `tokenscope-web:WEB19`, `tokenscope-web:WEB20`.

### web-14 · Engagement and settings views

Assigned writer: **web-customer-ui**. Queue: WEB16 → WEB19. Accept and release each deliverable independently.

#### WEB16 · Customer engagement workspace

P0 · delivery · web-customer-ui. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:A06`, `tokenscope-web:O08`, `tokenscope-web:O09`, `tokenscope-web:W02`

**Write claim** `apps/customer/engagements.mjs` (proposed), `tests/customer-workspace.spec.mjs` (proposed), `apps/customer/index.html` (proposed), `apps/customer/main.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Organization and authorized engagement scope, consent status, asset/revision inventory, evidence submissions, report review and retest status.

**Handoff** CUSTOMER-1 → `tokenscope-web:WEB17`, `tokenscope-web:WEB18`.

#### WEB19 · Account and organization settings

P0 · delivery · web-customer-ui. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:A06`, `tokenscope-web:O08`, `tokenscope-web:O09`, `tokenscope-web:W02`

**Write claim** `apps/customer/settings.mjs` (proposed), `tests/customer-workspace.spec.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Authenticated roles, session management, tenant ownership, data access/export/deletion controls.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

### web-15 · Monitoring, remediation and staff views

Assigned writer: **web-customer-ui**. Queue: WEB17 → WEB18 → WEB20. Accept and release each deliverable independently.

#### WEB17 · Read-only monitoring workspace

P1 · delivery · web-customer-ui. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:WEB16`, `tokenscope-scan:S11`, `tokenscope:O18`

**Write claim** `apps/customer/monitoring.mjs` (proposed), `tests/customer-workspace.spec.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Subscribed metadata history, changes, notification preferences, stale report indicator, acknowledgment; no automatic retest.

**Handoff** CUSTOMER-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB18 · Remediation/retest management

P1 · delivery · web-customer-ui. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:WEB16`, `tokenscope:O04`, `tokenscope:O06`

**Write claim** `apps/customer/remediation.mjs` (proposed), `tests/customer-workspace.spec.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Reviewed finding disposition, assignee, severity rationale, remediation evidence, retest decision and history.

**Handoff** HANDOFF-1 → repository lead for acceptance and M04 when a composed input changes.

#### WEB20 · Operational/admin console

P1 · delivery · web-customer-ui. Original checklist assessment: UNTOUCHED / WAIT.

**Prerequisites** `tokenscope-web:O17`, `tokenscope-web:W02`, `tokenscope:O18`

**Write claim** `apps/customer/readiness.mjs` (proposed), `tests/customer-workspace.spec.mjs` (proposed)

**Read interfaces** `web.html`, `docs/http-contract-v1.md`, `tests/http-v1.json`, `tests/browser.spec.mjs`

**Accept when** Service readiness, quota status, audit policy, capacity and incident indicators; restricted staff access, no private cross-tenant data leakage.

**Handoff** CUSTOMER-1 → repository lead for acceptance and M04 when a composed input changes.
