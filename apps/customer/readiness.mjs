// WEB20: the staff administrator's console. Operational status, audit visibility
// and the few things an administrator may set up. It shows counts and
// identifiers; no tenant's engagement, evidence or member is visible here.
import { element, field, table, when } from './engagements.mjs';
import { guard } from './kit.mjs';

const size = bytes => bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(2)} MiB`;

function form(title, button, fields, run) {
  const node = element('form', null, { 'aria-label': title });
  node.append(element('h3', title));
  const inputs = fields.map(([label, attributes]) => field(node, label, element('input', null, { required: '', autocomplete: 'off', ...attributes })));
  node.append(element('button', button));
  node.addEventListener('submit', event => {
    event.preventDefault();
    guard(node, () => run(inputs.map(input => input.value.trim())));
  });
  return node;
}

export async function operationsView({ api, announce, report, fail, refresh }) {
  const status = await api('GET', '/operations');
  const audit = await api('GET', '/audit');
  const deletions = (await api('GET', '/deletions')).items;
  const view = element('div');
  view.append(element('h2', 'Operations'));
  view.append(table('Service readiness', ['Indicator', 'State'], [
    ['Service', status.readiness.status === 'ready' ? 'Ready' : 'Needs attention'],
    ['Audit trail writable', status.readiness.audit_writable ? 'Yes' : 'No'],
    ['Last backup', status.backups.last_taken_at ? when(status.backups.last_taken_at) : 'None taken since start'],
    ['Product provider', status.provider.source === 'synthetic' ? `Synthetic input: ${status.provider.ready ? 'ready' : 'not ready'}` : 'Not connected'],
    ['Alerting and uptime monitoring', 'None configured'],
  ], ''));
  view.append(table('Capacity and quotas', ['Organization', 'Organization ID', 'Stored', 'Limit'],
    status.quotas.map(q => [q.name, q.organization_id, size(q.bytes_stored), size(q.byte_limit)]), 'No organization.'));
  const DEFAULT = 30 * 86_400_000;
  const period = ms => ms === null ? 'No separate period: files go with their engagement'
    : ms === DEFAULT ? '30 days after closure (internal default, synthetic data)' : `${ms} ms (configured, synthetic test period)`;
  view.append(table('Audit policy', ['Rule', 'Setting'], [
    ['Tamper evidence', status.audit_policy.tamper_evident ? 'Chained and verified on read' : 'None'],
    ['Events dropped', status.audit_policy.events_dropped ? 'Yes: the size limit removed the oldest events' : 'None so far'],
    ['Audit key', status.audit_policy.key_supplied ? `Supplied by the operator, in use: ${status.audit_policy.current_key_id}` : 'Stored beside the log, so anyone who can read the directory can forge it'],
    ['Audit anchor', status.audit_policy.anchored ? 'Configured: a log put back to an older state is noticed' : 'Not configured: rollback is not detected'],
    ['Closed engagement retention', period(status.audit_policy.retention_periods_ms.closed_engagement)],
    ['Stored file retention', period(status.audit_policy.retention_periods_ms.artifact)],
  ], ''));
  view.append(table('Incident indicators', ['Indicator', 'Count'], [
    ['Audit chains that do not verify', status.incidents.invalid_audit_chains.length],
    ...Object.entries(status.incidents.refused_outside_organizations).map(([kind, count]) => [`Refused outside organizations: ${kind}`, count]),
  ], ''));
  view.append(element('p', `Events outside any organization: the chain ${audit.integrity.valid ? 'verifies' : 'DOES NOT VERIFY'}.`));
  view.append(table('Recent service events', ['When', 'Action', 'Type', 'Outcome', 'Count'],
    audit.items.slice(-25).reverse().map(e => [when(e.created_at), e.action, e.resource_type, e.outcome, e.count]), 'No event.'));
  view.append(table('Deletions', ['When', 'Scope', 'Organization ID'],
    deletions.map(d => [when(d.created_at), d.scope, d.organization_id]), 'Nothing has been deleted.'));

  const attempt = async (run, done) => {
    let made;
    try {
      made = await run();
    } catch (error) {
      return report('Not done: ', error);
    }
    if (await refresh()) announce(done(made));
    else fail(`${done(made)} It was saved, but the page could not be refreshed. Use Retry to see the current state.`);
  };
  view.append(element('h2', 'Administration'));
  view.append(form('Create an organization', 'Create organization', [['Organization name', { maxlength: '200' }]],
    ([name]) => attempt(() => api('POST', '/organizations', { name }), made => `Organization created: ${made.id}`)));
  view.append(form('Invite the first owner', 'Invite owner', [['Organization for the owner', {}], ['Owner email', { type: 'email' }]],
    ([id, email]) => attempt(() => api('POST', `/organizations/${encodeURIComponent(id)}/memberships`, { email, role: 'owner' }),
      () => 'Invitation recorded. None is delivered.')));
  view.append(form('Start an evaluation subscription', 'Start subscription', [['Organization for the subscription', {}]],
    ([id]) => attempt(() => api('POST', `/organizations/${encodeURIComponent(id)}/subscriptions`, { plan: 'evaluation' }), () => 'Subscription recorded.')));
  view.append(form('Assign a reviewer', 'Assign', [['Organization of the engagement', {}], ['Engagement ID', {}], ['Reviewer account ID', {}]],
    ([organization, engagement, reviewer]) => attempt(() => api('PUT',
      `/organizations/${encodeURIComponent(organization)}/engagements/${encodeURIComponent(engagement)}/reviewers`, { reviewer_ids: [reviewer] }),
    () => 'Reviewer assigned.')));
  return view;
}
