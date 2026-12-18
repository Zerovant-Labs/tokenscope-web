// A small PostgreSQL client for the record store: the frontend/backend protocol v3 over TCP, SCRAM-SHA-256
// authentication, the extended query protocol with text parameters, and optional TLS (SSLRequest). It is
// written to the protocol documentation (chapter "Frontend/Backend Protocol" and the SCRAM section of RFC 5802
// and RFC 7677) so the service stays free of runtime dependencies. One connection, one statement at a time.
//
// Plain TCP is accepted only to a loopback address and only when `development` is true; any other host needs TLS.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect as tcp } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export class PostgresError extends Error {
  constructor(message, { code, severity } = {}) {
    super(message);
    this.code = code;
    this.severity = severity;
  }
}

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const sha256 = data => createHash('sha256').update(data).digest();
const xor = (a, b) => Buffer.from(a.map((byte, i) => byte ^ b[i]));
const cstring = text => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
const int32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const int16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const message = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};

// SCRAM-SHA-256 as PostgreSQL speaks it (the user name is taken from the startup message, so n= is empty).
export function scram(password, clientNonce = randomBytes(18).toString('base64'), name = '') {
  const first = `n=${name},r=${clientNonce}`;
  let expected;
  return {
    first: `n,,${first}`,
    answer(serverFirst) {
      const fields = Object.fromEntries(serverFirst.split(',').map(part => [part[0], part.slice(2)]));
      if (!fields.r?.startsWith(clientNonce)) throw new PostgresError('the server nonce does not extend ours');
      const iterations = Number(fields.i);
      if (!Number.isInteger(iterations) || iterations < 1 || iterations > 1_000_000) throw new PostgresError('unusable SCRAM iteration count');
      const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from(fields.s, 'base64'), iterations, 32, 'sha256');
      const withoutProof = `c=biws,r=${fields.r}`;
      const authMessage = `${first},${serverFirst},${withoutProof}`;
      const clientKey = hmac(salted, 'Client Key');
      const proof = xor(clientKey, hmac(sha256(clientKey), authMessage));
      expected = hmac(hmac(salted, 'Server Key'), authMessage);
      return `${withoutProof},p=${proof.toString('base64')}`;
    },
    verify(serverFinal) {
      const signature = /^v=(.+)$/.exec(serverFinal)?.[1];
      const got = signature && Buffer.from(signature, 'base64');
      if (!got || got.length !== expected.length || !timingSafeEqual(got, expected)) throw new PostgresError('the server did not prove it knows the password');
    },
  };
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/;

// Text-format values by column type: bytea comes back as a Buffer, integers as numbers, the rest as strings.
function decode(oid, text) {
  if (text === null) return null;
  if (oid === 17) return Buffer.from(text.slice(2), 'hex');
  if (oid === 20 || oid === 21 || oid === 23) return Number(text);
  if (oid === 16) return text === 't';
  return text;
}
const encodeParam = value => value === null || value === undefined ? null
  : Buffer.isBuffer(value) ? Buffer.from(`\\x${value.toString('hex')}`) : Buffer.from(String(value), 'utf8');

export async function connect({ host = '127.0.0.1', port = 5432, user, password, database, tls, development = false, timeoutMs = 15_000 }) {
  if (!tls && !(development && LOOPBACK.test(host))) throw new PostgresError('PostgreSQL needs TLS unless it is on loopback in development');
  if (!user || typeof password !== 'string' || !database) throw new PostgresError('user, password and database are required');
  let socket = await new Promise((resolve, reject) => {
    const s = tcp({ host, port }, () => resolve(s));
    s.once('error', reject);
  });
  socket.setNoDelay(true);
  if (tls) {
    socket.write(Buffer.concat([int32(8), int32(80877103)]));
    const answer = await new Promise((resolve, reject) => { socket.once('data', resolve); socket.once('error', reject); });
    if (answer[0] !== 0x53) throw new PostgresError('the server does not offer TLS');
    socket = await new Promise((resolve, reject) => {
      const secured = tlsConnect({ socket, ca: tls.ca, servername: tls.servername ?? host, minVersion: 'TLSv1.2', rejectUnauthorized: tls.rejectUnauthorized !== false },
        () => resolve(secured));
      secured.once('error', reject);
    });
  }

  let buffer = Buffer.alloc(0);
  let waiter = null;
  let failure = null;
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); wake(); });
  socket.on('error', error => { failure ??= error; wake(); });
  socket.on('close', () => { failure ??= new PostgresError('the connection closed'); wake(); });
  const next = async () => {
    for (;;) {
      if (buffer.length >= 5) {
        const length = buffer.readInt32BE(1);
        if (buffer.length >= length + 1) {
          const frame = { type: String.fromCharCode(buffer[0]), body: buffer.subarray(5, length + 1) };
          buffer = buffer.subarray(length + 1);
          return frame;
        }
      }
      if (failure) throw failure;
      await new Promise(resolve => { waiter = resolve; });
    }
  };
  const fields = body => {
    const out = {};
    for (let i = 0; i < body.length && body[i] !== 0;) {
      const end = body.indexOf(0, i + 1);
      out[String.fromCharCode(body[i])] = body.toString('utf8', i + 1, end);
      i = end + 1;
    }
    return out;
  };
  const errorOf = body => { const f = fields(body); return new PostgresError(f.M ?? 'database error', { code: f.C, severity: f.S }); };

  const startup = Buffer.concat([int32(196608), cstring('user'), cstring(user), cstring('database'), cstring(database), Buffer.from([0])]);
  socket.write(Buffer.concat([int32(startup.length + 4), startup]));
  let handshake = null;
  for (;;) {
    const { type, body } = await next();
    if (type === 'E') throw errorOf(body);
    if (type === 'R') {
      const code = body.readInt32BE(0);
      if (code === 10) {
        if (!body.subarray(4).toString('utf8').split('\0').includes('SCRAM-SHA-256')) throw new PostgresError('the server offers no SCRAM-SHA-256');
        handshake = scram(password);
        const first = Buffer.from(handshake.first);
        socket.write(message('p', cstring('SCRAM-SHA-256'), int32(first.length), first));
      } else if (code === 11) {
        socket.write(message('p', Buffer.from(handshake.answer(body.subarray(4).toString('utf8')))));
      } else if (code === 12) {
        handshake.verify(body.subarray(4).toString('utf8'));
      } else if (code !== 0) {
        // Cleartext and MD5 passwords are never offered back.
        throw new PostgresError('the server asked for a weaker password exchange than SCRAM-SHA-256');
      }
    } else if (type === 'Z') break;
  }

  let queue = Promise.resolve();
  let closed = false;
  const exchange = async (frames, simple) => {
    if (failure) throw failure;
    socket.write(Buffer.concat(frames));
    let columns = [];
    const rows = [];
    let tag = '';
    let error = null;
    for (;;) {
      const { type, body } = await next();
      if (type === 'T') {
        columns = [];
        const count = body.readInt16BE(0);
        let at = 2;
        for (let i = 0; i < count; i += 1) {
          const end = body.indexOf(0, at);
          columns.push({ name: body.toString('utf8', at, end), oid: body.readInt32BE(end + 7) });
          at = end + 19;
        }
      } else if (type === 'D') {
        const count = body.readInt16BE(0);
        const row = {};
        let at = 2;
        for (let i = 0; i < count; i += 1) {
          const size = body.readInt32BE(at);
          at += 4;
          row[columns[i].name] = size < 0 ? null : decode(columns[i].oid, body.toString('utf8', at, at + size));
          if (size > 0) at += size;
        }
        rows.push(row);
      } else if (type === 'C') tag = body.toString('utf8', 0, body.length - 1);
      else if (type === 'E') error ??= errorOf(body);
      else if (type === 'Z') break;
    }
    if (error) throw error;
    return { rows, tag, count: Number(/(\d+)$/.exec(tag)?.[1] ?? 0), simple };
  };
  const guarded = work => {
    const run = queue.then(() => Promise.race([work(), new Promise((_, reject) => setTimeout(() => {
      failure ??= new PostgresError('the database did not answer in time');
      socket.destroy();
      reject(failure);
    }, timeoutMs).unref())]));
    queue = run.catch(() => {});
    return run;
  };
  const extended = (sql, params = []) => exchange([
    message('P', cstring(''), cstring(sql), int16(0)),
    message('B', cstring(''), cstring(''), int16(0), int16(params.length),
      ...params.map(value => { const bytes = encodeParam(value); return bytes ? Buffer.concat([int32(bytes.length), bytes]) : int32(-1); }), int16(0)),
    message('D', Buffer.from('P'), cstring('')),
    message('E', cstring(''), int32(0)),
    message('S'),
  ]);
  const simple = sql => exchange([message('Q', cstring(sql))], true);

  const client = {
    // One parameterized statement. Parameters are strings, numbers, Buffers (bytea) or null.
    query: (sql, params) => guarded(() => extended(sql, params)),
    // Statements without parameters, several at once (migrations).
    exec: sql => guarded(() => simple(sql)),
    // Everything inside runs on this connection between BEGIN and COMMIT; an error rolls back and is rethrown.
    transaction: work => guarded(async () => {
      await simple('BEGIN');
      try {
        const result = await work({ query: (sql, params) => extended(sql, params), exec: simple });
        await simple('COMMIT');
        return result;
      } catch (error) {
        if (!failure) await simple('ROLLBACK').catch(() => {});
        throw error;
      }
    }),
    async close() {
      if (closed) return;
      closed = true;
      try { socket.write(message('X')); } catch { /* already gone */ }
      socket.end();
    },
    get usable() { return !failure && !closed; },
  };
  return client;
}
