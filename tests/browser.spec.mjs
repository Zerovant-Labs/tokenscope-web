import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';

const fixtures = JSON.parse(await readFile(new URL('./http-v1.json', import.meta.url), 'utf8'));
const evidence = JSON.parse(await readFile(new URL('./evidence-v1.json', import.meta.url), 'utf8'));
const profiles = JSON.parse(await readFile(new URL('./profile-v1.json', import.meta.url), 'utf8'));
const pageAsset = await readFile(new URL('../dist/web.html', import.meta.url));
const batchSpec = {
  config: { target_id: fixtures.batch.output.target_id, program_id: fixtures.batch.program_id },
  calls: [],
  checks: [],
};

// HTTP-1 fixture adapters. A string body is served byte for byte, so integers
// above 2^53-1 and saved sample digests survive the trip to the page.
async function serve(page, pattern, body, status = 200) {
  await page.route(pattern, route => route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}
const serveScan = (page, body, status) => serve(page, '**/api/scan**', body, status);
const serveBatch = (page, body, status) => serve(page, '**/api/sbf-run', body, status);

async function scan(page, body, status) {
  await serveScan(page, body, status);
  await page.goto('/');
  await page.locator('#inputBox').fill(fixtures.scan.input);
  await page.getByRole('button', { name: 'Scan Program' }).click();
  await expect(page.locator('#resultsWrap')).toBeVisible();
}

async function runBatch(page, body, status) {
  await serveBatch(page, body, status);
  await page.goto('/');
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  await page.getByRole('textbox', { name: 'GenericBatchSpec JSON' }).fill(JSON.stringify(batchSpec));
  await page.getByRole('button', { name: 'Run Spec in SVM' }).click();
  await expect(page.locator('#resultsWrap')).toBeVisible();
}

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  await page.route(url => url.origin !== origin, async route => {
    await route.fulfill({ contentType: 'text/css', body: '' });
  });
});

test('serves the generated page and exposes the initial scanner on mobile', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const root = await page.goto('/');
  const index = await request.get('/index.html');
  for (const response of [root, index]) {
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('text/html');
    expect(await response.body()).toEqual(pageAsset);
  }
  await expect(page).toHaveTitle('TokenScope — Evidence-based testing for Solana programs');
  await expect(page.getByRole('heading', { name: 'Program scanner' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Cluster', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan Program' })).toBeEnabled();
  await expect(page.locator('#resultsWrap')).toBeHidden();
  await expect(page.locator('#loadingBox')).toBeHidden();
  const fitsViewport = await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(fitsViewport).toBe(true);
  expect(errors).toEqual([]);
});

test('uses GET for an ID scan, shows loading and then renders the empty result', async ({ page }) => {
  let releaseResponse;
  const blocked = new Promise(resolve => { releaseResponse = resolve; });
  await page.route('**/api/scan?*', async route => {
    await blocked;
    await route.continue();
  });
  await page.goto('/');
  await page.locator('#inputBox').fill(fixtures.scan.input);
  await page.getByRole('combobox', { name: 'Cluster', exact: true }).selectOption('devnet');
  await page.getByRole('checkbox', { name: /Profile only/ }).check();
  const scan = page.getByRole('button', { name: 'Scan Program' });
  const scanRequest = page.waitForRequest(url => new URL(url.url()).pathname === '/api/scan');
  try {
    await scan.click();
    const request = await scanRequest;
    expect(request.method()).toBe('GET');
    expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual({
      input: fixtures.scan.input,
      cluster: 'devnet',
      profile_only: 'true',
    });
    await expect(scan).toBeDisabled();
    await expect(page.getByText('Fetching account, bytecode, and IDL from Solana RPC...')).toBeVisible();
    await expect(page.locator('#resultsWrap')).toBeHidden();
  } finally {
    releaseResponse();
  }
  await expect(page.locator('#banner')).toContainText(fixtures.scan.summary);
  await expect(page.getByText('No scored comparisons')).toBeVisible();
  await expect(scan).toBeEnabled();
  await expect(page.locator('#loadingBox')).toBeHidden();
  const shareUrl = new URL(page.url());
  expect(shareUrl.searchParams.get('input')).toBe(fixtures.scan.input);
  expect(shareUrl.searchParams.get('cluster')).toBe('devnet');
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(page.locator('#tabText')).toContainText('NOT_FOUND: ' + fixtures.scan.summary);
});

test('validates custom IDL JSON and submits it using the existing POST shape', async ({ page }) => {
  await page.goto('/');
  await page.locator('#inputBox').fill(fixtures.scan.input);
  await page.getByRole('button', { name: 'Attach Custom IDL' }).click();
  await page.locator('#customIdlInput').fill('{');
  await page.getByRole('button', { name: 'Scan Program' }).click();
  await expect(page.locator('#banner')).toContainText('Invalid Custom IDL JSON');
  const idl = { metadata: { name: 'mock-program' }, instructions: [] };
  await page.locator('#customIdlInput').fill(JSON.stringify(idl));
  const post = page.waitForRequest(request => new URL(request.url()).pathname === '/api/scan');
  await page.getByRole('button', { name: 'Scan Program' }).click();
  const request = await post;
  expect(request.method()).toBe('POST');
  expect(request.headers()['content-type']).toBe('application/json');
  expect(request.postDataJSON()).toEqual({
    input: fixtures.scan.input,
    cluster: null,
    profile_only: false,
    idl,
  });
  await expect(page.locator('#banner')).toContainText(fixtures.scan.summary);
});

test('renders a batch response and downloads the returned SARIF', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  await expect(page.getByRole('button', { name: 'Scan Program' })).toBeHidden();
  await page.getByRole('textbox', { name: 'GenericBatchSpec JSON' }).fill(JSON.stringify(batchSpec));
  await page.getByRole('combobox', { name: 'Spec Cluster' }).selectOption('devnet');
  const batch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/sbf-run');
  await page.getByRole('button', { name: 'Run Spec in SVM' }).click();
  const request = await batch;
  expect(request.method()).toBe('POST');
  expect(request.headers()['content-type']).toBe('application/json');
  expect(request.postDataJSON()).toEqual({ ...batchSpec, cluster: 'devnet' });
  await expect(page.getByText('NO CHECKS CONFIGURED')).toBeVisible();
  await expect(page.locator('#banner')).toContainText(fixtures.batch.output.target_id);
  await page.getByRole('button', { name: 'SARIF 2.1.0' }).click();
  await expect(page.locator('#tabSarif')).toContainText('2.1.0');
  const pendingDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download .sarif' }).click();
  const download = await pendingDownload;
  expect(download.suggestedFilename()).toBe('tokenscope-report.sarif.json');
  expect(JSON.parse(await readFile(await download.path(), 'utf8'))).toEqual(fixtures.batch.sarif);
});

test('renders the JSON batch error and restores the controls', async ({ page }) => {
  await page.route('**/api/sbf-run', route =>
    route.fulfill({ status: 400, json: fixtures.batchError }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  await page.getByRole('textbox', { name: 'GenericBatchSpec JSON' }).fill(JSON.stringify(batchSpec));
  const run = page.getByRole('button', { name: 'Run Spec in SVM' });
  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sbf-run');
  await run.click();
  expect((await response).status()).toBe(400);
  await expect(page.locator('#banner')).toContainText(fixtures.batchError.error);
  await expect(page.locator('#loadingBox')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Download .sarif' })).toBeHidden();
  await expect(run).toBeEnabled();
});

test('carries the SCAN-V1 samples unchanged from their manifest', () => {
  expect(Object.keys(fixtures.scanV1.samples)).toEqual(['profile', 'unknown', 'unscored']);
  for (const sample of Object.values(fixtures.scanV1.samples)) {
    expect(createHash('sha256').update(sample.body).digest('hex')).toBe(sample.sha256);
  }
});

for (const name of ['profile', 'unknown', 'unscored']) {
  test(`adapts the SCAN-V1 ${name} sample without inventing a score`, async ({ page }) => {
    const { body } = fixtures.scanV1.samples[name];
    await scan(page, body);
    await expect(page.locator('#banner')).toContainText(JSON.parse(body).summary);
    await expect(page.locator('#banner')).toContainText('N/A');
  });
}

test('accepts envelopes with optional fields omitted', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await scan(page, fixtures.sparseScan);
  await expect(page.locator('#banner')).toContainText(fixtures.sparseScan.summary);
  await runBatch(page, fixtures.sparseBatch);
  await expect(page.locator('#banner')).toContainText(fixtures.sparseBatch.output.target_id);
  expect(errors).toEqual([]);
});

test('shows provider text literally', async ({ page }) => {
  await scan(page, fixtures.hostileScan);
  await expect(page.locator('#banner')).toContainText(fixtures.hostileScan.summary);
  await expect(page.locator('#resultsWrap img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
});

test('delivers exact integer digits to the page', async ({ page }) => {
  await serveBatch(page, fixtures.exactBatchBody);
  await page.goto('/');
  const text = await page.evaluate(async () => (await fetch('/api/sbf-run', { method: 'POST' })).text());
  expect(text).toBe(fixtures.exactBatchBody);
  expect(text).toContain('18446744073709551615');
});

test('separates available capabilities from planned services', async ({ page }) => {
  await page.goto('/');
  const available = page.locator('#availableServices article');
  const planned = page.locator('#plannedServices article');
  await expect(available).toHaveCount(8);
  await expect(planned).toHaveCount(1);
  for (const tile of await available.all()) await expect(tile.getByText('Available', { exact: true })).toBeVisible();
  for (const tile of await planned.all()) {
    await expect(tile.getByText('Planned', { exact: true })).toBeVisible();
    await expect(tile.getByText('Available', { exact: true })).toHaveCount(0);
  }
  await expect(page.locator('#plannedServices a, #plannedServices button')).toHaveCount(0);
});

test('backs every headline figure with a source and offers a public contact', async ({ page }) => {
  await page.goto('/');
  const figures = page.locator('.facts li');
  await expect(figures).toHaveCount(4);
  for (const figure of await figures.all()) {
    await expect(figure.getByRole('link')).toHaveAttribute('href', /^https:\/\/github\.com\/Zerovant-Labs\//);
  }
  await expect(page.getByRole('link', { name: 'Open a project issue' }))
    .toHaveAttribute('href', 'https://github.com/Zerovant-Labs/tokenscope/issues');
  await expect(page.locator('body')).not.toContainText(/CAUGHT|SCORE 75|any program/i);
});

test('loads without a splash, canvas or running animation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test('renders a large batch incrementally', async ({ page }) => {
  const steps = Array.from({ length: 400 }, () => ({ status: 'ok', compute_units: 1, logs: ['log line'] }));
  await runBatch(page, { ...fixtures.sparseBatch, output: { target_id: 'large', steps, findings: [] } });
  const cards = page.locator('#tabVisual .card').filter({ hasText: 'SVM Runtime Logs' });
  await expect(cards).toHaveCount(25);
  await expect(page.locator('#tabVisual pre')).toHaveCount(0);
  for (const pane of ['#tabJson', '#tabText', '#tabSarif']) await expect(page.locator(pane)).toBeEmpty();
  await page.getByRole('button', { name: 'Show 25 more (375 not shown)' }).click();
  await expect(cards).toHaveCount(50);
  await cards.first().getByText('SVM Runtime Logs (1)').click();
  await expect(cards.first().locator('pre')).toHaveText('log line');
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(page.locator('#tabText')).toContainText('step 399 ');
});

test('keeps exact integers on screen, in exports and in requests', async ({ page }) => {
  await runBatch(page, fixtures.exactBatchBody);
  const visual = page.locator('#tabVisual');
  await expect(visual).toContainText('18446744073709551615 -> 9007199254740993');
  await expect(visual).toContainText('-18437736874454810622');
  await expect(visual).toContainText('escrow.recorded: 9007199254740993 -> 18446744073709551615');
  await page.getByRole('button', { name: 'JSON Report' }).click();
  await expect(page.locator('#tabJson')).toContainText('"before": 18446744073709551615');
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download .sarif' }).click();
  expect(await readFile(await (await pending).path(), 'utf8')).toContain('"total": 18446744073709551615');

  const spec = '{"config":{"program_id":"11111111111111111111111111111111","amount":18446744073709551615},"calls":[],"checks":[]}';
  await page.getByRole('textbox', { name: 'GenericBatchSpec JSON' }).fill(spec);
  const request = page.waitForRequest('**/api/sbf-run');
  await page.getByRole('button', { name: 'Run Spec in SVM' }).click();
  expect((await request).postData()).toBe(spec);
});

test('reports a non-JSON provider failure', async ({ page }) => {
  await serveScan(page, '<html>bad gateway</html>', 502);
  await page.goto('/');
  await page.locator('#inputBox').fill(fixtures.scan.input);
  await page.getByRole('button', { name: 'Scan Program' }).click();
  await expect(page.locator('#banner')).toContainText('HTTP 502: the response was not JSON');
  await expect(page.getByRole('button', { name: 'Scan Program' })).toBeEnabled();
});

const field = (page, name) => page.locator(`#tabVisual [data-field="${name}"]`);

test('presents observed program metadata and labels bytecode references', async ({ page }) => {
  const report = fixtures.metadata.upgradeable;
  await scan(page, report);
  await expect(field(page, 'Account type')).toContainText('devnet: Upgradeable program');
  await expect(field(page, 'Cluster')).toHaveText('devnet');
  await expect(field(page, 'Loader')).toContainText('BPF Upgradeable Loader');
  await expect(field(page, 'Program SHA-256')).toHaveText(report.program.elf_sha256);
  await expect(field(page, 'Upgrade authority')).toHaveText(report.program.upgrade_authority);
  await expect(field(page, 'Local SVM load')).toHaveText('Failed: mock verifier rejection');
  await expect(field(page, 'Token-2022 program key')).toHaveText('Found in the bytes');
  await expect(field(page, 'Resolvable accounts')).toHaveText('1 of 3');
  await expect(page.locator('#tabVisual')).toContainText('do not prove that the program uses them');
  await page.getByText('Instruction names (2)').click();
  await expect(page.locator('#tabVisual')).toContainText('deposit');
});

test('does not turn missing loader metadata into immutability', async ({ page }) => {
  await scan(page, fixtures.metadata.authorityUnknown);
  await expect(field(page, 'Upgrade authority')).toHaveAttribute('data-state', 'unknown');
  await expect(field(page, 'Deployment slot')).toHaveText('Unknown: not recorded');
  await expect(field(page, 'Local SVM load')).toHaveText('Not attempted');
  await expect(field(page, 'IDL summary')).toHaveText('None returned');
  await expect(field(page, 'IDL note')).toContainText('lookup failed');
  await expect(page.locator('#tabVisual')).toContainText('cluster coverage is partial');
  await expect(page.locator('#resultsWrap')).not.toContainText(/immutable\)|NO UPGRADE AUTHORITY/);
});

test('records a legacy loader as having no upgrade authority', async ({ page }) => {
  await scan(page, fixtures.scanV1.samples.profile.body);
  await expect(field(page, 'Upgrade authority')).toHaveText('None: this loader does not support upgrades');
  await expect(field(page, 'Token-2022 program key')).toHaveText('Not found in the bytes');
});

test('keeps account presence unknown after an RPC failure', async ({ page }) => {
  await scan(page, fixtures.scanV1.samples.unknown.body);
  await expect(field(page, 'Account type')).toHaveText('Unknown: the RPC lookup failed');
  await expect(field(page, 'Program profile')).toHaveText('Unavailable: no profile was returned');
  await expect(page.locator('#tabVisual')).toContainText('devnet RPC: mock timeout');
});

test('names a non-program account type and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await scan(page, fixtures.metadata.tokenMint);
  await expect(field(page, 'Account type')).toContainText('devnet: Token mint (token program TokenzQd');
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(page.locator('#tabText')).toContainText('Account type: devnet: Token mint');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

const card = page => page.locator('#comparisonCard');

test('scopes a fee score to the eligible recorded comparisons', async ({ page }) => {
  await scan(page, fixtures.comparison.scored);
  await expect(page.locator('.score-num')).toHaveText('75');
  await expect(page.locator('.score-label')).toHaveText('Fee score / 100 over 2 comparison(s)');
  await expect(card(page)).toContainText('2 of 4 recorded comparisons are eligible');
  await expect(card(page)).toContainText('are not assessed');
  await expect(card(page).locator('[data-outcome="ok"]')).toContainText('ELIGIBLE');
  await expect(card(page).locator('[data-outcome="rejected"]')).toContainText('NOT ELIGIBLE');
  await expect(card(page).locator('[data-outcome="mock-outcome"]')).toContainText('Unrecognized outcome; not counted');
  await expect(card(page)).toContainText('MOCK-FEE-MISMATCH');
  await expect(card(page)).toContainText('Not reached, so not compared: 1 instruction(s)');
  await expect(page.locator('#resultsWrap')).not.toContainText(/safety score|\bsafe\b|secure|passed/i);
});

test('keeps informational notes and inconclusive checks unscored', async ({ page }) => {
  await scan(page, fixtures.scanV1.samples.unscored.body);
  await expect(card(page)).toContainText('UNSCORED');
  await expect(card(page)).toContainText('Informational notes (no score deduction)');
  await expect(card(page).locator('[data-outcome="prefix-reverted"]')).toContainText('inconclusive');
  await expect(page.locator('.score-num')).toHaveText('N/A');
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(page.locator('#tabText')).toContainText('state: UNSCORED');
  await expect(page.locator('#tabText')).not.toContainText('score:');
});

for (const [name, body, state, reason] of [
  ['skipped checks', fixtures.comparison.skipped, 'SKIPPED', 'did not run'],
  ['a non-program', fixtures.metadata.tokenMint, 'UNSUPPORTED', 'programs only'],
  ['a failed lookup', fixtures.scanV1.samples.unknown.body, 'FAILED', 'RPC lookup failed'],
  ['an absent report', fixtures.scanV1.samples.profile.body, 'ABSENT', 'No comparison report'],
]) {
  test(`reports ${name} as ${state.toLowerCase()} evidence`, async ({ page }) => {
    await scan(page, body);
    await expect(card(page)).toContainText(state);
    await expect(card(page)).toContainText(reason);
    await expect(page.locator('.score-num')).toHaveText('N/A');
  });
}

test('says when a legacy score has no comparison records', async ({ page }) => {
  await scan(page, fixtures.comparison.legacy);
  await expect(page.locator('.score-label')).toHaveText('Fee score / 100, scope unknown');
  await expect(card(page)).toContainText('scored scope is unknown');
});

const viewer = page => page.locator('#evidenceView');
const artifact = (name, body) => ({ name, mimeType: 'application/json', buffer: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
async function openFiles(page, kind, ...files) {
  await page.getByLabel('Read as').selectOption(kind);
  await page.getByLabel('Open saved files').setInputFiles(files);
}
const sampleFile = name => artifact(`${name}.json`, evidence.samples[name].body);
// Records every request after load, so tests can show that import sends none.
async function openEvidence(page) {
  await page.goto('/', { waitUntil: 'networkidle' });
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  return requests;
}

test('carries the F01 samples unchanged from their manifest', () => {
  expect(Object.keys(evidence.samples)).toEqual(['campaign-v1', 'report-v1', 'batch-v1', 'legacy', 'missing', 'exact-amounts']);
  for (const sample of Object.values(evidence.samples)) {
    expect(createHash('sha256').update(sample.body).digest('hex')).toBe(sample.sha256);
  }
});

test('presents a saved batch with exact amounts and bounded claims', async ({ page }) => {
  const requests = await openEvidence(page);
  const sample = evidence.samples['batch-v1'];
  await openFiles(page, 'batch', artifact('batch-v1.json', sample.body));
  await expect(viewer(page).locator('[data-field="SHA-256 of file bytes"]')).toHaveText(sample.sha256);
  await expect(viewer(page).locator('[data-field="Batch ID"]')).toHaveText('synthetic-batch-v1');
  await expect(viewer(page)).toContainText('9007199254740993 -> 0');
  await expect(viewer(page)).toContainText('-9007199254740993');
  for (const status of ['OK', 'REVERTED', 'UNSUPPORTED', 'UNTESTED', 'FAILED', 'UNAVAILABLE']) {
    await expect(viewer(page).getByText(status, { exact: true })).toBeVisible();
  }
  await expect(viewer(page)).toContainText('No observation was recorded for this call.');
  await expect(viewer(page)).toContainText('does not carry its check list');
  await expect(viewer(page)).not.toContainText(/all checks (applied|passed)/i);
  await viewer(page).getByText('Original JSON').click();
  await expect(viewer(page).locator('pre.raw')).toContainText('"batch_id": "synthetic-batch-v1"');
  expect(requests).toEqual([]);
});

test('shows recorded privilege and invocation observations as text', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'batch', artifact('observed.json', evidence.observedBatch));
  await expect(viewer(page)).toContainText('mock signer escalation');
  await expect(viewer(page)).toContainText('caller (user) set_authority vault on vault: mock change');
  await expect(viewer(page)).toContainText('depth 2 <b>inner</b> MockInner: failed');
  await expect(viewer(page).getByText('CHECK COVERAGE UNKNOWN')).toBeVisible();
  await expect(viewer(page)).toContainText('Raw accounts after: not recorded.');
});

for (const [name, body, message] of [
  ['another kind', { kind: 'campaign', schema_version: 1 }, 'does not match the selected reader'],
  ['a newer schema', { kind: 'batch', schema_version: 2 }, 'unsupported or missing schema_version'],
  ['a wrong field type', { kind: 'batch', schema_version: 1, batch_id: 'x', target_id: 't', findings: [], steps: [{ status: 7 }] }, 'steps[0].status'],
  ['malformed JSON', '{', 'not valid UTF-8 JSON'],
]) {
  test(`rejects a batch file with ${name}`, async ({ page }) => {
    await openEvidence(page);
    await openFiles(page, 'batch', artifact('bad.json', body));
    await expect(page.locator('#evidenceError')).toContainText(message);
    await expect(viewer(page)).toBeEmpty();
  });
}

test('lists saved campaigns, reports and batches by identity without executing', async ({ page }) => {
  const requests = await openEvidence(page);
  await openFiles(page, 'campaign', sampleFile('campaign-v1'), sampleFile('exact-amounts'), sampleFile('legacy'));
  await openFiles(page, 'report', sampleFile('report-v1'));
  await openFiles(page, 'redacted_campaign_report', sampleFile('missing'));
  await openFiles(page, 'batch', sampleFile('batch-v1'));
  const list = page.locator('#evidenceList');
  await expect(list.locator('.finding')).toHaveCount(6);
  await expect(list).toContainText('cp_5ed8c97d1eee2837 · synthetic-generic-v1 · seed 18446744073709551615 · 1 pass');
  await expect(list).toContainText('target redacted · seed redacted');
  await list.locator('.finding').filter({ hasText: 'exact-amounts.json' }).getByRole('button', { name: 'Open' }).click();
  await expect(viewer(page).locator('[data-field="Seed"]')).toHaveText('18446744073709551615');
  await expect(viewer(page).locator('[data-field="SHA-256 of file bytes"]')).toHaveText(evidence.samples['exact-amounts'].sha256);
  await list.locator('.finding').filter({ hasText: 'batch-v1.json' }).getByRole('button', { name: 'Remove' }).click();
  await expect(list.locator('.finding')).toHaveCount(5);
  await expect(viewer(page)).toBeEmpty();
  expect(requests).toEqual([]);
});

test('keeps one entry per file and reports each rejected file', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'campaign', sampleFile('campaign-v1'), sampleFile('campaign-v1'), sampleFile('batch-v1'),
    artifact('outcome.json', { schema_version: 1, id: 'x', target: 't', seed: 0, runs: [{ scenario: {}, scenario_id: 's', outcome: 'safe', findings: [] }] }));
  await expect(page.locator('#evidenceList .finding')).toHaveCount(1);
  await expect(page.locator('#evidenceError')).toContainText('batch-v1.json: Invalid artifact: the declared kind');
  await expect(page.locator('#evidenceError')).toContainText('outcome.json: Invalid artifact: runs[0].outcome');
});

const openSample = async (page, kind, name) => {
  await openEvidence(page);
  await openFiles(page, kind, sampleFile(name));
};
const scenarios = page => viewer(page).locator('.card').filter({ has: page.getByRole('heading', { name: 'Scenarios' }) });
const run = (page, index) => scenarios(page).locator('.items > details').nth(index);
const value = (page, name) => viewer(page).locator(`[data-field="${name}"]`);

test('filters ordered campaign runs and keeps unknown counts visible', async ({ page }) => {
  await openSample(page, 'campaign', 'legacy');
  for (const [name, count] of [['held', '0'], ['unavailable', '1'], ['failed', '2'], ['observed', '3'], ['redacted', '0']]) {
    await expect(value(page, name).first()).toHaveText(count);
  }
  await expect(scenarios(page).locator('.items > details')).toHaveCount(3);
  await page.getByLabel('Filter by status').selectOption('failed');
  await expect(scenarios(page)).toContainText('2 of 3 run(s) shown, in source order');
  await page.getByLabel('Filter by scenario').fill('control');
  await expect(scenarios(page)).toContainText('0 of 3 run(s) shown');
  await page.getByLabel('Filter by status').selectOption('');
  await run(page, 0).locator('summary').first().click();
  await expect(value(page, 'Scenario ID')).toHaveText('sc_18483a733e61e886');
  await expect(value(page, 'Applicable verdicts')).toHaveText('Unknown');
  await expect(value(page, 'Completeness')).toHaveText('Unknown');
  await expect(value(page, 'Satisfaction')).toHaveText('Unknown');
  await expect(value(page, 'Transfer fee')).toHaveText('None configured');
});

test('shows required property coverage and exact scenario quantities', async ({ page }) => {
  await openSample(page, 'campaign', 'campaign-v1');
  await run(page, 0).locator('summary').first().click();
  await expect(value(page, 'INV-ACCT-001 (tokenscope-framework/escrow/v1)')).toContainText('Complete · Satisfied · required 1: held 1, violated 0');
  await expect(value(page, 'Status').first()).toHaveText('held');
  await openFiles(page, 'campaign', sampleFile('exact-amounts'));
  await run(page, 0).locator('summary').first().click();
  await expect(value(page, 'Scenario seed')).toHaveText('18446744073709551615');
  await expect(run(page, 0)).toContainText('"amount":9007199254740993');
});

test('keeps redacted and report-only run evidence bounded', async ({ page }) => {
  await openSample(page, 'redacted_campaign_report', 'missing');
  await run(page, 2).locator('summary').first().click();
  await expect(value(page, 'Setup error')).toHaveText('redacted');
  await expect(value(page, 'Trace')).toHaveText('absent');
  await openFiles(page, 'report', sampleFile('report-v1'));
  await expect(value(page, 'unavailable').last()).toHaveText('1');
  await expect(viewer(page)).toContainText('Traces stay in its source campaign.');
});

const openStep = async (page, index = 0) => {
  await run(page, index).locator('summary').first().click();
  await run(page, index).getByText(/^Step 0 ·/).click();
};

test('presents a saved escrow trace with its recorded snapshots', async ({ page }) => {
  await openSample(page, 'campaign', 'campaign-v1');
  await openStep(page);
  await expect(viewer(page)).toContainText('Execution Trace (escrow observations)');
  await expect(viewer(page).getByRole('row', { name: /^vault_withheld 0 1$/ })).toBeVisible();
  await expect(viewer(page).getByRole('row', { name: /^mint_paused not recorded not recorded$/ })).toBeVisible();
  await expect(viewer(page)).toContainText('Raw accounts before: not recorded.');
  await viewer(page).getByText('SVM Runtime Logs (7)').click();
  await expect(viewer(page).locator('pre.raw')).toContainText('invoke [2]');
  await expect(viewer(page)).not.toContainText('Observed invocations');
});

test('reads generic observations without fabricating escrow metrics', async ({ page }) => {
  await openSample(page, 'campaign', 'exact-amounts');
  await openStep(page);
  await expect(viewer(page)).toContainText('Execution Trace (generic observations)');
  await expect(viewer(page)).toContainText('-170141183460469231731687303715884105727');
  await expect(viewer(page)).toContainText('No privilege changes or invocations recorded.');
  await expect(viewer(page)).not.toContainText(/Escrow field|vault_amount/);
  await viewer(page).getByText('Raw accounts before (1)').click();
  await expect(viewer(page)).toContainText('total 18446744073709551615 lamports');
});

test('keeps a missing trace distinct from an empty one', async ({ page }) => {
  await openEvidence(page);
  const campaign = JSON.parse(evidence.samples['campaign-v1'].body);
  campaign.runs[0].trace = null;
  await openFiles(page, 'campaign', artifact('untraced.json', campaign));
  await run(page, 0).locator('summary').first().click();
  await expect(value(page, 'Trace')).toHaveText('missing');
  await expect(value(page, 'Completeness')).toHaveText('Unknown');
  await expect(viewer(page)).not.toContainText('Execution Trace');
});

test('details findings by stable identity without inferring exploitability', async ({ page }) => {
  await openSample(page, 'campaign', 'legacy');
  const campaign = JSON.parse(evidence.samples.legacy.body);
  const all = campaign.runs.flatMap(r => r.findings);
  await expect(viewer(page).getByRole('heading', { name: `Findings (${all.length})` })).toBeVisible();
  await viewer(page).getByText(all[0].id).click();
  await expect(value(page, 'Finding ID')).toHaveText(all[0].id);
  await expect(value(page, 'Property')).toHaveText(all[0].invariant_id);
  await expect(value(page, 'Definition version')).toHaveText('Unknown');
  await expect(value(page, 'Observed')).toHaveText(all[0].observed);
  await expect(value(page, 'Review status')).toHaveText('Not recorded in this artifact');
  await expect(viewer(page)).toContainText('not proof of exploitability');
  await expect(viewer(page).getByRole('row', { name: /vault_amount .* 0 980/ })).toBeVisible();
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  await expect(viewer(page)).toContainText('does not show that every property was checked');
});

test('shows versioned declarations without turning them into results', async ({ page }) => {
  expect(createHash('sha256').update(profiles.issuerPolicy.body).digest('hex')).toBe(profiles.issuerPolicy.sha256);
  const requests = await openEvidence(page);
  await openFiles(page, 'compatibility_profile', artifact('profile.json', profiles.declaration));
  await expect(value(page, 'Profile')).toHaveText('synthetic-custody@1');
  await expect(value(page, 'Runtime')).toHaveText('synthetic-runtime 1');
  await expect(value(page, 'Expires (exclusive)')).toHaveText('2030-03-17T17:46:40.000Z');
  await expect(viewer(page)).toContainText('batch transfers: This scope covers single transfers.');
  await expect(viewer(page)).toContainText('It is not a result.');
  await openFiles(page, 'issuer_policy_profile', artifact('policy.json', profiles.issuerPolicy.body));
  await expect(viewer(page)).toContainText('PermanentDelegate: prohibited');
  await expect(viewer(page)).toContainText('not a result');
  expect(requests).toEqual([]);
});

test('reports required property status with reasons and missing evidence', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'campaign_property_catalog', artifact('catalog.json', profiles.catalog));
  await viewer(page).getByText(/^Run 0 ·/).click();
  await expect(viewer(page)).toContainText('required 3: held 1, violated 0, permitted exclusion 0, inapplicable not permitted 1, missing 1, unknown 0 · observed 2');
  await expect(viewer(page)).toContainText('mock precondition unmet');
  await expect(viewer(page)).toContainText('observation_missing · observation missing');
  await viewer(page).getByText(/^Run 1 ·/).click();
  await expect(viewer(page)).toContainText('missing evidence: setup_trace_absent');
  const broken = structuredClone(profiles.catalog);
  broken.runs[0].properties.value[0].counts.held = 3;
  await openFiles(page, 'campaign_property_catalog', artifact('broken.json', broken));
  await expect(page.locator('#evidenceError')).toContainText('counts do not add up to required');
});

test('lists the pinned extension matrix on request', async ({ page }) => {
  await page.goto('/');
  await page.getByText('All 28 extensions').click();
  await expect(page.locator('#matrix tbody tr')).toHaveCount(25);
  await page.locator('#matrix').getByRole('button').click();
  await expect(page.locator('#matrix tbody tr')).toHaveCount(28);
  await expect(page.locator('#matrix')).toContainText('PermissionedBurnUnsupported');
  for (const name of ['TokenMetadata', 'TokenGroup', 'TokenGroupMember']) {
    await expect(page.locator('#matrix')).toContainText(`${name}Supported`);
  }
  await expect(page.locator('#matrix')).toContainText('ConfidentialMintBurnUnsupported');
});

const reportFile = (name, report = profiles.reports[name]) => artifact(`${name}.json`, report);

test('presents all six scoped dispositions with identity and validity', async ({ page }) => {
  const requests = await openEvidence(page);
  await openFiles(page, 'compatibility_report', ...Object.keys(profiles.reports).map(name => reportFile(name)));
  const list = page.locator('#evidenceList');
  await expect(list).toContainText('verified 1 · restricted 1 · unsupported 1 · untested 1 · inconclusive 1 · failed 1');
  for (const name of Object.keys(profiles.reports)) {
    await list.locator('.finding').filter({ hasText: `${name}.json` }).getByRole('button', { name: 'Open' }).click();
    await expect(value(page, 'Disposition')).toHaveText(name);
    await expect(value(page, 'Runtime')).toHaveText('synthetic-runtime 1');
    await expect(value(page, 'Program ELF SHA-256')).toHaveText('a'.repeat(64));
    await expect(value(page, 'Validity now')).toHaveText('Within its validity window');
    await expect(viewer(page)).toContainText('not a general safety statement');
    await expect(viewer(page)).not.toContainText(/score|\/ ?100/i);
  }
  await expect(viewer(page)).toContainText('Required Property Status');
  expect(requests).toEqual([]);
});

test('warns about expiry and rejects unsupported dispositions', async ({ page }) => {
  await openEvidence(page);
  const expired = structuredClone(profiles.reports.verified);
  expired.profile.validity.expires_at = 1750000000;
  expired.assessment.assessed_at = 1720000000;
  await openFiles(page, 'compatibility_report', reportFile('expired', expired));
  await expect(value(page, 'Validity now')).toHaveText('Expired');
  await expect(viewer(page)).toContainText('Do not treat this recorded disposition as current.');
  const overstated = structuredClone(profiles.reports.inconclusive);
  overstated.assessment.disposition = 'verified';
  await openFiles(page, 'compatibility_report', reportFile('overstated', overstated));
  await expect(page.locator('#evidenceError')).toContainText('disposition does not follow');
});

/* ---- V08 G4 and G5 -------------------------------------------------- */
// The nine artifacts of Master PR #47, rebuilt byte for byte from the F01 samples.
const sortedJson = v => Array.isArray(v) ? `[${v.map(sortedJson)}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${sortedJson(v[k])}`)}}` : JSON.stringify(v);
function editedControl(change) {
  const data = JSON.parse(evidence.samples['campaign-v1'].body);
  change(data.runs[0].trace.required_property_evidence, data.runs[0].trace);
  return sortedJson(data);
}
const outcome = (status, permitted) => editedControl(ledger => {
  ledger.properties[0].positions[0].outcome = status;
  ledger.properties[0].allow_inapplicable = permitted;
});
const synthetic = { status: 'inapplicable', reason: 'synthetic' };
const v08 = [
  // name, bytes, sha256 prefix, run status, completeness, satisfaction, position line
  ['held', evidence.samples['campaign-v1'].body, 'ef4ed57281d4d24c', 'held', 'Complete', 'Satisfied', 'step 0: held'],
  ['violated-position', outcome({ status: 'violated', observed: 'synthetic' }, false), 'e4cc2f9fbe93ecba', 'held', 'Complete', 'Violated', 'step 0: violated (synthetic)'],
  ['missing-position', outcome({ status: 'missing' }, false), 'd184eda427d8b54e', 'held', 'Incomplete', 'Unknown', 'step 0: missing'],
  ['unknown-position', outcome({ status: 'unknown', reason: 'synthetic' }, false), 'd980b14b716c7889', 'held', 'Incomplete', 'Unknown', 'step 0: unknown (synthetic)'],
  ['inapplicable-not-permitted', outcome(synthetic, false), '76e7009de37ec20d', 'held', 'Incomplete', 'Unknown', 'step 0: inapplicable, not permitted (synthetic)'],
  ['inapplicable-excluded', outcome(synthetic, true), 'c2fc2ce6e4c82a67', 'held', 'Complete', 'Unknown: no applicable position', 'step 0: permitted exclusion (synthetic)'],
  ['stale-digest', editedControl(ledger => { ledger.observation_sha256 = '0'.repeat(64); }), '89f19dede8d40b29', 'unavailable', 'Unavailable', 'Unavailable', null],
  ['none-applicable', evidence.samples['exact-amounts'].body, 'b2302e8d50ece0b4', 'untested', 'Unknown', 'Unknown', null],
  ['unrecorded', evidence.samples.legacy.body, 'b69b2291ab1d8f5a', 'unavailable', 'Unknown', 'Unknown', null],
];

async function openRun(page, body) {
  await openEvidence(page);
  await openFiles(page, 'campaign', artifact('v08.json', body));
  await run(page, 0).locator('summary').first().click();
}

for (const [name, body, prefix, status, complete, satisfied, position] of v08) {
  test(`V08 ${name}: separates binding, completeness and satisfaction`, async ({ page }) => {
    expect(createHash('sha256').update(body).digest('hex').slice(0, 16)).toBe(prefix);
    await openRun(page, body);
    await expect(value(page, 'Status').first()).toHaveText(status);
    await expect(value(page, 'Completeness')).toHaveText(complete);
    await expect(value(page, 'Satisfaction')).toHaveText(satisfied);
    if (position) await expect(viewer(page).getByText(position, { exact: true })).toBeVisible();
    if (name === 'stale-digest') {
      await expect(value(page, 'Evidence binding')).toHaveText('Invalid: stale or mismatched observations');
      await expect(value(page, 'held')).toHaveText('0');
      await expect(run(page, 0)).not.toContainText(/\bheld\b/);
    }
  });
}

for (const [name, change] of [
  ['an observation edited after the ledger was recorded', (ledger, trace) => { trace.steps[0].compute_units += 1; }],
  ['a ledger moved from other observations', (ledger, trace) => { trace.accounts[0].label = 'other'; }],
  ['changed provenance', (ledger, trace) => { trace.provenance.runtime_dependency_lock_sha256 = 'a'.repeat(64); }],
]) {
  test(`withholds verdicts for ${name}`, async ({ page }) => {
    await openRun(page, editedControl(change));
    await expect(value(page, 'Evidence binding')).toHaveText('Invalid: stale or mismatched observations');
    await expect(value(page, 'Status').first()).toHaveText('unavailable');
    await expect(run(page, 0)).not.toContainText(/step 0: held|Satisfied/);
  });
}

test('verifies the binding when observations use fields outside the escrow control', async ({ page }) => {
  // Fields the digest ignores must not break it; fields it cannot reproduce must not pass.
  await openRun(page, editedControl(ledger => { ledger.unrecorded_note = 'ignored'; }));
  await expect(value(page, 'Evidence binding')).toHaveText('Verified: the observation digest matches');
  await openRun(page, editedControl((ledger, trace) => {
    trace.steps[0].observation = { state_deltas: [{ var_name: 'v', contract: 'c', before: 1.5, after: 2 }] };
  }));
  await expect(value(page, 'Evidence binding')).toHaveText('Unavailable: the binding cannot be checked');
  await expect(value(page, 'Status').first()).toHaveText('unavailable');
});

test('counts completeness and satisfaction separately across a campaign', async ({ page }) => {
  await openRun(page, v08[1][1]);
  await expect(value(page, 'complete')).toHaveText('1');
  await expect(value(page, 'violated').first()).toHaveText('1');
  await expect(value(page, 'satisfied')).toHaveText('0');
});

test('WEB10: separates catalog completeness and rejects inconsistent catalogs', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'campaign_property_catalog', artifact('catalog.json', profiles.catalog));
  await viewer(page).getByText(/^Run 0 ·/).click();
  await expect(viewer(page)).toContainText('Completeness: Incomplete · Satisfaction: Unknown');
  await expect(viewer(page)).toContainText('permitted exclusion 0, inapplicable not permitted 1, missing 1');
  await expect(viewer(page)).toContainText('cannot recompute their digest');
  for (const [change, message] of [
    [c => { c.runs[0].properties.value[0].positions[1].excluded = true; }, 'exclusion is not permitted'],
    [c => { c.runs[0].properties.value[0].positions[0].outcome = { status: 'violated' }; }, 'counts disagree with its positions'],
    [c => { c.runs[0].evidence_gap = 'observation_digest_mismatch'; }, 'despite observation_digest_mismatch'],
  ]) {
    const broken = structuredClone(profiles.catalog);
    change(broken);
    await openFiles(page, 'campaign_property_catalog', artifact('broken.json', broken));
    await expect(page.locator('#evidenceError')).toContainText(message);
  }
});

function reportWithCatalog(status) {
  const report = structuredClone(profiles.reports.verified);
  const required = report.profile.required_properties[0];
  const catalog = structuredClone(profiles.catalog);
  const counts = { required: 1, observed: 1, held: 0, violated: 0, inapplicable: 0, missing: 0, unknown: 0, excluded: 0 };
  counts[status] = 1;
  catalog.runs = [{ ...catalog.runs[0], scenario_id: report.profile.scope.scenario_ids[0],
    properties: { state: 'observed', value: [{ property: required.property, allow_inapplicable: false, counts,
      positions: [{ step_index: required.positions[0], applicability: 'applicable', outcome: { status }, observation: { state: 'observed' }, excluded: false }] }] } }];
  report.catalog = catalog;
  return report;
}

test('WEB11: rejects a satisfied report that its catalog does not support', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'compatibility_report', artifact('supported.json', reportWithCatalog('held')));
  await expect(value(page, 'Disposition')).toHaveText('verified');
  await expect(viewer(page)).toContainText('Required Property Status');
  for (const status of ['violated', 'missing', 'unknown', 'inapplicable']) {
    await openFiles(page, 'compatibility_report', artifact(`${status}.json`, reportWithCatalog(status)));
    await expect(page.locator('#evidenceError')).toContainText(`${status}.json: Invalid artifact: the property catalog does not support`);
  }
  await openFiles(page, 'compatibility_report', artifact('bare.json', profiles.reports.verified));
  await expect(viewer(page)).toContainText('cannot check the disposition against property evidence');
});

const sha = body => createHash('sha256').update(body).digest('hex');
const downloaded = async (page, name) => {
  const pending = page.waitForEvent('download');
  await viewer(page).getByRole('button', { name }).first().click();
  return readFile(await (await pending).path(), 'utf8');
};
const exportsByKind = {
  text_report: ['report.txt', 'campaign cp_1 <img src=x onerror="window.__injected=1">\n'],
  markdown_report: ['report.md', '# Report\r\n[link](javascript:alert(1)) <script>window.__injected=1</script>\r\n'],
  junit_report: ['junit.xml', '<?xml version="1.0"?><testsuites><testsuite name="t" tests="3" failures="1" errors="0" skipped="1"/></testsuites>'],
  sarif: ['report.sarif', '{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"TokenScope"}},"results":[{"ruleId":"INV-ACCT-001","level":"error","message":{"text":"mock result"}}]}]}'],
};

test('reads saved report exports as text and downloads the original bytes', async ({ page }) => {
  const requests = await openEvidence(page);
  for (const [kind, [name, body]] of Object.entries(exportsByKind)) {
    await openFiles(page, kind, artifact(name, body));
    await expect(value(page, 'SHA-256 of file bytes')).toHaveText(sha(body));
    await expect(value(page, 'Redaction')).toContainText('treat it as private');
    await expect(value(page, 'Checksum check')).toContainText('Not compared');
    expect(await downloaded(page, 'Download original')).toBe(body);
  }
  await expect(viewer(page)).toContainText('error INV-ACCT-001: mock result');
  await openFiles(page, 'junit_report', artifact('junit.xml', exportsByKind.junit_report[1]));
  await expect(viewer(page)).toContainText('name t · tests 3 · failures 1 · errors 0 · skipped 1');
  await openFiles(page, 'markdown_report', artifact('report.md', exportsByKind.markdown_report[1]));
  await expect(viewer(page).locator('pre').first()).toContainText('<script>');
  await expect(viewer(page).locator('a, img, script')).toHaveCount(0);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
  await openFiles(page, 'junit_report', artifact('dtd.xml', '<!DOCTYPE x [<!ENTITY a "b">]><testsuites/>'));
  await expect(page.locator('#evidenceError')).toContainText('document type declarations are not accepted');
  expect(requests.filter(url => !url.startsWith('blob:'))).toEqual([]);
});

function evidencePackage(audience, names, change = () => {}) {
  const entries = names.map(name => {
    const { kind, body } = evidence.samples[name];
    return { name: `${name}.json`, kind, redaction: kind === 'redacted_campaign_report' ? 'redacted' : 'source_as_saved',
      byte_count: Buffer.byteLength(body), sha256: sha(body), source_json: body };
  });
  const data = { kind: 'portable_evidence', schema_version: 1, audience, entries };
  change(data);
  const body = JSON.stringify(data);
  return { body, digest: sha(body), file: artifact('package.json', body) };
}

test('opens a portable package only with its trusted digest and private access', async ({ page }) => {
  await openEvidence(page);
  const pack = evidencePackage('private', ['campaign-v1', 'missing']);
  const error = page.locator('#evidenceError');
  await openFiles(page, 'portable_evidence', pack.file);
  await expect(error).toContainText('enter the trusted SHA-256');
  await page.getByLabel('Expected SHA-256').fill('0'.repeat(64));
  await openFiles(page, 'portable_evidence', pack.file);
  await expect(error).toContainText('does not match the expected SHA-256');
  await page.getByLabel('Expected SHA-256').fill(pack.digest);
  await openFiles(page, 'portable_evidence', pack.file);
  await expect(error).toContainText('this package is private');
  await page.getByLabel(/authorized to open private evidence/).check();
  await openFiles(page, 'portable_evidence', pack.file);
  await expect(value(page, 'Checksum check')).toHaveText('Matches the expected SHA-256');
  await expect(value(page, 'Redaction')).toContainText('unredacted');
  expect(await downloaded(page, 'Download')).toBeTruthy();
  await viewer(page).locator('.finding').filter({ hasText: 'campaign-v1.json' }).getByRole('button', { name: 'Open' }).click();
  await expect(value(page, 'Campaign ID')).toHaveText('cp_1c24c9e2fade991e');
});

for (const [name, audience, change, message] of [
  ['an altered member', 'private', d => { d.entries[0].source_json += ' '; }, 'does not match its manifest'],
  ['private sources in a shareable package', 'shareable', () => {}, 'redaction conflicts'],
  ['a path as a member name', 'private', d => { d.entries[0].name = '../x'; }, 'invalid or duplicate member name'],
]) {
  test(`rejects a package with ${name}`, async ({ page }) => {
    await openEvidence(page);
    const pack = evidencePackage(audience, ['campaign-v1'], change);
    await page.getByLabel('Expected SHA-256').fill(pack.digest);
    await page.getByLabel(/authorized to open private evidence/).check();
    await openFiles(page, 'portable_evidence', pack.file);
    await expect(page.locator('#evidenceError')).toContainText(message);
    await expect(viewer(page)).toBeEmpty();
  });
}

// Framework corpus cases at df4d6e0, byte for byte, with their published digests.
const corpus = {
  corrected: { sha256: 'c09e8d127b9dc6cfad66224b9d4d351a8f1fd98d7dd9dae97fe3601d2b7f1366', body: "{\n  \"schema_version\": 1,\n  \"id\": \"rc_887f80cfe420065b\",\n  \"description\": \"Same minimized scenario on the corrected escrow must keep passing\",\n  \"scenario\": {\n    \"schema_version\": 1,\n    \"name\": \"noisy-min\",\n    \"seed\": 12,\n    \"target\": \"demo-escrow-corrected\",\n    \"mint\": {\n      \"decimals\": 0,\n      \"transfer_fee\": {\n        \"basis_points\": 1,\n        \"maximum_fee\": 1\n      }\n    },\n    \"initial_balance\": 1,\n    \"actions\": [\n      {\n        \"kind\": \"deposit\",\n        \"amount\": 1\n      }\n    ]\n  },\n  \"expect\": {\n    \"outcome\": \"pass\",\n    \"violated\": []\n  }\n}\n" },
  vulnerable: { sha256: '73f8e4788034a92016da6aa4353268b98811b98bf4f97ce4488368cf1ac30109', body: "{\n  \"schema_version\": 1,\n  \"id\": \"rc_57eb493188fffb5c\",\n  \"description\": \"Minimized transfer-fee accounting bug: 1 unit at 1 bp (fee rounds up to 1) is credited as 1 but nothing arrives\",\n  \"scenario\": {\n    \"schema_version\": 1,\n    \"name\": \"noisy-min\",\n    \"seed\": 12,\n    \"target\": \"demo-escrow-vulnerable\",\n    \"mint\": {\n      \"decimals\": 0,\n      \"transfer_fee\": {\n        \"basis_points\": 1,\n        \"maximum_fee\": 1\n      }\n    },\n    \"initial_balance\": 1,\n    \"actions\": [\n      {\n        \"kind\": \"deposit\",\n        \"amount\": 1\n      }\n    ]\n  },\n  \"expect\": {\n    \"outcome\": \"invariant_violation\",\n    \"violated\": [\n      \"INV-ACCT-001\",\n      \"INV-SOLV-001\"\n    ]\n  }\n}\n" },
};
const caseFile = name => artifact(`${name}.json`, corpus[name].body);

test('browses corpus cases and reports only recorded results', async ({ page }) => {
  for (const item of Object.values(corpus)) expect(sha(item.body)).toBe(item.sha256);
  const requests = await openEvidence(page);
  await openFiles(page, 'corpus_case', caseFile('vulnerable'), caseFile('corrected'));
  await expect(page.locator('#evidenceList .finding')).toHaveCount(2);
  await expect(value(page, 'Case ID')).toHaveText('rc_887f80cfe420065b');
  await expect(value(page, 'SHA-256 of file bytes')).toHaveText(corpus.corrected.sha256);
  await expect(viewer(page)).toContainText('this page does not replay cases');
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  await page.locator('#evidenceList .finding').filter({ hasText: 'corrected.json' }).getByRole('button', { name: 'Open' }).click();
  await expect(value(page, 'Comparison')).toHaveText('MATCHES');
  expect(requests).toEqual([]);
});

test('separates matching, differing and incomparable corpus results', async ({ page }) => {
  await openEvidence(page);
  const item = JSON.parse(corpus.corrected.body);
  const campaign = JSON.parse(evidence.samples['campaign-v1'].body);
  campaign.runs[0].scenario = item.scenario;
  await openFiles(page, 'campaign', artifact('recorded.json', campaign));
  await openFiles(page, 'corpus_case', caseFile('corrected'));
  await expect(value(page, 'Comparison')).toHaveText('MATCHES');
  await expect(value(page, 'Recorded violations')).toHaveText('None recorded');
  await openFiles(page, 'corpus_case', artifact('expects-more.json', { ...item, expect: { outcome: 'invariant_violation', violated: ['INV-ACCT-001'] } }));
  await expect(value(page, 'Comparison')).toHaveText('DIFFERS');
  await openFiles(page, 'corpus_case', artifact('other-scenario.json', { ...item, scenario: { ...item.scenario, initial_balance: 2 } }));
  await expect(value(page, 'Comparison')).toHaveText('NOT COMPARABLE');
  await openFiles(page, 'corpus_case', artifact('bad-id.json', { ...item, id: 'rc_nope' }));
  await expect(page.locator('#evidenceError')).toContainText('case id must be rc_');
});

// A campaign with the full recorded identity the comparison requires.
function identifiedCampaign(change = () => {}) {
  const data = JSON.parse(evidence.samples['campaign-v1'].body);
  const trace = data.runs[0].trace;
  trace.provenance.runtime_dependency_lock_sha256 = 'a'.repeat(64);
  // The edited provenance would leave the recorded ledger stale.
  delete trace.required_property_evidence;
  const observed = value => ({ state: 'observed', value });
  trace.environment = { schema_version: 1, adapter_name: 'mock', adapter_version: '1', framework_version: '1',
    producer_revision: observed('r1'), host_os: 'linux', host_arch: 'x86_64', max_scenario_actions: 16,
    runtime: observed({ name: 'mock-svm', version: '1', features: [], max_step_compute_units: observed(1400000) }),
    profile: { state: 'absent' }, no_adapter_config: true };
  change(trace, data);
  return data;
}
async function compare(page, kind, left, right) {
  await openEvidence(page);
  await openFiles(page, kind, artifact('left.json', left), artifact('right.json', right));
  await page.getByRole('button', { name: 'Compare' }).click();
}

test('lists changes between comparable saved campaigns', async ({ page }) => {
  await compare(page, 'campaign', identifiedCampaign(), identifiedCampaign(trace => {
    trace.steps[0].compute_units = 9999;
    trace.has_applicable_verdicts = null;
  }));
  await expect(value(page, 'Eligibility')).toHaveText('eligible');
  await expect(viewer(page).getByRole('row', { name: /0 0 compute_units \d+ 9999/ })).toBeVisible();
  await expect(viewer(page).getByRole('row', { name: /has_applicable_verdicts true unknown/ })).toBeVisible();
});

for (const [name, change, state, field] of [
  ['a different runtime', t => { t.environment.runtime.value.version = '2'; }, 'incompatible', 'runtime'],
  ['unknown producer identity', t => { delete t.environment; }, 'unavailable', 'producer_revision'],
  ['another program binary', t => { t.provenance.program_elf_sha256 = { p: 'b'.repeat(64) }; }, 'incompatible', 'program_elfs'],
]) {
  test(`withholds measurements for ${name}`, async ({ page }) => {
    await compare(page, 'campaign', identifiedCampaign(), identifiedCampaign(t => { change(t); t.steps[0].compute_units = 1; }));
    await expect(value(page, 'Eligibility')).toHaveText(state);
    await expect(viewer(page)).toContainText(`run 0: ${field} is ${state}`);
    await expect(viewer(page)).toContainText('Measurements are not compared');
    await expect(viewer(page).getByRole('table')).toHaveCount(0);
  });
}

test('never compares compatibility reports, whose identity cannot be established', async ({ page }) => {
  const passed = structuredClone(profiles.reports.verified);
  const failed = structuredClone(profiles.reports.failed);
  failed.catalog = null;
  await compare(page, 'compatibility_report', passed, failed);
  await expect(value(page, 'Eligibility')).toHaveText('unavailable');
  await expect(viewer(page)).toContainText('authoritative_identity is unavailable');
  await expect(viewer(page)).toContainText('Measurements are not compared');
  await expect(viewer(page).getByRole('table')).toHaveCount(0);
  const old = structuredClone(passed);
  old.profile.validity.expires_at = 1750000001;
  await compare(page, 'compatibility_report', passed, old);
  await expect(value(page, 'Freshness')).toContainText('Stale');
  const other = structuredClone(passed);
  other.profile.runtime.version = '2';
  await compare(page, 'compatibility_report', passed, other);
  await expect(value(page, 'Eligibility')).toHaveText('incompatible');
});

test('keeps redacted reports and mixed kinds out of measurement comparison', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const redacted = JSON.parse(evidence.samples.missing.body);
  await compare(page, 'redacted_campaign_report', redacted, { ...redacted, source_campaign_sha256: 'e'.repeat(64) });
  await expect(value(page, 'Eligibility')).toHaveText('redacted');
  await expect(viewer(page)).toContainText('Measurements are not compared');
  await openFiles(page, 'report', sampleFile('report-v1'));
  await page.getByLabel('Compare right').selectOption('2');
  await page.getByRole('button', { name: 'Compare' }).click();
  await expect(viewer(page)).toContainText('source_kind is incompatible');
  expect(errors).toEqual([]);
});

const program = 'CZ1fLMupi9EtD8tJ7fCDn6W9A3VMe4ZWzyHXrrKbDFUZ';
const coverage = (change = {}) => ({
  schema_version: 1, runtime: { state: 'observed', value: 'mock-svm 1' }, location_limit: 5, truncated: true,
  binaries: [{ program_id: program, elf_sha256: 'ab852f66af893c8b201d1f6b20298d782e46fb84fe7a6e72068743131df1e71d', instruction_indices: [1, 2, 3, 9, 12] }],
  ...change,
});
const withCoverage = record => {
  const data = JSON.parse(evidence.samples['campaign-v1'].body);
  data.runs[0].trace.instruction_coverage = record;
  return data;
};

test('summarizes observed locations with identity and truncation, without a percentage', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'campaign', artifact('covered.json', withCoverage(coverage())));
  await run(page, 0).locator('summary').first().click();
  await expect(value(page, 'Retained locations')).toHaveText('5');
  await expect(value(page, 'Truncated')).toContainText('further locations were omitted');
  await expect(viewer(page)).toContainText('matches the recorded provenance. 5 location(s).');
  for (const range of ['1-3', '9', '12']) await expect(viewer(page).locator('span.pill').getByText(range, { exact: true })).toBeVisible();
  await expect(run(page, 0)).not.toContainText(/\d%|percent of/);
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  await run(page, 0).locator('summary').first().click();
  await expect(viewer(page)).toContainText('This does not mean that nothing executed.');
});

test('reads coverage from a report and flags another binary', async ({ page }) => {
  await openEvidence(page);
  const report = JSON.parse(evidence.samples['report-v1'].body);
  report.runs[0].instruction_coverage = coverage({ truncated: false, binaries: [{ program_id: program, elf_sha256: 'f'.repeat(64), instruction_indices: [7] }] });
  await openFiles(page, 'report', artifact('report.json', report));
  await run(page, 0).locator('summary').first().click();
  await expect(viewer(page)).toContainText('DIFFERS from the recorded provenance');
});

for (const [name, change, message] of [
  ['unsorted indices', { binaries: [{ program_id: 'p', elf_sha256: 'a'.repeat(64), instruction_indices: [2, 1] }] }, 'strictly ascending'],
  ['a false truncation flag', { location_limit: 9 }, 'truncated record must be at its limit'],
  ['an unsupported version', { schema_version: 2 }, 'unsupported coverage schema_version'],
]) {
  test(`rejects coverage with ${name}`, async ({ page }) => {
    await openEvidence(page);
    await openFiles(page, 'campaign', artifact('bad.json', withCoverage(coverage(change))));
    await expect(page.locator('#evidenceError')).toContainText(message);
  });
}

test('does not compare runs whose property ledger is stale', async ({ page }) => {
  const stale = identifiedCampaign((trace, data) => {
    trace.required_property_evidence = JSON.parse(evidence.samples['campaign-v1'].body).runs[0].trace.required_property_evidence;
  });
  await compare(page, 'campaign', identifiedCampaign(), stale);
  await expect(value(page, 'Eligibility')).not.toHaveText('eligible');
  await expect(viewer(page)).toContainText('run 0: profile is unavailable');
  await expect(viewer(page).getByRole('table')).toHaveCount(0);
});

/* ---- UI states ----------------------------------------------------- */
const scanButton = page => page.getByRole('button', { name: 'Scan Program' });
const submitScan = async page => {
  await page.locator('#inputBox').fill(fixtures.scan.input);
  await scanButton(page).click();
};

for (const [name, failure] of Object.entries(fixtures.failures)) {
  test(`shows the ${name} response and restores the scan control`, async ({ page }) => {
    await serveScan(page, failure.body, failure.status);
    await page.goto('/');
    await submitScan(page);
    await expect(page.locator('#banner')).toContainText(failure.body.error);
    await expect(page.locator('#banner')).toContainText('ERROR');
    await expect(page.locator('.score-num')).toHaveCount(0);
    await expect(scanButton(page)).toBeEnabled();
  });
}

for (const [name, fail] of [
  ['an unavailable provider', route => route.abort('connectionrefused')],
  ['a network timeout', route => route.abort('timedout')],
  ['a truncated body', route => route.fulfill({ contentType: 'application/json', body: '{"status":' })],
]) {
  test(`reports ${name} without inventing a result`, async ({ page }) => {
    await page.route('**/api/scan**', fail);
    await page.goto('/');
    await submitScan(page);
    await expect(page.locator('#banner')).toContainText('ERROR');
    await expect(page.locator('#tabVisual')).toBeEmpty();
    await expect(page.locator('#loadingBox')).toBeHidden();
    await expect(scanButton(page)).toBeEnabled();
  });
}

test('keeps the batch control disabled while loading and recovers from denial', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/sbf-run', async route => {
    await held;
    await route.fulfill({ status: 403, json: fixtures.failures.executionDisabled.body });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  const runButton = page.getByRole('button', { name: 'Run Spec in SVM' });
  await runButton.click();
  await expect(runButton).toBeDisabled();
  await expect(page.locator('#loadingBox')).toBeVisible();
  release();
  await expect(page.locator('#banner')).toContainText('execution is disabled');
  await expect(runButton).toBeEnabled();
});

test('starts empty and keeps logs and metadata from saved files as text', async ({ page }) => {
  await openEvidence(page);
  await expect(viewer(page)).toBeEmpty();
  await expect(page.locator('#evidenceList')).toBeEmpty();
  await expect(page.locator('#evidenceError')).toBeHidden();
  const markup = '<img src=x onerror="window.__injected=1">';
  const campaign = JSON.parse(evidence.samples['campaign-v1'].body);
  campaign.target = markup;
  campaign.runs[0].scenario.name = markup;
  campaign.runs[0].trace.steps[0].logs = [markup];
  campaign.runs[0].trace.accounts[0].label = markup;
  await openFiles(page, 'campaign', artifact(`x.json`, campaign));
  await openStep(page);
  await viewer(page).getByText('SVM Runtime Logs (1)').click();
  await expect(viewer(page).locator('pre.raw').first()).toHaveText(markup);
  await expect(page.locator('#evidence img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
});

/* ---- Keyboard, contrast and layout ---------------------------------- */
test('operates the scanner and the evidence views from the keyboard', async ({ page, browserName }) => {
  await serveScan(page, fixtures.scan);
  await page.goto('/');
  await page.locator('#inputBox').focus();
  await page.keyboard.type(fixtures.scan.input);
  await page.keyboard.press('Enter');
  await expect(page.locator('#banner')).toContainText(fixtures.scan.summary);
  await page.getByRole('button', { name: 'Plain Text' }).press('Space');
  await expect(page.locator('#tabText')).toBeVisible();
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Run Spec in SVM' })).toBeVisible();
  await page.getByLabel('Read as').focus();
  for (const label of ['Open saved files', 'Expected SHA-256']) {
    // Safari's default Tab skips non-text controls; Option+Tab visits them all.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(page.getByLabel(label)).toBeFocused();
  }
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  const summary = run(page, 0).locator('summary').first();
  await summary.press('Enter');
  await expect(value(page, 'Scenario ID')).toBeVisible();
  await page.locator('#evidenceList').getByRole('button', { name: 'Remove' }).press('Enter');
  await expect(viewer(page)).toBeEmpty();
});

// WCAG 2.1 contrast of visible text over solid backgrounds.
const lowContrast = page => page.evaluate(() => {
  const rgba = c => { const m = c.match(/[\d.]+/g).map(Number); return [m[0], m[1], m[2], m[3] ?? 1]; };
  const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const luminance = c => {
    const [r, g, b] = c.slice(0, 3).map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const failures = [];
  for (const el of document.querySelectorAll('body *')) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    if (!el.checkVisibility({ contentVisibilityAuto: false })) continue;
    const layers = [];
    let gradient = false;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const style = getComputedStyle(n);
      gradient = gradient || style.backgroundImage !== 'none';
      layers.push(rgba(style.backgroundColor));
    }
    if (gradient) continue;
    const background = layers.reverse().reduce((under, layer) => over(layer, under), [12, 9, 7, 1]);
    const style = getComputedStyle(el);
    const [light, dark] = [luminance(over(rgba(style.color), background)), luminance(background)].sort((a, b) => b - a);
    const size = parseFloat(style.fontSize);
    const needed = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    if ((light + 0.05) / (dark + 0.05) < needed) failures.push(`${el.tagName} ${el.textContent.trim().slice(0, 40)}`);
  }
  return failures;
});

test('meets text contrast on the page, in results and in evidence', async ({ page }) => {
  await serveScan(page, fixtures.comparison.scored);
  await page.goto('/');
  await submitScan(page);
  await expect(page.locator('#comparisonCard')).toBeVisible();
  await openFiles(page, 'campaign', sampleFile('legacy'));
  await run(page, 1).locator('summary').first().click();
  await run(page, 1).getByText(/^Step 0 ·/).click();
  await openFiles(page, 'batch', sampleFile('missing'));
  await expect(page.locator('#evidenceError')).toBeVisible();
  expect(await lowContrast(page)).toEqual([]);
});

/* ---- Request lifecycle ----------------------------------------------- */
// Answers the first scan later than the second.
async function outOfOrderScans(page) {
  let count = 0;
  await page.route('**/api/scan**', async route => {
    const mine = ++count;
    await new Promise(resolve => setTimeout(resolve, mine === 1 ? 500 : 20));
    await route.fulfill({ json: { ...fixtures.scan, summary: `answer ${mine}` } }).catch(() => {});
  });
}

test('a slower earlier scan cannot replace a later one', async ({ page }) => {
  await outOfOrderScans(page);
  await page.goto('/');
  const chips = page.locator('button.chip[data-id]');
  const second = await chips.nth(1).getAttribute('data-id');
  await chips.nth(0).click();
  await chips.nth(1).click();
  await expect(page.locator('#banner strong')).toHaveText('answer 2');
  await page.waitForTimeout(700);
  await expect(page.locator('#banner strong')).toHaveText('answer 2');
  await expect(page.locator('#inputBox')).toHaveValue(second);
  expect(new URL(page.url()).searchParams.get('input')).toBe(second);
  await expect(scanButton(page)).toBeEnabled();
  await expect(page.locator('#loadingBox')).toBeHidden();
});

test('a batch run supersedes a pending scan and frees its control', async ({ page }) => {
  await outOfOrderScans(page);
  await serveBatch(page, fixtures.batch);
  await page.goto('/');
  await page.locator('button.chip[data-id]').first().click();
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  await page.getByRole('button', { name: 'Run Spec in SVM' }).click();
  await expect(page.locator('#banner')).toContainText(fixtures.batch.output.target_id);
  await page.waitForTimeout(700);
  await expect(page.locator('#banner')).toContainText(fixtures.batch.output.target_id);
  await expect(page.locator('#banner')).not.toContainText('answer 1');
  await page.getByRole('button', { name: 'By Program ID' }).click();
  await expect(scanButton(page)).toBeEnabled();
});

test('an invalid custom IDL error is not overwritten by a pending scan', async ({ page }) => {
  await outOfOrderScans(page);
  await page.goto('/');
  await submitScan(page);
  await page.getByRole('button', { name: 'Attach Custom IDL' }).click();
  await page.locator('#customIdlInput').fill('{');
  await page.locator('button.chip[data-id]').first().click();
  await page.waitForTimeout(700);
  await expect(page.locator('#banner')).toContainText('Invalid Custom IDL JSON');
  await expect(scanButton(page)).toBeEnabled();
});

for (const [name, pattern, start, control] of [
  ['scan', '**/api/scan**', async page => submitScan(page), scanButton],
  ['batch', '**/api/sbf-run', async page => {
    await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
    await page.getByRole('button', { name: 'Run Spec in SVM' }).click();
  }, page => page.getByRole('button', { name: 'Run Spec in SVM' })],
]) {
  test(`an unanswered ${name} times out after three minutes`, async ({ page }) => {
    await page.clock.install();
    await page.route(pattern, () => {});
    await page.goto('/');
    await start(page);
    await page.clock.fastForward('02:59');
    await expect(control(page)).toBeDisabled();
    await page.clock.fastForward('00:02');
    await expect(page.locator('#banner')).toContainText('No answer after 3 minutes');
    await expect(page.locator('#loadingBox')).toBeHidden();
    await expect(control(page)).toBeEnabled();
  });
}

test('announces waiting, results and errors in a live region', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/scan**', async route => {
    await held;
    await route.fulfill({ json: fixtures.scan });
  });
  await page.goto('/');
  const status = page.locator('#announcer[role="status"]');
  await expect(status).toBeEmpty();
  await submitScan(page);
  await expect(status).toHaveText('Request sent. Waiting for the server.');
  release();
  await expect(status).toContainText('Result ready.');
  await expect(status).toContainText(fixtures.scan.summary);
  await page.locator('#customIdlInput').evaluate(el => { el.value = '{'; });
  await scanButton(page).click();
  await expect(status).toContainText('Error. Invalid Custom IDL JSON');
});

test('opens both uploads from the keyboard', async ({ page }) => {
  // waitForEvent turns chooser interception on without waiting for the browser,
  // so a key press can overtake it. A listener set before the page loads keeps
  // interception on for the whole test.
  page.on('filechooser', () => {});
  await page.goto('/');
  await page.getByRole('button', { name: 'Attach Custom IDL' }).click();
  for (const [id, key] of [['#idlFileInput', 'Enter'], ['#specFileInput', 'Space']]) {
    if (id === '#specFileInput') await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
    await page.locator(id).focus();
    await expect(page.locator(id)).toBeFocused();
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press(key);
    expect(await (await chooser).element().getAttribute('id')).toBe(id.slice(1));
  }
});

/* ---- V16 regression matrix ------------------------------------------ */
test('rejects malformed input in every saved-file reader without a page error', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await openEvidence(page);
  await page.getByLabel('Expected SHA-256').fill('');
  const kinds = await page.getByLabel('Read as').locator('option').evaluateAll(options => options.map(o => o.value));
  expect(kinds.length).toBe(17);
  const textKinds = ['text_report', 'markdown_report'];
  const bodies = ['', '{', '[]', 'null', '{}', '{"schema_version":1}', '{"schema_version":1,"runs":[null],"steps":[null]}', 'PK\u0000\u0001'];
  for (const kind of kinds) {
    for (const [index, body] of bodies.entries()) {
      // Plain text readers accept any text without NUL bytes.
      if (textKinds.includes(kind) && !body.includes('\u0000')) continue;
      await openFiles(page, kind, artifact(`bad-${index}`, body));
      await expect(page.locator('#evidenceError'), `${kind} ${JSON.stringify(body)}`).toContainText(`bad-${index}:`);
    }
  }
  await expect(page.locator('#evidenceList')).toBeEmpty();
  await expect(viewer(page)).toBeEmpty();
  expect(errors).toEqual([]);
});

for (const width of [320, 390, 768, 1280]) {
  test(`fits every view without horizontal page scrolling at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const fits = async view => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), view).toBeLessThanOrEqual(0);
    await serveScan(page, { ...fixtures.comparison.scored, program: fixtures.metadata.upgradeable.program, idl: fixtures.metadata.upgradeable.idl });
    await page.goto('/');
    await fits('landing');
    await submitScan(page);
    await expect(page.locator('#comparisonCard')).toBeVisible();
    await fits('scan result');
    await openFiles(page, 'campaign', sampleFile('legacy'), sampleFile('exact-amounts'));
    await run(page, 0).locator('summary').first().click();
    await run(page, 0).getByText(/^Step 0 ·/).click();
    await fits('trace');
    await openFiles(page, 'batch', sampleFile('batch-v1'));
    await fits('batch and library');
    await openFiles(page, 'compatibility_report', artifact('failed.json', profiles.reports.failed));
    await viewer(page).getByText(/^Run 0 ·/).click();
    await fits('compatibility report');
    await page.getByRole('button', { name: 'Compare' }).click();
    await fits('comparison');
    await page.getByText('All 28 extensions').click();
    await fits('extension matrix');
  });
}

/* ---- Comparison identity and evidence import ------------------------- */
for (const [name, change, field] of [
  ['a scenario ID that its scenario does not produce', (trace, data) => {
    data.runs[0].scenario_id = trace.scenario_id = 'sc_0000000000000000';
  }, 'scenario_id_binding'],
  ['a scenario digest that does not match', trace => { trace.provenance.scenario_config_sha256 = 'c'.repeat(64); }, 'scenario_config_binding'],
]) {
  test(`does not compare campaigns with ${name}`, async ({ page }) => {
    // Both sides agree with each other, so only recomputation can catch it.
    const left = identifiedCampaign(change);
    const right = identifiedCampaign((trace, data) => { change(trace, data); trace.steps[0].compute_units = 1; });
    await compare(page, 'campaign', left, right);
    await expect(value(page, 'Eligibility')).toHaveText('incompatible');
    await expect(viewer(page)).toContainText(`${field} is incompatible`);
    await expect(viewer(page).getByRole('table')).toHaveCount(0);
  });
}

test('marks comparison unavailable when a scenario cannot be identified', async ({ page }) => {
  const unknown = trace => { trace.steps[0].compute_units = 2; };
  const withExtension = change => identifiedCampaign((trace, data) => {
    data.runs[0].scenario.extensions = [{ kind: 'mock_extension' }];
    change(trace);
  });
  await compare(page, 'campaign', withExtension(() => {}), withExtension(unknown));
  await expect(value(page, 'Eligibility')).toHaveText('unavailable');
  await expect(viewer(page)).toContainText('scenario_identity is unavailable');
});

test('does not match a corpus case whose ID or recorded scenario ID is not derived', async ({ page }) => {
  await openEvidence(page);
  const item = JSON.parse(corpus.corrected.body);
  const campaign = JSON.parse(evidence.samples['campaign-v1'].body);
  campaign.runs[0].scenario = item.scenario;
  await openFiles(page, 'campaign', artifact('recorded.json', campaign));
  const renamed = { ...item, scenario: { ...item.scenario, initial_balance: 2 } };
  await openFiles(page, 'corpus_case', artifact('renamed.json', renamed));
  await expect(value(page, 'Comparison')).toHaveText('NOT COMPARABLE');
  await expect(viewer(page)).toContainText('The case ID does not match its scenario.');
});

test('gives every form control an accessible name', async ({ page }) => {
  await page.goto('/');
  for (const name of ['Program ID or explorer link', 'Cluster', 'Expected SHA-256']) {
    await expect(page.getByLabel(name, { exact: true })).toHaveCount(1);
  }
  await page.getByRole('button', { name: 'Attach Custom IDL' }).click();
  await expect(page.getByRole('textbox', { name: 'Custom IDL JSON' })).toBeVisible();
  const unnamed = await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
    .filter(el => !el.getAttribute('aria-label') && !el.labels.length).map(el => el.id));
  expect(unnamed).toEqual([]);
});

test('a slower earlier import cannot replace a later one', async ({ page }) => {
  await openEvidence(page);
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let held = true;
    crypto.subtle.digest = async (...args) => {
      if (held) { held = false; await new Promise(resolve => { window.releaseImport = resolve; }); }
      return digest(...args);
    };
  });
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  await openFiles(page, 'report', sampleFile('report-v1'));
  await expect(value(page, 'Kind')).toHaveText('report');
  await page.evaluate(() => window.releaseImport());
  await expect(page.locator('#evidenceList .finding')).toHaveCount(2);
  await expect(value(page, 'Kind')).toHaveText('report');
});

test('derives the producer scenario IDs and digests of the F01 campaigns', async ({ page }) => {
  // legacy has three runs with fee mints; exact-amounts has a u64 seed and a generic action.
  for (const name of ['campaign-v1', 'legacy', 'exact-amounts']) {
    const left = evidence.samples[name].body;
    await compare(page, 'campaign', left, `${left}\n`);
    await expect(value(page, 'Eligibility')).toBeVisible();
    await expect(viewer(page), name).not.toContainText(/scenario_identity|scenario_id_binding|scenario_config_binding/);
  }
});

/* ---- Declaration identity v1, Framework 2f14789c5fb161cd155032805d57f07c7d0a1b3b ---- */
const identityDir = new URL('./fixtures/declaration-identity/', import.meta.url);
const manifest = await readFile(new URL('SHA256SUMS', identityDir), 'utf8');
const controls = new Map();
for (const line of manifest.trimEnd().split('\n')) {
  const [sha256, file] = line.split('  ');
  const body = await readFile(new URL(file, identityDir), 'utf8');
  controls.set(file.split('/').pop(), { sha256, body });
}
const controlFile = name => artifact(name, controls.get(name).body);
const boundCampaign = () => JSON.parse(controls.get('campaign-bound-v1.json').body);
const declarationDigest = controls.get('declaration-v1.json').sha256;

test('declaration identity: preserves the reviewed Framework manifest and seven exact inputs', () => {
  expect(createHash('sha256').update(manifest).digest('hex')).toBe('b42d7ec9218f7725d3098a4d8ed284514f939a5b5a54e546f4c21e74bfd24f9d');
  expect(controls.size).toBe(7);
  for (const { body, sha256 } of controls.values()) {
    expect(createHash('sha256').update(body).digest('hex')).toBe(sha256);
  }
});

for (const [campaign, declaration, identity, match] of [
  ['campaign-bound-v1.json', 'declaration-v1.json', 'Bound', 'Matching'],
  ['campaign-bound-v1.json', 'declaration-edited-v1.json', 'Bound', 'Mismatched'],
  ['campaign-mismatched-v1.json', 'declaration-other-binary-v1.json', 'Mismatched', 'Matching'],
  ['campaign-unbound-v1.json', 'declaration-v1.json', 'Unestablished', 'Matching'],
  ['campaign-v1.json', 'declaration-v1.json', 'Historical', 'Unavailable'],
]) {
  test(`declaration identity: ${campaign} with ${declaration}`, async ({ page }) => {
    const requests = await openEvidence(page);
    await openFiles(page, 'compatibility_profile', controlFile(declaration));
    await expect(value(page, 'SHA-256 of file bytes')).toHaveText(controls.get(declaration).sha256);
    await openFiles(page, 'campaign', controlFile(campaign));
    await run(page, 0).locator('summary').first().click();
    await expect(value(page, 'Declaration identity')).toHaveText(identity);
    await expect(value(page, 'Declaration bytes')).toHaveText(`${declaration} · ${match}`);
    await expect(value(page, 'Outcome')).toHaveText('pass');
    await expect(viewer(page)).toContainText('step 0: held');
    await expect(viewer(page)).toContainText('Campaign disposition is unavailable');
    await expect(value(page, 'Disposition')).toHaveCount(0);
    const eligibleLedger = ['Historical', 'Bound'].includes(identity);
    await expect(value(page, 'Completeness')).toHaveText(eligibleLedger ? 'Complete' : 'Incomplete');
    await expect(value(page, 'Satisfaction')).toHaveText(eligibleLedger ? 'Satisfied' : 'Unknown');
    await expect(value(page, 'satisfied')).toHaveText(eligibleLedger ? '1' : '0');
    await expect(value(page, 'held')).toHaveText(eligibleLedger ? '1' : '0');
    if (!eligibleLedger) {
      await expect(value(page, 'Observation digest')).toHaveText('Matches');
      await expect(run(page, 0)).not.toContainText(/Satisfied|Verified/);
    }
    if (identity === 'Bound') await expect(value(page, 'Declaration binding')).toContainText('Recorded claim only');
    expect(requests).toEqual([]);
  });
}

test('declaration identity: trace refuses partial and malformed bindings and keeps violations', async ({ page }) => {
  await openEvidence(page);
  for (const [index, fields] of [
    { identity: null }, { declaration_sha256: undefined }, { identity: undefined },
    { identity: 'verified' }, { declaration_sha256: 'A'.repeat(64) }, { declaration_sha256: [declarationDigest] },
  ].entries()) {
    const trace = boundCampaign().runs[0].trace;
    Object.assign(trace.required_property_evidence, fields);
    trace.required_property_evidence.properties[0].positions[0].outcome = { status: 'violated', observed: 'synthetic' };
    await openFiles(page, 'trace', artifact(`invalid-${index}`, trace));
    await expect(value(page, 'File')).toHaveText(`invalid-${index}`);
    await expect(value(page, 'Declaration identity')).toHaveText('Unestablished');
    await expect(value(page, 'Completeness')).toHaveText('Incomplete');
    await expect(value(page, 'Satisfaction')).toHaveText('Violated');
  }
  const trace = JSON.parse(controls.get('campaign-unbound-v1.json').body).runs[0].trace;
  trace.required_property_evidence.identity = 'bound';
  await openFiles(page, 'trace', artifact('missing-lock', trace));
  await expect(value(page, 'File')).toHaveText('missing-lock');
  await expect(value(page, 'Declaration identity')).toHaveText('Unestablished');
  await expect(value(page, 'Satisfaction')).toHaveText('Unknown');
});

test('declaration identity: a companion ELF cannot stand in for the primary program', async ({ page }) => {
  await openEvidence(page);
  const trace = boundCampaign().runs[0].trace;
  const profile = JSON.parse(controls.get('declaration-v1.json').body);
  const [program, digest] = Object.entries(trace.provenance.program_elf_sha256).find(([id]) => id !== profile.target.program_id);
  Object.assign(profile.target, { program_id: program, elf_sha256: digest });
  const file = artifact('companion.json', profile);
  trace.required_property_evidence.declaration_sha256 = createHash('sha256').update(file.buffer).digest('hex');
  await openFiles(page, 'compatibility_profile', file);
  await expect(value(page, 'File')).toHaveText(file.name);
  await openFiles(page, 'trace', artifact('trace', trace));
  await expect(value(page, 'Declaration bytes')).toContainText('Matching');
  await expect(value(page, 'Declaration identity')).toHaveText('Mismatched');
  await expect(value(page, 'Satisfaction')).toHaveText('Unknown');
});

test('declaration identity: PROPERTY-1 gaps preserve the outcome and separate the Framework assessment', async ({ page }) => {
  await openEvidence(page);
  for (const identity of ['mismatched', 'unestablished']) {
    const { catalog, assessment } = structuredClone(profiles.reports.failed);
    Object.assign(catalog.runs[0], { outcome: 'pass', identity, declaration_sha256: declarationDigest,
      evidence_gap: `identity_${identity}`, properties: { state: 'unavailable' } });
    await openFiles(page, 'campaign_property_catalog', artifact(identity, catalog));
    await expect(value(page, 'File')).toHaveText(identity);
    await viewer(page).getByText(/^Run 0 ·/).click();
    await expect(value(page, 'Outcome')).toHaveText('pass');
    await expect(value(page, 'Declaration SHA-256')).toHaveText(declarationDigest);
    await expect(value(page, 'Declaration identity')).toHaveText(new RegExp(identity, 'i'));
    await expect(viewer(page)).toContainText(`missing evidence: identity_${identity}`);
    await expect(value(page, 'Properties')).toHaveText('unavailable');
    const kind = 'campaign_compatibility_assessment';
    Object.assign(assessment, { disposition: 'inconclusive', reason: 'evidence_incomplete', evidence: { state: 'unavailable' } });
    await openFiles(page, kind, artifact(`assessment-${identity}`, { kind, schema_version: 1, assessment, catalog }));
    await expect(value(page, 'Disposition')).toHaveText('inconclusive');
    await expect(viewer(page)).toContainText('Campaign disposition is unavailable');
  }
});

test('declaration identity: satisfied compatibility reports require matching identity and a held verdict per scenario', async ({ page }) => {
  await openEvidence(page);
  const report = reportWithCatalog('held');
  const first = report.catalog.runs[0];
  Object.assign(first, { identity: 'bound', declaration_sha256: report.profile_sha256 });
  await openFiles(page, 'compatibility_report', artifact('bound', report));
  await expect(value(page, 'Disposition')).toHaveText('verified');
  await expect(value(page, 'Declaration acceptance')).toContainText('Unavailable');
  await expect(viewer(page)).toContainText('Campaign disposition is unavailable');
  for (const [name, fields] of [['unbound', { identity: 'unestablished' }], ['mismatch', { declaration_sha256: declarationDigest }]]) {
    const changed = structuredClone(report);
    Object.assign(changed.catalog.runs[0], fields);
    await openFiles(page, 'compatibility_report', artifact(name, changed));
    await expect(page.locator('#evidenceError')).toContainText(`${name}: Invalid artifact: the property catalog does not support`);
  }
  report.profile.scope.scenario_ids.push('sc_second');
  const second = structuredClone(first);
  second.scenario_id = 'sc_second';
  second.run_position = 1;
  report.catalog.runs.push(second);
  report.profile.required_properties[0].allow_inapplicable = true;
  first.properties.value[0].allow_inapplicable = true;
  const excluded = second.properties.value[0];
  excluded.allow_inapplicable = true;
  Object.assign(excluded.counts, { held: 0, inapplicable: 1, excluded: 1 });
  Object.assign(excluded.positions[0], { excluded: true, applicability: 'inapplicable', outcome: { status: 'inapplicable', reason: 'outside' } });
  await openFiles(page, 'compatibility_report', artifact('second', report));
  await expect(page.locator('#evidenceError')).toContainText('second: Invalid artifact: the property catalog does not support');
});


test('declaration identity: VIEW-1 retains projected positions without promoting unavailable identity', async ({ page }) => {
  const requests = await openEvidence(page);
  const observed = value => ({ state: 'observed', value });
  const absent = { state: 'absent' };
  const ledger = boundCampaign().runs[0].trace.required_property_evidence;
  const required = { ...ledger, complete: true, satisfied: observed(true) };
  const positions = [{ property_index: 0, step_index: 0, status: 'held' }];
  const execution = observed({ required_properties: observed(required), required_positions: observed(positions) });
  const source = { kind: 'trace', sha256: 'b'.repeat(64) };
  const view = { schema_version: 1, source, runs: absent, execution };
  await openFiles(page, 'evidence_view', artifact('trace-view', view));
  await expect(value(page, 'Declaration identity')).toHaveText('Bound');
  await expect(value(page, 'Declaration SHA-256')).toHaveText(declarationDigest);
  await expect(viewer(page)).toContainText('Recorded projection only');
  source.kind = 'campaign';
  view.runs = observed([{ position: 0, outcome: 'pass', execution }]);
  view.execution = absent;
  for (const state of ['mismatched', 'unestablished']) {
    required.identity = state;
    await openFiles(page, 'evidence_view', artifact(state, view));
    await expect(value(page, 'File')).toHaveText(state);
    await viewer(page).getByText('Run 0 · pass').click();
    await expect(value(page, 'Declaration identity')).toHaveText(new RegExp(state, 'i'));
    await expect(value(page, 'Completeness')).toHaveText('Incomplete');
    await expect(value(page, 'Satisfaction')).toHaveText('Unknown');
    await expect(viewer(page)).toContainText('property 0, step 0: held');
  }
  required.complete = false;
  required.satisfied = observed(false);
  positions[0].status = 'violated';
  await openFiles(page, 'evidence_view', artifact('violation', view));
  await expect(value(page, 'File')).toHaveText('violation');
  await viewer(page).getByText('Run 0 · pass').click();
  await expect(value(page, 'Satisfaction')).toHaveText('Violated');
  source.kind = 'redacted_campaign_report';
  execution.value.required_properties = { state: 'redacted' };
  await openFiles(page, 'evidence_view', artifact('redacted', view));
  await expect(value(page, 'Redaction')).toHaveText('Redacted by the producer');
  await viewer(page).getByText('Run 0 · pass').click();
  await expect(value(page, 'Required properties')).toHaveText('redacted');
  await expect(value(page, 'Declaration identity')).toHaveCount(0);
  await expect(viewer(page)).toContainText('property 0, step 0: violated');
  expect(requests).toEqual([]);
});

function propertyProjection(statuses, { complete = true, satisfied = true, allowInapplicable = false, reason,
  historical = false, positionsState, propertiesState } = {}) {
  const observed = value => ({ state: 'observed', value });
  const absent = { state: 'absent' };
  const { properties, ...ledger } = boundCampaign().runs[0].trace.required_property_evidence;
  if (historical) {
    delete ledger.identity;
    delete ledger.declaration_sha256;
  }
  const projected = {
    ...ledger, complete, satisfied: satisfied === null ? { state: 'unknown' } : observed(satisfied),
    applicable_positions: { value: String(statuses.filter(s => s === 'held' || s === 'violated').length), unit: null, scale: null },
    properties: properties.map(({ positions, expected, ...p }) =>
      ({ ...p, expected: observed(expected), allow_inapplicable: allowInapplicable })),
  };
  const positions = statuses.map((status, step_index) => ({
    property_index: 0, step_index, status,
    observation: status === 'missing' ? { state: 'missing' } : observed(null),
    diagnostic: status === 'inapplicable' && reason !== undefined ? observed(reason) : absent,
  }));
  return {
    schema_version: 1, source: { kind: 'trace', sha256: 'b'.repeat(64) }, runs: absent,
    execution: observed({
      required_properties: propertiesState ? { state: propertiesState } : observed(projected),
      required_positions: positionsState ? { state: positionsState } : observed(positions),
    }),
  };
}

for (const [label, status, options] of [
  ['violation', 'violated', {}],
  ['missing position', 'missing', {}],
  ['unknown position', 'unknown', {}],
  ['exclusion disallowed', 'inapplicable', { reason: 'outside precondition' }],
  ['exclusion without a reason', 'inapplicable', { allowInapplicable: true, reason: '  ' }],
  ['exclusions alone cannot satisfy the scope', 'inapplicable', { allowInapplicable: true, reason: 'outside precondition' }],
]) {
  test(`VIEW-1 contradictory summary: ${label}`, async ({ page }) => {
    const requests = await openEvidence(page);
    const body = JSON.stringify(propertyProjection([status], options), null, 2) + '\n';
    await openFiles(page, 'evidence_view', artifact('contradictory.json', body));
    await expect(viewer(page)).toContainText('Projection is inconsistent.');
    await expect(value(page, 'Completeness')).toHaveText('Unavailable');
    await expect(value(page, 'Satisfaction')).toHaveText('Unavailable');
    await expect(viewer(page).getByText(`property 0, step 0: ${status}`, { exact: true })).toBeVisible();
    await expect(viewer(page)).toContainText('Campaign disposition is unavailable.');
    expect(requests).toEqual([]);
    if (status === 'violated') {
      await viewer(page).getByText('Original JSON', { exact: true }).click();
      await expect(viewer(page).locator('pre')).toHaveJSProperty('textContent', body);
      expect(await downloaded(page, 'Download original')).toBe(body);
    }
  });
}

test('VIEW-1 contradictory summary: incomplete evidence cannot be satisfied', async ({ page }) => {
  await openEvidence(page);
  await openFiles(page, 'evidence_view', artifact('incomplete-satisfied.json', propertyProjection(['missing'], { complete: false })));
  await expect(viewer(page)).toContainText('Projection is inconsistent.');
  await expect(value(page, 'Completeness')).toHaveText('Incomplete');
  await expect(value(page, 'Satisfaction')).toHaveText('Unavailable');
  await expect(viewer(page)).toContainText('property 0, step 0: missing');
});

test('VIEW-1 summary controls: complete, violated, incomplete, and unavailable evidence', async ({ page }) => {
  const requests = await openEvidence(page);
  for (const [name, statuses, options, completeness, satisfaction] of [
    ['bound-held', ['held'], {}, 'Complete', 'Satisfied'],
    ['historical-held', ['held'], { historical: true }, 'Complete', 'Satisfied'],
    ['held-and-excluded', ['held', 'inapplicable'], { allowInapplicable: true, reason: 'outside precondition' }, 'Complete', 'Satisfied'],
    ['exclusion-only', ['inapplicable'], { allowInapplicable: true, reason: 'outside precondition', satisfied: null }, 'Complete', 'unknown'],
    ['complete-violated', ['violated'], { satisfied: false }, 'Complete', 'Violated'],
    ['unknown', ['unknown'], { complete: false, satisfied: null }, 'Incomplete', 'unknown'],
    ['inapplicable', ['inapplicable'], { complete: false, satisfied: null }, 'Incomplete', 'unknown'],
    ['incomplete-violated', ['missing', 'violated'], { complete: false, satisfied: false }, 'Incomplete', 'Violated'],
    ['positions-unavailable', [], { positionsState: 'unavailable' }, 'Unavailable', 'Unavailable'],
  ]) {
    await openFiles(page, 'evidence_view', artifact(name, propertyProjection(statuses, options)));
    await expect(value(page, 'File')).toHaveText(name);
    await expect(value(page, 'Completeness')).toHaveText(completeness);
    await expect(value(page, 'Satisfaction')).toHaveText(satisfaction);
    await expect(viewer(page)).not.toContainText('Projection is inconsistent.');
    if (options.positionsState) await expect(value(page, 'Recorded positions')).toHaveText('unavailable');
  }
  await openFiles(page, 'evidence_view', artifact('properties-unavailable', propertyProjection([], {
    propertiesState: 'unavailable', positionsState: 'unavailable',
  })));
  await expect(value(page, 'Required properties')).toHaveText('unavailable');
  await expect(value(page, 'Completeness')).toHaveCount(0);
  await expect(value(page, 'Satisfaction')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('declaration identity: saved comparisons require equal digests and usable bindings on both sides', async ({ page }) => {
  const left = boundCampaign();
  left.runs[0].trace.environment = identifiedCampaign().runs[0].trace.environment;
  const right = structuredClone(left);
  const ledger = right.runs[0].trace.required_property_evidence;
  ledger.properties[0].positions[0].outcome = { status: 'violated', observed: 'synthetic' };
  await compare(page, 'campaign', left, right);
  await expect(value(page, 'Eligibility')).toHaveText('eligible');
  await expect(viewer(page).getByRole('row', { name: /property INV-ACCT-001.*held violated/ })).toBeVisible();
  for (const [identity, digest, result] of [
    ['bound', controls.get('declaration-edited-v1.json').sha256, 'incompatible'],
    ['mismatched', declarationDigest, 'unavailable'],
    ['unestablished', declarationDigest, 'unavailable'],
    ['bound', undefined, 'unavailable'],
    [undefined, undefined, 'unavailable'],
  ]) {
    Object.assign(ledger, { identity, declaration_sha256: digest });
    await compare(page, 'campaign', left, right);
    await expect(value(page, 'Eligibility')).toHaveText(result);
    await expect(viewer(page)).toContainText(`declaration_${result === 'incompatible' ? 'sha256' : 'identity'} is ${result}`);
    await expect(viewer(page).getByRole('table')).toHaveCount(0);
  }
});

test('restores exact integers at any position and leaves digit strings as text', async ({ page }) => {
  await page.goto('/');
  const results = await page.evaluate(() => [
    '18446744073709551615',
    '-9223372036854775808',
    '{"a":[1,[18446744073709551615]],"b":{"c":9007199254740993,"d":null},"e":1.5}',
    '{"__proto__":18446744073709551615,"text":"18446744073709551615"}',
    '{"digest":"1234567890123456789","n":7}',
    '[0.12345678901234567890,1e3]',
  ].map(text => toJson(parseJson(text), 0)));
  expect(results).toEqual([
    '18446744073709551615',
    '-9223372036854775808',
    '{"a":[1,[18446744073709551615]],"b":{"c":9007199254740993,"d":null},"e":1.5}',
    '{"__proto__":18446744073709551615,"text":"18446744073709551615"}',
    '{"digest":"1234567890123456789","n":7}',
    '[0.12345678901234568,1000]',
  ]);
});

test('links current references at the adopted revisions', async ({ page }) => {
  await page.goto('/');
  const links = await page.locator('a[href*="/blob/"], a[href*="/tree/"]')
    .evaluateAll(nodes => [...new Set(nodes.map(node => node.getAttribute('href')))].sort());
  const framework = 'https://github.com/Zerovant-Labs/tokenscope-framework/blob/c263de2231d70c2d06ce0b5377e0b88d6203db20';
  const product = 'https://github.com/Zerovant-Labs/tokenscope/blob/0bbca47280398b5270f4e0f7cb967ae2d9543e8b';
  expect(links).toEqual([
    'https://github.com/Zerovant-Labs/tokenscope-web/blob/main/docs/guides/web-evidence.md#privacy',
    `${framework}/docs/invariants.md`,
    `${framework}/docs/supported-extensions.md`,
    'https://github.com/Zerovant-Labs/tokenscope-scan/blob/67fa1ef823a8632b72737a6acc486c8cb65b13ed/docs/scanner.md',
    `${product}/docs/component-updates.md#product-support-and-update-policy`,
    `${product}/docs/decisions/service-boundary.md`,
    `${product}/docs/dependency-review.md#unresolved-advisory-register`,
    `${product}/docs/operations/service-access.md`,
    `${product}/docs/security/assessment-methodology.md`,
    `${product}/docs/threat-model.md`,
    'https://github.com/Zerovant-Labs/tokenscope/blob/1663b75d56c9491c60a84a11f7824d14a4bba6f9/docs/http-contract.md',
  ].sort());
});

/* ---- SC02 not-compared --------------------------------------------- */
function comparisonWith(outcomes, score) {
  const body = structuredClone(fixtures.comparison.scored);
  body.autoscan.checks = outcomes.map((outcome, i) => ({ instruction: `ix${i}`, fee_mint: 'mint', outcome }));
  body.autoscan.findings = [];
  body.autoscan.score = score;
  return body;
}

for (const [label, score] of [['a null score', null], ['a claimed score', 100]]) {
  test(`shows only not-compared checks with ${label} as unscored`, async ({ page }) => {
    await scan(page, comparisonWith(['not-compared', 'not-compared'], score));
    await expect(card(page)).toContainText('UNSCORED');
    await expect(card(page)).toContainText('Not compared: 2 of 2 recorded comparisons.');
    const checks = card(page).locator('[data-outcome="not-compared"]');
    await expect(checks).toHaveCount(2);
    await expect(checks.first()).toContainText('NOT ELIGIBLE');
    await expect(checks.first()).toContainText('accounting under the fee is unestablished');
    await expect(page.locator('.score-num')).toHaveText('N/A');
    await expect(card(page)).not.toContainText('258fa46');
    await page.getByRole('button', { name: 'Plain Text' }).click();
    await expect(page.locator('#tabText')).toContainText('not-compared (not eligible)');
    await expect(page.locator('#tabText')).not.toContainText('score:');
  });
}

test('keeps a score to compared checks and limits what a historical ok shows', async ({ page }) => {
  await scan(page, comparisonWith(['ok', 'not-compared'], 100));
  await expect(page.locator('.score-label')).toHaveText('Fee score / 100 over 1 comparison(s)');
  await expect(card(page)).toContainText('1 of 2 recorded comparisons are eligible');
  await expect(card(page)).toContainText('Not compared: 1 of 2 recorded comparisons.');
  await expect(card(page)).toContainText('Scan 258fa46 or earlier does not show that an amount was compared');
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(page.locator('#tabText')).toContainText('does not record its scanner revision');
});

/* ---- M04-9 RG-1 evidence ------------------------------------------- */
// Byte-exact synthetic files of the RG-1 one-step scope; see
// tests/fixtures/rg1/README.md for their sources.
const rg1Dir = new URL('./fixtures/rg1/', import.meta.url);
const rg1Sums = Object.fromEntries((await readFile(new URL('SHA256SUMS', rg1Dir), 'utf8'))
  .trim().split('\n').map(line => line.split(/\s+/).reverse()));
async function rg1File(name) {
  const packed = name.includes('campaign');
  const bytes = await readFile(new URL(packed ? `${name}.gz` : name, rg1Dir));
  return { name, mimeType: 'application/json', buffer: packed ? gunzipSync(bytes) : bytes };
}

test('carries the RG-1 artifacts unchanged', async () => {
  expect(Object.keys(rg1Sums)).toHaveLength(6);
  for (const [name, digest] of Object.entries(rg1Sums)) {
    expect(createHash('sha256').update((await rg1File(name)).buffer).digest('hex'), name).toBe(digest);
  }
});

for (const [control, completeness, satisfaction, run0, position] of [
  // Positions without a recorded reason are not exclusions.
  ['historical', { complete: 0, incomplete: 9 }, { satisfied: 0, violated: 0, unknown: 9 },
    ['Incomplete', 'Unknown'], /^step 0: inapplicable, not permitted$/],
  ['vulnerable', { complete: 0, incomplete: 9 }, { satisfied: 0, violated: 5, unknown: 4 },
    ['Incomplete', 'Unknown'], /^step 0: inapplicable, not permitted$/],
  ['corrected', { complete: 9, incomplete: 0 }, { satisfied: 9, violated: 0, unknown: 0 },
    ['Complete', 'Satisfied'], /^step 0: permitted exclusion \(.+\)$/],
]) {
  test(`RG-1 ${control} control: declared scope stays separate from acceptance`, async ({ page }) => {
    const requests = await openEvidence(page);
    await openFiles(page, 'compatibility_profile', await rg1File(`${control}-declaration-1step.json`));
    await openFiles(page, 'campaign', await rg1File(`${control}-campaign-1step.json`));
    // Five of the 14 runs are outside the one-step scope and declare nothing.
    for (const [field, count] of Object.entries({ ...completeness, ...satisfaction })) {
      await expect(value(page, field).last(), field).toHaveText(String(count));
    }
    await expect(value(page, 'undeclared').first()).toHaveText('5');
    await expect(value(page, 'execution failures')).toHaveText('2');
    await expect(viewer(page)).toContainText('Campaign disposition is unavailable.');
    await expect(viewer(page)).not.toContainText(/\baccepted\b/i);
    await run(page, 0).locator('summary').first().click();
    await expect(value(page, 'Declaration identity')).toHaveText('Bound');
    await expect(value(page, 'Declaration bytes')).toContainText('Matching');
    await expect(value(page, 'Completeness')).toHaveText(run0[0]);
    await expect(value(page, 'Satisfaction')).toHaveText(run0[1]);
    await expect(run(page, 0).getByText(position).first()).toBeVisible();
    if (control === 'vulnerable') {
      const summary = scenarios(page).getByText(/^Run 1 ·/);
      await summary.click();
      const second = summary.locator('..');
      await expect(second.locator('[data-field="Satisfaction"]')).toHaveText('Violated');
      await expect(second.getByText(/^step 0: violated/).first()).toBeVisible();
    }
    expect(requests).toEqual([]);
  });
}

/* ---- Assistive technology state ------------------------------------ */
test('exposes selected views, import results and heading levels', async ({ page }) => {
  await scan(page, fixtures.comparison.scored);
  const pressed = name => page.getByRole('button', { name, pressed: true });
  await expect(pressed('By Program ID')).toBeVisible();
  await expect(pressed('Visual Report')).toBeVisible();
  await page.getByRole('button', { name: 'Plain Text' }).click();
  await expect(pressed('Plain Text')).toBeVisible();
  await expect(pressed('Visual Report')).toHaveCount(0);
  const idl = page.getByRole('button', { name: 'Attach Custom IDL' });
  await expect(idl).toHaveAttribute('aria-expanded', 'false');
  await idl.click();
  await expect(idl).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Batch Spec (JSON)' }).click();
  await expect(pressed('Batch Spec (JSON)')).toBeVisible();
  await expect(pressed('By Program ID')).toHaveCount(0);
  await openFiles(page, 'campaign', sampleFile('campaign-v1'));
  await expect(page.getByRole('status')).toHaveText('Opened campaign-v1.json.');
  await run(page, 0).locator('summary').first().click();
  const skipped = await page.evaluate(() => {
    let level = 0;
    return [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(h => h.checkVisibility()).filter(h => {
      const jump = Number(h.tagName[1]) > level + 1;
      level = Number(h.tagName[1]);
      return jump;
    }).map(h => h.textContent.trim());
  });
  expect(skipped).toEqual([]);
});

/* ---- WEB02 security and trust center -------------------------------- */
test('trust center states the disclosure route and the limits of the release evidence', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Trust' }).click();
  await expect(page.getByRole('heading', { name: 'Security and trust' })).toBeInViewport();
  await expect(page.getByRole('link', { name: 'Report a vulnerability privately' }))
    .toHaveAttribute('href', 'https://github.com/Zerovant-Labs/tokenscope/security/advisories/new');
  await expect(page.locator('#disclosure')).toContainText('No response time is promised.');
  const release = page.locator('#releaseEvidence');
  for (const limit of ['early evaluation prerelease', 'not a supported release', 'owner-reported self-verification', 'no independent verification receipt',
    'Provenance is unsigned', 'built-in corrected escrow only', 'embed Web revision bbd298a']) {
    await expect(release).toContainText(limit);
  }
  await expect(page.locator('#platforms')).toContainText('Linux x86-64 and macOS arm64');
  await expect(release.getByRole('link', { name: /^Release notes/ }))
    .toHaveAttribute('href', 'https://github.com/Zerovant-Labs/tokenscope/releases/tag/v0.2.0');
  await expect(page.locator('#dataHandling')).toContainText('TokenScope HTTP provider writes no request or audit logs.');
  await expect(page.locator('#dataHandling')).toContainText('promises no retention period');
  await expect(page.locator('#serviceBoundary')).toContainText('Not offered:');
  await expect(page.locator('#methodology')).toContainText('nothing here is a certification');
});

test('trust center lists the accepted advisories from the keyboard on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/');
  await page.locator('#advisories summary').press('Enter');
  await expect(page.locator('#advisories tbody tr')).toHaveCount(6);
  await expect(page.getByRole('region', { name: 'Accepted dependency advisories' })).toBeVisible();
  await expect(page.locator('#advisories')).toContainText('expire on 2027-03-15');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});
