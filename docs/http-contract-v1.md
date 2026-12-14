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
[provider implementation at extraction](https://github.com/Zerovant-Labs/tokenscope/blob/fa7ab7eaa9c4ec49e2824dbb6528609cb955a835/crates/tokenscope-cli/src/serve.rs).
