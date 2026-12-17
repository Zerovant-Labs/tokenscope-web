# RG-1 one-step evidence

Synthetic records from the product's M04-9 adoption
([cases](https://github.com/Zerovant-Labs/tokenscope/blob/576a358cc311c3018243ad4991f6d10f922331fb/docs/security/rg1-regression-cases.md)),
Apache-2.0. Campaigns are gzip-compressed. `SHA256SUMS` lists the digests of
the uncompressed bytes, which the browser tests verify.

| Files | Source |
| --- | --- |
| `historical-*` | `campaign-3-1step.json` and `declaration-3-1step.json` of the superseded candidate `b3df807`. Inapplicable positions carry no reason. |
| `vulnerable-*` | `vulnerable-campaign-1step.json` and `vulnerable-declaration-1step.json`, recorded by the same build. The violated control. |
| `corrected-declaration-1step.json` | The product's re-issued `docs/security/rg1/declaration-1step.json`. |
| `corrected-campaign-1step.json` | **Recorded for this repository, not a product-frozen file.** Product `5a3b421` with Framework `c263de2`, running the declaration above: `tokenscope run --target demo-escrow-corrected --suite core --count 0`. |

The first two rows are in
`crates/tokenscope-cli/tests/fixtures/rg1-b3df807/` of the product, byte for
byte. These files cover the one-step scope only.
