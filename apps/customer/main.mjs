// Sign-in, navigation and data for the workspace. The session token is held in
// this module only: nothing is written to browser storage, so a reload signs out.
import { element, engagementView, submissionForm } from './engagements.mjs';
import { operationsView } from './readiness.mjs';
import { settingsView } from './settings.mjs';

const COLLECTIONS = ['consents', 'revisions', 'evidence', 'reviews', 'remediations', 'retests', 'monitorevents', 'acknowledgments', 'preferences'];
const $ = id => document.getElementById(id);
let session = null;
// The organization being viewed: a customer's own, or one a reviewer named.
let organizationId = null;
let selected = null;

const announce = text => { $('status').textContent = text; };
const base = () => `/organizations/${organizationId}`;

async function api(method, path, body, raw) {
  const headers = {};
  if (session) headers.Authorization = `Bearer ${session.token}`;
  if (body !== undefined) headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json';
  const response = await fetch(`/v1${path}`, { method, headers, body: raw || body === undefined ? body : JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  if (response.ok) return data;
  if (response.status === 401 && session) signedOut('Your session has ended. Sign in again.');
  throw new Error(data?.error ?? `request failed (${response.status})`);
}

function signedOut(message) {
  session = null;
  organizationId = null;
  selected = null;
  shown += 1;
  $('workspace').hidden = true;
  $('signIn').hidden = false;
  for (const id of ['engagements', 'engagement', 'settings', 'operations', 'navigation']) $(id).replaceChildren();
  announce(message);
}

// A slow earlier selection must not replace a later one.
let shown = 0;
async function show(engagementId) {
  const mine = ++shown;
  selected = engagementId;
  const engagement = await api('GET', `${base()}/engagements/${engagementId}`);
  const records = {};
  for (const name of COLLECTIONS) {
    // Reviewers do not read consent records; the service checks consent for them.
    const hidden = ['consents', 'monitorevents', 'acknowledgments', 'preferences'].includes(name) && session.role === 'staff_reviewer';
    records[name] = hidden ? [] : (await api('GET', `${base()}/${name}`)).items;
  }
  const members = session.role === 'owner' ? (await api('GET', `${base()}/memberships`)).items : [];
  if (mine !== shown || !session) return;
  // One change, then the engagement is read again.
  const act = async ([method, path, body], done) => {
    try {
      await api(method, `${base()}/${path}`, body);
      await show(engagement.id);
      announce(done);
    } catch (error) {
      announce(`Not done: ${error.message}`);
    }
  };
  const post = (path, body) => api('POST', `${base()}/${path}`, body);
  const view = engagementView(engagement, records, Date.now(), { session, members, act, post, announce, refresh: () => show(engagement.id) });
  const revisions = records.revisions.filter(r => r.engagement_id === engagement.id);
  // The server decides; this only avoids offering what it would refuse.
  if (['owner', 'member'].includes(session.role) && engagement.status === 'active' && revisions.length) {
    view.append(submissionForm(engagement, revisions, async (record, bytes, problem) => {
      if (problem) return announce(problem);
      try {
        const evidence = await api('POST', `${base()}/evidence`, record);
        await api('PUT', `${base()}/evidence/${evidence.id}/content`, bytes, true);
        await show(engagement.id);
        announce('Evidence submitted and its file stored.');
      } catch (error) {
        announce(`Not submitted: ${error.message}`);
      }
    }));
  }
  $('engagement').replaceChildren(view);
}

async function listEngagements() {
  const engagements = (await api('GET', `${base()}/engagements`)).items;
  $('engagements').replaceChildren(...engagements.map(engagement => {
    const button = element('button', `${engagement.title} (${engagement.status})`,
      { type: 'button', 'aria-pressed': String(engagement.id === selected) });
    button.addEventListener('click', () => {
      for (const other of $('engagements').querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
      show(engagement.id).catch(error => announce(error.message));
    });
    const item = element('li');
    item.append(button);
    return item;
  }));
  return engagements;
}

const PANELS = { engagementsPanel: 'Engagements', settings: 'Settings', operations: 'Operations' };
async function open(panel) {
  for (const id of Object.keys(PANELS)) $(id).hidden = id !== panel;
  for (const button of $('navigation').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.panel === panel));
  if (panel === 'settings') {
    const render = async () => $('settings').replaceChildren(await settingsView({ session, api, base: base(), announce, refresh: render, signedOut }));
    await render();
  } else if (panel === 'operations') {
    const render = async () => $('operations').replaceChildren(await operationsView({ api, announce, refresh: render }));
    await render();
  } else if (organizationId) {
    const engagements = await listEngagements();
    selected = engagements.some(e => e.id === selected) ? selected : null;
    if (selected) await show(selected);
    else $('engagement').replaceChildren();
    announce(engagements.length ? 'Choose an engagement.' : 'No engagement is available to you.');
  }
}

async function enter() {
  const panels = session.role === 'staff_admin' ? ['operations'] : session.role === 'staff_reviewer' ? ['engagementsPanel'] : ['engagementsPanel', 'settings'];
  $('navigation').replaceChildren(...panels.map(panel => {
    const button = element('button', PANELS[panel], { type: 'button', 'data-panel': panel });
    button.addEventListener('click', () => open(panel).catch(error => announce(error.message)));
    return button;
  }));
  organizationId = session.organization_id;
  $('choose').hidden = session.role !== 'staff_reviewer';
  $('organization').textContent = organizationId ? (await api('GET', base())).name : 'Staff';
  $('whoami').textContent = `Signed in with the ${session.role} role.`;
  $('signIn').hidden = true;
  $('workspace').hidden = false;
  if (session.role === 'staff_reviewer') announce('Enter the organization you were assigned to.');
  await open(panels[0]);
}

const staffBox = $('staff');
staffBox.addEventListener('change', () => {
  const field = $('signIn').elements.organization_id;
  field.required = !staffBox.checked;
  field.closest('label').hidden = staffBox.checked;
});

$('signIn').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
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
    signedOut(`Not signed in: ${error.message}`);
  }
});

$('choose').addEventListener('submit', async event => {
  event.preventDefault();
  organizationId = event.currentTarget.elements.organization.value.trim();
  selected = null;
  try {
    await open('engagementsPanel');
  } catch (error) {
    announce(`Not available: ${error.message}`);
  }
});

$('signOut').addEventListener('click', async () => {
  try {
    await api('DELETE', '/session');
  } catch { /* the session is gone either way */ }
  signedOut('Signed out.');
});
