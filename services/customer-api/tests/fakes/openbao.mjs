// A stand-in for an OpenBao server, speaking the documented subset of the Vault-compatible API
// that src/key-service.mjs uses: KV v2 read and Transit encrypt/decrypt. It is a FAKE: it
// shares no code with OpenBao and enforces only what the documentation states. It listens on
// loopback and keeps everything in memory.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export async function fakeOpenBao({ token = 'synthetic-dev-token', secrets = {}, transitKeys = ['artifacts'] } = {}) {
  const masters = new Map(transitKeys.map(name => [name, randomBytes(32)]));
  const seen = [];
  let failing = false;
  const reply = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, token: req.headers['x-vault-token'] });
      if (failing) return req.socket.destroy();
      if (req.headers['x-vault-token'] !== token) return reply(res, 403, { errors: ['permission denied'] });
      const body = text ? JSON.parse(text) : {};
      let match;
      if (req.method === 'GET' && (match = /^\/v1\/([^/]+)\/data\/(.+)$/.exec(req.url))) {
        const value = secrets[`${match[1]}/${match[2]}`];
        return value === undefined ? reply(res, 404, { errors: [] })
          : reply(res, 200, { data: { data: value, metadata: { created_time: '2026-01-01T00:00:00Z', deletion_time: '', destroyed: false, version: 1 } } });
      }
      if (req.method === 'GET' && (match = /^\/v1\/transit\/keys\/([^/]+)$/.exec(req.url))) {
        return masters.has(match[1]) ? reply(res, 200, { data: { name: match[1], type: 'aes256-gcm96', supports_encryption: true, supports_decryption: true } }) : reply(res, 404, { errors: [] });
      }
      if (req.method === 'POST' && (match = /^\/v1\/transit\/(encrypt|decrypt)\/([^/]+)$/.exec(req.url))) {
        // As the real server does: encrypting under an unknown name creates the key; decrypting does not.
        if (match[1] === 'encrypt' && !masters.has(match[2])) masters.set(match[2], randomBytes(32));
        const master = masters.get(match[2]);
        if (!master) return reply(res, 400, { errors: ['encryption key not found'] });
        try {
          if (match[1] === 'encrypt') {
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', master, iv);
            const sealed = Buffer.concat([cipher.update(Buffer.from(body.plaintext, 'base64')), cipher.final()]);
            return reply(res, 200, { data: { ciphertext: `vault:v1:${Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64')}`, key_version: 1 } });
          }
          const raw = Buffer.from(String(body.ciphertext).replace(/^vault:v1:/, ''), 'base64');
          const decipher = createDecipheriv('aes-256-gcm', master, raw.subarray(0, 12));
          decipher.setAuthTag(raw.subarray(12, 28));
          return reply(res, 200, { data: { plaintext: Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('base64') } });
        } catch {
          return reply(res, 400, { errors: ['cipher: message authentication failed'] });
        }
      }
      return reply(res, 404, { errors: [] });
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { address: `http://127.0.0.1:${server.address().port}`, token, seen,
    // Simulates an outage: connections are dropped until up() is called.
    down: () => { failing = true; }, up: () => { failing = false; },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
