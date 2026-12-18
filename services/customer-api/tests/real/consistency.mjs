// What must hold in any state the store returns: every record's references resolve inside its own organization.
export function consistent(snapshot) {
  const problems = [];
  const accountIds = new Set(snapshot.accounts.map(a => a.id));
  for (const { organization, records } of snapshot.organizations) {
    const ids = type => new Set((records[type] ?? []).map(r => r.id));
    const [engagements, revisions, profiles, evidence, reviews, remediations] = ['engagement', 'revision', 'profile', 'evidence', 'review', 'remediation'].map(ids);
    const need = (set, value, what) => { if (value !== undefined && value !== null && !set.has(value)) problems.push(`${organization.id}: ${what} ${value}`); };
    for (const type of ['consent', 'revision', 'profile', 'evidence', 'review', 'remediation', 'retest']) {
      for (const r of records[type] ?? []) need(engagements, r.engagement_id, `${type} ${r.id} names a missing engagement`);
    }
    for (const r of records.evidence ?? []) { need(revisions, r.revision_id, `evidence ${r.id} names a missing revision`); need(profiles, r.profile_record_id, `evidence ${r.id} names a missing profile`); }
    for (const r of records.review ?? []) need(evidence, r.evidence_id, `review ${r.id} names missing evidence`);
    for (const r of records.remediation ?? []) need(reviews, r.review_id, `remediation ${r.id} names a missing review`);
    for (const r of records.retest ?? []) need(remediations, r.remediation_id, `retest ${r.id} names a missing remediation`);
    for (const r of records.membership ?? []) need(accountIds, r.account_id, `membership ${r.id} names a missing account`);
  }
  return problems;
}
