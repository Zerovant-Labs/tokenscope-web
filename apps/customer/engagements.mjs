// WEB16: one engagement's scope, consent, inventory, submissions, review and
// retest status. Every value is rendered as text.
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

const when = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export const consentStatus = (consent, now) => !consent ? 'Not given'
  : consent.status === 'revoked' ? 'Revoked' : now >= consent.expires_at ? 'Expired' : `In force until ${when(consent.expires_at)}`;

// A remediation says where the fix stands. A retest decision is not recorded by
// this service, so none is shown as passed.
export const retestStatus = remediation => !remediation ? 'No remediation recorded'
  : { open: 'Open: no fix submitted', fix_submitted: 'Fix submitted: awaiting retest', closed: 'Closed by the customer' }[remediation.status] ?? 'Unknown';

function table(title, heads, rows, empty) {
  const section = element('section');
  section.append(element('h3', title));
  if (!rows.length) {
    section.append(element('p', empty));
    return section;
  }
  const grid = element('table');
  const head = grid.createTHead().insertRow();
  for (const name of heads) head.append(element('th', name, { scope: 'col' }));
  const body = grid.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const value of row) line.append(element('td', value));
  }
  const scroll = element('div', null, { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': title });
  scroll.append(grid);
  section.append(scroll);
  return section;
}

const newest = (items, match) => items.filter(match).sort((a, b) => b.created_at - a.created_at)[0];

export function engagementView(engagement, records, now) {
  const mine = name => records[name].filter(r => r.engagement_id === engagement.id);
  const view = element('div');
  view.append(element('h2', engagement.title));
  view.append(table('Authorized scope', ['Item', 'Recorded'], [
    ['Status', engagement.status],
    ['Authorization reference', engagement.authorization_reference],
    ['Target program', engagement.target_program_id],
    ['Window', `${when(engagement.not_before)} to ${when(engagement.not_after)}`],
  ], ''));
  view.append(table('Consent', ['Purpose', 'Status'], [['import_evidence', 'Importing evidence'], ['staff_review', 'Staff review']]
    .map(([purpose, label]) => [label, consentStatus(newest(mine('consents'), c => c.purpose === purpose), now)]), ''));
  view.append(table('Revision inventory', ['Source revision', 'Program ELF SHA-256', 'Recorded'],
    mine('revisions').map(r => [r.source_revision, r.elf_sha256, when(r.created_at)]), 'No revision is recorded.'));
  view.append(table('Evidence submissions', ['Kind', 'Artifact SHA-256', 'Bytes', 'Submitted'],
    mine('evidence').map(e => [e.kind, e.artifact_sha256, e.size_bytes, when(e.created_at)]), 'No evidence has been submitted.'));
  view.append(table('Report review', ['Evidence SHA-256', 'Disposition', 'Note', 'Retest status'],
    mine('reviews').map(review => [
      mine('evidence').find(e => e.id === review.evidence_id)?.artifact_sha256 ?? 'Unavailable',
      review.disposition, review.note,
      retestStatus(newest(mine('remediations'), r => r.review_id === review.id)),
    ]), 'No review is recorded. That does not show the evidence was accepted.'));
  return view;
}

// The evidence form. `submit` receives the record to create and the file bytes.
export function submissionForm(engagement, revisions, submit) {
  const form = element('form');
  form.append(element('h3', 'Submit evidence'));
  form.append(element('p', 'Synthetic files only, at most 5 MiB.'));
  const field = (label, control) => {
    const wrap = element('label', label);
    wrap.append(' ', control);
    form.append(wrap);
    return control;
  };
  const revision = field('Revision', element('select', null, { required: '' }));
  for (const item of revisions) revision.append(element('option', item.source_revision, { value: item.id }));
  const kind = field('Kind', element('select'));
  for (const value of ['campaign', 'report', 'redacted_report', 'batch', 'trace', 'package']) kind.append(element('option', value, { value }));
  const file = field('File', element('input', null, { type: 'file', required: '' }));
  form.append(element('button', 'Submit evidence'));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const chosen = file.files[0];
    if (!chosen) return;
    if (!chosen.size || chosen.size > MAX_FILE_BYTES) return submit(null, null, 'The file must be between 1 byte and 5 MiB.');
    const bytes = await chosen.arrayBuffer();
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    await submit({ engagement_id: engagement.id, revision_id: revision.value, kind: kind.value, artifact_sha256: digest, size_bytes: chosen.size }, bytes);
  });
  return form;
}
