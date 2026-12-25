// R3 W01: the Local operations section against OPS-1 records. Everything here is synthetic.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { ASSESSMENT, CAMPAIGN, TOKEN, invalid, record, startStub, valid } from './ops-stub.mjs';

let stub, violations;
test.beforeEach(async ({ page }) => {
  stub = await startStub();
  violations = [];
  page.on('pageerror', error => violations.push(error.message));
  page.on('console', message => { if (/Content.Security.Policy/i.test(message.text())) violations.push(message.text()); });
  await page.route(url => url.origin !== stub.origin && url.protocol.startsWith('http'), route => route.fulfill({ contentType: 'text/css', body: '' }));
});
test.afterEach(async ({ page }) => {
  await page.close();
  await stub.close();
  expect(violations).toEqual([]);
});

const jobs = page => page.locator('#jobs');
const filter = page => page.getByRole('combobox', { name: /^Show/ });
const status = page => page.locator('#jobsStatus');
const row = (page, id) => page.locator('#jobsList > li').filter({ hasText: id.slice(0, 8) });
const head = page => page.locator('#jobHead');
const field = (page, label, root = '#jobBody') => page.locator(`${root} [data-field="${label}"]`);
const control = (page, name) => page.getByRole('group', { name: 'Job controls' }).getByRole('button', { name, exact: true });
const digest = body => createHash('sha256').update(body).digest('hex');
const events = id => stub.calls('GET', new RegExp(`${id}/events$`));

async function connect(page, token = TOKEN) {
  await page.goto(stub.origin);
  await page.getByLabel('Local access token').fill(token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
}
async function open(page, id) {
  await expect(row(page, id)).toContainText('Live');
  await row(page, id).getByRole('button').click();
  await expect(head(page).getByRole('heading')).toBeFocused();
  await expect(head(page)).toContainText('Live');
}
const both = () => { stub.add(record('snapshot-running')); stub.add(record('snapshot-campaign')); };

test('the fixtures are the frozen OPS-1 bytes', async () => {
  const sums = await readFile(new URL('./fixtures/OPS-1/SHA256SUMS', import.meta.url), 'utf8');
  for (const line of sums.trim().split('\n')) {
    const [sum, name] = line.split(/\s+/);
    expect(digest(await readFile(new URL(`./fixtures/OPS-1/${name}`, import.meta.url)))).toBe(sum);
  }
});

test('accepts every valid record and refuses every invalid one', async ({ page }) => {
  await page.goto(stub.origin);
  const readers = { envelope: 'checkEnvelope', snapshot: 'checkSnapshot', job_list: 'checkJobList', capabilities: 'checkCapabilities' };
  // Records the page never reads: it creates no job, and takes the result reference from the snapshot.
  const kindOf = name => valid.records.find(r => r.name === name).record;
  const change = (doc, { remove = [], set = {} }) => {
    const at = path => { const keys = path.slice(1).split('/'), last = keys.pop(); return [keys.reduce((node, key) => node[key], doc), last]; };
    remove.forEach(path => { const [node, key] = at(path); delete node[key]; });
    Object.entries(set).forEach(([path, value]) => { const [node, key] = at(path); node[key] = value; });
    return doc;
  };
  const accepts = (fn, doc) => page.evaluate(([name, d]) => {
    try { ({ checkEnvelope, checkSnapshot, checkJobList, checkCapabilities })[name](d); return true; } catch (err) { return err instanceof TypeError ? String(err) : false; }
  }, [fn, doc]);
  let checked = 0;
  for (const r of valid.records.filter(r => readers[r.record])) {
    expect(await accepts(readers[r.record], r.document), r.name).toBe(true);
    checked++;
  }
  for (const c of invalid.records.filter(c => readers[kindOf(c.from)])) {
    expect(await accepts(readers[kindOf(c.from)], change(record(c.from), c)), c.name).toBe(false);
    checked++;
  }
  expect(checked).toBeGreaterThan(55);

  const next = (a, b) => page.evaluate(([x, y]) => follows(x, y), [a, b]);
  for (const c of invalid.events) expect(await next(record(c.previous), change(record(c.next), c)), c.name).toBe(false);
  const [a, b] = [record('event-queued'), record('event-preparing')];
  expect(await next(a, { ...b, sequence: String(BigInt(a.sequence) + 1n) })).toBe(true);
});

test('follows two jobs at once with a bearer header, exact numbers and no invented percentage', async ({ page }) => {
  both();
  await connect(page);
  await expect(status(page)).toHaveText('Connected. 2 job(s) loaded.');
  await expect(row(page, ASSESSMENT)).toContainText('12 of 40 count (30%)');
  await expect(row(page, CAMPAIGN)).toContainText('9007199254740993 count');
  await expect(row(page, CAMPAIGN)).not.toContainText('%');
  await open(page, ASSESSMENT);
  await expect(row(page, CAMPAIGN)).toContainText('Live');
  const metric = value => [{ name: 'cases', kind: 'counter', unit: 'count', value, total: '40', status: 'measured' }];
  stub.emit(ASSESSMENT, { event_type: 'metrics', metrics: metric('20') });
  stub.emit(CAMPAIGN, { event_type: 'metrics', metrics: [{ ...metric('9007199254740995')[0], total: null }] });
  await expect(field(page, 'cases')).toHaveText('20 of 40 count (50%)');
  await expect(row(page, CAMPAIGN)).toContainText('9007199254740995 count');
  await expect(field(page, 'resident_memory')).toHaveText('Unavailable');
  await expect(jobs(page).getByRole('progressbar', { name: 'cases' })).toHaveAttribute('value', '50');
  await expect(field(page, 'Data source')).toContainText('Live');
  await open(page, CAMPAIGN);
  const working = jobs(page).getByRole('progressbar', { name: 'Working, total unknown' });
  await expect(working).toHaveCount(0); // its animation is hidden under reduced motion, the state text stays
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(working).toBeVisible();
  await expect(working).not.toHaveAttribute('value');

  expect(events(ASSESSMENT)[0].headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'last-event-id': '7' });
  expect(events(ASSESSMENT)).toHaveLength(1);
  expect(stub.requests.some(r => r.path.includes(TOKEN))).toBe(false);
  const kept = await page.evaluate(() => [location.href, document.cookie, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }),
    document.documentElement.outerHTML, ...[...document.querySelectorAll('input')].map(i => i.value)].join('\n'));
  expect(kept).not.toContain(TOKEN);
});

test('replaces state from a snapshot after a gap, a resync event and a stale cursor, and ignores duplicates', async ({ page }) => {
  both();
  await connect(page);
  await open(page, ASSESSMENT);
  const old = stub.jobs.get(ASSESSMENT).latest;
  stub.emit(ASSESSMENT, { event_type: 'heartbeat', message: 'first' });
  await expect(field(page, 'Message')).toHaveText('first');
  stub.send(ASSESSMENT, { ...old, message: 'replayed' });
  stub.emit(ASSESSMENT, { event_type: 'heartbeat', message: 'missed' }, { quiet: true });
  stub.emit(ASSESSMENT, { event_type: 'heartbeat', message: 'after the gap' });
  await expect(field(page, 'Message')).toHaveText('after the gap');
  await expect.poll(() => events(ASSESSMENT).length).toBe(2);
  expect(events(ASSESSMENT)[1].headers['last-event-id']).toBe(stub.jobs.get(ASSESSMENT).latest.sequence);

  await expect(head(page)).toContainText('Live');
  let stale = true;
  stub.intercept = call => {
    if (!stale || !call.path.endsWith(`${ASSESSMENT}/events`)) return null;
    stale = false;
    return [409, { ...record('error'), code: 'stale-cursor' }];
  };
  stub.emit(ASSESSMENT, { event_type: 'resync', message: 'overflow' });
  await expect(field(page, 'Message')).toHaveText('overflow');
  await expect.poll(() => events(ASSESSMENT).length).toBe(4);
  await expect(head(page)).toContainText('Live');
});

test('reconnects with growing delays and keeps the job state apart from the connection', async ({ page }) => {
  stub.add(record('snapshot-running'));
  await connect(page);
  await open(page, ASSESSMENT);
  for (let i = 1; i <= 2; i++) {
    stub.drop(ASSESSMENT);
    await expect(head(page)).toContainText('Reconnecting');
    await expect(field(page, 'State')).toHaveText('running');
    await expect.poll(() => events(ASSESSMENT).length).toBe(i + 1);
    await expect(head(page)).toContainText('Live');
  }
  const times = events(ASSESSMENT).map(r => r.at);
  expect(times[1] - times[0]).toBeGreaterThanOrEqual(950);
  expect(times[2] - times[1]).toBeGreaterThanOrEqual(1950);
});

test('marks a silent working job as stale and recovers on the next event', async ({ page }) => {
  stub.add(record('snapshot-running'));
  await page.clock.install();
  await connect(page);
  await open(page, ASSESSMENT);
  await page.clock.fastForward(16000);
  await expect(head(page)).toContainText('Stale');
  await expect(field(page, 'State')).toHaveText('running');
  stub.emit(ASSESSMENT, { event_type: 'heartbeat' });
  await expect(head(page)).toContainText('Live');
});

test('offers only the snapshot controls, confirms a cancel and shows the durable result of another job', async ({ page }) => {
  both();
  await connect(page);
  await open(page, ASSESSMENT);
  await expect(control(page, 'Resume job')).toHaveCount(0);
  await expect(control(page, 'Save checkpoint')).toHaveCount(0);
  page.once('dialog', dialog => dialog.dismiss());
  await control(page, 'Cancel job').click();
  expect(stub.calls('POST', /./)).toEqual([]);
  page.once('dialog', dialog => dialog.accept());
  await control(page, 'Cancel job').press('Enter');
  await expect(status(page)).toContainText('cancel accepted');
  await expect(control(page, 'Cancel job')).toHaveCount(0);
  await expect(head(page).getByRole('heading')).toBeFocused();
  expect(stub.calls('POST', /cancel$/)[0].body).toEqual(record('control-cancel'));
  stub.emit(ASSESSMENT, { state: 'stopping' });
  stub.emit(ASSESSMENT, { state: 'cancelled' });
  await expect(field(page, 'State')).toHaveText('cancelled');
  await expect(field(page, 'Evidence')).toContainText('Partial');
  await expect(head(page)).toContainText('Final');

  await open(page, CAMPAIGN);
  const result = record('snapshot-completed').result;
  stub.emit(CAMPAIGN, { state: 'completed', stage: 'persist' }, { snapshot: { controls: [], result, partial: false } });
  await expect(field(page, 'Result', '#jobBody')).toHaveText(result.digest);
  await expect(field(page, 'Result size')).toHaveText('18446744073709551615 bytes');
  await expect(page.locator('#announcer')).toContainText('completed');
  const before = stub.requests.length;
  await control(page, 'Check a saved result').click();
  await expect(page.getByLabel('Expected SHA-256')).toHaveValue(result.digest);
  await page.waitForTimeout(1500);
  expect(stub.requests).toHaveLength(before); // a final job is not followed
});

test('refreshes the controls after a state change and pauses and resumes a campaign', async ({ page }) => {
  stub.add(record('snapshot-campaign'));
  await connect(page);
  await open(page, CAMPAIGN);
  await control(page, 'Pause at checkpoint').click();
  await expect.poll(() => stub.calls('POST', /checkpoint$/).length).toBe(1);
  expect(stub.calls('POST', /checkpoint$/)[0].body).toEqual(record('control-pause'));
  const { controls, checkpoint } = record('snapshot-paused');
  stub.emit(CAMPAIGN, { state: 'paused' }, { snapshot: { controls, checkpoint } });
  await expect(control(page, 'Pause at checkpoint')).toHaveCount(0);
  await control(page, 'Resume job').click();
  await expect.poll(() => stub.calls('POST', /resume$/).length).toBe(1);
  expect(stub.calls('POST', /resume$/)[0].body).toEqual(record('control-resume'));
});

test('reports a refused control and reads the job again', async ({ page }) => {
  stub.add(record('snapshot-running'));
  await connect(page);
  await open(page, ASSESSMENT);
  stub.intercept = call => call.path.endsWith('/cancel') ? [409, { ...record('error'), code: 'conflict', message: 'the job is on another attempt' }] : null;
  page.once('dialog', dialog => dialog.accept());
  const reads = stub.calls('GET', new RegExp(`${ASSESSMENT}$`)).length;
  await control(page, 'Cancel job').click();
  await expect(status(page)).toContainText('cancel not confirmed: the job is on another attempt (conflict)');
  await expect.poll(() => stub.calls('GET', new RegExp(`${ASSESSMENT}$`)).length).toBeGreaterThan(reads);
  await expect(field(page, 'State')).toHaveText('running');
});

test('an expired session stops every request and clears the view', async ({ page }) => {
  both();
  await connect(page);
  await open(page, ASSESSMENT);
  stub.intercept = () => [401, { ...record('error'), code: 'expired', message: 'session missing or expired' }];
  stub.drop(ASSESSMENT);
  await expect(status(page)).toHaveText('Session ended: session missing or expired (expired). Enter a current access token.');
  await expect(page.locator('#jobsList')).toBeEmpty();
  await expect(page.locator('#jobBody')).toBeEmpty();
  await expect(page.getByLabel('Local access token')).toBeVisible();
  const before = stub.requests.length;
  await page.waitForTimeout(2500);
  expect(stub.requests).toHaveLength(before);
});

test('explains a wrong token, a server without the API, an unknown version and a job that went away', async ({ page }) => {
  await connect(page, 'wrong-value');
  await expect(status(page)).toContainText('Session ended');
  stub.intercept = () => [404, { error: 'not found' }];
  await connect(page);
  await expect(status(page)).toHaveText('Could not connect: this server does not offer live jobs.');
  stub.intercept = () => null;
  stub.capabilities.schema_version = 2;
  await connect(page);
  await expect(status(page)).toContainText('is not an OPS-1 version 1 record');
  stub.capabilities.schema_version = 1;
  both();
  await connect(page);
  await open(page, ASSESSMENT);
  stub.jobs.delete(ASSESSMENT);
  stub.drop(ASSESSMENT);
  await expect(head(page)).toContainText('Disconnected');
  await expect(head(page)).toContainText('no such route or job (not-found)');
  await expect(row(page, CAMPAIGN)).toContainText('Live');
});

test('shows empty, filtered and paged lists and the server readiness', async ({ page }) => {
  await connect(page);
  await expect(page.locator('#jobsEmpty')).toHaveText('This project has no jobs yet.');
  await page.getByText('Server readiness: starting jobs is on').click();
  await expect(field(page, 'campaign', '#jobsReady')).toHaveText('Unavailable: No campaign backend is installed');
  stub.add(record('snapshot-running'));
  stub.nextCursor = 'page-2';
  const done = record('snapshot-completed');
  done.latest.job_id = '11111111-2222-4333-8444-555555555555';
  stub.pages['page-2'] = [done];
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('#jobsEmpty')).toBeEmpty();
  await page.getByRole('button', { name: 'Load more jobs' }).click();
  await expect(page.locator('#jobsList > li')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Load more jobs' })).toBeHidden();
  await filter(page).selectOption('ended');
  await expect(row(page, ASSESSMENT)).toBeHidden();
  await expect(row(page, done.latest.job_id)).toBeVisible();
});

test('opens a limited number of streams and gives a freed one to the next job', async ({ page }) => {
  const ids = Array.from({ length: 6 }, (_, i) => `${i}0000000-0000-4000-8000-000000000000`);
  for (const id of ids) { const s = record('snapshot-running'); s.latest.job_id = id; stub.add(s); }
  await connect(page);
  await expect.poll(() => stub.streams.size).toBe(4);
  await expect(row(page, ids[5])).toContainText('Not followed');
  stub.emit(ids[0], { state: 'failed', error: { code: 'setup_error', message: 'no backend', retryable: false } }, { snapshot: { controls: [] } });
  await expect(row(page, ids[4])).toContainText('Live');
  await expect(row(page, ids[0])).toContainText('Final');
});

test('shows server and imported text as text', async ({ page }) => {
  const hostile = '<img src=x onerror="document.title=1"><b>bold</b>';
  const snapshot = record('snapshot-running');
  snapshot.latest.message = hostile;
  stub.add(snapshot);
  await connect(page);
  await open(page, ASSESSMENT);
  await expect(field(page, 'Message')).toHaveText(hostile);
  await page.getByLabel('Read as').selectOption('operation_snapshot');
  await page.locator('#evidenceFile').setInputFiles({ name: 'job.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(snapshot)) });
  await expect(field(page, 'Message', '#evidenceView')).toHaveText(hostile);
  await expect(page.locator('#jobs img, #jobs b, #evidence img, #evidence b')).toHaveCount(0);
});

test('opens a saved snapshot as static data with its trust state and no request', async ({ page }) => {
  stub.add(record('snapshot-running'));
  await connect(page);
  await open(page, ASSESSMENT);
  const saved = page.waitForEvent('download');
  await control(page, 'Save job snapshot').click();
  const body = await readFile(await (await saved).path());
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(status(page)).toHaveText('Disconnected.');
  const before = stub.requests.length;
  const load = async (buffer, expected) => {
    await page.getByLabel('Read as').selectOption('operation_snapshot');
    await page.getByLabel('Expected SHA-256').fill(expected);
    await page.locator('#evidenceFile').setInputFiles({ name: 'job.json', mimeType: 'application/json', buffer });
  };
  await load(body, '');
  await expect(field(page, 'Data source', '#evidenceView')).toHaveText('Imported file: static, not live');
  await expect(field(page, 'Checksum check', '#evidenceView')).toHaveText('Not compared with a trusted receipt');
  await expect(field(page, 'State', '#evidenceView')).toHaveText('running');
  await expect(page.locator('#evidenceView').getByRole('button', { name: /Cancel|Resume/ })).toHaveCount(0);
  await expect(page.locator('#evidenceView progress:not([value])')).toHaveCount(0);
  await load(body, digest(body));
  await expect(field(page, 'Checksum check', '#evidenceView')).toHaveText('Matches the expected SHA-256');
  await load(body, 'a'.repeat(64));
  await expect(page.locator('#evidenceError')).toContainText('does not match the expected SHA-256');
  await load(Buffer.from(JSON.stringify({ ...record('snapshot-running'), result: record('snapshot-completed').result })), '');
  await expect(page.locator('#evidenceError')).toContainText('a job that has not ended has no result');
  expect(stub.requests).toHaveLength(before);
});

test('works from the keyboard, returns focus and announces stages politely', async ({ page, browserName }) => {
  both();
  await page.goto(stub.origin);
  await page.getByLabel('Local access token').focus();
  await page.keyboard.type(TOKEN);
  await page.keyboard.press('Enter');
  await expect(filter(page)).toBeFocused();
  const opener = row(page, ASSESSMENT).getByRole('button');
  await expect(opener).toHaveAccessibleName(/^Open assessment job escrow-fixed/);
  await opener.press('Enter');
  await expect(head(page).getByRole('heading')).toBeFocused();
  await expect(control(page, 'Cancel job')).toBeVisible();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(control(page, 'Cancel job')).toBeFocused();
  await expect(head(page)).toContainText('Live');
  stub.emit(ASSESSMENT, { event_type: 'heartbeat', message: 'still here' });
  await expect(field(page, 'Message')).toHaveText('still here');
  await expect(control(page, 'Cancel job')).toBeFocused(); // an update does not move focus
  stub.emit(ASSESSMENT, { stage: 'evaluation' });
  await expect(page.locator('#announcer')).toHaveText(/running, evaluation\.$/);
  await control(page, 'Close job').press('Enter');
  await expect(opener).toBeFocused();
  await expect(page.locator('#jobBody')).toBeEmpty();
});

for (const width of [320, 1280]) {
  test(`fits a job at ${width}px without horizontal page scrolling`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    both();
    await connect(page);
    await open(page, CAMPAIGN);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => [...document.querySelectorAll('#jobs *')].filter(el => el.checkVisibility() && el.getBoundingClientRect().right > window.innerWidth + 1).map(el => el.tagName))).toEqual([]);
  });
}
