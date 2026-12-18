// Starts real services for the on-demand checks (tests/real/*.real.mjs): loopback only, random throwaway
// credentials, throwaway data directories. A harness stops only the processes it started and deletes only the
// directories it made. Synthetic data only. None of this is a deployment.
import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { connect } from '../../src/postgres.mjs';
import { signRequest } from '../../src/s3-sink.mjs';

export const hex = n => randomBytes(n).toString('hex');
export const find = name => {
  const env = process.env[`${name.toUpperCase().replaceAll('-', '_')}_BIN`];
  if (env === 'none') return undefined;
  return [env, ...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/opt/postgresql@17/bin']
    .map(p => p && (p === env ? p : join(p, name))).find(p => p && existsSync(p));
};
export const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, what, tries = 150) {
  for (let i = 0; i < tries; i += 1) {
    try { if (await check()) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`${what} did not start`);
}

export function createHarness() {
  const children = [];
  const scratch = [];
  const tmp = (prefix = 'real-') => { const d = mkdtempSync(join(tmpdir(), prefix)); scratch.push(d); return d; };
  const launch = (bin, args, env = {}) => {
    const child = spawn(bin, args, { env: { ...process.env, ...env }, stdio: 'ignore' });
    children.push(child);
    return child;
  };
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
  const harness = {
    tmp, hex,
    // The data of a database that is being treated as lost with its host.
    rmCluster(pg) { rmSync(join(pg.dir, 'data'), { recursive: true, force: true }); },
    async stopAll() {
      for (const child of children.splice(0)) await stop(child);
      for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
    },

    async startBao({ keys = {}, transitKey = 'artifacts' } = {}) {
      const bin = find('bao');
      const token = hex(16);
      const port = await freePort();
      const address = `http://127.0.0.1:${port}`;
      launch(bin, ['server', '-dev', `-dev-root-token-id=${token}`, `-dev-listen-address=127.0.0.1:${port}`]);
      await until(async () => (await fetch(`${address}/v1/sys/health`)).status === 200, 'bao');
      const call = async (path, body) => {
        const r = await fetch(`${address}/v1/${path}`, { method: 'POST', headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(`bao ${path} -> ${r.status}`);
      };
      await call('sys/mounts/transit', { type: 'transit' });
      await call(`transit/keys/${transitKey}`, {});
      if (Object.keys(keys).length) await call('secret/data/tokenscope/keys', { data: keys });
      return { address, token, transitKey };
    },

    async startMinio({ bucket = 'synthetic-backups' } = {}) {
      const bin = find('minio');
      const [port, console] = [await freePort(), await freePort()];
      const user = `u${hex(6)}`;
      const password = hex(16);
      const endpoint = `http://127.0.0.1:${port}`;
      launch(bin, ['server', tmp(), '--address', `127.0.0.1:${port}`, '--console-address', `127.0.0.1:${console}`, '--quiet'], { MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password });
      await until(async () => (await fetch(`${endpoint}/minio/health/live`)).ok, 'minio');
      const url = `${endpoint}/${bucket}`;
      const headers = signRequest({ method: 'PUT', url, accessKeyId: user, secretAccessKey: password, region: 'us-east-1', date: new Date() });
      if ((await fetch(url, { method: 'PUT', headers })).status !== 200) throw new Error('the bucket was not created');
      return { endpoint, bucket, user, password };
    },

    // initdb with SCRAM, a throwaway superuser password and (optionally) a throwaway self-signed certificate; then
    // postgres on a loopback port. `connection()` opens a client; `restart()` stops and starts the same cluster.
    async startPostgres({ tls = false, user = 'tokenscope', database = 'tokenscope' } = {}) {
      const initdb = find('initdb');
      const postgres = find('postgres');
      const dir = tmp('pg-');
      const password = hex(12);
      writeFileSync(join(dir, 'pw'), password, { mode: 0o600 });
      execFileSync(initdb, ['-D', join(dir, 'data'), '-U', user, '--auth=scram-sha-256', `--pwfile=${join(dir, 'pw')}`, '-E', 'UTF8'], { stdio: 'ignore' });
      rmSync(join(dir, 'pw'));
      const socketDir = join(dir, 'sock');
      mkdirSync(socketDir, { mode: 0o700 });
      const settings = ['-c', 'listen_addresses=127.0.0.1', '-c', `unix_socket_directories=${socketDir}`, '-c', 'fsync=on', '-c', 'synchronous_commit=on'];
      let ca;
      if (tls) {
        const key = join(dir, 'data', 'server.key');
        const crt = join(dir, 'data', 'server.crt');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=localhost',
          '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
        chmodSync(key, 0o600);
        ca = readFileSync(crt);
        settings.push('-c', 'ssl=on', '-c', 'ssl_min_protocol_version=TLSv1.2');
      }
      const port = await freePort();
      const options = { host: '127.0.0.1', port, user, password, database: 'postgres', development: true, ...(tls && { tls: { ca, servername: 'localhost' } }) };
      let child;
      const start = async () => {
        child = launch(postgres, ['-D', join(dir, 'data'), '-c', `port=${port}`, ...settings]);
        await until(async () => { const c = await connect(options); await c.close(); return true; }, 'postgres');
      };
      await start();
      const admin = await connect(options);
      await admin.exec(`CREATE DATABASE ${database}`);
      await admin.close();
      const pg = {
        version: undefined,
        options: { ...options, database },
        // What a service needs to reach it; the password is for this process only.
        connection: () => connect({ ...options, database }),
        stop: () => stop(child),
        async restart() { await stop(child); await start(); },
        // An immediate stop, as when a process or host is lost: no checkpoint, recovery from the write-ahead log.
        async crash() { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); await start(); },
        tool: name => find(name),
        dir,
        port,
        password,
        user,
        database,
      };
      const c = await pg.connection();
      pg.version = (await c.query('SHOW server_version')).rows[0].server_version;
      await c.close();
      return pg;
    },
  };
  return harness;
}

// A key service for tests that are not about OpenBao: wraps under a key held in this process, in the same
// shape (a string; a changed one is refused). The real Transit adapter is used where a test says so.
export function standInKeyService() {
  const key = randomBytes(32);
  return {
    async wrap(bytes) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return `standin:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
    },
    async unwrap(wrapped) {
      try {
        const raw = Buffer.from(wrapped.replace(/^standin:/, ''), 'base64');
        const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      } catch {
        throw new Error('the key service refused the wrapped key');
      }
    },
  };
}
