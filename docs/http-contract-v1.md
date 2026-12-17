# Browser HTTP contract v1

This reference records the existing browser dependencies. V1 identifies this
document and its [synthetic response fixtures](../tests/http-v1.json). Requests
use the same origin and unversioned paths. The page has no embedded API credentials. The
[TokenScope product](https://github.com/Zerovant-Labs/tokenscope) owns the
provider and the service's deployment and safety controls.

| Request | Browser behavior |
| --- | --- |
| `GET /` and `GET /index.html` | Serve the embedded HTML as `text/html; charset=utf-8`. |
| `GET /api/scan` | Sends query parameter `input`, optional `cluster`, and `profile_only=true` if selected. |
| `POST /api/scan` | Sends `application/json` with `input`, `cluster` or `null`, `profile_only`, and the parsed JSON `idl` when a Custom IDL is attached. |
| `POST /api/sbf-run` | Sends a JSON `GenericBatchSpec` with `config.program_id` and an optional top-level `cluster` override. The browser displays the returned output and offers the SARIF document for download. |

The service accepts the cluster names `mainnet`, `devnet`, and `testnet`. An
empty cluster selection leaves resolution to the server. A share URL may
prepopulate `input`, `cluster`, and the `profile_only` flag. The UI renders
visual, JSON, and plain-text views from the JSON report and has no dependency
on `GET /api/scan.txt`. The server also provides `GET /health` and responds
to preflights with `204`.

Scan reports use `status` and `summary` to convey the outcome. A valid JSON
scan report may represent missing programs, invalid inputs, or RPC failure.
The visual result treats a missing score as unavailable evidence. The JSON
report can include `address`, `cluster`, `program`, `idl`, `autoscan`, and
diagnostic lists. See the `scan` fixture for the no-results case.

A successful batch returns `ok`, `cluster`, `program_id`, `output`, and
`sarif`. The report reads `output.target_id`, `output.steps`,
`output.findings`, and resolved `output.accounts`. The SARIF object uses
SARIF 2.1.0. See the `batch` fixture for a response with no checks or steps
and `batchError` for the `{"error": "..."}` body of a rejected request.

The provider limits requests to 1 MiB and batches to 32 calls, 16 setup
calls, and 64 checks. It resolves executable bytecode by program ID,
ignores client-supplied ELF paths, and rejects extra local programs.
Keep request bodies, response fields, and these limits aligned with the
[product HTTP contract at the accepted composition](https://github.com/Zerovant-Labs/tokenscope/blob/1663b75d56c9491c60a84a11f7824d14a4bba6f9/docs/http-contract.md).
For history, the page was extracted against the
[provider implementation at extraction](https://github.com/Zerovant-Labs/tokenscope/blob/fa7ab7eaa9c4ec49e2824dbb6528609cb955a835/crates/tokenscope-cli/src/serve.rs).

## Deployment boundary

The provider is a local tool. By default it has no authentication, allows any
origin and serves the execution route. The
[service boundary](https://github.com/Zerovant-Labs/tokenscope/blob/94804eef984f7baf368bd83e8c03bfdcd9d8d437/docs/decisions/service-boundary.md)
keeps `POST /api/sbf-run` off any listener an untrusted caller can reach. An
operator can set the optional
[access policy](https://github.com/Zerovant-Labs/tokenscope/blob/94804eef984f7baf368bd83e8c03bfdcd9d8d437/docs/operations/service-access.md),
which adds `401`, `403` and `429` denials without changing request or response
shapes. The embedded page holds no token, so with a token set its own API calls
receive `401`. The page shows the returned error. It does not authenticate
users or separate tenants. The [deployment policy](deployment.md) covers what
may be served and how to verify it.

## Consumer fixture adapters

The browser tests replace `/api/scan` and `/api/sbf-run` with saved
responses from [`http-v1.json`](../tests/http-v1.json). The adapters set the
status and JSON content type. A string fixture is served byte for byte; an
object fixture is serialized first. No test contacts a cluster or runs a
program.

| Fixture | Covers |
| --- | --- |
| `scan`, `batch`, `batchError`, `notFound` | The v1 envelopes used by the local preview |
| `scanV1.samples` | SCAN-V1 sample set 1: `profile`, `unknown`, `unscored` |
| `sparseScan`, `sparseBatch` | Optional fields omitted |
| `hostileScan` | Markup in provider-controlled strings |
| `exactBatchBody` | Raw response text with integers above 2^53−1 |

The SCAN-V1 samples are copied from
[tokenscope-scan `ca42955`](https://github.com/Zerovant-Labs/tokenscope-scan/tree/ca429554cfc4ffd270457cdb3877fe0850f3baea/fixtures/responses),
where they were adopted. They are byte-identical at
[`258fa46`](https://github.com/Zerovant-Labs/tokenscope-scan/tree/258fa46487c68e9142856b6c29874eddecff7f1a/fixtures/responses),
the Scan revision the product now pins. Each keeps the SHA-256 from the
manifest. They are mock or synthetic records and are evidence for
the wire shape only. The product's contract tests do not yet compare them with
the running provider.

## Consumer rules

- **Missing and null.** An omitted optional field is unknown. Interpret a
  present `null` using the status, loader and diagnostics, as described in the
  [SCAN-V1 metadata notes](https://github.com/Zerovant-Labs/tokenscope-scan/blob/258fa46487c68e9142856b6c29874eddecff7f1a/docs/scanner.md#scan-v1-metadata).
  Neither form supplies a zero, `false` or a passing result.
- **Safe text.** Every provider string is untrusted text. It is never
  interpreted as markup.
- **Exact integers.** Response integers can exceed 2^53−1. A consumer reads
  them from the response text without rounding, and writes them back as the
  same JSON numbers in exports.
- **Unrecognized values.** An unrecognized status or comparison outcome stays
  visible and supplies no passing evidence.
- **Not compared.** A `not-compared` check means the fee replay succeeded but no
  amount could be compared. It is shown as not eligible for a score, and a
  report with no eligible check has no score.
- **Historical `ok`.** Scan
  [`258fa46` and earlier](https://github.com/Zerovant-Labs/tokenscope-scan/blob/67fa1ef823a8632b72737a6acc486c8cb65b13ed/docs/scanner.md#sc02-comparison-eligibility-correction)
  could record `ok` without comparing an amount. The response does not name its
  scanner revision, so the page says this beside every `ok` result. It does not
  change the recorded outcome or score.

## States that depend on other producers

| State | Requires |
| --- | --- |
| Profiled, unreachable RPC and unscored scan reports | SC03 samples, adopted above |
| Scored comparisons, skipped checks, other statuses | No SC03 sample. Tests use synthetic records that follow the SC01 and SC02 field semantics. |
| Saved campaign, report and batch import; exact quantities | Read from local files, outside HTTP v1. See the [saved evidence guide](guides/web-evidence.md). |

## Saved-evidence boundary

HTTP v1 has no route that serves saved evidence. The page reads local files the
user selects, checks the declared kind and schema version, and renders them.
Importing never starts a scan, batch or replay and sends no request. The
accepted files and their limits are in the
[saved evidence guide](guides/web-evidence.md).
