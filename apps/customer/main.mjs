// Sign-in and data for the workspace. The session token is held in this module
// only: nothing is written to browser storage, so a reload signs out.
import { element, engagementView, submissionForm } from './engagements.mjs';

const COLLECTIONS = ['consents', 'revisions', 'evidence', 'reviews', 'remediations'];
const $ = id => document.getElementById(id);
let session = null;

const announce = text => { $('status').textContent = text; };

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
  $('workspace').hidden = true;
  $('signIn').hidden = false;
  $('engagements').replaceChildren();
  $('engagement').replaceChildren();
  announce(message);
}

// A slow earlier selection must not replace a later one.
let shown = 0;
async function show(engagementId) {
  const mine = ++shown;
  const base = `/organizations/${session.organization_id}`;
  const engagement = await api('GET', `${base}/engagements/${engagementId}`);
  const records = {};
  for (const name of COLLECTIONS) records[name] = (await api('GET', `${base}/${name}`)).items;
  if (mine !== shown || !session) return;
  const view = engagementView(engagement, records, Date.now());
  const revisions = records.revisions.filter(r => r.engagement_id === engagement.id);
  // The server decides; this only avoids offering what it would refuse.
  if (['owner', 'member'].includes(session.role) && engagement.status === 'active' && revisions.length) {
    view.append(submissionForm(engagement, revisions, async (record, bytes, problem) => {
      if (problem) return announce(problem);
      try {
        const evidence = await api('POST', `${base}/evidence`, record);
        await api('PUT', `${base}/evidence/${evidence.id}/content`, bytes, true);
        await show(engagement.id);
        announce('Evidence submitted and its file stored.');
      } catch (error) {
        announce(`Not submitted: ${error.message}`);
      }
    }));
  }
  $('engagement').replaceChildren(view);
}

async function open() {
  const base = `/organizations/${session.organization_id}`;
  const organization = await api('GET', base);
  const engagements = (await api('GET', `${base}/engagements`)).items;
  $('organization').textContent = organization.name;
  $('whoami').textContent = `Signed in with the ${session.role} role.`;
  $('engagements').replaceChildren(...engagements.map(engagement => {
    const button = element('button', `${engagement.title} (${engagement.status})`, { type: 'button', 'aria-pressed': 'false' });
    button.addEventListener('click', () => {
      for (const other of $('engagements').querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
      show(engagement.id).catch(error => announce(error.message));
    });
    const item = element('li');
    item.append(button);
    return item;
  }));
  $('signIn').hidden = true;
  $('workspace').hidden = false;
  announce(engagements.length ? 'Choose an engagement.' : 'No engagement is recorded.');
}

$('signIn').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const credentials = Object.fromEntries(new FormData(form));
  try {
    const { token } = await api('POST', '/sessions', credentials);
    session = { token };
    Object.assign(session, await api('GET', '/session'));
    form.reset();
    await open();
  } catch (error) {
    signedOut(`Not signed in: ${error.message}`);
  }
});

$('signOut').addEventListener('click', async () => {
  try {
    await api('DELETE', '/session');
  } catch { /* the session is gone either way */ }
  signedOut('Signed out.');
});
