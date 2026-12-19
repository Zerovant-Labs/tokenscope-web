// WEB23: the public page is one static file. This refuses a build whose bundle holds a credential, a local path or a private-workspace
// reference, or whose origins are not the documented ones (docs/deployment.md). A pattern search proves nothing is absent, so it
// complements a review of the change and does not replace it.
export const ORIGINS = ['explorer.solana.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'github.com', 'www.w3.org'];

const SECRETS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'a cloud access key id'],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i, 'a bearer token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, 'a signed token'],
  [/\b(?:api[-_]?key|client[-_]?secret|password)\s*[:=]\s*["'][^"'\s]{8,}/i, 'a credential assignment'],
  [/\/(?:Users|home)\/[A-Za-z0-9._-]+\//, 'a local path'],
  [/\b(?:localhost|127\.0\.0\.1):(?!8080\b)\d{2,5}\b/, 'a private service address'],
];
// The private workspace and its service are never part of the public page.
const PRIVATE = [/\/v1\/organizations\b/, /apps\/customer\//, /customer-api/, /\bsession token\b/i];

export function check(text) {
  const problems = [];
  for (const [pattern, what] of [...SECRETS, ...PRIVATE.map(p => [p, 'a reference to the private workspace'])]) {
    const found = pattern.exec(text);
    if (found) problems.push(`${what}: ${found[0].slice(0, 40)}`);
  }
  for (const origin of new Set([...text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map(m => m[1].toLowerCase()))) {
    if (!ORIGINS.includes(origin)) problems.push(`an origin outside the documented list: ${origin}`);
  }
  return problems;
}
