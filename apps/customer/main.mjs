// Sign-in, navigation and data for the workspace. The session token is held in
// this module only: nothing is written to browser storage, so a reload signs out.
import { TABLE_PAGE, element, engagementView, submissionForm, when } from './engagements.mjs';
import { revisionForm, startEngagementForm } from './intake.mjs';
import { ApiError, exclusive, guard, httpError, rememberFocus, retryable, transportError } from './kit.mjs';
import { operationsView } from './readiness.mjs';
import { reportSection } from './report.mjs';
import { reviewWorkView } from './reviewer.mjs';
import { settingsView } from './settings.mjs';
import { begin, finish, providers } from './federated.mjs';
import { countText, loadNotices, notificationsView } from './notifications.mjs';
import { supportView } from './support.mjs';

// What an engagement screen reads, each as one page the service sends (never the whole list): how to ask, and how many to read at once.
// Anything longer stays on the service, and the table that shows it fetches the next page when asked.
const COLLECTIONS = { consents: 'order=desc&limit=100', revisions: 'order=desc&limit=100', preferences: 'limit=100', pilotreports: 'expand=revision&limit=20', signersets: 'limit=100',
  monitorsubscriptions: 'limit=100', retestrequests: 'limit=100' };
const NOT_BY_ENGAGEMENT = ['signersets'];
const $ = id => document.getElementById(id);
let session = null;
// Ends every request still in flight when the session ends.
let controller = new AbortController();
// The organization being viewed: a customer's own, or one a reviewer named.
let organizationId = null;
let selected = null;

// Two live regions: a polite one for results and an assertive one for what went wrong.
// The text is cleared first so that a repeated message is announced again.
const timers = {};
function say(id, text) {
  const node = $(id);
  clearTimeout(timers[id]);
  node.textContent = '';
  if (text) timers[id] = setTimeout(() => { node.textContent = text; }, 30);
}
const announce = text => { say('alert', ''); say('status', text); };
const fail = text => { say('status', ''); say('alert', text); };
// A refusal or failure, unless the session ending has already said so.
const report = (prefix, error) => { if (!error.silent) fail(`${prefix}${error.message}`); };

async function api(method, path, body, raw) {
  const send = async () => {
    const headers = {};
    if (session) headers.Authorization = `Bearer ${session.token}`;
    if (body !== undefined) headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json';
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(raw ? 60_000 : 20_000)]);
    let response;
    let data = null;
    try {
      response = await fetch(`/v1${path}`, { method, headers, signal, body: raw || body === undefined ? body : JSON.stringify(body) });
      if (response.status !== 204) data = await response.json().catch(error => {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
        return null;
      });
    } catch (error) {
      throw transportError(error, method);
    }
    if (response.ok) {
      if (data === null && response.status !== 204) throw new ApiError('The service sent an answer this page cannot read.', { kind: 'server', outcomeUnknown: method !== 'GET' });
      return data;
    }
    const error = httpError(response.status, data, !!session);
    if (error.kind === 'session') {
      signedOut(error.message);
      error.silent = true;
    }
    throw error;
  };
  // One change at a time: a second click or a second tab of work cannot repeat it.
  const leaving = method === 'DELETE' && path === '/session';
  if (method !== 'GET') return leaving ? send() : exclusive(send);
  return send();
}

function signedOut(message, { problem = true } = {}) {
  const had = !!session;
  controller.abort(new DOMException('signed out', 'AbortError'));
  controller = new AbortController();
  session = null;
  organizationId = null;
  selected = null;
  retentions.clear();
  shown += 1;
  opening += 1;
  $('workspace').hidden = true;
  $('signIn').hidden = false;
  for (const id of ['engagements', 'intake', 'engagement', 'reviewWork', 'notifications', 'support', 'settings', 'operations', 'navigation']) $(id).replaceChildren();
  document.title = 'TokenScope engagement workspace (synthetic data)';
  (problem ? fail : announce)(message);
  // Focus moves only if it was in the workspace that has just gone.
  if (had) $('signInHeading').focus();
}

// What the service says about how long records are kept, once per organization.
const retentions = new Map();
async function retention() {
  if (session.role === 'staff_reviewer') return null;
  if (!retentions.has(organizationId)) {
    try {
      retentions.set(organizationId, (await api('GET', base())).retention ?? null);
    } catch (error) {
      if (error.kind === 'session') throw error;
      return null;
    }
  }
  return retentions.get(organizationId);
}
const base = () => `/organizations/${organizationId}`;

// What a panel shows when it cannot load, or when a refresh failed and the old content stays.
function failureBox(error, retry, stale) {
  const box = element('div', null, stale ? { class: 'stale' } : {});
  box.append(element('p', `${stale ? 'These details may be out of date: the latest refresh failed. ' : 'Could not load this. '}${error.message}`));
  if (retry && retryable(error)) {
    const button = element('button', 'Retry', { type: 'button' });
    button.addEventListener('click', () => guard(button, retry));
    box.append(button);
  }
  return box;
}

// A slow earlier selection must not replace a later one.
const monitorParams = new Map();
let shown = 0;
async function show(engagementId, { focus = false, quiet = false } = {}) {
  const mine = ++shown;
  const container = $('engagement');
  const sameView = container.dataset.engagement === engagementId && container.querySelector('h2');
  selected = engagementId;
  container.setAttribute('aria-busy', 'true');
  if (!sameView) container.replaceChildren(element('p', 'Loading the engagement…'));
  const restore = rememberFocus(container);
  try {
    const engagement = await api('GET', `${base()}/engagements/${engagementId}`);
    // Reviewers do not read consent records; the service checks consent for them.
    const skipped = name => ['consents', 'monitorevents', 'acknowledgments', 'preferences', 'signersets', 'monitorsubscriptions', 'retestrequests'].includes(name) && session.role === 'staff_reviewer';
    // One page of a list, as an array that knows how many exist and how to read the next page. Never the whole list.
    const pageOf = async (name, query) => {
      const url = after => `${base()}/${name}?${query}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const first = await api('GET', url());
      let cursor = first.next_after;
      return Object.assign(first.items, { total: first.total, summary: first.summary, async fetchNext() {
        const next = await api('GET', url(cursor));
        cursor = next.next_after;
        return next;
      } });
    };
    const scoped = `engagement_id=${engagementId}`;
    // Scan's events stay on the service: the first page, with a summary of all of them, and a loader for narrower or later pages.
    const load = async (p = {}, after, { summary = false, limit = TABLE_PAGE } = {}) => {
      const qs = new URLSearchParams({ engagement_id: engagementId, expand: 'acknowledgment', limit: String(limit), order: p.order ?? 'desc' });
      for (const [name, value] of [['q', p.q], ['kind', p.kind], ['acknowledged', p.unacked ? 'false' : ''], ['after', after], ['summary', summary ? '1' : '']]) if (value) qs.set(name, value);
      return api('GET', `${base()}/monitorevents?${qs}`);
    };
    const params = monitorParams.get(engagementId) ?? { order: 'desc' };
    monitorParams.set(engagementId, params);
    const [lists, members, retained, firstPage, evidence, reviews, pilotReviews] = await Promise.all([
      Promise.all(Object.entries(COLLECTIONS).map(async ([name, query]) => [name, skipped(name) ? Object.assign([], { total: 0 }) : await pageOf(name, NOT_BY_ENGAGEMENT.includes(name) ? query : `${scoped}&${query}`)])),
      session.role === 'owner' ? api('GET', `${base()}/memberships?limit=500`).then(r => Object.assign(r.items, { total: r.total })) : [],
      retention(),
      skipped('monitorevents') ? { items: [], total: 0, summary: { events: 0, highest: 0, gaps: [], programs: [], unacknowledged_by_kind: {} } } : load(params, undefined, { summary: true }),
      // Findings are worked out by the service: each evidence with its latest review, each review with its fix, retests and where it stands.
      pageOf('evidence', `${scoped}&order=desc&expand=review&limit=100`),
      pageOf('reviews', `${scoped}&expand=finding&summary=1&limit=25`),
      api('GET', `${base()}/reviews?${scoped}&pilot=1&latest=finding&expand=finding&limit=500`).then(r => r.items),
    ]);
    const findings = { evidence, reviews, summary: reviews.summary, pilotReviews };
    // The consents still in force for each purpose, asked of the service so one beyond the first page of the record is not missed.
    const liveConsents = skipped('consents') ? {} : Object.fromEntries(await Promise.all(['import_evidence', 'staff_review'].map(async purpose => [purpose, await pageOf('consents', `${scoped}&purpose=${purpose}&status=active&limit=100`)])));
    const monitor = { params, load, page: firstPage, summary: firstPage.summary };
    if (mine !== shown || !session) return false;
    const records = Object.fromEntries(lists);
    // One change, then the engagement is read again.
    const act = async (request, done) => {
      try {
        // One request, or several made in turn: each stops the rest if it fails.
        for (const [method, path, body] of Array.isArray(request[0]) ? request : [request]) await api(method, `${base()}/${path}`, body);
      } catch (error) {
        return report('Not done: ', error);
      }
      if (await show(engagement.id, { quiet: true })) announce(done);
      else fail(`${done} It was saved, but the page could not be refreshed. Use Refresh to see the current state.`);
    };
    const post = (path, body) => api('POST', `${base()}/${path}`, body);
    const view = engagementView(engagement, records, Date.now(), { monitor, findings, liveConsents, session, members, act, post, announce, fail, retention: retained, read: path => api('GET', `${base()}/${path}`),
      refresh: () => show(engagement.id, { quiet: true }) });
    const revisions = records.revisions;
    if (session.role !== 'staff_reviewer') view.append(reportSection(engagement, { fetch: () => api('GET', `${base()}/engagements/${engagement.id}/report`), announce, fail }));
    const refresh = element('button', 'Refresh', { type: 'button' });
    refresh.addEventListener('click', () => guard(refresh, async () => { if (await show(engagement.id)) announce('Engagement refreshed.'); }));
    const loaded = element('p', `Loaded ${when(Date.now())}. `);
    loaded.append(refresh);
    view.querySelector('h2').after(loaded);
    // The server decides; this only avoids offering what it would refuse.
    if (['owner', 'member'].includes(session.role) && engagement.status === 'active') view.append(revisionForm(engagement, act));
    if (['owner', 'member'].includes(session.role) && engagement.status === 'active' && revisions.length) {
      view.append(submissionForm(engagement, revisions, (record, bytes, problem) => submit(engagement, record, bytes, problem)));
    }
    container.dataset.engagement = engagement.id;
    container.replaceChildren(view);
    const heading = view.querySelector('h2');
    heading.setAttribute('tabindex', '-1');
    if (focus) heading.focus();
    else restore();
    return true;
  } catch (error) {
    if (mine !== shown || error.silent) return false;
    const retry = () => show(engagementId);
    if (sameView) {
      container.querySelector('.stale')?.remove();
      container.prepend(failureBox(error, retry, true));
    } else {
      container.replaceChildren(failureBox(error, retry, false));
    }
    if (!quiet) report('Not loaded: ', error);
    return false;
  } finally {
    if (mine === shown) container.removeAttribute('aria-busy');
  }
}

// A new engagement starts as a draft; the list is read again and the new one chosen.
async function startEngagement(record, problem) {
  if (problem) return fail(problem), false;
  let made;
  try {
    made = await api('POST', `${base()}/engagements`, record);
  } catch (error) {
    return report('Not done: ', error), false;
  }
  selected = made.id;
  try {
    await listEngagements();
    announce('Engagement started as a draft. An owner activates it before evidence can be submitted.');
    await show(made.id, { focus: true, quiet: true });
  } catch (error) {
    fail('The engagement was saved, but the page could not be refreshed. Use Refresh to see it.');
  }
  return true;
}

// A record made but its file not stored is finished by storing the file, not by a second record.
let stranded = null;
async function submit(engagement, record, bytes, problem) {
  if (problem) return fail(problem);
  const resume = stranded?.engagementId === engagement.id && stranded.digest === record.artifact_sha256 ? stranded : null;
  try {
    const evidence = resume ?? await api('POST', `${base()}/evidence`, record);
    stranded = { engagementId: engagement.id, digest: record.artifact_sha256, id: evidence.id };
    await api('PUT', `${base()}/evidence/${evidence.id}/content`, bytes, true);
    stranded = null;
    announce(await show(engagement.id, { quiet: true }) ? 'Evidence submitted and its file stored.'
      : 'Evidence submitted and its file stored. The page could not be refreshed; use Refresh.');
  } catch (error) {
    if (!stranded) return report('Not submitted: ', error);
    const message = `The evidence record was made but its file was not stored: ${error.message} Choose the same file and submit again to finish the upload. No second record is made.`;
    await show(engagement.id, { quiet: true });
    if (!error.silent) fail(message);
  }
}

async function listEngagements() {
  const first = await api('GET', `${base()}/engagements?limit=100`);
  const engagements = [...first.items];
  retentions.delete(organizationId);
  const rowOf = engagement => {
    const button = element('button', `${engagement.title} (${engagement.status})`,
      { type: 'button', 'aria-pressed': String(engagement.id === selected) });
    button.addEventListener('click', () => {
      for (const other of $('engagements').querySelectorAll('button[aria-pressed]')) other.setAttribute('aria-pressed', String(other === button));
      show(engagement.id, { focus: true });
    });
    const item = element('li');
    item.append(button);
    return item;
  };
  $('engagements').replaceChildren(...engagements.map(rowOf));
  // The rest stay on the service until asked for.
  let cursor = first.next_after;
  if (cursor) {
    const more = element('li');
    const button = element('button', '', { type: 'button' });
    const label = () => `Show more engagements (${engagements.length} of ${first.total} shown)`;
    button.textContent = label();
    button.addEventListener('click', () => guard(button, async () => {
      const next = await api('GET', `${base()}/engagements?limit=100&after=${encodeURIComponent(cursor)}`);
      cursor = next.next_after;
      engagements.push(...next.items);
      more.before(...next.items.map(rowOf));
      if (cursor) button.textContent = label(); else more.remove();
    }));
    more.append(button);
    $('engagements').append(more);
  }
  return engagements;
}

const PANELS = { engagementsPanel: 'Engagements', reviewWork: 'My review work', support: 'Help from staff', notifications: 'Notifications', settings: 'Settings', operations: 'Operations' };
const loading = new Map();
// Builds a panel's content. The old content stays, marked out of date, if a refresh fails.
async function loadInto(target, build) {
  const mine = (loading.get(target) ?? 0) + 1;
  loading.set(target, mine);
  const restore = rememberFocus(target);
  target.setAttribute('aria-busy', 'true');
  const had = target.firstChild;
  if (!had) target.append(element('p', 'Loading…'));
  try {
    const view = await build();
    if (loading.get(target) !== mine || !session) return false;
    target.replaceChildren(view);
    restore();
    return true;
  } catch (error) {
    if (loading.get(target) !== mine || error.silent || !session) return false;
    const retry = () => loadInto(target, build);
    if (had) {
      target.querySelector(':scope > .stale')?.remove();
      target.prepend(failureBox(error, retry, true));
    } else target.replaceChildren(failureBox(error, retry, false));
    fail(`Not loaded: ${error.message}`);
    return false;
  } finally {
    if (loading.get(target) === mine) target.removeAttribute('aria-busy');
  }
}

let opening = 0;
async function open(panel, { focus = false } = {}) {
  const mine = ++opening;
  for (const id of Object.keys(PANELS)) $(id).hidden = id !== panel;
  for (const button of $('navigation').querySelectorAll('button')) {
    if (button.dataset.panel === panel) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  document.title = `${PANELS[panel]} - TokenScope engagement workspace`;
  let heading = $('engagementsHeading');
  if (panel === 'settings') {
    const render = () => loadInto($('settings'), () => settingsView({ session, api, base: base(), announce, fail, report, retention, refresh: render, signedOut, renamed: name => { $('organization').textContent = name; } }));
    await render();
    heading = $('settings').querySelector('h2');
  } else if (panel === 'reviewWork') {
    const render = () => loadInto($('reviewWork'), () => reviewWorkView({ api, open: async (organization, engagement) => {
      // The same engagement page as the other route: the organization is the one the service named.
      organizationId = organization;
      selected = engagement;
      await open('engagementsPanel', { focus: true });
    } }));
    await render();
    heading = $('reviewWork').querySelector('h2');
  } else if (panel === 'notifications') {
    const render = () => loadInto($('notifications'), () => notificationsView({ api, base: base(), open: async id => { selected = id; await open('engagementsPanel', { focus: true }); } }));
    await render();
    heading = $('notifications').querySelector('h2');
    refreshBadge();
  } else if (panel === 'support') {
    const render = () => loadInto($('support'), () => supportView({ session, api, base: base(), announce, fail, report, refresh: render }));
    await render();
    heading = $('support').querySelector('h2');
  } else if (panel === 'operations') {
    const render = () => loadInto($('operations'), () => operationsView({ api, announce, fail, report, refresh: render }));
    await render();
    heading = $('operations').querySelector('h2');
  } else if (organizationId) {
    let engagements;
    try {
      engagements = await listEngagements();
    } catch (error) {
      if (mine !== opening) return;
      selected = null;
      $('engagements').replaceChildren();
      $('engagement').replaceChildren(failureBox(error, () => open(panel), false));
      return report('Not available: ', error);
    }
    if (mine !== opening) return;
    selected = engagements.some(e => e.id === selected) ? selected : null;
    if (selected) await show(selected);
    else $('engagement').replaceChildren(element('p', engagements.length ? 'No engagement is chosen.' : 'No engagement is available to you.'));
    if (mine === opening) announce(engagements.length ? 'Choose an engagement.' : 'No engagement is available to you.');
  }
  if (focus && mine === opening && heading) {
    heading.setAttribute('tabindex', '-1');
    heading.focus();
  }
}

// The count on the Notifications button. Best effort: a failure leaves the plain label, never a wrong number.
async function refreshBadge() {
  const button = $('navigation').querySelector('button[data-panel="notifications"]');
  if (!button) return;
  try {
    { const found = await loadNotices({ api, base: base() }); button.textContent = countText(found.notices.length, found.partial); }
  } catch {
    button.textContent = PANELS.notifications;
  }
}

async function enter() {
  const panels = session.role === 'staff_admin' ? ['operations'] : session.role === 'staff_reviewer' ? ['engagementsPanel', 'reviewWork'] : ['engagementsPanel', 'notifications', 'support', 'settings'];
  $('navigation').replaceChildren(...panels.map(panel => {
    const button = element('button', PANELS[panel], { type: 'button', 'data-panel': panel });
    button.addEventListener('click', () => open(panel, { focus: true }));
    return button;
  }));
  organizationId = session.organization_id;
  $('choose').hidden = session.role !== 'staff_reviewer';
  $('intake').replaceChildren(...(['owner', 'member'].includes(session.role) ? [startEngagementForm(startEngagement)] : []));
  $('organization').textContent = organizationId ? (await api('GET', base())).name : 'Staff';
  $('whoami').textContent = `Signed in with the ${session.role} role.`;
  $('signIn').hidden = true;
  $('workspace').hidden = false;
  $('organization').focus();
  if (session.role === 'staff_reviewer') announce('Enter the organization you were assigned to.');
  refreshBadge();
  await open(panels[0]);
}

// Sign in through an identity provider, when the operator configured one. The password form stays as it is.
async function federated() {
  const here = location.origin + location.pathname;
  let returned = null;
  try {
    returned = await finish({ api, search: location.search, clean: () => history.replaceState(null, '', location.pathname) });
  } catch (error) {
    fail(`Not signed in: ${error.message}`);
  }
  if (returned) {
    try {
      session = { token: returned.token };
      Object.assign(session, await api('GET', '/session'));
      return await enter();
    } catch (error) {
      if (!error.silent) signedOut(`Not signed in: ${error.message}`);
      return;
    }
  }
  const list = await providers(api);
  if (!list.length) return;
  const box = element('section', null, { 'aria-label': 'Identity provider sign-in' });
  box.append(element('h3', 'Or sign in through your identity provider'));
  box.append(element('p', 'You are sent to the provider and back. Choose Staff account above for a staff sign-in; otherwise enter your organization ID first.'));
  for (const provider of list) {
    const label = `Continue with ${new URL(provider.issuer).host}`;
    const button = element('button', label, { type: 'button' });
    button.addEventListener('click', () => guard(button, async () => {
      const staff = staffBox.checked;
      const organization = $('signIn').elements.organization_id.value.trim();
      if (!staff && !organization) return fail('Enter your organization ID first.');
      try {
        await begin({ api, provider, organization, staff, here, go: url => location.assign(url) });
      } catch (error) {
        fail(`Not signed in: ${error.message}`);
      }
    }));
    box.append(button, ' ');
  }
  $('signIn').after(box);
}

const staffBox = $('staff');
staffBox.addEventListener('change', () => {
  const field = $('signIn').elements.organization_id;
  field.required = !staffBox.checked;
  field.closest('label').hidden = staffBox.checked;
});

$('signIn').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  guard(form, async () => {
    const { organization_id: organization, email, password, totp } = Object.fromEntries(new FormData(form));
    const staff = staffBox.checked;
    try {
      const { token } = await api('POST', staff ? '/staff/sessions' : '/sessions',
        { email, password, totp, ...(!staff && { organization_id: organization }) });
      session = { token };
      Object.assign(session, await api('GET', '/session'));
      form.reset();
      staffBox.dispatchEvent(new Event('change'));
      await enter();
    } catch (error) {
      if (!error.silent) signedOut(`Not signed in: ${error.message}`);
    }
  });
});

$('choose').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  guard(form, async () => {
    organizationId = form.elements.organization.value.trim();
    selected = null;
    $('engagement').replaceChildren();
    await open('engagementsPanel');
  });
});

$('signOut').addEventListener('click', event => guard(event.currentTarget, async () => {
  try {
    await api('DELETE', '/session');
  } catch (error) {
    // Not reaching the service means the session may still be open there: say so.
    if (!['session', 'rejected'].includes(error.kind)) {
      return signedOut(`${error.message} This page is signed out, but the session may stay open on the service until it expires.`);
    }
  }
  signedOut('Signed out.', { problem: false });
}));
federated();
