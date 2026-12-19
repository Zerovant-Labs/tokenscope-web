// WEB17: the change history Scan's read-only monitor recorded for an engagement's
// programs. Monitoring never signs, sends or retests; a person decides on a retest.
// Every value is rendered as text, and the service decides who may do what.
import { element, field, table, when } from './engagements.mjs';
import { guard } from './kit.mjs';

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
  // A read that failed compared nothing: that is not the same as no change.
  if (event.kind === 'unverifiable' || !event.current) return event.indeterminate.length ? `Not compared: ${event.indeterminate.join(', ')}` : 'Not compared';
  const rows = event.changed.map(name => `${name}: ${shown(event.previous[name])} → ${shown(event.current?.[name])}`);
  return rows.length ? rows.join('; ') : 'None recorded';
}

// One Scan state file per engagement, so sequence numbers form one series from 1.
// Gaps are returned as ranges, so a huge number cannot make a huge list.
export function sequenceStatus(items) {
  const seen = [...new Set(items.map(i => i.event.sequence))].sort((a, b) => a - b);
  const gaps = [];
  let next = 1;
  for (const n of seen) {
    if (n > next) gaps.push([next, n - 1]);
    next = n + 1;
  }
  return { highest: seen.at(-1) ?? 0, gaps };
}
export const rangeText = gaps => gaps.map(([a, b]) => a === b ? String(a) : `${a}–${b}`).join(', ');

// What an import did to the gaps. `imported` lists the sequence numbers it added.
export function importSummary({ before, after, imported, skipped, conflicts }) {
  const inGap = n => before.gaps.some(([a, b]) => n >= a && n <= b);
  const filled = [];
  for (const n of imported.filter(inGap).sort((x, y) => x - y)) {
    if (filled.length && filled.at(-1)[1] === n - 1) filled.at(-1)[1] = n;
    else filled.push([n, n]);
  }
  const added = imported.length;
  let text = `Imported ${added} event${added === 1 ? '' : 's'}; ${skipped} already present.`;
  if (filled.length) text += ` Filled gaps: ${rangeText(filled)}.`;
  if (after.gaps.length) text += ` Gaps remain: ${rangeText(after.gaps)}.`;
  if (conflicts.length) text += ` Conflicting events not imported: sequence ${conflicts.join(', ')}.`;
  return text;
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

// Where an event came from. A delivery's signature is checked here; what the event says about the chain is not authenticated either way.
export function sourceOf(item, who) {
  if (typeof item.imported_by === 'string' && item.imported_by.startsWith('delivery:')) {
    return `Delivered by Scan for subscription ${item.imported_by.slice('delivery:'.length)}; signature checked (delivery ${item.delivery_id ?? 'id not recorded'}). The chain observation inside it is not authenticated.`;
  }
  return `Imported by ${who(item.imported_by)}; not authenticated.`;
}

export function monitoringSection(engagement, mine, context) {
  const section = element('section', null, { 'aria-label': 'Program monitoring' });
  const { session, members, act, post, refresh, announce, fail } = context;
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

  const status = sequenceStatus(items);
  if (items.length) {
    section.append(element('p', status.gaps.length
      ? `Warning: events are missing from the history. Highest sequence ${status.highest}; missing ${rangeText(status.gaps)}. Import the rest of the Scan state file.`
      : `Highest sequence ${status.highest}; no gaps.`, status.gaps.length ? { role: 'alert' } : {}));
  }

  const newestFirst = [...items].sort((a, b) => b.created_at - a.created_at || b.event.sequence - a.event.sequence);
  section.append(table('Change history', ['Event', 'Program', 'What happened', 'Observed slot', 'Changed', 'Report after', 'Acknowledged', 'Source'],
    newestFirst.map(item => {
      const { event } = item;
      const ack = ackOf(item);
      let cell;
      if (ack) {
        cell = `${who(ack.acknowledged_by)}, ${when(ack.created_at)}${ack.note ? `: ${ack.note}` : ''}`;
      } else if (writer) {
        cell = element('button', 'Acknowledge', { type: 'button', 'aria-label': `Acknowledge event ${event.sequence} of ${event.address}` });
        cell.addEventListener('click', () => guard(cell, () => act(['POST', 'acknowledgments', { monitor_event_id: item.id }], 'Event acknowledged.')));
      } else {
        cell = wanted.has(event.kind) ? 'Needs attention' : 'Not acknowledged';
      }
      return [event.sequence, event.address, event.kind === 'unverifiable' ? 'Could not be verified' : 'Tracked value changed',
        event.observed_slot ?? 'Nothing read', changes(event), FRESHNESS[event.report_freshness].split(':')[0], cell, sourceOf(item, who)];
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
    guard(prefs, () => act(mineSettings ? ['PATCH', `preferences/${mineSettings.id}`, { kinds }] : ['POST', 'preferences', { engagement_id: engagement.id, kinds }], 'Notice settings saved.'));
  });
  section.append(prefs);

  if (writer && engagement.status === 'active') {
    const form = element('form', null, { 'aria-label': 'Import monitoring events' });
    form.append(element('h4', 'Import monitoring events'));
    form.append(element('p', 'A JSON file of Scan monitor events, version 1, from one Scan state file for this engagement. Events can arrive in any order and in parts. Events already imported are skipped; a different event under the same sequence number is refused and reported.'));
    const file = field(form, 'Scan events (JSON)', element('input', null, { type: 'file', accept: '.json,application/json', required: '' }));
    form.append(element('button', 'Import events'));
    form.addEventListener('submit', event => { event.preventDefault(); guard(form, () => importFile()); });
    const importFile = async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      let parsed;
      try {
        parsed = JSON.parse(await chosen.text());
      } catch {
        return fail('The file is not JSON.');
      }
      if (parsed?.version !== 1 || !Array.isArray(parsed.events) || !parsed.events.length || parsed.events.length > MAX_IMPORT) {
        return fail(`Expected version 1 with 1 to ${MAX_IMPORT} events.`);
      }
      const before = sequenceStatus(items);
      const imported = [];
      let skipped = 0;
      const conflicts = [];
      let stopped = null;
      for (const item of parsed.events) {
        try {
          await post('monitorevents', { engagement_id: engagement.id, event: item });
          imported.push(item.sequence);
        } catch (error) {
          if (error.message === 'event already imported') skipped += 1;
          else if (error.message === 'conflicting event for this sequence') conflicts.push(item?.sequence);
          else if (error.silent) return;
          else {
            stopped = error.message;
            break;
          }
        }
      }
      const after = sequenceStatus([...items, ...imported.map(sequence => ({ event: { sequence } }))]);
      await refresh();
      (stopped ? fail : announce)(stopped ? `Stopped after ${imported.length} imported: ${stopped} Import the same file again to continue; events already imported are skipped.` : importSummary({ before, after, imported, skipped, conflicts }));
    };
    section.append(form);
  }
  // Scan's signed deliveries: which subscription feeds this engagement, what it last said, and the retest requests it raised for a person.
  const subscriptions = mine('monitorsubscriptions');
  section.append(table('Delivery from Scan', ['Subscription', 'Highest sequence received', 'Saved report', 'Last observed slot'],
    subscriptions.map(m => [m.subscription, m.last_sequence || 'None yet', FRESHNESS[m.freshness.report_freshness] ?? 'Unknown', m.freshness.last_observed_slot ?? 'Never observed']),
    'No Scan subscription delivers to this engagement. Events are then only the ones imported above.'));
  if (writer && !subscriptions.length && engagement.status === 'active') {
    const form = element('form', null, { 'aria-label': 'Register a Scan subscription' });
    form.append(element('h3', 'Register a Scan subscription'));
    form.append(element('p', 'The subscription id Scan uses for this program. Scan\'s deliveries carry a signature the service checks; the chain observation inside them stays unauthenticated.'));
    const id = field(form, 'Subscription ID', element('input', null, { required: '', maxlength: '64', pattern: '[A-Za-z0-9._-]{1,64}', autocomplete: 'off' }));
    form.append(element('button', 'Register subscription'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      guard(form, () => act(['POST', 'monitorsubscriptions', { engagement_id: engagement.id, subscription: id.value.trim() }], 'Subscription registered.'));
    });
    section.append(form);
  }
  const requests = mine('retestrequests');
  const STATE = { pending: 'Waiting for a person', approved_not_run: 'Approved: nothing was run', declined: 'Declined' };
  section.append(table('Retest requests from monitoring', ['Event', 'State', 'Decided by', 'Decision'], requests.map(r => [r.request_id, STATE[r.state] ?? r.state, r.decided_by ?? 'No one yet',
    r.state !== 'pending' || !writer ? 'None' : (() => {
      const wrap = element('span');
      for (const [state, label] of [['approved_not_run', 'Approve'], ['declined', 'Decline']]) {
        const button = element('button', label, { type: 'button', 'aria-label': `${label} the retest request for ${r.request_id}` });
        button.addEventListener('click', () => guard(button, () => act(['PATCH', `retestrequests/${r.id}`, { state }], `Retest request ${state === 'declined' ? 'declined' : 'approved'}.`)));
        wrap.append(button, ' ');
      }
      return wrap;
    })()]), 'No retest request. A request appears when a delivered event leaves the saved report stale or unknown.'));
  section.append(element('p', 'Approving a retest request records that a person agreed. Scan runs nothing, and neither does this service: a retest is done by someone, then decided by a reviewer.'));
  return section;
}
