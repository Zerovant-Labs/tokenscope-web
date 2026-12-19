// WEB16: one engagement's scope, consent, inventory, submissions, review and
// retest status. Every value is rendered as text.
import { monitoringSection } from './monitoring.mjs';
import { guard, retentionLines } from './kit.mjs';
import { pilotSection } from './pilot.mjs';
import { remediationSection } from './remediation.mjs';
import { activationSection, consentSection } from './intake.mjs';
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

export const when = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export const consentStatus = (consent, now) => !consent ? 'Not given'
  : consent.status === 'revoked' ? 'Revoked' : now >= consent.expires_at ? 'Expired' : `In force until ${when(consent.expires_at)}`;

// Where a fix stands, in words, from the key the service works out (see contract.md, Paging). Only a recorded retest says that one passed.
export const STANDING = { no_remediation: 'No remediation recorded', fix_submitted: 'Fix submitted: awaiting retest', retest_passed: 'Retest passed',
  closed_not_retested: 'Closed by the customer, not retested', retest_failed: 'Retest failed: reopened', open: 'Open: no fix submitted', unknown: 'Unknown' };
export const standingText = key => STANDING[key] ?? 'Unknown';

// The `more` argument of table() for a list the service holds more of than was read: rows of the next page, from one of main's page arrays.
export const moreOf = (list, rowOf) => list.total > list.length ? { total: list.total, next: async () => {
  const page = await list.fetchNext();
  return { rows: page.items.map(rowOf), total: page.total, done: !page.next_after };
} } : undefined;

// A labelled control appended to a form.
export function field(form, label, control) {
  const wrap = element('label', label);
  // Named outright, so a dropdown's options do not become part of its name.
  control.setAttribute('aria-label', label);
  wrap.append(' ', control);
  form.append(wrap);
  return control;
}
export function select(options, chosen) {
  const node = element('select');
  for (const [value, label] of options) node.append(element('option', label, { value }));
  if (chosen !== undefined) node.value = chosen ?? '';
  return node;
}

// A long table shows its first page and says how many rows are not shown, so a large record stays quick to load and to read.
// With `more` ({ total, next }) the rows are the first page the service sent and the rest stay on the service: `next()` fetches one more page
// and answers { rows, total, done }. Without it every row is already here and the button only reveals them.
export const TABLE_PAGE = 100;
let tables = 0;
export function table(title, heads, rows, empty, more) {
  const section = element('section');
  const id = `table${tables += 1}`;
  section.append(element('h3', title, { id }));
  if (!rows.length) {
    section.append(element('p', empty));
    return section;
  }
  const grid = element('table', null, { 'aria-labelledby': id });
  // A two-column list of facts reads by its first column.
  const facts = heads[0] === 'Item';
  const head = grid.createTHead().insertRow();
  for (const name of heads) head.append(element('th', name, { scope: 'col' }));
  const body = grid.createTBody();
  const add = list => {
    for (const row of list) {
      const line = body.insertRow();
      // A cell is text, or a control built by this application.
      row.forEach((value, index) => {
        if (value instanceof Node) line.insertCell().append(value);
        else line.append(facts && index === 0 ? element('th', value, { scope: 'row' }) : element('td', value));
      });
    }
  };
  add(rows.slice(0, TABLE_PAGE));
  const scroll = element('div', null, { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': title });
  scroll.append(grid);
  section.append(scroll);
  let total = more ? more.total : rows.length;
  let shown = Math.min(rows.length, TABLE_PAGE);
  let waiting = rows.slice(TABLE_PAGE);
  if (total > shown) {
    const note = element('p', `Showing ${shown} of ${total} rows.`, { 'aria-live': 'polite' });
    const label = () => `Show the remaining ${total - shown} rows`;
    const button = element('button', label(), { type: 'button', 'aria-label': `${label()} of ${title}` });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        let added = waiting;
        waiting = [];
        if (more && !added.length) {
          const page = await more.next();
          added = page.rows;
          total = page.total;
          if (page.done || !added.length) total = shown + added.length;
        }
        add(added);
        shown += added.length;
      } catch (error) {
        note.textContent = `Showing ${shown} of ${total} rows. The next rows could not be loaded: ${error.message}`;
        button.disabled = false;
        return;
      }
      if (shown >= total) {
        note.textContent = `Showing all ${total} rows.`;
        button.remove();
        scroll.focus();
      } else {
        note.textContent = `Showing ${shown} of ${total} rows.`;
        button.textContent = label();
        button.setAttribute('aria-label', `${label()} of ${title}`);
        button.disabled = false;
      }
    });
    section.append(note, button);
  }
  return section;
}

export const newest = (items, match) => items.filter(match).sort((a, b) => b.created_at - a.created_at)[0];

export function engagementView(engagement, records, now, context) {
  // The service already sent only this engagement's records; the page's own count and way to the next page stay with them.
  const mine = name => Object.assign(records[name].filter(r => r.engagement_id === engagement.id), { total: records[name].total, fetchNext: records[name].fetchNext });
  const view = element('div');
  view.append(element('h2', engagement.title));
  view.append(table('Authorized scope', ['Item', 'Recorded'], [
    ['Status', engagement.status],
    ['Authorization reference', engagement.authorization_reference],
    ['Target program', engagement.target_program_id],
    ['Window', `${when(engagement.not_before)} to ${when(engagement.not_after)}`],
  ], ''));
  view.append(table('Consent', ['Purpose', 'Status'], context.session.role === 'staff_reviewer'
    ? [['Staff review', 'In force: this engagement is visible to you only while it is'], ['Importing evidence', 'Not visible to reviewers']]
    : [['import_evidence', 'Importing evidence'], ['staff_review', 'Staff review']]
      .map(([purpose, label]) => [label, consentStatus(newest(mine('consents'), c => c.purpose === purpose), now)]), ''));
  if (context.session.role !== 'staff_reviewer') {
    view.append(activationSection(engagement, context));
    view.append(consentSection(engagement, mine, context, now));
  }
  const revisionRow = r => [r.source_revision, r.elf_sha256, when(r.created_at)];
  view.append(table('Revision inventory', ['Source revision', 'Program ELF SHA-256', 'Recorded'], records.revisions.map(revisionRow), 'No revision is recorded.', moreOf(records.revisions, revisionRow)));
  // Evidence and reviews come from the service a page at a time, each evidence with its latest review and each review with where its fix stands.
  const { findings } = context;
  const evidenceRow = e => [e.kind, e.artifact_sha256, e.size_bytes, when(e.created_at), e.revision_label ?? 'Unavailable',
    e.review ? `Reviewed ${when(e.review.created_at)}: ${e.review.disposition}` : 'No review recorded'];
  view.append(table('Evidence submissions', ['Kind', 'Artifact SHA-256', 'Bytes', 'Submitted', 'Revision', 'Review'], findings.evidence.map(evidenceRow),
    'No evidence has been submitted.', moreOf(findings.evidence, evidenceRow)));
  const reviewRow = review => [review.evidence_sha256 ?? 'Unavailable', review.disposition, review.note, standingText(review.retest_status)];
  view.append(table('Report review', ['Evidence SHA-256', 'Disposition', 'Note', 'Retest status'], findings.reviews.map(reviewRow),
    'No review is recorded. That does not show the evidence was accepted.', moreOf(findings.reviews, reviewRow)));
  if (findings.summary?.reviews) {
    const { open, closed, by_retest_status: by } = findings.summary;
    view.append(element('p', `Findings: ${findings.summary.reviews} reviewed; ${open} open, ${closed} closed (${by.retest_passed} by a passed retest, ${by.closed_not_retested} closed without a retest); ${by.fix_submitted} awaiting a retest.`));
  }
  const keeping = element('section', null, { 'aria-label': 'Retention' });
  keeping.append(element('h3', 'Retention and deletion'));
  for (const line of retentionLines(engagement, context.retention, now, when)) keeping.append(element('p', line));
  view.append(keeping);
  view.append(pilotSection(engagement, mine, { ...context, signers: records.signersets ?? [] }));
  view.append(remediationSection(engagement, mine, context));
  view.append(monitoringSection(engagement, mine, context));
  return view;
}

// The evidence form. `submit` receives the record to create and the file bytes.
export function submissionForm(engagement, revisions, submit) {
  const form = element('form');
  form.append(element('h3', 'Submit evidence'));
  form.append(element('p', 'Synthetic files only, at most 5 MiB.'));
  const revision = field(form, 'Revision', element('select', null, { required: '' }));
  for (const item of revisions) revision.append(element('option', item.source_revision, { value: item.id }));
  const kind = field(form, 'Kind', element('select'));
  for (const value of ['campaign', 'report', 'redacted_report', 'batch', 'trace', 'package']) kind.append(element('option', value, { value }));
  const file = field(form, 'File', element('input', null, { type: 'file', required: '' }));
  form.append(element('button', 'Submit evidence'));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    guard(form, async () => {
      const chosen = file.files[0];
      if (!chosen) return;
      if (!chosen.size || chosen.size > MAX_FILE_BYTES) return submit(null, null, 'The file must be between 1 byte and 5 MiB.');
      const bytes = await chosen.arrayBuffer();
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
      await submit({ engagement_id: engagement.id, revision_id: revision.value, kind: kind.value, artifact_sha256: digest, size_bytes: chosen.size }, bytes);
    });
  });
  return form;
}
