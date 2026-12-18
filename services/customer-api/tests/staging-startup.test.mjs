// Repeated `up` on a running stack: an API process that is already running is checked with the authenticated readiness probe and
// left alone (same pid, same data); it is never waited for by a start-up log line it will not write again. No real services:
// the "API" is a small process whose command line is the one the bring-up recognises.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'staging-up-'));
const fakeRoot = mkdtempSync(join(tmpdir(), 'staging-fake-'));
const port = 42000 + Math.floor(Math.random() * 1000);
const token = 'repeat-up-token-0123456789';
process.env.STAGING_HOME = home;
process.env.STAGING_PORT_API = String(port);
let fake;
let status = 200;
let stack;

before(async () => {
  for (const d of ['config', 'run', 'data']) mkdirSync(join(home, d), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'config', 'metrics.token'), token, { mode: 0o600 });
  mkdirSync(join(fakeRoot, 'src'));
  // Answers readiness 200 (or the status in `mode`) only to the right Bearer token; 401 otherwise.
  writeFileSync(join(fakeRoot, 'src', 'server.mjs'), `import { createServer } from 'node:http';
let mode = 200;
createServer((req, res) => {
  if (req.url === '/mode/503') { mode = 503; return res.end('ok'); }
  if (req.url === '/mode/200') { mode = 200; return res.end('ok'); }
  const authorised = req.headers.authorization === 'Bearer ${token}';
  res.writeHead(req.url === '/v1/health/ready' ? (authorised ? mode : 401) : 404).end('{}');
}).listen(${port}, '127.0.0.1');
`);
  fake = spawn(process.execPath, [join(fakeRoot, 'src', 'server.mjs')], { stdio: 'ignore' });
  for (let i = 0; i < 50; i += 1) { try { await fetch(`http://127.0.0.1:${port}/x`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  writeFileSync(join(home, 'state.json'), JSON.stringify({ pids: { api: { pid: fake.pid, mark: join('src', 'server.mjs'), started: Date.now() } } }));
  stack = await import('../staging/stack.mjs');
});
after(() => { fake?.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); rmSync(fakeRoot, { recursive: true, force: true }); });

test('a second start of a running, ready API succeeds, twice, and leaves its process and data alone', async () => {
  const pid = fake.pid;
  writeFileSync(join(home, 'data', 'marker'), 'kept');
  await stack.startApi({ waitMs: 3000 });
  await stack.startApi({ waitMs: 3000 });
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).pids.api.pid, pid, 'the recorded process is the same one');
  assert.doesNotThrow(() => process.kill(pid, 0), 'it was not stopped');
  assert.equal(fake.exitCode, null);
  assert.equal(readFileSync(join(home, 'data', 'marker'), 'utf8'), 'kept');
  assert.ok(!existsSync(join(home, 'run', 'api.log')), 'no second process was launched and no start-up line was waited for');
});

test('a running API that is not ready is reported as such, with its pid, and is still left running', async () => {
  await fetch(`http://127.0.0.1:${port}/mode/503`);
  await assert.rejects(stack.startApi({ waitMs: 800 }), error => new RegExp(`already running \\(pid ${fake.pid}\\) is not ready: status 503`).test(error.message));
  assert.equal(fake.exitCode, null);
  await fetch(`http://127.0.0.1:${port}/mode/200`);
});

test('the readiness probe is authenticated: a wrong token is never taken as ready', async () => {
  writeFileSync(join(home, 'config', 'metrics.token'), 'a-different-token-0123456789', { mode: 0o600 });
  await assert.rejects(stack.startApi({ waitMs: 600 }), /is not ready: status 401/);
  writeFileSync(join(home, 'config', 'metrics.token'), token, { mode: 0o600 });
});
