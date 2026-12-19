// Notifications for the signed-in person, across every engagement they can see. Nothing here is sent anywhere: it is the list of what, by
// their own notice settings, needs attention in this workspace. Built only from records the service already returned to them.
import { element, table, when } from './engagements.mjs';

const KIND = { metadata_changed: 'A tracked value changed', unverifiable: 'A value could not be verified' };

// records: { engagements, monitorevents, acknowledgments, preferences, retestrequests } (each an array). Pure.
export function collectNotices(records) {
  const title = id => records.engagements.find(e => e.id === id)?.title ?? 'An engagement you can no longer see';
  const wanted = new Map(records.preferences.map(p => [p.engagement_id, new Set(p.kinds)]));
  const acknowledged = new Set(records.acknowledgments.map(a => a.monitor_event_id));
  const notices = [];
  for (const item of records.monitorevents) {
    if (acknowledged.has(item.id) || !wanted.get(item.engagement_id)?.has(item.event.kind)) continue;
    notices.push({ at: item.created_at, engagement: item.engagement_id, title: title(item.engagement_id), what: KIND[item.event.kind] ?? 'An event arrived',
      detail: `Program ${item.event.address}, event ${item.event.sequence}. Report after: ${item.event.report_freshness}.`, action: 'Acknowledge it in Program monitoring' });
  }
  for (const request of records.retestrequests) {
    if (request.state !== 'pending') continue;
    notices.push({ at: request.created_at, engagement: request.engagement_id, title: title(request.engagement_id), what: 'A retest request is waiting for a person',
      detail: `Request ${request.request_id}. Nothing runs until a person decides.`, action: 'Approve or decline it in Program monitoring' });
  }
  const unset = records.engagements.filter(e => e.status === 'active' && !wanted.has(e.id)).length;
  return { notices: notices.sort((a, b) => b.at - a.at), unset };
}

export const countText = n => n === 0 ? 'Notifications' : `Notifications (${n})`;

// context: { api, base, open(engagementId) }
export async function loadNotices({ api, base }) {
  const list = async path => (await api('GET', `${base}/${path}`)).items;
  // Only events nobody has acknowledged come from the service, so the count does not depend on how many were ever recorded.
  const [engagements, monitorevents, preferences, retestrequests] =
    await Promise.all(['engagements', 'monitorevents?acknowledged=false&order=desc', 'preferences', 'retestrequests'].map(list));
  return collectNotices({ engagements, monitorevents, acknowledgments: [], preferences, retestrequests });
}

export async function notificationsView(context) {
  const { notices, unset } = await loadNotices(context);
  const view = element('div');
  view.append(element('h2', 'Notifications'));
  view.append(element('p', 'What needs attention in this workspace, by your own notice settings. Nothing is sent by email or any other route, and nothing here runs a retest.'));
  view.append(element('p', notices.length ? `${notices.length} item${notices.length === 1 ? '' : 's'} need attention.` : 'Nothing needs attention. That does not show that nothing changed: it covers only the events you chose to watch.'));
  view.append(table('Needs attention', ['When', 'Engagement', 'What', 'Detail', 'Next'], notices.map(n => {
    const open = element('button', 'Open', { type: 'button', 'aria-label': `Open ${n.title}` });
    open.addEventListener('click', () => context.open(n.engagement));
    return [when(n.at), n.title, n.what, n.detail, (() => { const s = element('span', `${n.action}. `); s.append(open); return s; })()];
  }), 'Nothing needs attention.'));
  if (unset) view.append(element('p', `${unset} active engagement${unset === 1 ? ' has' : 's have'} no notice settings from you, so no event there is listed. Choose them in Program monitoring.`));
  return view;
}
