import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const fixtures = JSON.parse(await readFile(new URL('./http-v1.json', import.meta.url), 'utf8'));
const pageAsset = await readFile(new URL('../dist/web.html', import.meta.url));
const batchSpec = {
  config: { target_id: fixtures.batch.output.target_id, program_id: fixtures.batch.program_id },
  calls: [],
  checks: [],
};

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
  await expect(page).toHaveTitle('TokenScope Scanner — SVM Security Studio');
  await expect(page.getByRole('heading', { name: 'Audit Any Program Live' })).toBeVisible();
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
