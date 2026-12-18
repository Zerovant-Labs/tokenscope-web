// The real entry point, run as a process: `node src/server.mjs` with an environment, as an operator would start it. The
// unit tests build services directly and never ran this wiring, which is where a missing helper once hid. Loopback only,
// synthetic keys, a throwaway data directory and sink; the process is stopped by its own pid.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const roots = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'entry-')); roots.push(d); return d; };
after(() => roots.forEach(d => rmSync(d, { recursive: true, force: true })));
const freePort = () => new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const hex = byte => Buffer.alloc(32, byte).toString('hex');

// Runs the entry point until it prints that it is listening (or exits). Returns what it said and a way to stop it.
async function run(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [ENTRY], { env: { PATH: process.env.PATH, CUSTOMER_API_PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  let poll;
  let limit;
  const state = await Promise.race([
    exited.then(code => ({ code })),
    new Promise(resolve => { poll = setInterval(() => { if (/Synthetic customer API on/.test(out)) resolve({ listening: true }); }, 50); }),
    new Promise(resolve => { limit = setTimeout(() => resolve({ timeout: true }), 15_000); }),
  ]);
  clearInterval(poll);
  clearTimeout(limit);
  return { ...state, port, output: () => out, async stop() { if (child.exitCode === null) { child.kill('SIGTERM'); await exited; } } };
}
const base = (data, sink) => ({ CUSTOMER_API_DATA_DIR: data, CUSTOMER_API_AUDIT_KEY: hex(1), CUSTOMER_API_BACKUP_KEY: hex(2), CUSTOMER_API_BACKUP_SINK: sink });

test('the service starts from its environment, serves the workspace, and takes a backup into the sink at start', async () => {
  const [data, sink] = [dir(), dir()];
  const started = await run(base(data, sink));
  try {
    assert.equal(started.listening, true, started.output());
    const page = await fetch(`http://127.0.0.1:${started.port}/app/`, { headers: { Host: `127.0.0.1:${started.port}` } });
    assert.equal(page.status, 200);
    assert.ok(readdirSync(sink).some(n => /^backup-\d+\.bin$/.test(n)), 'a backup was written at start');
  } finally {
    await started.stop();
  }
});

test('CUSTOMER_API_RECOVER=latest starts a new directory from the newest backup, and refuses to without a ledger or a directory', async () => {
  const [data, sink] = [dir(), dir()];
  const first = await run(base(data, sink));
  assert.equal(first.listening, true, first.output());
  await first.stop();
  const recovered = await run({ ...base(dir(), sink), CUSTOMER_API_RECOVER: 'latest', CUSTOMER_API_SURVIVING_DATA_DIR: data });
  try {
    assert.equal(recovered.listening, true, recovered.output());
    assert.match(recovered.output(), /Recovered from backup-\d+\.bin: 0 organization\(s\)/);
  } finally {
    await recovered.stop();
  }
  const refused = await run({ ...base(dir(), sink), CUSTOMER_API_RECOVER: 'latest' });
  assert.equal(refused.code, 1);
  assert.match(refused.output(), /CUSTOMER_API_SURVIVING_DATA_DIR/);
  const empty = await run({ ...base(dir(), dir()), CUSTOMER_API_RECOVER: 'latest', CUSTOMER_API_RECOVER_WITHOUT_LEDGER: '1' });
  assert.equal(empty.code, 1);
  assert.match(empty.output(), /Not started\. the sink holds no backup/);
  assert.ok(!existsSync(join(tmpdir(), 'never')), 'nothing else was touched');
});

test('a bad port is a configuration problem, not a crash', async () => {
  const bad = await run({ CUSTOMER_API_PORT: '99999' });
  assert.equal(bad.code, 1);
  assert.match(bad.output(), /CUSTOMER_API_PORT is a port number/);
});
