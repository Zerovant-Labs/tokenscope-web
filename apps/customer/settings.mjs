// WEB19: the signed-in account, its sessions, the organization's members and the
// owner's control over the organization's data.
import { element, field, select, table, when } from './engagements.mjs';
import { activityText, isChange, confirmDialog, exportSummary, guard, outcomeText, retentionLines } from './kit.mjs';

const ROLES = [['owner', 'Owner'], ['member', 'Member'], ['viewer', 'Viewer']];
const action = (label, run) => {
  const button = element('button', label, { type: 'button' });
  button.addEventListener('click', () => guard(button, async () => run()));
  return button;
};
// What was last exported in this visit; nothing is kept in the browser beyond the page.
let lastExport = null;

// context: { session, api, base, announce, refresh, signedOut }
export async function settingsView(context) {
  const { session, api, base, announce, fail, report, refresh, signedOut, renamed } = context;
  const view = element('div');
  const attempt = async (run, done) => {
    try {
      await run();
    } catch (error) {
      return report('Not done: ', error);
    }
    // The change is saved before the page is read again; a failed read must not say it was not.
    if (await refresh()) announce(done);
    else fail(`${done} It was saved, but the page could not be refreshed. Use Retry to see the current state.`);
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

  // The organization's name is the owners' to change; nothing else about it is editable here.
  const organization = await api('GET', base);
  const isOwner = session.role === 'owner';
  const rename = element('form', null, { 'aria-label': 'Organization profile' });
  rename.append(element('h3', 'Organization profile'));
  const nameInput = field(rename, 'Name', element('input', null, { required: '', maxlength: '200', autocomplete: 'off' }));
  const contact = field(rename, 'Contact address', element('input', null, { type: 'email', maxlength: '254', autocomplete: 'off' }));
  const notify = field(rename, 'Notification address', element('input', null, { type: 'email', maxlength: '254', autocomplete: 'off' }));
  const locale = field(rename, 'Locale (for example en-GB)', element('input', null, { maxlength: '16', pattern: '[a-z]{2,3}(-[A-Z]{2})?', autocomplete: 'off' }));
  const zone = field(rename, 'Time zone (for example Europe/London)', element('input', null, { maxlength: '64', autocomplete: 'off' }));
  const fill = o => {
    nameInput.value = o.name;
    contact.value = o.contact_email ?? '';
    notify.value = o.notification_email ?? '';
    locale.value = o.locale ?? '';
    zone.value = o.time_zone ?? '';
  };
  fill(organization);
  rename.append(element('p', 'Addresses are kept as typed and only recorded here: nothing is sent to them. A blank field clears it.'));
  rename.append(element('button', 'Save profile'));
  rename.addEventListener('submit', event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) return fail('Enter a name.');
    const body = { name, contact_email: contact.value.trim() || null, notification_email: notify.value.trim() || null, locale: locale.value.trim() || null, time_zone: zone.value.trim() || null };
    guard(rename, () => attempt(async () => { fill(await api('PATCH', base, body)); renamed?.(name); }, 'Organization profile saved.'));
  });
  if (isOwner) view.append(rename);
  // Which fields changed, when and by whom. Values are never in it.
  const changes = isOwner ? await api('GET', `${base}/profilechanges?limit=25`, undefined, undefined, false) : { items: [], total: 0 };
  let changeCursor = changes.next_after;
  const changeRow = c => [when(c.at), c.by === session.account_id ? 'You' : c.by, c.fields.join(', ')];
  if (isOwner) view.append(table('Profile changes', ['When', 'By', 'Fields changed'], changes.items.map(changeRow), 'The profile has not been changed.',
    changeCursor ? { total: changes.total, next: async () => {
      const more = await api('GET', `${base}/profilechanges?limit=100&after=${encodeURIComponent(changeCursor)}`, undefined, undefined, false);
      changeCursor = more.next_after;
      return { rows: more.items.map(changeRow), total: more.total, done: !changeCursor };
    } } : undefined));

  const members = (await api('GET', `${base}/memberships`)).items;
  view.append(table('Members', ['Email', 'Role', 'Status', 'Change'], members.map(member => {
    if (member.status !== 'active') return [member.email, member.role, member.status, ''];
    const role = select(ROLES, member.role);
    role.setAttribute('aria-label', `Role for ${member.email}`);
    role.addEventListener('change', () => guard(role, () => attempt(() => api('PATCH', `${base}/memberships/${member.id}`, { role: role.value }), 'Role changed.')));
    return [member.email, role, member.status, action(`Revoke ${member.email}`, async () => {
      if (await confirmDialog({ title: `Revoke ${member.email}?`, confirm: 'Revoke',
        lines: ['Their sessions end at once and they lose access to this organization.', 'Records they made stay. A revoked member can be invited again.'] })) {
        await attempt(() => api('PATCH', `${base}/memberships/${member.id}`, { status: 'revoked' }), 'Membership revoked.');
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
    guard(invite, () => attempt(() => api('POST', `${base}/memberships`, { email: email.value, role: role.value }), 'Invitation recorded.'));
  });
  view.append(invite);

  // What happened to this organization's records, as identifiers only, and whether the log still verifies.
  // The service narrows and orders the trail and sends it a page at a time; only the newest page is read here.
  const trailPath = (view, limit, after) => `${base}/audit?order=desc&view=${view}&limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
  const trail = await api('GET', trailPath('all', 25), undefined, undefined, false);
  view.append(element('h3', 'Activity'));
  view.append(element('p', trail.integrity.valid ? 'The audit trail verifies.' : 'Warning: the audit trail does not verify. Do not rely on it.',
    trail.integrity.valid ? {} : { role: 'alert' }));
  if (trail.integrity.pruned_before > 0) view.append(element('p', `The oldest ${trail.integrity.pruned_before} events were dropped by the trail's size limit.`));
  const activity = element('div');
  const filter = field(view, 'Show activity', select([['all', 'All events'], ['changes', 'Changes only (not reads or listings)'], ['refused', 'Refused events only']]));
  const rowOf = e => [when(e.created_at), activityText(e), e.resource_type, outcomeText(e.outcome),
    e.actor_id === null || e.actor_id === undefined ? 'System' : e.actor_id === session.account_id ? 'You' : e.actor_id];
  let drawn = 0;
  const drawActivity = async () => {
    const mine = ++drawn;
    const page = filter.value === 'all' ? trail : await api('GET', trailPath(filter.value, 25), undefined, undefined, false);
    if (mine !== drawn) return;
    let cursor = page.next_after;
    activity.replaceChildren(element('p', `Showing the latest ${page.items.length} of ${page.total} matching events (${trail.integrity.count} recorded in all).`),
      table('Recent activity', ['When', 'What happened', 'Record', 'Outcome', 'By'], page.items.map(rowOf),
        filter.value === 'refused' ? 'No refused event is recorded.' : 'No activity is recorded.',
        cursor ? { total: page.total, next: async () => {
          const more = await api('GET', trailPath(filter.value, 100, cursor), undefined, undefined, false);
          cursor = more.next_after;
          return { rows: more.items.map(rowOf), total: more.total, done: !cursor };
        } } : undefined));
  };
  filter.addEventListener('change', drawActivity);
  drawActivity();
  view.append(activity);

  view.append(element('h3', 'Data controls'));
  view.append(element('p', 'Deleted data remains in any backup taken before the deletion until that backup is removed. An export is made only when you ask for one; none is scheduled or sent.'));
  const exportStatus = element('p', lastExport?.organization === session.organization_id ? `Last export in this visit: ${lastExport.text}` : 'No export has been made in this visit.',
    { 'aria-live': 'polite', id: 'exportStatus' });
  view.append(action('Export organization data', async () => {
    exportStatus.textContent = 'Preparing the export…';
    try {
      const data = await api('GET', `${base}/export`);
      const summary = exportSummary(data, Date.now());
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      element('a', null, { href: url, download: `organization-export-${session.organization_id}.json` }).click();
      // Released later: some browsers read the address after the click returns.
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      lastExport = { organization: session.organization_id, text: summary.text };
      exportStatus.textContent = summary.text;
      (summary.failed ? fail : announce)(summary.text);
    } catch (error) {
      exportStatus.textContent = 'The export failed. Nothing was downloaded.';
      report('Not exported: ', error);
    }
  }));
  view.append(exportStatus);
  const engagements = (await api('GET', `${base}/engagements`)).items;
  const retention = await context.retention();
  const schedule = e => e.status === 'closed' && retention?.closed_engagement_ms != null ? when(e.closed_at + retention.closed_engagement_ms) : e.status === 'closed' ? 'None scheduled' : 'Not scheduled while open';
  view.append(table('Engagement data', ['Engagement', 'Status', 'Closed', 'Deletion', 'Control'], engagements.map(e => [e.title, e.status,
    e.closed_at ? when(e.closed_at) : 'Not closed', schedule(e), e.status === 'closed'
      ? action(`Delete ${e.title}`, async () => {
        if (await confirmDialog({ title: `Delete “${e.title}”?`, confirm: 'Delete permanently', lines: [
          'This deletes the engagement and everything under it: evidence records and stored files, reviews, remediations, retests, consents, revisions and monitoring history.',
          'It cannot be undone. Export first if you need a copy.',
          ...retentionLines(e, retention, Date.now(), when).slice(0, 1),
          'Backups taken earlier keep a copy until they are removed. A record that this deletion happened stays in the activity log.'] })) {
          await attempt(() => api('DELETE', `${base}/engagements/${e.id}`), 'Engagement deleted. The activity log keeps a record of it.');
        }
      })
      : action(`Close ${e.title}`, async () => {
        if (await confirmDialog({ title: `Close “${e.title}”?`, confirm: 'Close engagement', danger: false, lines: [
          'A closed engagement accepts no new evidence or changes.',
          retention?.closed_engagement_ms == null ? 'No deletion period is configured.' : `Closing starts the retention clock: it is then deleted ${Math.round(retention.closed_engagement_ms / 86_400_000)} days later (the internal synthetic-data period).`] })) {
          await attempt(() => api('PATCH', `${base}/engagements/${e.id}`, { status: 'closed' }), 'Engagement closed.');
        }
      })]),
  'No engagement.'));
  const remove = element('form', null, { 'aria-label': 'Delete the organization' });
  remove.append(element('h3', 'Delete the organization'), element('p', 'Removes its records, files and accounts. Every engagement must be closed. This cannot be undone; export first if you need a copy.'));
  const confirmation = field(remove, 'Type the organization ID to confirm', element('input', null, { required: '', autocomplete: 'off' }));
  remove.append(element('button', 'Delete organization'));
  remove.addEventListener('submit', event => {
    event.preventDefault();
    guard(remove, async () => {
      try {
        await api('DELETE', base, { confirm: confirmation.value });
      } catch (error) {
        return report('Not deleted: ', error);
      }
      signedOut('The organization and its accounts were deleted.', { problem: false });
    });
  });
  view.append(remove);
  return view;
}
