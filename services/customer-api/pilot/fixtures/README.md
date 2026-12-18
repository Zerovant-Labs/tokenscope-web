# Pilot fixtures (synthetic)

Inputs and outputs of Scan's `tokenscope-scan-pilot` (Scan PR #32, merge `a2e23c0`), used by the pilot review tests and `pilot/walkthrough.mjs`.
Nothing here is a real program, partner or customer.

| File | What it is |
| --- | --- |
| `scan-1.json`, `scope-1.json` | Scan's own synthetic fixture (`fixtures/pilot` in Scan), unchanged except that the scope has no `prior_program_sha256`. A synthetic protocol with one fee-accounting finding. |
| `pilot-report-1.json` | The command's output for those two files: retest `no_prior_assessment`, one finding, four items not assessed. |
| `scan-2.json`, `scope-2.json` | **Derived here, not scanned**: the same scan with a different `program.elf_sha256` (SHA-256 of the text "synthetic fixed program, version 2"), every fee check `ok` and no finding, standing in for a program after a simulated fix. The scope pins that digest and names report 1's digest as the prior one. |
| `pilot-report-2.json` | The command's output for those: retest `digest_changed`, no findings, the same four items still not assessed. |
| `scope-unchanged.json`, `pilot-report-unchanged.json` | Scope with report 1's digest as both observed and prior, with `scan-1.json`: retest `digest_unchanged`. |

Regenerate with `tokenscope-scan-pilot --scope scope-N.json --scan scan-N.json --out DIR` (it writes `pilot-report.json`); the output has no clock and is the same for the same inputs.
