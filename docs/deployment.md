# Web deployment policy

WEB23 under planning revision TS-R2-7CB93BB6-P01. This policy says what may be
served, to whom, and what must be checked first. It deploys nothing and
authorizes no deployment, DNS change, infrastructure or hosted execution. Any
deployment needs its own owner approval.

It rests on two accepted product decisions:
[A05, the local and hosted service boundary](https://github.com/Zerovant-Labs/tokenscope/blob/94804eef984f7baf368bd83e8c03bfdcd9d8d437/docs/decisions/service-boundary.md)
and
[O13, request authentication, quotas and CORS](https://github.com/Zerovant-Labs/tokenscope/blob/94804eef984f7baf368bd83e8c03bfdcd9d8d437/docs/operations/service-access.md).

## Acceptance

The owner accepted WEB23 on 2026-12-17, within its deployment-policy scope and
with the limitations stated here. The acceptance does not establish production
deployment readiness, implemented security headers, tenant isolation, customer
identity, TLS or workload containment.

## Parts

| Part | State today | Data | May be public |
| --- | --- | --- | --- |
| Static page | `web.html`, one self-contained file | No private data | Yes, with no provider behind it |
| Local evidence viewer | The Saved evidence section of the same file | Files the user opens, held in the browser tab | The code is public; the opened files are not |
| Local HTTP provider | `tokenscope serve`, which embeds the page | Scan inputs, IDLs and batch specs sent to it | No. Local use is the supported mode |
| Future authenticated customer workspace | Not built | Would hold customer records | No |
| Hosted execution | Not authorized | None | No |

The company pages, the scanner forms and the evidence viewer are one file. They
are separated by what stands behind the page, not by separate builds.

The current provider has no native TLS or `Host` validation. It establishes no
customer identity, no tenant isolation and no production workload containment.
Nothing in this policy supplies them.

## Data boundaries

| Action in the page | What leaves the browser |
| --- | --- |
| Open a saved evidence file | Nothing |
| Run a scan | The address or URL, cluster and any custom IDL, to the same origin. The provider then queries Solana RPC |
| Run a batch spec | The whole spec, to the same origin, which executes it |
| Connect under Local operations | The access token that the user typed and job controls, to the same origin |
| Load the page | An optional font stylesheet request to Google Fonts |
| Follow an explorer or source link | A normal navigation to that site |

The page writes no cookies or browser storage and registers no service worker.

A scan puts `input` and `cluster` into the address bar, and opening such a link
starts the scan. Those values reach browser history and can reach server or
proxy logs. Do not put engagement targets in shared links. Anyone who can send a
user a link can make that user's provider run a scan.

## Static public deployment

1. Serve only the `web.html` whose SHA-256 matches the recorded build.
2. Route no `/api/*` path to a provider. The forms then fail with an error.
3. Serve over TLS. Send `X-Content-Type-Options: nosniff` and
   `Cache-Control: no-cache` for the page.
4. Set a Content Security Policy, a `frame-ancestors` restriction, a referrer
   policy and HSTS at the host. The build and the provider set none of them. The
   page has an inline script, inline styles and an inline `onload` handler, so a
   policy has to be tested against it before use.
5. Do not ask visitors to open engagement evidence in a public copy. The page
   keeps files local, but its integrity then depends on that host.

For private evidence, use a copy whose digest you have checked, served from your
own machine. Block the font request if the visit itself is sensitive; the page
has fallback fonts.

## Credentials and public content

The bundle, the repository, its test fixtures and its CI artifacts are public.
None may contain credentials, private keys, RPC keys, access tokens, customer
records, engagement evidence, findings or private hostnames. Fixtures are
synthetic. Engagement evidence stays in the approved private system.

The bundle holds no token and must never be given one. When the provider has a
token set, the page's HTTP v1 calls receive `401`.

Local operations asks the user for the access token of their own local provider.
The page keeps it in memory, sends it only to the same origin and drops it on
disconnect. It never enters storage, a cookie or a URL. Type a token only into a
page that your own local provider serves, never into a public copy.

## Local provider

- Keep the default loopback bind, `127.0.0.1:8080`, on a trusted machine. By
  default there is no authentication, any origin is allowed and execution is on.
- The container image binds `0.0.0.0` with those same defaults. Publish its port
  only to loopback or behind the proxy described below.
- `POST /api/sbf-run` executes program bytecode in the server process. It stays
  disabled for any listener an untrusted caller can reach.

Before the provider is reachable beyond the local machine, the accepted
decisions require an authenticating, TLS-terminating proxy that checks `Host`,
limits each caller and keeps a record of requests; controlled egress;
`TOKENSCOPE_SERVE_MODE=public` with a token, a rate limit and an explicit origin
list; and execution off. These controls are a shared token, per-peer limits held
in memory, and nothing per tenant. Meeting them is not acceptance of a
production deployment. How the embedded page works behind such a proxy has not
been verified.

## Caching and exposure

| Response | Rule |
| --- | --- |
| Page | Revalidate on every load (`no-cache`) |
| `/api/*` | Never cached by a browser, proxy or CDN (`no-store`) |
| Saved evidence | Never uploaded to a host, cache or CI artifact |
| Build artifact | `dist/web.html` and `dist/SHA256SUMS` only |

## Verification before an approved deployment

1. Start from a clean checkout of the recorded full revision.
2. `npm ci --ignore-scripts && npm test`
3. `cmp web.html dist/web.html && (cd dist && shasum -a 256 -c SHA256SUMS)`
4. Search the bundle for secrets and local paths, and review every match:

   ```sh
   grep -nEi 'PRIVATE KEY|ghp_|github_pat_|AKIA[0-9A-Z]{16}|api[-_]?key|bearer [a-z0-9]|/Users/|/home/' dist/web.html
   grep -oE 'https?://[A-Za-z0-9.-]+' dist/web.html | sort | uniq -c
   ```

   The expected origins are `www.w3.org`, `explorer.solana.com`,
   `fonts.googleapis.com`, `fonts.gstatic.com` and `github.com`.
5. Record the revision, digest, approver and the previous digest for rollback.

`npm run build` runs the same checks (`scripts/public-check.mjs`) and fails on a credential, a local path, a reference to the private workspace or service, an origin outside that list, or any file in `dist/` beyond the page and its digest. `tests/public-bundle.spec.mjs` covers it.

A pattern search does not prove that no secret is present. Review the change
itself as well.

## Verification after an approved deployment

1. Download the served page and compare its SHA-256 with the record.
2. Check the response headers against the rules above.
3. For a static host, confirm that `/api/scan` returns no provider response.
4. For a provider behind a proxy, confirm that an anonymous request is refused
   and that an authorized request to `/api/sbf-run` returns `403`. `/health`
   shows only that the process answers.

Stop and roll back on any mismatch.

## Rollback

- **Static page:** restore the previous recorded file, verify its digest and
  purge any cache.
- **Product:** revert the integration commit that adopted the bundle, as in the
  [update procedure](https://github.com/Zerovant-Labs/tokenscope/blob/94804eef984f7baf368bd83e8c03bfdcd9d8d437/docs/component-updates.md#update-procedure),
  then rebuild and redeploy. Do not rewrite history.
- **Suspected exposure:** remove the affected content first, rotate any exposed
  credential, then follow the product's
  [security policy](https://github.com/Zerovant-Labs/tokenscope/security/policy).
  A rollback does not recall data that was already served or cached.
