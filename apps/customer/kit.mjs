// Shared behaviour for the workspace: how a failed request is described, one write at
// a time, accessible confirmation dialogs, focus that survives a re-render, and the
// plain-language wording for retention, elapsed time and the activity log.
// Nothing here reaches the network or stores anything in the browser.

// kind: rejected (the service refused), session (signed out), denied (403), throttled,
// server, network (never reached), timeout, busy, stale (the session changed meanwhile).
export class ApiError extends Error {
  constructor(message, { status = 0, kind = 'rejected', outcomeUnknown = false, silent = false } = {}) {
    super(message);
    Object.assign(this, { status, kind, outcomeUnknown, silent });
  }
}

// A request that fails before or without an answer. For a change, the outcome is
// unknown: the service may have saved it, so the person is told to look before retrying.
export function transportError(error, method) {
  const changes = method !== 'GET';
  const timedOut = error?.name === 'TimeoutError';
  if (error?.name === 'AbortError') return new ApiError('Request cancelled.', { kind: 'stale', silent: true });
  const what = timedOut ? 'The service took too long to answer.' : 'The service could not be reached.';
  return new ApiError(changes ? `${what} The change may or may not have been saved. Refresh and check before trying again.` : `${what} Check your connection and try again.`,
    { kind: timedOut ? 'timeout' : 'network', outcomeUnknown: changes });
}

export function httpError(status, data, signedIn) {
  const said = typeof data?.error === 'string' ? data.error : '';
  if (status === 401 && signedIn) return new ApiError('Your session has ended. Sign in again.', { status, kind: 'session' });
  if (status === 403) return new ApiError(`You do not have permission to do this${said && said !== 'not permitted' ? ` (${said})` : ''}.`, { status, kind: 'denied' });
  if (status === 429) return new ApiError('Too many requests. Wait a moment, then try again.', { status, kind: 'throttled' });
  if (status >= 500) return new ApiError(`The service had a problem (status ${status}). Nothing is known to have changed. Try again shortly.`, { status, kind: 'server' });
  return new ApiError(said || `request failed (${status})`, { status });
}

// Whether trying the same request again could help.
export const retryable = error => ['network', 'timeout', 'server', 'throttled'].includes(error?.kind);

// Only one change is in flight at a time, so a second click cannot repeat it.
let writing = null;
export async function exclusive(run) {
  if (writing) throw new ApiError('Another change is still being saved. Wait for it to finish.', { kind: 'busy' });
  writing = run;
  try {
    return await run();
  } finally {
    writing = null;
  }
}

// Marks a control or form busy while `run` is in flight and ignores a repeat.
// aria-disabled, not disabled, so keyboard focus stays where it is.
export async function guard(node, run) {
  if (node.dataset.busy) return undefined;
  node.dataset.busy = '1';
  const buttons = node.matches('button') ? [node] : [...node.querySelectorAll('button')];
  node.setAttribute('aria-busy', 'true');
  for (const b of buttons) b.setAttribute('aria-disabled', 'true');
  try {
    return await run();
  } finally {
    delete node.dataset.busy;
    node.removeAttribute('aria-busy');
    for (const b of buttons) b.removeAttribute('aria-disabled');
  }
}

// Describes the focused control in `container`, returning a function that puts focus
// on its replacement after the container is rebuilt, or on `fallback`.
export function rememberFocus(container, fallback) {
  const active = document.activeElement;
  const inside = active && container.contains(active) && active !== container;
  const key = inside ? { tag: active.tagName, label: active.getAttribute('aria-label'), text: active.tagName === 'BUTTON' ? active.textContent : null } : null;
  return () => {
    if (!key) return;
    const same = key && [...container.querySelectorAll(key.tag)].find(n => n.getAttribute('aria-label') === key.label && (key.text === null || n.textContent === key.text));
    const target = same ?? fallback?.() ?? container.querySelector('h2, h3');
    if (target) {
      if (!target.matches('a, button, input, select, textarea, [tabindex]')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: false });
    }
  };
}

// A modal confirmation. Focus starts on Cancel, Tab stays inside, Escape cancels, and
// focus returns to the control that opened it. Resolves true only for the confirm button.
export function confirmDialog({ title, lines, confirm, danger = true }) {
  const mk = (tag, text, attributes = {}) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    for (const [k, v] of Object.entries(attributes)) n.setAttribute(k, v);
    return n;
  };
  const opener = document.activeElement;
  const dialog = mk('dialog', undefined, { 'aria-labelledby': 'dialogTitle', 'aria-describedby': 'dialogText' });
  const text = mk('div', undefined, { id: 'dialogText' });
  for (const line of lines) text.append(mk('p', line));
  const cancel = mk('button', 'Cancel', { type: 'button' });
  const ok = mk('button', confirm, { type: 'button', ...(danger && { class: 'danger' }) });
  const row = mk('div', undefined, { class: 'dialog-actions' });
  row.append(cancel, ok);
  dialog.append(mk('h2', title, { id: 'dialogTitle' }), text, row);
  document.body.append(dialog);
  return new Promise(resolve => {
    let answer = false;
    ok.addEventListener('click', () => { answer = true; dialog.close(); });
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (opener?.isConnected) opener.focus();
      resolve(answer);
    });
    dialog.showModal();
    cancel.focus();
  });
}

export function elapsed(ms) {
  if (!(ms >= 60_000)) return 'under a minute';
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (ms < 3_600_000) return plural(Math.floor(ms / 60_000), 'minute');
  if (ms < 86_400_000) return plural(Math.floor(ms / 3_600_000), 'hour');
  return plural(Math.floor(ms / 86_400_000), 'day');
}

const DAY = 86_400_000;
const days = ms => ms % DAY === 0 ? `${ms / DAY} day${ms === DAY ? '' : 's'}` : elapsed(ms);

// What the customer is told about keeping and deleting an engagement. `retention` is
// what the service reports; with none known, nothing is promised.
export function retentionLines(engagement, retention, at, date) {
  if (!retention) return ['Retention is not available to you.'];
  const lines = [];
  const period = retention.closed_engagement_ms;
  if (engagement.status !== 'closed') {
    lines.push(period === null ? 'No deletion is scheduled. No retention period is configured.'
      : `No deletion is scheduled while the engagement is ${engagement.status}. Once it is closed, it is deleted ${days(period)} later.`);
  } else if (period === null) {
    lines.push('Closed. No retention period is configured, so no automatic deletion is scheduled.');
  } else {
    const due = engagement.closed_at + period;
    lines.push(at >= due ? `Closed ${date(engagement.closed_at)}. Deletion is due and happens at the service’s next sweep.`
      : `Closed ${date(engagement.closed_at)}. Scheduled for deletion on or shortly after ${date(due)}, in ${elapsed(due - at)}.`);
  }
  lines.push(retention.artifact_ms === null ? 'Stored files are deleted with their engagement; no separate period applies.'
    : `Stored files are also removed ${days(retention.artifact_ms)} after they are stored.`);
  lines.push('This is the internal period for synthetic data. A period for real data has not been decided, and backups taken earlier keep a copy until they are removed.');
  return lines;
}

const VERBS = { create: 'Created', read: 'Read', update: 'Updated', list: 'Listed', delete: 'Deleted', export: 'Exported', upload: 'Uploaded', redeem: 'Redeemed' };
export const activityText = event => VERBS[event.action] ?? event.action;
// Reads and listings are most of the trail; a change is what a person usually looks for.
export const isChange = event => !['read', 'list'].includes(event.action);
export const outcomeText = outcome => outcome === 'allowed' ? 'Allowed' : outcome === 'denied' ? 'Refused: not permitted' : `Refused (${outcome})`;

// Summarises an export, naming any stored file that could not be included.
export function exportSummary(data, at) {
  const records = Object.values(data.records ?? {}).reduce((n, list) => n + list.length, 0);
  const files = (data.artifacts ?? []).filter(a => !a.error).length;
  const failed = (data.artifacts ?? []).filter(a => a.error);
  return { records, files, failed: failed.length, at,
    text: `Export saved to your device at ${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC: ${records} records and ${files} stored file${files === 1 ? '' : 's'}.`
      + (failed.length ? ` ${failed.length} stored file${failed.length === 1 ? '' : 's'} could not be included because ${failed.length === 1 ? 'it' : 'they'} failed an integrity check. Do not treat this export as complete.` : '') };
}
