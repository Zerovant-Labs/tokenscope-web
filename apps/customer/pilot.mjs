// Scan's pilot report, carried through the engagement: the report as recorded (scope, the program digest, each item with its
// disposition), its findings with their review, fix and retest, and how it stands to the report loaded before it.
// Wording rules: an item Scan did not assess is "Not assessed", never a pass; there is no score, total or percentage anywhere;
// a finding that a later report no longer lists is "no longer listed", which says nothing about whether it was fixed.
// Every value is rendered as text. Synthetic data only.
import { guard } from './kit.mjs';
import { element, field, standingText, table, when } from './engagements.mjs';

const MAX_BYTES = 60 * 1024;
const STATUS = { assessed: 'Assessed', inconclusive: 'Inconclusive', unassessed: 'Not assessed' };
const KIND = { program: 'Program', extension: 'Token extension', property: 'Property' };
const DISPOSITION = { confirmed: 'Confirmed', confirmed_with_qualification: 'Confirmed with qualification', not_reproduced: 'Not reproduced',
  needs_information: 'Needs more evidence', rejected_property_or_fixture: 'Rejected: property or fixture' };
export const dispositionLabel = value => DISPOSITION[value] ?? value;

// Authenticated and unauthenticated are never worded alike. A key revoked since the report was loaded is said so.
export function originText(a) {
  if (!a) return 'Unauthenticated: no signature or provenance';
  if (a.status !== 'authenticated') return `Unauthenticated: ${a.basis}`;
  const now = a.current && a.current.state !== 'authenticated' ? ` REJECTED NOW: ${String(a.current.reason).replaceAll('_', ' ')}. Do not rely on it.` : '';
  return `Authenticated: signed by ${a.signer} with key ${a.key_id} (signed at ${a.signed_at}). ${a.basis}.${now}`;
}
const short = digest => (digest ? `${digest.slice(0, 12)}…` : 'None');
const RELATION = {
  no_previous_report: 'First report loaded for this engagement.',
  digest_changed: 'The observed program digest differs from the previous report\'s: this is a different build.',
  digest_unchanged: 'The observed program digest is the same as the previous report\'s: nothing about the program changed.',
  unknown: 'Cannot be compared: a program digest is missing.',
};
const SCAN_WORD = { no_prior_assessment: 'No earlier assessment pinned', digest_unchanged: 'Digest unchanged since the pinned earlier assessment',
  digest_changed: 'Digest changed since the pinned earlier assessment', unknown: 'Unknown' };

// The report's findings against the latest review of each, and its fix state.
function findingRows(report, reviews) {
  return report.report.findings.map(f => {
    // The service sends the latest review of each pilot finding, with where its fix stands.
    const review = reviews.find(r => r.pilot_report_id === report.id && r.finding_key === f.key);
    const against = report.compare.findings;
    const listing = against.new.includes(f.key) ? 'New in this report' : against.still_reported.includes(f.key) ? 'Also listed in the previous report' : '';
    return [f.title, `${f.rule_id} (${f.instruction || 'no instruction'})`, `${f.severity} (Scan's own label)`, f.evidence || 'None', listing || 'Listed',
      review ? `${dispositionLabel(review.disposition)}, ${when(review.created_at)}` : 'Not reviewed',
      review ? standingText(review.retest_status) : 'No remediation recorded'];
  });
}

function reportBlock(report, index, all, reviews) {
  const block = element('section', null, { 'aria-label': `Pilot report ${index + 1}` });
  const r = report.report;
  block.append(element('h3', `Pilot report ${index + 1}, loaded ${when(report.created_at)}`));
  block.append(table(`Scope and program digest, report ${index + 1}`, ['Item', 'Recorded'], [
    ['Origin of this report', originText(report.authenticity)],
    ['Program', r.scope.program_id],
    ['Pinned program digest', r.scope.program_sha256 ?? 'None pinned'],
    ['Observed program digest', r.observed_program_sha256 ?? 'None observed'],
    ['Registered revision', report.revision_label ?? 'Unavailable'],
    ['Saved scan is of the scoped program', r.scan_matches_scope ? 'Yes' : 'No'],
    ['Saved scan report SHA-256', r.scan_report_sha256],
    ['Token extensions in scope', r.scope.token_extensions.join(', ') || 'None'],
    ['Properties in scope', r.scope.properties.join(', ') || 'None'],
    ['Earlier assessment pinned', r.scope.prior_program_sha256 ?? 'None'],
    ['Scan\'s retest word', SCAN_WORD[r.retest] ?? r.retest],
    ['Compared with the previous report loaded here', RELATION[report.compare.relation] ?? report.compare.relation],
    ...(report.compare.agrees_with_report === false ? [['Disagreement', 'Scan\'s retest word and this comparison differ. Read both digests before relying on either.']] : []),
    ...(report.compare.prior_matches === false ? [['Pinned earlier assessment', 'The pinned earlier digest is not the previous report\'s observed digest.']] : []),
  ], ''));
  block.append(table(`Compatibility items, report ${index + 1}`, ['Kind', 'Item', 'Status', 'Scan case', 'Detail'],
    r.items.map(i => [KIND[i.kind] ?? i.kind, i.name, STATUS[i.disposition] ?? i.disposition, i.case, i.detail]),
    'The report lists no items.'));
  block.append(table(`Findings, report ${index + 1}`, ['Finding', 'Rule', 'Severity', 'Evidence pointer', 'Compared with the previous report', 'Review', 'Remediation and retest'],
    findingRows(report, reviews), 'The report lists no findings. That is not a statement that the program has none: see the items above for what was not assessed.'));
  if (report.compare.previous_id && report.compare.findings.no_longer_reported.length) {
    const before = all.find(p => p.id === report.compare.previous_id);
    block.append(table(`No longer listed, report ${index + 1}`, ['Finding', 'Note'],
      report.compare.findings.no_longer_reported.map(key => [before?.report.findings.find(f => f.key === key)?.title ?? key,
        'The previous report listed it and this one does not. That does not show it was fixed: this report may not assess it.']), ''));
  }
  if (report.compare.items_changed.length) {
    block.append(table(`Items whose status changed, report ${index + 1}`, ['Kind', 'Item', 'Before', 'Now'],
      report.compare.items_changed.map(c => [KIND[c.kind] ?? c.kind, c.name, STATUS[c.from] ?? 'Not in the report', STATUS[c.to] ?? 'Not in the report']), ''));
  }
  return block;
}

function loadForm(engagement, context) {
  const form = element('form', null, { 'aria-label': 'Load a pilot report' });
  form.append(element('h3', 'Load a pilot report'));
  form.append(element('p', 'A pilot-report.json file written by Scan\'s pilot command (schema tokenscope-scan.pilot-report.v1), or a signed report (tokenscope-scan.signed-report.v1) that is checked against the signers registered below, synthetic data only. Its program digest must match a revision registered above; the report is stored as recorded.'));
  const file = field(form, 'Scan pilot report (JSON)', element('input', null, { type: 'file', accept: '.json,application/json', required: '' }));
  form.append(element('button', 'Load pilot report'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      if (!chosen.size || chosen.size > MAX_BYTES) return context.fail('The file must be between 1 byte and 60 KiB.');
      let document;
      try { document = JSON.parse(await chosen.text()); } catch { return context.fail('The file is not valid JSON.'); }
      // A signed envelope is sent as such, to be verified by the service; anything else as a plain report.
      const body = document?.schema === 'tokenscope-scan.signed-report.v1' ? { signed_document: document } : { document };
      await context.act(['POST', 'pilotreports', { engagement_id: engagement.id, ...body }], 'Pilot report loaded.');
    });
  });
  return form;
}

function signersForm(context, signers) {
  const form = element('form', null, { 'aria-label': 'Register trusted signers' });
  form.append(element('h3', 'Trusted signers for signed reports'));
  form.append(element('p', signers.length ? `${signers.length} signers file${signers.length === 1 ? '' : 's'} registered. A key listed again in a newer file replaces its earlier entry, which is how a key is revoked.`
    : 'None registered, so a signed report cannot be verified and is refused. A signers file (tokenscope-scan.signers.v1, synthetic only) lists the keys you trust; a valid signature shows only that the holder of a listed key signed the bytes.'));
  const file = field(form, 'Trusted signers (JSON)', element('input', null, { type: 'file', accept: '.json,application/json', required: '' }));
  form.append(element('button', 'Register signers'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      if (!chosen.size || chosen.size > MAX_BYTES) return context.fail('The file must be between 1 byte and 60 KiB.');
      let document;
      try { document = JSON.parse(await chosen.text()); } catch { return context.fail('The file is not valid JSON.'); }
      await context.act(['POST', 'signersets', { document }], 'Signers registered.');
    });
  });
  return form;
}

export function pilotSection(engagement, mine, context) {
  const section = element('section', null, { 'aria-label': 'Pilot reports' });
  section.append(element('h3', 'Pilot assessment reports'));
  section.append(element('p', 'Reports from Scan\'s pilot command, as recorded. Anything Scan did not assess is shown as not assessed. There is no score or coverage figure. '
    + 'A finding that a later report no longer lists is not thereby fixed: only a reviewer\'s retest decision, on a report for a changed program digest, says that.'));
  // Reports come a page at a time, oldest first, so a report keeps its number.
  const reports = mine('pilotreports');
  const { findings } = context;
  if (!reports.length) section.append(element('p', 'No pilot report has been loaded.'));
  const holder = element('div');
  section.append(holder);
  const addTo = list => list.forEach(report => holder.append(reportBlock(report, reports.indexOf(report), reports, findings.pilotReviews)));
  addTo(reports);
  if (reports.total > reports.length) {
    const note = element('p', `Showing ${reports.length} of ${reports.total} pilot reports.`, { 'aria-live': 'polite' });
    const more = element('button', `Show more pilot reports (${reports.length} of ${reports.total} shown)`, { type: 'button' });
    more.addEventListener('click', () => guard(more, async () => {
      const page = await reports.fetchNext();
      reports.push(...page.items);
      addTo(page.items);
      note.textContent = `Showing ${reports.length} of ${reports.total} pilot reports.`;
      if (reports.length >= reports.total) { more.remove(); } else more.textContent = `Show more pilot reports (${reports.length} of ${reports.total} shown)`;
    }));
    section.append(note, more);
  }
  if (context.session.role === 'owner') section.append(signersForm(context, context.signers));
  if (['owner', 'member'].includes(context.session.role) && engagement.status === 'active') section.append(loadForm(engagement, context));
  return section;
}
