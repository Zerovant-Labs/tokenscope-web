// The pilot review flow as one function over any HTTP client: the in-process walkthrough (pilot/walkthrough.mjs) and the running
// staging stack (staging/bringup.mjs pilot) both run exactly this, so the records they leave have the same shape.
// `http(method, path, token, body)` answers [status, payload]. Tokens are for people who already exist; nothing here signs in.
const short = path => path.replace(/(org|eng|plt|evd|rvw|rem|rts|rev)_[0-9a-f]{16}/g, '$1_…');

export async function pilotFlow({ http, say = () => {}, log = [], now = Date.now, organizationId, tokens, reviewerId, first, second, title = 'Pilot walkthrough engagement', signed, monitor }) {
  const { admin, owner, member = owner, reviewer } = tokens;
  const base = `/v1/organizations/${organizationId}`;
  const call = async (...args) => {
    const [status, payload] = await http(...args);
    log.push({ method: args[0], path: short(args[1]), status });
    say(`   ${args[0]} ${short(args[1])} -> ${status}${status >= 400 ? ` ${payload?.error}` : ''}`);
    return [status, payload];
  };
  const ok = async (...args) => {
    const [status, payload] = await call(...args);
    if (status >= 300) throw new Error(`unexpected ${status} for ${args[0]} ${short(args[1])}: ${payload?.error}`);
    return payload;
  };
  const step = text => say(`\n== ${text}`);
  const day = 86_400_000;

  step(`Intake: an engagement for program ${first.report.scope.program_id}, consent to import and to review, one revision per observed digest`);
  const stamp = now();
  const engagement = await ok('POST', `${base}/engagements`, owner, { title, authorization_reference: 'synthetic-pilot-1',
    target_program_id: first.report.scope.program_id, not_before: stamp - day, not_after: stamp + 30 * day });
  await ok('PATCH', `${base}/engagements/${engagement.id}`, owner, { status: 'active' });
  for (const purpose of ['import_evidence', 'staff_review']) await ok('POST', `${base}/consents`, owner, { engagement_id: engagement.id, purpose, expires_at: stamp + day });
  for (const [i, doc] of [first, second].entries()) {
    await ok('POST', `${base}/revisions`, member, { engagement_id: engagement.id, source_revision: String(i + 1).repeat(40), elf_sha256: doc.report.observed_program_sha256 });
  }
  await ok('PUT', `${base}/engagements/${engagement.id}/reviewers`, admin, { reviewer_ids: [reviewerId] });

  let signers;
  if (signed) {
    step('Register the signers this organization trusts (POST signersets, owner), a synthetic file with a rotation');
    signers = await ok('POST', `${base}/signersets`, owner, { document: signed.signers });
    const [status, refused] = await call('POST', `${base}/pilotreports`, member, { engagement_id: engagement.id, signed_document: { ...signed.first, payload: { ...signed.first.payload, rendered: 'altered after signing' } } });
    say(`   a report altered after signing: ${status} ${refused?.error}`);
  }
  step(`Load the first report (POST pilotreports, owner or member)${signed ? ' as a signed envelope' : ''}`);
  const one = await ok('POST', `${base}/pilotreports`, member, { engagement_id: engagement.id, ...(signed ? { signed_document: signed.first } : { document: first }) });
  say(`   origin: ${one.authenticity.status}${one.authenticity.key_id ? ` (${one.authenticity.signer}, key ${one.authenticity.key_id})` : ''}`);
  const unassessed = one.report.items.filter(i => i.disposition === 'unassessed').map(i => `${i.kind} ${i.name}`);
  say(`   relation: ${one.compare.relation}; observed digest ${one.report.observed_program_sha256.slice(0, 12)}…; evidence record ${one.evidence_id.slice(0, 8)}…`);
  say(`   not assessed (never shown as passed): ${unassessed.join('; ') || 'none'}`);
  say(`   findings: ${one.report.findings.map(f => `${f.title} [${f.key}]`).join('; ') || 'none'}`);

  step('Review each finding (POST reviews, assigned staff reviewer, pilot_report_id + finding_key + the report\'s evidence_id)');
  const reviews = [];
  for (const f of one.report.findings) {
    reviews.push(await ok('POST', `${base}/reviews`, reviewer, { engagement_id: engagement.id, evidence_id: one.evidence_id, pilot_report_id: one.id, finding_key: f.key,
      disposition: 'confirmed_with_qualification', note: `Reviewed: ${f.title}`, severity: 'medium', severity_rationale: 'Synthetic: impact and limits stated by the reviewer; exploitability not established.' }));
  }

  step('Remediation (POST remediations, owner or member)');
  const fixes = [];
  for (const r of reviews) fixes.push(await ok('POST', `${base}/remediations`, member, { engagement_id: engagement.id, review_id: r.id, note: 'Customer-stated change (synthetic, not assessed here)' }));

  step('Load the second report, for another program digest');
  const two = await ok('POST', `${base}/pilotreports`, member, { engagement_id: engagement.id, ...(signed ? { signed_document: signed.second } : { document: second }) });
  say(`   origin: ${two.authenticity.status}${two.authenticity.key_id ? ` (${two.authenticity.signer}, key ${two.authenticity.key_id})` : ''}`);
  say(`   relation to the previous report: ${two.compare.relation}; Scan's own word: ${two.report.retest}; pinned prior digest matches: ${two.compare.prior_matches}`);
  say(`   no longer listed (not the same as fixed): ${two.compare.findings.no_longer_reported.length}; still listed: ${two.compare.findings.still_reported.length}; new: ${two.compare.findings.new.length}`);
  say(`   items still not assessed: ${two.report.items.filter(i => i.disposition === 'unassessed').map(i => i.name).join(', ') || 'none'}`);

  step('Refusals that keep a retest honest');
  for (const fix of fixes) {
    await ok('PATCH', `${base}/remediations/${fix.id}`, member, { evidence_id: one.evidence_id, status: 'fix_submitted' });
    const [status, payload] = await call('POST', `${base}/retests`, reviewer, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed', rationale: 'x' });
    say(`   the first report as fix evidence: ${status} ${payload?.error}`);
    await ok('PATCH', `${base}/remediations/${fix.id}`, member, { evidence_id: two.evidence_id, status: 'fix_submitted' });
  }

  step('Retest decision (POST retests, assigned staff reviewer only), on the second report as the fix evidence');
  const retests = [];
  for (const fix of fixes) {
    retests.push(await ok('POST', `${base}/retests`, reviewer, { engagement_id: engagement.id, remediation_id: fix.id, decision: 'passed',
      rationale: 'Synthetic: the second report, for a different program digest, no longer lists the finding; limited to what that report assessed.' }));
  }
  let monitoring = null;
  if (monitor) {
    step('Monitoring: a subscription at Scan is registered for this engagement and its events are delivered, signed, to the receiver');
    const subscription = await ok('POST', `${base}/monitorsubscriptions`, member, { engagement_id: engagement.id, subscription: monitor.subscription });
    const acks = [];
    for (const envelope of monitor.envelopes) {
      const [status, reply] = await monitor.deliver(envelope);
      say(`   delivery ${envelope.delivery_id} -> ${status} ${reply.status}${reply.reason ? ` (${reply.reason})` : ''}`);
      acks.push({ delivery_id: envelope.delivery_id, content_sha256: envelope.content_sha256, http_status: status, status: reply.status, last_sequence: reply.last_sequence });
    }
    const [again] = await monitor.deliver(monitor.envelopes[0]);
    const requests = (await ok('GET', `${base}/retestrequests`, owner)).items.filter(r => r.engagement_id === engagement.id);
    const decided = [];
    for (const r of requests) decided.push(await ok('PATCH', `${base}/retestrequests/${r.id}`, owner, { state: 'approved_not_run' }));
    const view = await ok('GET', `${base}/monitorsubscriptions/${subscription.id}`, owner);
    say(`   repeat of the first delivery: ${again}; freshness: ${view.freshness.report_freshness}; retest requests approved (not run): ${decided.length}`);
    monitoring = { subscription_id: subscription.id, subscription: monitor.subscription, deliveries: acks, freshness: view.freshness.report_freshness, last_sequence: view.last_sequence,
      retest_request_ids: decided.map(r => r.id), retest_request_states: decided.map(r => r.state) };
  }
  const after = await Promise.all(fixes.map(f => ok('GET', `${base}/remediations/${f.id}`, owner)));
  say(`\nResult: ${after.map(f => f.status).join(', ') || 'no findings'} (fix status after the retest decision); a retest never changes what was not assessed.`);

  const evidence = [[1, one], [2, two]].map(([report, r]) => ({ report, id: r.evidence_id, sha256: r.report_sha256, observed_program_sha256: r.report.observed_program_sha256, pilot_report_id: r.id }));
  return {
    summary: { requests: log, relation: two.compare, unassessed_first: unassessed, fixes: after.map(f => f.status), retests: retests.map(r => r.decision) },
    // Added for Master's lifecycle checker; the keys above are unchanged.
    ids: {
      organization_id: organizationId, engagement_id: engagement.id, evidence, finding_keys: one.report.findings.map(f => f.key),
      pilot_report_ids: [one.id, two.id], review_ids: reviews.map(r => r.id), remediation_ids: fixes.map(f => f.id), retest_ids: retests.map(r => r.id),
      findings: one.report.findings.map((f, i) => ({ key: f.key, rule_id: f.rule_id, title: f.title, review_id: reviews[i].id, remediation_id: fixes[i].id, retest_id: retests[i].id, final_status: after[i].status })),
      program_digests: { first: one.report.observed_program_sha256, second: two.report.observed_program_sha256 },
      authenticity: [one, two].map(r => ({ pilot_report_id: r.id, status: r.authenticity.status, key_id: r.authenticity.key_id ?? null, signer: r.authenticity.signer ?? null, signed_at: r.authenticity.signed_at ?? null, current: r.authenticity.current?.state ?? null })),
      signer_set_id: signers?.id ?? null,
      monitoring,
    },
  };
}
