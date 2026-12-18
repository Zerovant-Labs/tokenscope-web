// Scan's pilot report (schema tokenscope-scan.pilot-report.v1) as this service keeps it: the structured report, imported as recorded,
// with the identity of each finding and the comparison with the report loaded before it. Pure functions, no I/O.
//
// Nothing here scores, ranks or totals anything. An item Scan did not assess stays "unassessed"; a finding that a later report no
// longer lists is "no longer reported", which is not "fixed" (a later report may simply not assess it). Whether a finding is
// resolved is a staff reviewer's decision on evidence, never computed here.
import { createHash } from 'node:crypto';

export const PILOT_SCHEMA = 'tokenscope-scan.pilot-report.v1';
const sha256 = text => createHash('sha256').update(text).digest('hex');

// JSON with sorted keys, so the same report has the same digest however it was written.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

// What identifies a finding across reports: its rule, instruction and title. Not its evidence pointer (an index into Scan's saved
// report, which moves) and not its message (which may carry numbers that change with the program).
export const findingKey = f => sha256(`${f.rule_id}\0${f.instruction}\0${f.title}`).slice(0, 16);

// The report as stored: Scan's `rendered` text is dropped (it is derived from these fields), each finding gets its key.
// Returns { report, digest } or { error }.
export function normalize(document) {
  if (document?.schema !== PILOT_SCHEMA) return { error: `the document is not a ${PILOT_SCHEMA}` };
  const report = structuredClone(document.report);
  if (report.profile !== 'pilot-v1') return { error: 'the report is not from the pilot-v1 profile' };
  report.findings = report.findings.map(f => ({ ...f, key: findingKey(f) }));
  if (new Set(report.findings.map(f => f.key)).size !== report.findings.length) return { error: 'two findings of the report have the same rule, instruction and title' };
  const names = report.items.map(i => `${i.kind}\0${i.name}`);
  if (new Set(names).size !== names.length) return { error: 'two items of the report have the same kind and name' };
  return { report, digest: sha256(canonical(report)) };
}

const RELATION = { null: 'unknown' };

// How a report stands to the one loaded before it in the same engagement. `previous` is a stored pilot-report record or undefined.
export function compare(previous, next) {
  const observed = next.observed_program_sha256;
  if (!previous) {
    return { previous_id: null, previous_observed_program_sha256: null, relation: 'no_previous_report', prior_matches: null, agrees_with_report: next.retest === 'no_prior_assessment' ? true : null,
      findings: { still_reported: [], no_longer_reported: [], new: next.findings.map(f => f.key) }, items_changed: [] };
  }
  const before = previous.report;
  const relation = !observed || !before.observed_program_sha256 ? RELATION.null : observed === before.observed_program_sha256 ? 'digest_unchanged' : 'digest_changed';
  const prior = next.scope.prior_program_sha256;
  const keys = r => new Set(r.findings.map(f => f.key));
  const [was, is] = [keys(before), keys(next)];
  const item = i => `${i.kind}\0${i.name}`;
  const wasItems = new Map(before.items.map(i => [item(i), i]));
  const changed = [];
  for (const i of next.items) {
    const old = wasItems.get(item(i));
    if (!old) changed.push({ kind: i.kind, name: i.name, from: null, to: i.disposition });
    else if (old.disposition !== i.disposition) changed.push({ kind: i.kind, name: i.name, from: old.disposition, to: i.disposition });
  }
  for (const [k, old] of wasItems) if (!next.items.some(i => item(i) === k)) changed.push({ kind: old.kind, name: old.name, from: old.disposition, to: null });
  return {
    previous_id: previous.id, previous_observed_program_sha256: before.observed_program_sha256 ?? null, relation,
    // Whether this report's own "prior" pin is the digest of the report loaded before it. null: no prior pin given.
    prior_matches: prior == null ? null : prior === before.observed_program_sha256,
    // Whether Scan's own retest word agrees with the relation seen here. null: cannot be said.
    agrees_with_report: relation === 'unknown' ? null : next.retest === relation,
    findings: { still_reported: [...is].filter(k => was.has(k)), no_longer_reported: [...was].filter(k => !is.has(k)), new: [...is].filter(k => !was.has(k)) },
    items_changed: changed,
  };
}
