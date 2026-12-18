// O19: an S3-compatible backup sink (path-style, so it suits MinIO and similar as well as S3).
// It only moves bytes that were already sealed with the backup key (AES-256-GCM, in
// recovery.mjs), so the object store never sees a readable backup; the sink adds no keys.
// Requests are signed with AWS Signature Version 4, checked here against the published
// test vector. Same four members as directorySink, but each returns a promise.
import { createHash, createHmac } from 'node:crypto';
import { ConfigurationError, secretFile } from './production.mjs';

export class SinkError extends Error {}

const sha256hex = data => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
// RFC 3986 unreserved characters stay; everything else is percent-encoded.
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Returns the headers to send, including Authorization. `payloadHeader` adds x-amz-content-sha256, which S3 requires.
export function signRequest({ method, url, headers = {}, body = Buffer.alloc(0), accessKeyId, secretAccessKey, region, service = 's3', date, payloadHeader = true }) {
  const target = new URL(url);
  const stamp = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = stamp.slice(0, 8);
  const payload = sha256hex(body);
  const all = { host: target.host, 'x-amz-date': stamp, ...(payloadHeader && { 'x-amz-content-sha256': payload }) };
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase().startsWith('x-amz-')) all[name.toLowerCase()] = String(value).trim();
  const names = Object.keys(all).sort();
  const query = [...target.searchParams].map(([k, v]) => [encode(k), encode(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)
    .map(([k, v]) => `${k}=${v}`).join('&');
  // S3 does not encode the path a second time.
  const path = target.pathname.split('/').map(segment => encode(decodeURIComponent(segment))).join('/') || '/';
  const canonical = [method, path, query, ...names.map(n => `${n}:${all[n]}`), '', names.join(';'), payload].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, ...all, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

// { access_key_id, secret_access_key } in an owner-only file kept away from the data.
export function s3CredentialsFromFile(file, apart) {
  let parsed;
  try {
    parsed = JSON.parse(secretFile(file, { apart, what: 'the object store credentials file' }).toString('utf8'));
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError('the object store credentials file is not JSON');
  }
  if (typeof parsed?.access_key_id !== 'string' || typeof parsed?.secret_access_key !== 'string' || !parsed.access_key_id || !parsed.secret_access_key) {
    throw new ConfigurationError('the object store credentials file holds access_key_id and secret_access_key');
  }
  return { accessKeyId: parsed.access_key_id, secretAccessKey: parsed.secret_access_key };
}

const NAME = /^backup-\d+\.bin$/;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function s3Sink({ endpoint, bucket, prefix = '', region = 'us-east-1', accessKeyId, secretAccessKey, development = false, fetch = globalThis.fetch, timeoutMs = 20_000, now = () => new Date() }) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ConfigurationError('the object store endpoint is not a URL');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new ConfigurationError('the object store endpoint is an origin only');
  if (url.protocol !== 'https:' && !(development === true && url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new ConfigurationError('the object store endpoint must be https (http only for a loopback development instance)');
  }
  if (!/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket ?? '')) throw new ConfigurationError('the bucket name is malformed');
  if (!/^([A-Za-z0-9_-]+\/)*$/.test(prefix)) throw new ConfigurationError('the prefix is folders of letters, digits, - and _, each ending in /');
  if (!accessKeyId || !secretAccessKey) throw new ConfigurationError('the object store needs credentials');
  const where = name => `${url.origin}/${bucket}/${prefix}${name}`;

  async function call(method, target, { body = Buffer.alloc(0), headers = {} } = {}) {
    const signed = signRequest({ method, url: target, headers, body, accessKeyId, secretAccessKey, region, date: now() });
    let response;
    try {
      response = await fetch(target, { method, headers: signed, body: method === 'PUT' ? body : undefined, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new SinkError('the object store could not be reached');
    }
    return response;
  }
  const refused = (what, response) => new SinkError(`the object store refused ${what} (status ${response.status})`);
  return {
    name: 's3',
    async put(name, bytes) {
      if (!NAME.test(name)) throw new ConfigurationError('not a backup name');
      // Written once: an object already there is never replaced.
      const response = await call('PUT', where(name), { body: bytes, headers: { 'If-None-Match': '*' } });
      if (response.status === 412) throw new SinkError('a backup of that name already exists');
      if (!response.ok) throw refused('the backup', response);
    },
    async get(name) {
      if (!NAME.test(name)) throw new ConfigurationError('not a backup name');
      const response = await call('GET', where(name));
      if (!response.ok) throw refused('the read', response);
      return Buffer.from(await response.arrayBuffer());
    },
    async list() {
      const names = [];
      let token;
      do {
        const query = new URLSearchParams({ 'list-type': '2', prefix, ...(token && { 'continuation-token': token }) });
        const response = await call('GET', `${url.origin}/${bucket}?${query}`);
        if (!response.ok) throw refused('the listing', response);
        const xml = await response.text();
        for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
          const name = key.slice(prefix.length);
          if (key.startsWith(prefix) && NAME.test(name)) names.push(name);
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
      } while (token);
      return names;
    },
    async remove(name) {
      if (!NAME.test(name)) throw new ConfigurationError('not a backup name');
      const response = await call('DELETE', where(name));
      if (!response.ok && response.status !== 404) throw refused('the delete', response);
    },
  };
}
