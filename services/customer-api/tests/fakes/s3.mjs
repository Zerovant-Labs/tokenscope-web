// A stand-in for an S3-compatible object store (path-style, as MinIO serves). It is a FAKE:
// it verifies AWS Signature Version 4 with its own code and implements only PutObject (with
// If-None-Match), GetObject, DeleteObject and ListObjectsV2. In memory, on loopback.
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';

export async function fakeS3({ accessKeyId = 'SYNTHETICACCESSKEY', secretAccessKey = 'synthetic-secret-key-not-real', region = 'us-east-1', pageSize = 1000 } = {}) {
  const objects = new Map();
  const seen = [];
  let failing = false;
  const sha = d => createHash('sha256').update(d).digest('hex');
  const mac = (k, d) => createHmac('sha256', k).update(d).digest();
  const pct = v => encodeURIComponent(v).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

  function authentic(req, url, body) {
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    if (!m || m[1] !== accessKeyId || m[3] !== region) return false;
    const [, , day, , signedHeaders, signature] = m;
    const stamp = req.headers['x-amz-date'];
    if (!stamp?.startsWith(day) || req.headers['x-amz-content-sha256'] !== sha(body)) return false;
    const names = signedHeaders.split(';');
    if (!names.includes('host') || !names.includes('x-amz-date') || !names.includes('x-amz-content-sha256')) return false;
    const query = [...url.searchParams].map(([k, v]) => `${pct(k)}=${pct(v)}`).sort().join('&');
    const canonical = [req.method, url.pathname.split('/').map(s => pct(decodeURIComponent(s))).join('/'), query,
      ...names.map(n => `${n}:${String(req.headers[n]).trim()}`), '', signedHeaders, sha(body)].join('\n');
    const key = mac(mac(mac(mac(`AWS4${secretAccessKey}`, day), region), 's3'), 'aws4_request');
    const expected = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', stamp, `${day}/${region}/s3/aws4_request`, sha(canonical)].join('\n')).digest('hex');
    return expected === signature;
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: url.pathname });
      if (failing) return req.socket.destroy();
      const send = (status, text = '', type = 'application/xml') => { res.writeHead(status, { 'Content-Type': type }); res.end(text); };
      if (!authentic(req, url, body)) return send(403, '<Error><Code>SignatureDoesNotMatch</Code></Error>');
      const [, bucket, ...rest] = url.pathname.split('/');
      const key = rest.join('/');
      if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const names = [...objects.keys()].filter(k => k.startsWith(`${bucket}/${prefix}`)).map(k => k.slice(bucket.length + 1)).sort();
        const from = Number(url.searchParams.get('continuation-token') ?? 0);
        const page = names.slice(from, from + pageSize);
        const more = from + pageSize < names.length;
        return send(200, `<?xml version="1.0"?><ListBucketResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><IsTruncated>${more}</IsTruncated>`
          + `${more ? `<NextContinuationToken>${from + pageSize}</NextContinuationToken>` : ''}${page.map(k => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
      }
      const id = `${bucket}/${key}`;
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(id)) return send(412, '<Error><Code>PreconditionFailed</Code></Error>');
        objects.set(id, Buffer.from(body));
        return send(200);
      }
      if (req.method === 'GET') return objects.has(id) ? send(200, objects.get(id), 'application/octet-stream') : send(404, '<Error><Code>NoSuchKey</Code></Error>');
      if (req.method === 'DELETE') { objects.delete(id); return send(204); }
      return send(405);
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const at = (bucket, name) => `${bucket}/${name}`;
  return { endpoint: `http://127.0.0.1:${server.address().port}`, accessKeyId, secretAccessKey, region, seen, objects,
    // What a damaged or careless store could do to an object.
    corrupt: (bucket, name) => { const b = Buffer.from(objects.get(at(bucket, name))); b[b.length - 1] ^= 1; objects.set(at(bucket, name), b); },
    truncate: (bucket, name) => objects.set(at(bucket, name), objects.get(at(bucket, name)).subarray(0, 40)),
    lose: (bucket, name) => objects.delete(at(bucket, name)),
    down: () => { failing = true; }, up: () => { failing = false; },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
