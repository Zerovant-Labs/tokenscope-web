// WEB18: each reviewed finding with its disposition, severity, fix, evidence,
// retest decisions and history. The service decides who may change what; the
// forms only avoid offering what it would refuse.
import { guard, elapsed } from './kit.mjs';
import { element, field, newest, retestStatus, select, table, when } from './engagements.mjs';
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

// The title of the pilot-report finding a review is about.
const pilotFinding = (mine, review) => {
  const report = mine('pilotreports').find(p => p.id === review.pilot_report_id);
  return report?.report.findings.find(f => f.key === review.finding_key)?.title ?? 'Unavailable';
};

export function remediationSection(engagement, mine, context) {
  const section = element('section');
  const { session, members, act } = context;
  const writer = ['owner', 'member'].includes(session.role);
  const reviewer = session.role === 'staff_reviewer';
  const name = id => !id ? 'Unassigned' : id === session.account_id ? 'You'
    : members.find(m => m.account_id === id)?.email ?? `Account ${id}`;
  const evidenceLabel = id => {
    const found = mine('evidence').find(e => e.id === id);
    return found ? `${found.kind} ${found.artifact_sha256.slice(0, 12)}` : 'None';
  };

  for (const review of mine('reviews')) {
    const block = element('section', null, { 'aria-label': `Finding: ${review.note}` });
    block.append(element('h3', `Finding: ${review.note}`));
    const fix = newest(mine('remediations'), r => r.review_id === review.id);
    const retests = mine('retests').filter(r => r.remediation_id === fix?.id);
    block.append(table('Disposition', ['Item', 'Recorded'], [
      ['Disposition', dispositionLabel(review.disposition)],
      ...(review.finding_key ? [['Pilot finding', pilotFinding(mine, review)]] : []),
      ['Reviewed', when(review.created_at)],
      ['Severity', review.severity ?? 'Not rated'],
      ['Severity rationale', review.severity_rationale ?? 'None recorded'],
      ['Status', retestStatus(fix, retests)],
      ...(fix ? [['Fix recorded', `${when(fix.created_at)} (${elapsed(fix.created_at - review.created_at)} after the review)`],
        ['Last change', `${when(fix.history.at(-1)?.at ?? fix.created_at)} (${elapsed(Date.now() - (fix.history.at(-1)?.at ?? fix.created_at))} ago)`],
        ['Assignee', name(fix.assignee_id)], ['Remediation evidence', evidenceLabel(fix.evidence_id)], ['Fix note', fix.note]] : []),
    ], ''));
    if (fix) {
      block.append(table('History', ['When', 'After previous', 'By', 'Status', 'Assignee', 'Evidence'],
        fix.history.map((h, i) => [when(h.at), i ? elapsed(h.at - fix.history[i - 1].at) : 'First entry', name(h.actor_id), h.status, name(h.assignee_id), evidenceLabel(h.evidence_id)]), 'No history.'));
      block.append(table('Retest decisions', ['When', 'By', 'Decision', 'Rationale', 'Evidence'],
        retests.map(r => [when(r.created_at), name(r.reviewer_id), r.decision, r.rationale, evidenceLabel(r.evidence_id)]), 'No retest has been decided.'));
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
        evidence = field(edit.fields, 'Remediation evidence', select([['', 'None'], ...mine('evidence').map(e => [e.id, evidenceLabel(e.id)])], fix.evidence_id ?? ''));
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
  }

  if (reviewer && mine('evidence').length) {
    let evidence;
    let finding;
    let disposition;
    let severity;
    let why;
    let note;
    // A review is of an evidence file, or of one finding of a loaded pilot report (which names that report's own evidence).
    const findings = mine('pilotreports').flatMap(p => p.report.findings.map(f => [`${p.id}|${f.key}`, `${f.title} (pilot report of ${when(p.created_at)})`]));
    const add = form('Record a review', 'Record review', () => {
      const [reportId, key] = finding.value ? finding.value.split('|') : [];
      const chosen = reportId ? mine('pilotreports').find(p => p.id === reportId).evidence_id : evidence.value;
      return act(['POST', 'reviews', { engagement_id: engagement.id, evidence_id: chosen, ...(reportId && { pilot_report_id: reportId, finding_key: key }),
        disposition: disposition.value, note: note.value, ...(severity.value && { severity: severity.value, severity_rationale: why.value }) }], 'Review recorded.');
    });
    evidence = field(add.fields, 'Evidence', select(mine('evidence').map(e => [e.id, evidenceLabel(e.id)])));
    if (findings.length) finding = field(add.fields, 'Pilot finding', select([['', 'None: review the evidence file'], ...findings]));
    else finding = { value: '' };
    disposition = field(add.fields, 'Disposition', select(DISPOSITIONS));
    severity = field(add.fields, 'Severity', select(SEVERITIES));
    why = field(add.fields, 'Severity rationale', element('input', null, { maxlength: '2000' }));
    note = field(add.fields, 'Finding note', text());
    section.append(add.node);
  }
  return section;
}
