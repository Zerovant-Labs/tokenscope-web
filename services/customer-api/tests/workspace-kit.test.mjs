import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, elapsed, exclusive, exportSummary, httpError, retentionLines, retryable, transportError } from '../../../apps/customer/kit.mjs';

const DAY = 86_400_000;
const date = ms => `D${ms}`;

test('a failed request says what is and is not known', () => {
  const cut = transportError(new TypeError('Failed to fetch'), 'POST');
  assert.equal(cut.outcomeUnknown, true);
  assert.match(cut.message, /may or may not have been saved/);
  assert.equal(transportError(new TypeError('x'), 'GET').outcomeUnknown, false);
  assert.match(transportError(new DOMException('t', 'TimeoutError'), 'GET').message, /too long/);
  assert.equal(transportError(new DOMException('a', 'AbortError'), 'POST').silent, true);
  assert.equal(httpError(401, { error: 'authentication required' }, true).kind, 'session');
  assert.equal(httpError(401, { error: 'authentication failed' }, false).message, 'authentication failed');
  assert.match(httpError(403, { error: 'not permitted' }, true).message, /do not have permission/);
  assert.equal(httpError(429, null, true).kind, 'throttled');
  assert.match(httpError(502, null, true).message, /Nothing is known to have changed/);
  assert.ok(retryable(httpError(503, null, true)) && !retryable(httpError(403, null, true)));
  assert.equal(httpError(409, { error: 'close the engagement first' }, true).message, 'close the engagement first');
});

test('only one change is in flight at a time', async () => {
  let release;
  const first = exclusive(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(exclusive(async () => 1), error => error instanceof ApiError && error.kind === 'busy');
  release('done');
  assert.equal(await first, 'done');
  assert.equal(await exclusive(async () => 2), 2);
});

test('elapsed time and retention are stated without promising more than is decided', () => {
  assert.equal(elapsed(1000), 'under a minute');
  assert.equal(elapsed(61 * 60_000), '1 hour');
  assert.equal(elapsed(3 * DAY), '3 days');
  const retention = { closed_engagement_ms: 30 * DAY, artifact_ms: null };
  assert.match(retentionLines({ status: 'active' }, retention, 0, date)[0], /Once it is closed, it is deleted 30 days later/);
  const closed = retentionLines({ status: 'closed', closed_at: 1000 }, retention, 1000 + 2 * DAY, date);
  assert.match(closed[0], /Scheduled for deletion on or shortly after D2592001000, in 28 days/);
  assert.match(closed[1], /no separate period/);
  assert.match(closed.at(-1), /for real data has not been decided/);
  assert.match(retentionLines({ status: 'closed', closed_at: 1000 }, retention, 1000 + 31 * DAY, date)[0], /Deletion is due/);
  assert.match(retentionLines({ status: 'closed', closed_at: 1 }, { closed_engagement_ms: null, artifact_ms: null }, 5, date)[0], /no automatic deletion/);
  assert.deepEqual(retentionLines({ status: 'closed' }, null, 0, date), ['Retention is not available to you.']);
});

test('an export that dropped a file is not called complete', () => {
  const whole = exportSummary({ records: { a: [1, 2], b: [3] }, artifacts: [{ evidence_id: 'x', content_base64: '' }] }, 0);
  assert.match(whole.text, /3 records and 1 stored file\./);
  assert.equal(whole.failed, 0);
  const partial = exportSummary({ records: { a: [1] }, artifacts: [{ error: 'integrity' }] }, 0);
  assert.equal(partial.failed, 1);
  assert.match(partial.text, /Do not treat this export as complete/);
});
