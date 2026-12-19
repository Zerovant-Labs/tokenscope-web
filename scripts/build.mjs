import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { check } from './public-check.mjs';

const source = await readFile(new URL('../web.html', import.meta.url));
const dist = new URL('../dist/', import.meta.url);
// The page must stay one self-contained file within its size budget. A remote
// font stylesheet is the only optional external asset.
const limit = 192 * 1024;
const text = source.toString('utf8');
if (source.length > limit) {
  throw new Error(`web.html is ${source.length} bytes; the budget is ${limit}`);
}
if (/<script\b[^>]*\ssrc\s*=|<(?:img|iframe|video|audio|embed|object)\b[^>]*\s(?:src|data)\s*=\s*["'](?:https?:)?\/\/|@import|url\(\s*["']?(?:https?:)?\/\//i.test(text)) {
  throw new Error('web.html references an external script or embedded asset');
}

const problems = check(text);
if (problems.length) throw new Error(`web.html is not fit to publish:\n  ${problems.join('\n  ')}`);

const digest = createHash('sha256').update(source).digest('hex');

await mkdir(dist, { recursive: true });
await writeFile(new URL('web.html', dist), source);
await writeFile(new URL('SHA256SUMS', dist), digest + '  web.html\n');
// The public artifact is these two files and nothing else: no workspace, service or fixture rides along.
const extra = (await readdir(dist)).filter(name => !['web.html', 'SHA256SUMS'].includes(name));
if (extra.length) throw new Error(`dist holds files beyond the public page: ${extra.join(', ')}`);
