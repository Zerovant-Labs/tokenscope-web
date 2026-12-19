// Pinned downloads for the staging bring-up: every file is checked against a SHA-256 written in sources.json before it is
// unpacked, and an archive that names a path outside its own folder is refused. No network happens in the functions that
// are tested; `download` is the only one that reaches out, and it is replaceable.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export class SourceError extends Error {}
export const SOURCES = JSON.parse(readFileSync(fileURLToPath(new URL('./sources.json', import.meta.url)), 'utf8'));

export const platformKey = (p = platform(), a = arch()) => `${p}-${a}`;

// The pin for a tool on this platform, or an error that says what is and is not supported.
export function pinFor(name, key = platformKey(), sources = SOURCES) {
  const tool = sources.tools[name];
  if (!tool) throw new SourceError(`${name} is not a known tool`);
  const pin = tool.platforms[key] ?? tool.platforms.any;
  if (!pin) throw new SourceError(`${name} has no pinned download for ${key} (pinned: ${Object.keys(tool.platforms).join(', ')})`);
  if (!/^[0-9a-f]{64}$/.test(pin.sha256) || !/^https:\/\//.test(pin.url)) throw new SourceError(`${name}: the pin is malformed`);
  return { ...pin, version: tool.version, kind: tool.kind };
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', d => hash.update(d)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
}

export async function download(url, dest) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new SourceError(`${new URL(url).host} answered ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(dest, { mode: 0o600 }));
}

// Returns the path of a file whose SHA-256 is the pin. A cached file is trusted only after it is hashed again.
export async function fetchVerified({ url, sha256 }, dest, fetcher = download) {
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  if (existsSync(dest)) {
    if (await sha256File(dest) === sha256) return { path: dest, cached: true };
    rmSync(dest);
  }
  const part = `${dest}.${process.pid}.part`;
  rmSync(part, { force: true });
  await fetcher(url, part);
  const got = await sha256File(part);
  if (got !== sha256) {
    rmSync(part, { force: true });
    throw new SourceError(`the download from ${new URL(url).host} does not match its pinned SHA-256 (got ${got.slice(0, 12)}…, expected ${sha256.slice(0, 12)}…); it was deleted`);
  }
  renameSync(part, dest);
  return { path: dest, cached: false };
}

// An entry that is absolute, climbs out with .. or has a backslash or NUL is refused before anything is written.
export const unsafeEntry = name => name.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(name) || /[\\\0]/.test(name);

export function entries(file, format) {
  const listing = format === 'zip' ? execFileSync('unzip', ['-Z1', file], { encoding: 'utf8', maxBuffer: 1 << 28 }) : execFileSync('tar', ['-tf', file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return listing.split('\n').filter(Boolean);
}

export function extract(file, format, into) {
  const bad = entries(file, format).filter(unsafeEntry);
  if (bad.length) throw new SourceError(`the archive names ${bad.length} path(s) outside its folder (for example ${JSON.stringify(bad[0])}); nothing was unpacked`);
  mkdirSync(into, { recursive: true, mode: 0o700 });
  if (format === 'zip') execFileSync('unzip', ['-q', '-o', file, '-d', into]);
  else execFileSync('tar', ['-xf', file, '-C', into, '--no-same-owner']);
}
