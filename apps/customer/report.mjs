// The engagement report, downloaded as JSON or as plain text. It is assembled by the service from records the reader may already
// see; nothing is added here, and nothing is a score. The text form says what the report is not, as the JSON does.
import { element, when } from './engagements.mjs';
import { guard } from './kit.mjs';

const line = (label, value) => `${label}: ${value ?? 'None'}`;

export function reportText(r) {
  const out = [`Engagement report: ${r.engagement.title}`, `Status: ${r.engagement.status}. Program ${r.engagement.target_program_id}.`, `Generated ${when(r.generated_at)}.`, ''];
  out.push(...r.statements.map(s => `* ${s}`), '');
  out.push('Consent', ...(r.consents.length ? r.consents.map(c => `- ${c.purpose}: ${c.status}, until ${when(c.expires_at)}`) : ['- none recorded']), '');
  out.push('Revisions', ...(r.revisions.length ? r.revisions.map(v => `- ${v.source_revision} (program digest ${v.elf_sha256})`) : ['- none registered']), '');
  out.push('Evidence', ...(r.evidence.length ? r.evidence.map(e => `- ${e.kind} ${e.artifact_sha256} (${e.size_bytes} bytes, ${e.file_stored ? 'file stored' : 'no file stored'})`) : ['- none']), '');
  for (const [index, p] of r.pilot_reports.entries()) {
    out.push(`Pilot report ${index + 1}, loaded ${when(p.loaded_at)}`, line('  Origin', `${p.authenticity.status}: ${p.authenticity.basis}`),
      line('  Observed program digest', p.observed_program_sha256), line('  Compared with the previous report', p.compare.relation));
    for (const i of p.items) out.push(`  - ${i.kind} ${i.name}: ${i.disposition === 'unassessed' ? 'NOT ASSESSED' : i.disposition}`);
    out.push(...(p.findings.length ? p.findings.map(f => `  - Finding ${f.key}: ${f.title} (${f.rule_id}; Scan's label ${f.scan_severity})`) : ['  - The report lists no findings. That is not a statement that the program has none.']), '');
  }
  out.push('Reviews', ...(r.reviews.length ? r.reviews.map(v => `- ${when(v.created_at)} ${v.finding_key ? `finding ${v.finding_key}` : 'evidence'}: ${v.disposition}; severity ${v.severity ?? 'not rated'}${v.severity_rationale ? ` because ${v.severity_rationale}` : ''}. ${v.note}`) : ['- none recorded']), '');
  out.push('Fixes and retests', ...(r.remediations.length ? r.remediations.map(f => {
    const t = r.retests.filter(x => x.remediation_id === f.id).map(x => `${x.decision} ${when(x.created_at)}: ${x.rationale}`);
    return `- ${f.id} is ${f.status}${t.length ? `; retests: ${t.join(' | ')}` : '; no retest recorded'}`;
  }) : ['- none']), '');
  return out.join('\n');
}

// A large report is shown in pages so the page stays responsive; printing always takes all of it.
export const PREVIEW_LINES = 200;
export const sections = text => text.split('\n\n').map(block => block.split('\n')).filter(lines => lines.some(Boolean));

// The printable document: one heading per section, one paragraph or list per block. Plain text nodes only.
export function printable(r, limit = Infinity) {
  const root = element('article', null, { id: 'printable', 'aria-label': 'Printable engagement report' });
  let left = limit, hidden = 0;
  for (const lines of sections(reportText(r))) {
    const [head, ...rest] = lines;
    const block = element('section');
    block.append(element('h4', head));
    const take = rest.slice(0, Math.max(left, 0));
    hidden += rest.length - take.length;
    left -= take.length;
    if (take.length) block.append(element('pre', take.join('\n')));
    root.append(block);
  }
  return { root, hidden };
}

// context: { fetch: () => Promise<report>, announce, fail }
export function reportSection(engagement, { fetch, announce, fail }) {
  const section = element('section', null, { 'aria-label': 'Engagement report' });
  section.append(element('h3', 'Engagement report'));
  section.append(element('p', 'A record of what was loaded, assessed, reviewed, fixed and retested for this engagement. It has no score, unassessed items stay unassessed, and pilot reports are marked unauthenticated.'));
  const save = (label, name, type, make) => {
    const button = element('button', label, { type: 'button' });
    button.addEventListener('click', () => guard(button, async () => {
      try {
        const data = await fetch();
        const url = URL.createObjectURL(new Blob([make(data)], { type }));
        element('a', null, { href: url, download: `${name}-${engagement.id}` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        announce(`${label}: downloaded.`);
      } catch (error) {
        fail(`The report was not downloaded: ${error.message}`);
      }
    }));
    return button;
  };
  const preview = element('div', null, { id: 'report-preview' });
  const print = element('button', 'Print report', { type: 'button' });
  const show = element('button', 'Show preview', { type: 'button', 'aria-expanded': 'false' });
  const fill = async (limit, data) => {
    const { root, hidden } = printable(data, limit);
    preview.replaceChildren(root);
    if (hidden) {
      const more = element('button', `Show the remaining ${hidden} lines`, { type: 'button' });
      more.addEventListener('click', () => guard(more, async () => { await fill(Infinity, data); announce('The whole report is shown.'); }));
      preview.append(more);
    }
  };
  show.addEventListener('click', () => guard(show, async () => {
    try {
      await fill(PREVIEW_LINES, await fetch());
      show.setAttribute('aria-expanded', 'true');
      announce('Report preview shown.');
    } catch (error) {
      fail(`The report preview was not shown: ${error.message}`);
    }
  }));
  print.addEventListener('click', () => guard(print, async () => {
    try {
      await fill(Infinity, await fetch());
      document.body.classList.add('printing');
      window.addEventListener('afterprint', () => document.body.classList.remove('printing'), { once: true });
      window.print();
    } catch (error) {
      fail(`The report was not printed: ${error.message}`);
    }
  }));
  section.append(show, ' ', print, preview);
  section.append(save('Download report (JSON)', 'engagement-report.json', 'application/json', data => JSON.stringify(data, null, 2)), ' ',
    save('Download report (text)', 'engagement-report.txt', 'text/plain', reportText));
  return section;
}
