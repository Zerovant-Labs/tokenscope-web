import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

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

const digest = createHash('sha256').update(source).digest('hex');

await mkdir(dist, { recursive: true });
await writeFile(new URL('web.html', dist), source);
await writeFile(new URL('SHA256SUMS', dist), digest + '  web.html\n');
