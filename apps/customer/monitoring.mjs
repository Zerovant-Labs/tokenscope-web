// WEB17: the change history Scan's read-only monitor recorded for an engagement's
// programs. Monitoring never signs, sends or retests; a person decides on a retest.
// Every value is rendered as text, and the service decides who may do what.
import { element, field, table, when } from './engagements.mjs';

export const KINDS = [['metadata_changed', 'A tracked value changed'], ['unverifiable', 'A value could not be verified']];
const MAX_IMPORT = 200;

// "unknown" and "unavailable" are never shown as unchanged or as absent.
export function shown(value) {
  if (!value) return 'not recorded';
  if (value.state === 'observed') return String(value.value).length > 20 ? `${String(value.value).slice(0, 16)}…` : String(value.value);
  return { absent: 'absent (confirmed)', unavailable: 'unavailable', unknown: 'unknown' }[value.state] ?? 'unknown';
}

export const FRESHNESS = {
  current: 'Current: the tracked values compared so far match the saved report',
  stale: 'Stale: a tracked value changed since the report was saved',
  unknown: 'Unknown: some values could not be verified. This is not the same as unchanged',
};

// Before and after, for the fields that changed.
export function changes(event) {
  const rows = event.changed.map(name => `${name}: ${shown(event.previous[name])} → ${shown(event.current?.[name])}`);
  return rows.length ? rows.join('; ') : 'None recorded';
}

// Latest event of each watched program, in order of sequence.
export function programs(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = `${item.event.cluster} ${item.event.subscription}`;
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  return [...byKey.values()].map(group => {
    group.sort((a, b) => a.event.sequence - b.event.sequence);
    return { latest: group.at(-1).event, items: group };
  });
}

export function monitoringSection(engagement, mine, context) {
  const section = element('section', null, { 'aria-label': 'Program monitoring' });
  const { session, members, act, post, refresh, announce } = context;
  const writer = ['owner', 'member'].includes(session.role);
  const items = mine('monitorevents');
  const acks = mine('acknowledgments');
  const mineSettings = mine('preferences')[0];
  const wanted = new Set(mineSettings?.kinds ?? []);
  const who = id => id === session.account_id ? 'You' : members.find(m => m.account_id === id)?.email ?? `Account ${id}`;
  const ackOf = item => acks.find(a => a.monitor_event_id === item.id);

  section.append(element('h3', 'Program monitoring'));
  section.append(element('p', 'A read-only history of the program metadata Scan tracked, as imported. Nothing here polls the network, sends a notice or runs a retest. A retest needs a person to approve it.'));

  const watched = programs(items);
  section.append(table('Monitored programs', ['Program', 'Cluster', 'Saved report', 'Last observed slot', 'Events', 'Not acknowledged'],
    watched.map(({ latest, items: group }) => [latest.address, latest.cluster, FRESHNESS[latest.report_freshness] ?? 'Unknown',
      group.map(g => g.event.observed_slot).filter(s => s !== null).at(-1) ?? 'Never read', group.length, group.filter(g => !ackOf(g)).length]),
    'No monitoring history is imported. That does not show the program is unchanged.'));

  const newestFirst = [...items].sort((a, b) => b.created_at - a.created_at || b.event.sequence - a.event.sequence);
  section.append(table('Change history', ['Event', 'Program', 'What happened', 'Observed slot', 'Changed', 'Report after', 'Acknowledged'],
    newestFirst.map(item => {
      const { event } = item;
      const ack = ackOf(item);
      let cell;
      if (ack) {
        cell = `${who(ack.acknowledged_by)}, ${when(ack.created_at)}${ack.note ? `: ${ack.note}` : ''}`;
      } else if (writer) {
        cell = element('button', 'Acknowledge', { type: 'button', 'aria-label': `Acknowledge event ${event.sequence} of ${event.address}` });
        cell.addEventListener('click', () => act(['POST', 'acknowledgments', { monitor_event_id: item.id }], 'Event acknowledged.'));
      } else {
        cell = wanted.has(event.kind) ? 'Needs attention' : 'Not acknowledged';
      }
      return [event.sequence, event.address, event.kind === 'unverifiable' ? 'Could not be verified' : 'Tracked value changed',
        event.observed_slot ?? 'Nothing read', changes(event), FRESHNESS[event.report_freshness].split(':')[0], cell];
    }), 'No event is recorded.'));

  // Needs attention, by this person's own settings.
  const attention = items.filter(item => wanted.has(item.event.kind) && !ackOf(item)).length;
  section.append(element('p', mineSettings ? `By your notice settings, ${attention} event${attention === 1 ? '' : 's'} need attention.` : 'You have not chosen which events need your attention.'));

  const prefs = element('form', null, { 'aria-label': 'Notice settings' });
  prefs.append(element('h4', 'Your notice settings'));
  prefs.append(element('p', 'These mark events in this workspace only. No email or other delivery is configured.'));
  const boxes = KINDS.map(([kind, label]) => {
    const box = element('input', null, { type: 'checkbox', value: kind });
    box.checked = wanted.has(kind);
    const wrap = element('label', label, { class: 'check' });
    wrap.prepend(box, ' ');
    prefs.append(wrap);
    return box;
  });
  prefs.append(element('button', 'Save notice settings'));
  prefs.addEventListener('submit', event => {
    event.preventDefault();
    const kinds = boxes.filter(b => b.checked).map(b => b.value);
    act(mineSettings ? ['PATCH', `preferences/${mineSettings.id}`, { kinds }] : ['POST', 'preferences', { engagement_id: engagement.id, kinds }], 'Notice settings saved.');
  });
  section.append(prefs);

  if (writer && engagement.status === 'active') {
    const form = element('form', null, { 'aria-label': 'Import monitoring events' });
    form.append(element('h4', 'Import monitoring events'));
    form.append(element('p', 'A JSON file of Scan monitor events, version 1. Events already imported are skipped.'));
    const file = field(form, 'Scan events (JSON)', element('input', null, { type: 'file', accept: '.json,application/json', required: '' }));
    form.append(element('button', 'Import events'));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const chosen = file.files[0];
      if (!chosen) return;
      let parsed;
      try {
        parsed = JSON.parse(await chosen.text());
      } catch {
        return announce('The file is not JSON.');
      }
      if (parsed?.version !== 1 || !Array.isArray(parsed.events) || !parsed.events.length || parsed.events.length > MAX_IMPORT) {
        return announce(`Expected version 1 with 1 to ${MAX_IMPORT} events.`);
      }
      let added = 0;
      let skipped = 0;
      for (const item of parsed.events) {
        try {
          await post('monitorevents', { engagement_id: engagement.id, event: item });
          added += 1;
        } catch (error) {
          if (error.message !== 'event already imported') return announce(`Stopped after ${added} imported: ${error.message}`);
          skipped += 1;
        }
      }
      await refresh();
      announce(`Imported ${added} event${added === 1 ? '' : 's'}; ${skipped} already present.`);
    });
    section.append(form);
  }
  return section;
}
