#!/usr/bin/env node
// Verify a change here before pushing it, so CI is a confirmation and not the first run.
//
//   npm run verify:local               fast: only what the changed files can affect
//   npm run verify:full                everything CI runs for a full change (adds --firefox to include Firefox)
//   npm run hook:install               opt in to running `fast` before each push (hook:uninstall removes it)
//
// "Changed" is everything since the merge base with origin/main, staged, unstaged and untracked included. Which
// checks that selects is decided by scripts/ci-classify.py, the same file CI uses, so the two cannot drift.
// A path nothing narrow names runs everything. This is a convenience, not a gate: `git push --no-verify` skips
// the hook, and CI stays the required check. There is no linter in this repository, so "lint" here is
// `git diff --check` (whitespace) and `node --check` (syntax) on the changed files.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const MARK = '# tokenscope-web verify-local hook';
const FIREFOX_PATTERN = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').match(/playwright test \$FILES -g "([^"]+)"/)?.[1];

function run(label, command, args, { cwd = root, env = {} } = {}) {
  console.log(`\n== ${label}\n$ ${[command, ...args].join(' ')}`);
  const began = Date.now();
  const { status } = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
  const seconds = ((Date.now() - began) / 1000).toFixed(1);
  console.log(`-- ${label}: ${status === 0 ? 'ok' : 'FAILED'} (${seconds}s)`);
  return status === 0;
}

function hookPath() {
  return resolve(root, git('rev-parse', '--git-path', 'hooks/pre-push'));
}

function installHook(remove) {
  const path = hookPath();
  const ours = existsSync(path) && readFileSync(path, 'utf8').includes(MARK);
  if (remove) {
    if (!ours) return console.log('No verify-local hook is installed.');
    unlinkSync(path);
    return console.log(`Removed ${path}`);
  }
  if (existsSync(path) && !ours) throw new Error(`${path} exists and is not this hook. Not overwriting it.`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${MARK}\n# Skip once with: git push --no-verify\nexec node "${join(root, 'scripts/verify-local.mjs')}" --hook\n`, { mode: 0o755 });
  console.log(`Installed ${path}. It runs the fast checks before a push (a tree already verified is not run again).`);
}

const base = () => {
  for (const ref of ['origin/main', 'main']) {
    try { return git('merge-base', 'HEAD', ref); } catch { /* try the next */ }
  }
  return git('rev-parse', 'HEAD~1');
};

// A receipt says this exact tree already passed, so a push right after a run does not repeat it.
const receipt = () => join(resolve(root, git('rev-parse', '--git-dir')), 'verify-local.json');
const treeId = () => `${git('rev-parse', 'HEAD^{tree}')}`;
const clean = () => git('status', '--porcelain', '--untracked-files=no') === '';

function playwrightReady(browser) {
  for (const dir of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')]) {
    if (existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).some(n => n.startsWith(browser === 'chromium' ? 'chromium' : browser))) return true;
  }
  return false;
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'install-hook') return installHook(false);
  if (args[0] === 'uninstall-hook') return installHook(true);
  const hook = args.includes('--hook');
  const mode = args.includes('full') ? 'full' : 'fast';
  const withFirefox = args.includes('--firefox');
  if (hook && clean() && existsSync(receipt()) && JSON.parse(readFileSync(receipt(), 'utf8')).tree === treeId()) {
    return console.log('verify-local: this exact tree already passed. Not running again.');
  }

  const from = base();
  const scope = JSON.parse(execFileSync('python3', [join(root, 'scripts/ci-classify.py'), '--local', from], { cwd: root, encoding: 'utf8' }));
  const everything = mode === 'full';
  const want = { api: everything || scope.api, web: everything || scope.web, specs: everything ? 'all' : scope.specs, audit: everything || scope.deps };
  console.log(`verify-local ${mode}: ${scope.files.length} changed file(s) since ${from.slice(0, 9)}${scope.docs ? ' (documentation only)' : ''}`);
  console.log(`  runs: service tests ${want.api ? 'yes' : 'no'}; browser specs ${want.web ? want.specs : 'none'}; audit ${want.audit ? 'yes' : 'no'}${withFirefox ? '; Firefox yes' : ''}`);
  let ok = run('whitespace', 'git', ['diff', '--check', from]);
  for (const file of scope.files.filter(f => /\.(mjs|js)$/.test(f) && existsSync(join(root, f)))) ok = run(`syntax ${file}`, process.execPath, ['--check', file]) && ok;
  ok = run('scope rules and gate', 'python3', ['scripts/test-ci-scope.py'], { env: { PYTHONDONTWRITEBYTECODE: '1' } }) && ok;
  if (want.api) ok = run('customer-api tests', process.execPath, ['--test'], { cwd: join(root, 'services/customer-api') }) && ok;
  if (want.web) {
    if (!existsSync(join(root, 'node_modules/@playwright'))) ok = run('install dependencies (once)', 'npm', ['ci', '--ignore-scripts']) && ok;
    if (!playwrightReady('chromium')) ok = run('install Chromium (once)', 'npx', ['playwright', 'install', 'chromium']) && ok;
    ok = run('build and bundle check', 'sh', ['-c', 'npm run build && cmp web.html dist/web.html && (cd dist && shasum -a 256 -c SHA256SUMS)']) && ok;
    const customer = readdirSync(join(root, 'tests')).filter(f => /^customer-[a-z0-9-]+\.spec\.mjs$/.test(f)).map(f => `tests/${f}`);
    ok = run(`Chromium specs (${want.specs === 'customer' ? 'workspace' : 'all'})`, 'npx', ['playwright', 'test', '--reporter=line', ...(want.specs === 'customer' ? customer : [])]) && ok;
    if (withFirefox) {
      if (!playwrightReady('firefox')) ok = run('install Firefox (once)', 'npx', ['playwright', 'install', 'firefox']) && ok;
      ok = run('Firefox specs', 'npx', ['playwright', 'test', '--reporter=line', ...(want.specs === 'customer' ? customer : []), '-g', FIREFOX_PATTERN], { env: { BROWSER: 'firefox' } }) && ok;
    }
  }
  if (want.audit) ok = run('npm audit', 'npm', ['audit', '--audit-level=high']) && ok;
  if (!ok) {
    console.error('\nverify-local: FAILED. Fix it before pushing.');
    process.exit(1);
  }
  if (clean()) writeFileSync(receipt(), JSON.stringify({ tree: treeId(), mode, at: new Date().toISOString() }));
  console.log(`\nverify-local: all checks passed${clean() ? ' (receipt recorded for this tree)' : ' (the working tree has uncommitted changes, so no receipt)'}.`);
}

main();
