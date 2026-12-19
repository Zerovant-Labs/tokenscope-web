// WEB18: each reviewed finding with its disposition, severity, fix, evidence,
// retest decisions and history. The service decides who may change what; the
// forms only avoid offering what it would refuse.
import { guard, elapsed } from './kit.mjs';
import { element, field, select, standingText, table, when } from './engagements.mjs';
import { dispositionLabel } from './pilot.mjs';

const DISPOSITIONS = [['confirmed', 'Confirmed'], ['not_reproduced', 'Not reproduced'], ['needs_information', 'Needs information'],
  ['confirmed_with_qualification', 'Confirmed with qualification'], ['rejected_property_or_fixture', 'Rejected: property or fixture']];
const SEVERITIES = [['', 'Not rated'], ['info', 'Info'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
const DECISIONS = [['passed', 'Passed: the fix holds'], ['failed', 'Failed: reopen'], ['inconclusive', 'Inconclusive']];

function form(title, button, submit) {
  const node = element('form', null, { 'aria-label': title });
  node.append(element('h4', title));
  const fields = node.appendChild(element('div'));
  node.append(element('button', button));
  node.addEventListener('submit', event => {
    event.preventDefault();
    guard(node, async () => submit());
  });
  return { node, fields };
}
const text = () => element('input', null, { required: '', maxlength: '2000' });

export function remediationSection(engagement, mine, context) {
  const section = element('section');
  const { session, members, act, findings } = context;
  const writer = ['owner', 'member'].includes(session.role);
  const reviewer = session.role === 'staff_reviewer';
  const name = id => !id ? 'Unassigned' : id === session.account_id ? 'You'
    : members.find(m => m.account_id === id)?.email ?? `Account ${id}`;
  // A label for an evidence record: the service names the ones this finding refers to; the others are the latest pages of evidence.
  // The latest evidence (a page of 100), oldest of those first, as the choices for a fix or a review.
  const labelIn = (labels, id) => labels?.[id] ?? (findings.evidence.find(e => e.id === id) ? `${findings.evidence.find(e => e.id === id).kind} ${findings.evidence.find(e => e.id === id).artifact_sha256.slice(0, 12)}` : 'None');
  // The evidence choices are the latest page; older evidence is read a page at a time and put above the choices already listed.
  const olderEvidence = (control, optionOf) => {
    if (findings.evidence.length >= findings.evidence.total) return;
    const note = element('p', '', { 'aria-live': 'polite' });
    const button = element('button', '', { type: 'button' });
    const say = () => { button.textContent = `Show older evidence (${findings.evidence.total - findings.evidence.length} more)`; };
    say();
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const got = await findings.evidence.fetchNext();
        const chosen = control.value;
        const have = new Set(findings.evidence.map(e => e.id));
        const fresh = got.items.filter(e => !have.has(e.id));
        findings.evidence.push(...fresh);
        // A record already offered on its own (the one this fix names) moves to its place among the rest.
        for (const e of fresh) [...control.options].find(o => o.value === e.id)?.remove();
        const first = [...control.options].find(o => o.value !== '') ?? null;
        for (const e of fresh.reverse()) control.insertBefore(Object.assign(document.createElement('option'), { value: e.id, textContent: optionOf(e) }), first);
        control.value = chosen;
        note.textContent = '';
        if (!got.next_after || findings.evidence.length >= findings.evidence.total) { button.remove(); return; }
        say();
      } catch (error) {
        note.textContent = `Older evidence could not be loaded: ${error.message}`;
      }
      button.disabled = false;
    });
    control.parentElement.after(button, note);
  };
  const addFinding = review => {
    const evidenceLabel = id => labelIn(review.evidence_labels, id);
    const block = element('section', null, { 'aria-label': `Finding: ${review.note}` });
    block.append(element('h3', `Finding: ${review.note}`));
    const fix = review.fix;
    const retests = review.retests;
    block.append(table('Disposition', ['Item', 'Recorded'], [
      ['Disposition', dispositionLabel(review.disposition)],
      ...(review.finding_key ? [['Pilot finding', review.finding_title ?? 'Unavailable']] : []),
      ['Reviewed', when(review.created_at)],
      ['Severity', review.severity ?? 'Not rated'],
      ['Severity rationale', review.severity_rationale ?? 'None recorded'],
      ['Status', standingText(review.retest_status)],
      ...(fix ? [['Fix recorded', `${when(fix.created_at)} (${elapsed(fix.created_at - review.created_at)} after the review)`],
        ['Last change', `${when(fix.history.at(-1)?.at ?? fix.created_at)} (${elapsed(Date.now() - (fix.history.at(-1)?.at ?? fix.created_at))} ago)`],
        ['Assignee', name(fix.assignee_id)], ['Remediation evidence', evidenceLabel(fix.evidence_id)], ['Fix note', fix.note]] : []),
    ], ''));
    if (fix) {
      block.append(table('History', ['When', 'After previous', 'By', 'Status', 'Assignee', 'Evidence'],
        fix.history.map((h, i) => [when(h.at), i ? elapsed(h.at - fix.history[i - 1].at) : 'First entry', name(h.actor_id), h.status, name(h.assignee_id), evidenceLabel(h.evidence_id)]), 'No history.'));
      const retestRow = r => [when(r.created_at), name(r.reviewer_id), r.decision, r.rationale, evidenceLabel(r.evidence_id)];
      // The service sends the latest decisions with the review; the earlier ones are read a page at a time, newest first, skipping those shown.
      const have = new Set(retests.map(r => r.id));
      let cursor;
      let finished = false;
      const earlier = review.retest_count > retests.length ? { total: review.retest_count, next: async () => {
        let rows = [];
        while (!rows.length && !finished) {
          const got = await context.read(`retests?remediation_id=${fix.id}&order=desc&limit=50${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`);
          cursor = got.next_after;
          finished = !cursor;
          rows = got.items.filter(r => !have.has(r.id));
          rows.forEach(r => have.add(r.id));
        }
        return { rows: rows.map(retestRow), total: review.retest_count, done: finished };
      } } : undefined;
      block.append(table('Retest decisions', ['When', 'By', 'Decision', 'Rationale', 'Evidence'], retests.map(retestRow), 'No retest has been decided.', earlier));

    }

    if (writer && engagement.status === 'active') {
      // An owner can name any owner or member; a member can take or release the work.
      const people = session.role === 'owner'
        ? members.filter(m => m.status === 'active' && m.role !== 'viewer').map(m => [m.account_id, name(m.account_id)])
        : [[session.account_id, 'You']];
      if (fix?.assignee_id && !people.some(([id]) => id === fix.assignee_id)) people.push([fix.assignee_id, name(fix.assignee_id)]);
      let assignee;
      let evidence;
      let status;
      let note;
      const edit = form(fix ? 'Update remediation' : 'Record remediation', 'Save', () => act(fix
        ? ['PATCH', `remediations/${fix.id}`, { assignee_id: assignee.value || null, evidence_id: evidence.value || null, status: status.value }]
        : ['POST', 'remediations', { engagement_id: engagement.id, review_id: review.id, note: note.value, assignee_id: assignee.value || null }],
      'Remediation saved.'));
      assignee = field(edit.fields, 'Assignee', select([['', 'Unassigned'], ...people], fix?.assignee_id ?? ''));
      if (fix) {
        evidence = field(edit.fields, 'Remediation evidence', select([['', 'None'], ...(fix.evidence_id && !findings.evidence.some(e => e.id === fix.evidence_id) ? [[fix.evidence_id, evidenceLabel(fix.evidence_id)]] : []), ...[...findings.evidence].reverse().map(e => [e.id, evidenceLabel(e.id)])], fix.evidence_id ?? ''));
        olderEvidence(evidence, e => labelIn(null, e.id));
        status = field(edit.fields, 'Status', select([['open', 'Open'], ['fix_submitted', 'Fix submitted'], ['closed', 'Closed without retest']], fix.status));
      } else note = field(edit.fields, 'Fix note', text());
      block.append(edit.node);
    }

    if (reviewer && fix?.status === 'fix_submitted') {
      let decision;
      let rationale;
      const decide = form('Record a retest decision', 'Record decision', () => act(['POST', 'retests',
        { engagement_id: engagement.id, remediation_id: fix.id, decision: decision.value, rationale: rationale.value }], 'Retest decision recorded.'));
      decision = field(decide.fields, 'Decision', select(DECISIONS));
      rationale = field(decide.fields, 'Rationale', text());
      block.append(decide.node);
    }
    section.append(block);
  };
  for (const review of findings.reviews) addFinding(review);
  if (findings.reviews.total > findings.reviews.length) {
    const note = element('p', '', { 'aria-live': 'polite' });
    const more = element('button', '', { type: 'button' });
    const label = () => `Show more findings (${findings.reviews.length} of ${findings.reviews.total} shown)`;
    note.textContent = `Showing ${findings.reviews.length} of ${findings.reviews.total} findings.`;
    more.textContent = label();
    more.addEventListener('click', () => guard(more, async () => {
      const page = await findings.reviews.fetchNext();
      for (const review of page.items) { findings.reviews.push(review); addFinding(review); }
      section.append(note, more);
      note.textContent = `Showing ${findings.reviews.length} of ${findings.reviews.total} findings.`;
      if (findings.reviews.length >= findings.reviews.total) { more.remove(); } else more.textContent = label();
    }));
    section.append(note, more);
  }

  if (reviewer && findings.evidence.total) {
    let evidence;
    let finding;
    let disposition;
    let severity;
    let why;
    let note;
    // A review is of an evidence file, or of one finding of a loaded pilot report (which names that report's own evidence).
    const pilotChoices = mine('pilotreports').flatMap(p => p.report.findings.map(f => [`${p.id}|${f.key}`, `${f.title} (pilot report of ${when(p.created_at)})`]));
    const add = form('Record a review', 'Record review', () => {
      const [reportId, key] = finding.value ? finding.value.split('|') : [];
      const chosen = reportId ? mine('pilotreports').find(p => p.id === reportId).evidence_id : evidence.value;
      return act(['POST', 'reviews', { engagement_id: engagement.id, evidence_id: chosen, ...(reportId && { pilot_report_id: reportId, finding_key: key }),
        disposition: disposition.value, note: note.value, ...(severity.value && { severity: severity.value, severity_rationale: why.value }) }], 'Review recorded.');
    });
    evidence = field(add.fields, 'Evidence', select([...findings.evidence].reverse().map(e => [e.id, labelIn(null, e.id)])));
    olderEvidence(evidence, e => labelIn(null, e.id));
    if (pilotChoices.length) finding = field(add.fields, 'Pilot finding', select([['', 'None: review the evidence file'], ...pilotChoices]));
    else finding = { value: '' };
    disposition = field(add.fields, 'Disposition', select(DISPOSITIONS));
    severity = field(add.fields, 'Severity', select(SEVERITIES));
    why = field(add.fields, 'Severity rationale', element('input', null, { maxlength: '2000' }));
    note = field(add.fields, 'Finding note', text());
    section.append(add.node);
  }
  return section;
}
