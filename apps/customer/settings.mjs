// WEB19: the signed-in account, its sessions, the organization's members and the
// owner's control over the organization's data.
import { element, field, select, table, when } from './engagements.mjs';

const ROLES = [['owner', 'Owner'], ['member', 'Member'], ['viewer', 'Viewer']];
const action = (label, run) => {
  const button = element('button', label, { type: 'button' });
  button.addEventListener('click', run);
  return button;
};

// context: { session, api, base, announce, refresh, signedOut }
export async function settingsView(context) {
  const { session, api, base, announce, refresh, signedOut } = context;
  const view = element('div');
  const attempt = async (run, done) => {
    try {
      await run();
      await refresh();
      announce(done);
    } catch (error) {
      announce(`Not done: ${error.message}`);
    }
  };
  view.append(element('h2', 'Account settings'));
  view.append(table('Account', ['Item', 'Recorded'], [['Email', session.email], ['Role', session.role], ['Account ID', session.account_id],
    ['Organization ID', session.organization_id ?? 'None']], ''));

  const sessions = (await api('GET', '/sessions')).items;
  view.append(table('Sessions', ['Started', 'Last used', 'Session'], sessions.map(s => [when(s.created_at), when(s.last_seen_at),
    s.current ? 'This one' : action('End this session', () => attempt(() => api('DELETE', `/sessions/${s.id}`), 'Session ended.'))]), 'No session.'));

  if (session.role !== 'owner') {
    view.append(element('p', 'Members and data controls belong to the organization’s owners.'));
    return view;
  }

  const members = (await api('GET', `${base}/memberships`)).items;
  view.append(table('Members', ['Email', 'Role', 'Status', 'Change'], members.map(member => {
    if (member.status !== 'active') return [member.email, member.role, member.status, ''];
    const role = select(ROLES, member.role);
    role.setAttribute('aria-label', `Role for ${member.email}`);
    role.addEventListener('change', () => attempt(() => api('PATCH', `${base}/memberships/${member.id}`, { role: role.value }), 'Role changed.'));
    return [member.email, role, member.status, action(`Revoke ${member.email}`, () => {
      if (confirm(`Revoke ${member.email}? Their sessions end at once.`)) {
        attempt(() => api('PATCH', `${base}/memberships/${member.id}`, { status: 'revoked' }), 'Membership revoked.');
      }
    })];
  }), 'No member.'));
  const invite = element('form', null, { 'aria-label': 'Invite a member' });
  invite.append(element('h3', 'Invite a member'), element('p', 'Synthetic addresses ending .test, .example or .invalid. No invitation is delivered.'));
  const email = field(invite, 'Email of the new member', element('input', null, { type: 'email', required: '' }));
  const role = field(invite, 'Role of the new member', select(ROLES, 'member'));
  invite.append(element('button', 'Invite'));
  invite.addEventListener('submit', event => {
    event.preventDefault();
    attempt(() => api('POST', `${base}/memberships`, { email: email.value, role: role.value }), 'Invitation recorded.');
  });
  view.append(invite);

  // What happened to this organization's records, as identifiers only, and whether the log still verifies.
  const trail = await api('GET', `${base}/audit`);
  view.append(element('h3', 'Activity'));
  view.append(element('p', trail.integrity.valid ? 'The audit trail verifies.' : 'Warning: the audit trail does not verify. Do not rely on it.',
    trail.integrity.valid ? {} : { role: 'alert' }));
  if (trail.integrity.pruned_before > 0) view.append(element('p', `The oldest ${trail.integrity.pruned_before} events were dropped by the trail's size limit.`));
  view.append(table('Recent activity', ['When', 'Action', 'Record', 'Outcome', 'Account'],
    trail.items.slice(-25).reverse().map(e => [when(e.created_at), e.action, e.resource_type, e.outcome === 'allowed' ? 'Allowed' : `Refused (${e.outcome})`,
      e.actor_id ?? 'System']), 'No activity is recorded.'));

  view.append(element('h3', 'Data controls'));
  view.append(element('p', 'Deleted data remains in any backup taken before the deletion until that backup is removed.'));
  view.append(action('Export organization data', async () => {
    try {
      const data = await api('GET', `${base}/export`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      element('a', null, { href: url, download: `organization-export-${session.organization_id}.json` }).click();
      URL.revokeObjectURL(url);
      announce('Export downloaded. It contains every record and stored file.');
    } catch (error) {
      announce(`Not exported: ${error.message}`);
    }
  }));
  const engagements = (await api('GET', `${base}/engagements`)).items;
  view.append(table('Engagement data', ['Engagement', 'Status', 'Control'], engagements.map(e => [e.title, e.status, e.status === 'closed'
    ? action(`Delete ${e.title}`, () => {
      if (confirm(`Delete “${e.title}” and everything under it? This cannot be undone.`)) {
        attempt(() => api('DELETE', `${base}/engagements/${e.id}`), 'Engagement deleted.');
      }
    })
    : action(`Close ${e.title}`, () => attempt(() => api('PATCH', `${base}/engagements/${e.id}`, { status: 'closed' }), 'Engagement closed.'))]),
  'No engagement.'));
  const remove = element('form', null, { 'aria-label': 'Delete the organization' });
  remove.append(element('h3', 'Delete the organization'), element('p', 'Removes its records, files and accounts. Every engagement must be closed.'));
  const confirmation = field(remove, 'Type the organization ID to confirm', element('input', null, { required: '', autocomplete: 'off' }));
  remove.append(element('button', 'Delete organization'));
  remove.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await api('DELETE', base, { confirm: confirmation.value });
      signedOut('The organization and its accounts were deleted.');
    } catch (error) {
      announce(`Not deleted: ${error.message}`);
    }
  });
  view.append(remove);
  return view;
}
