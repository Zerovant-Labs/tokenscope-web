import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const source = await readFile(new URL('../web.html', import.meta.url));
const dist = new URL('../dist/', import.meta.url);
const digest = createHash('sha256').update(source).digest('hex');

await mkdir(dist, { recursive: true });
await writeFile(new URL('web.html', dist), source);
await writeFile(new URL('SHA256SUMS', dist), digest + '  web.html\n');
