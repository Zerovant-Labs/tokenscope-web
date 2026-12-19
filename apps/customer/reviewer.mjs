// The reviewer's own page: the engagements assigned to them with the customer's review consent in force, what waits for
// their decision, and the decisions they have recorded (when, by whom, why). Nothing here is a score, a total or a rate.
import { element, table, when } from './engagements.mjs';
import { dispositionLabel } from './pilot.mjs';

const RETEST = { passed: 'Passed', failed: 'Failed', inconclusive: 'Inconclusive' };
const short = id => id ? `${id.slice(0, 8)}…` : 'None';

// context: { api, open: (organizationId, engagementId) => void }
export async function reviewWorkView({ api, open }) {
  const { items } = await api('GET', '/staff/assignments');
  const view = element('div');
  view.append(element('h2', 'My review work'));
  view.append(element('p', 'Only engagements assigned to you, still open, with the customer’s review consent in force. If a customer withdraws consent, the engagement and its decisions leave this page at once.'));
  if (!items.length) {
    view.append(element('p', 'No engagement is assigned to you at the moment.'));
    return view;
  }
  for (const entry of items) {
    const block = element('section', null, { 'aria-label': `Assignment: ${entry.engagement.title}` });
    block.append(element('h3', `${entry.engagement.title} (${entry.organization_name})`));
    const button = element('button', 'Open this engagement', { type: 'button', 'aria-label': `Open engagement ${entry.engagement.title}` });
    button.addEventListener('click', () => open(entry.organization_id, entry.engagement.id));
    block.append(button);
    block.append(table('Waiting for a decision', ['Decision needed', 'Item', 'Record'],
      entry.waiting.map(w => w.kind === 'review'
        ? ['Review of a pilot finding', `${w.title} (${w.rule_id})`, `Pilot report ${short(w.pilot_report_id)}, finding ${w.finding_key}`]
        : ['Retest of a submitted fix', `Remediation ${short(w.remediation_id)}`, `Fix evidence ${short(w.evidence_id)}`]),
      'Nothing is waiting for your decision.'));
    block.append(table('Decisions recorded', ['When', 'Decision', 'By', 'Why', 'Record'],
      entry.decisions.map(d => [when(d.at), d.kind === 'review' ? `Review: ${dispositionLabel(d.disposition)}` : `Retest: ${RETEST[d.decision] ?? d.decision}`,
        d.reviewer_email ?? short(d.by), d.why, d.kind === 'review' ? (d.finding_key ? `Finding ${d.finding_key}` : `Evidence ${short(d.evidence_id)}`) : `Remediation ${short(d.remediation_id)}`]),
      'No decision recorded yet.'));
    view.append(block);
  }
  return view;
}
