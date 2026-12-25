# TokenScope Web

TokenScope Web is the browser interface for program scans and batch reports.
Its HTML, CSS, JavaScript, and data-URI favicon are maintained together in
[web.html](web.html). The [TokenScope product](https://github.com/Zerovant-Labs/tokenscope)
embeds a generated, checksum-verified copy in the CLI's HTTP server.

## Build

Use Node.js 22 or later and run:

```sh
node scripts/build.mjs
(cd dist && shasum -a 256 -c SHA256SUMS)
```

The build needs only Node.js and the checked-out files. It copies the source
bytes to `dist/web.html` and records its SHA-256 digest in `dist/SHA256SUMS`.
`npm run build` invokes the same script. The files in `dist/` are generated
and ignored by Git. For product integration, check out the pinned full Web
revision and verify the digest against the product's integration manifest
before vendoring the built page.

The page uses Google Fonts when reachable and CSS fallback fonts otherwise.
The HTML, CSS, JavaScript, and favicon are available from the embedded page
without a network asset download. The scanner and batch forms call the
same-origin [HTTP contract](docs/http-contract-v1.md).

## R3 / Local operations

The **Local operations** section follows and controls jobs on the local server that serves the page
([guide](docs/r3/w01.md), [HTTP contract v2](docs/http-contract-v2.md)). The user types an access token,
which stays in the tab's memory. No released server offers this API yet, so the section is verified against
a synthetic stand-in only.

## Releases and adoption

The product embeds one pinned revision of this page.
[TokenScope `v0.2.0`](https://github.com/Zerovant-Labs/tokenscope/releases/tag/v0.2.0), an early evaluation
prerelease, embeds `bbd298a`
([release record](https://github.com/Zerovant-Labs/tokenscope/blob/0bbca47280398b5270f4e0f7cb967ae2d9543e8b/docs/release-candidate.md)). Changes on `main` after
that revision are not in a release until the product adopts them.

The page's **Security and trust** section summarizes the disclosure policy,
release evidence, platforms, dependency exceptions, data handling and service
boundaries. Each summary links to the public record it rests on.

The summaries are static text. A change to the release, disclosure or
dependency policy, or to the records under it (a new release, the security
policy, the advisory register or its expiry dates), must update the section in
the same round of work, with its pinned links and its browser tests.

## Documentation

- [Viewing saved evidence](docs/guides/web-evidence.md): supported files, how
  to read the results, and limits.
- [Browser HTTP contract v1](docs/http-contract-v1.md): requests, response
  fields and comparison outcomes.
- [Browser HTTP contract v2](docs/http-contract-v2.md): live local jobs.
- [Local operations](docs/r3/w01.md): following jobs, controls and limits.
- [Changes](CHANGELOG.md)
- [Deployment policy](docs/deployment.md): what may be served and how to verify
  it.
- [Execution plan](docs/planning/README.md): planned work and its gates.
- [Customer metadata service](services/customer-api/contract.md): an internal,
  synthetic-data implementation that is not deployed or offered. It is separate
  from the page and its build.

## Develop and test

Run `npm run preview` and open the address it prints (a free port, or `PREVIEW_PORT=N` to choose one) to work against
synthetic JSON responses. The preview binds to loopback and returns static
fixtures for the scanner and batch forms. It makes no upstream API calls.
For integration against the real API, use an authorized local
`tokenscope serve` instance from the product repository.

```sh
npm ci --ignore-scripts
npx playwright install --only-shell chromium
npm test
```

The Chromium tests exercise the built bundle, mobile layout, the loading and
empty states, the scanner's GET and POST shapes, batch error handling, and
SARIF download. The suite intercepts external web requests. Web CI verifies
the same build and retains the artifact and digest for the tested revision.

CI runs the whole suite on Chromium, the evidence, scanner and trust tests on Firefox, and the
customer service tests. A change to documentation only skips all three. `gate` is the required check. To run tests in another engine, install it once and set `BROWSER`:

```sh
npx playwright install firefox webkit
BROWSER=firefox npm test
```

## Source history and license

The page history was carried over from
[the original product checkout](https://github.com/Zerovant-Labs/tokenscope/blob/fa7ab7eaa9c4ec49e2824dbb6528609cb955a835/crates/tokenscope-cli/src/web.html).
The extracted page has Git blob ID `f892166566ef3f7dcf90a93492035af76eca6108`
and SHA-256 `39b160d8eb7c3f861a011b024ee61e4a2f31334c0c066b56a50b336839268b22`.

TokenScope Web uses the [Apache License, Version 2.0](LICENSE).
