// WEB21: intake and consent capture. An engagement is started, activated and given a
// revision here, and each consent is given or withdrawn here, on purpose and on the
// record. The service decides who may do what; these forms only avoid offering what it
// would refuse. Nothing is consented to by default, by a pre-ticked box or by starting
// an engagement. Synthetic data only.
import { confirmDialog, guard } from './kit.mjs';
import { element, field, moreOf, select, table, when } from './engagements.mjs';

const DAY = 86_400_000;
const LENGTHS = [['', 'Choose how long'], ['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days']];

// What each consent allows, and what withdrawing it stops, in the words the service enforces.
export const PURPOSES = {
  import_evidence: {
    label: 'Importing evidence',
    record: 'Evidence import',
    allows: 'Allows people in this organization to submit evidence files to this engagement, and to download them again.',
    stops: 'New evidence is refused at once and stored files can no longer be downloaded.',
  },
  staff_review: {
    label: 'Staff review',
    record: 'Reviewer access',
    allows: 'Allows the TokenScope staff reviewers assigned to this engagement to read its evidence and record reviews.',
    stops: 'Assigned reviewers lose access to this engagement at once. Reviews already recorded stay.',
  },
};

export const consentState = (consent, now) => consent.status === 'revoked' ? 'Revoked' : now >= consent.expires_at ? 'Expired' : 'In force';
const inForce = (consents, purpose, now) => consents.filter(c => c.purpose === purpose && c.status === 'active' && now < c.expires_at);

function grantForm(engagement, purpose, spec, act) {
  const form = element('form', null, { 'aria-label': `Record consent for ${spec.label}` });
  form.append(element('h4', `Record consent: ${spec.label}`), element('p', spec.allows),
    element('p', 'It is recorded with your account and the time, ends by itself after the period you choose, and can be revoked here at any time. Nothing is consented to unless you record it.'));
  const length = field(form, 'Consent lasts', select(LENGTHS, ''));
  length.setAttribute('required', '');
  const agree = element('label', null, { class: 'check' });
  const box = element('input', null, { type: 'checkbox', required: '' });
  agree.append(box, ' I am authorized to give this consent for this organization.');
  form.append(agree, element('button', `Record consent for ${spec.label}`));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, () => act(['POST', 'consents', { engagement_id: engagement.id, purpose, expires_at: Date.now() + Number(length.value) * DAY }],
      `Consent recorded for ${spec.label}.`));
  });
  return form;
}

// The record of every consent given for the engagement and, for an owner, the controls.
export function consentSection(engagement, mine, context, now) {
  const { session, act } = context;
  const section = element('div');
  const all = mine('consents');
  const consentRow = c => [PURPOSES[c.purpose]?.record ?? c.purpose, when(c.created_at), when(c.expires_at), consentState(c, now)];
  section.append(table('Consent record', ['Purpose', 'Recorded', 'Expires', 'Status'], all.map(consentRow), 'No consent has been recorded for this engagement.', moreOf(all, consentRow)));
  if (session.role !== 'owner') {
    section.append(element('p', 'Only an owner records or revokes consent.'));
    return section;
  }
  for (const [purpose, spec] of Object.entries(PURPOSES)) {
    // The consents still in force are asked of the service by purpose, so one past the first page of the record is not missed.
    const live = (context.liveConsents?.[purpose] ?? all.filter(c => c.purpose === purpose)).filter(c => c.status === 'active' && now < c.expires_at);
    if (live.length) {
      const revoke = element('button', `Revoke consent for ${spec.label}`, { type: 'button' });
      revoke.addEventListener('click', () => guard(revoke, async () => {
        if (!await confirmDialog({ title: `Revoke consent for ${spec.label}?`, confirm: 'Revoke consent',
          lines: [spec.stops, 'Nothing already imported is deleted. Deleting is under Settings, once the engagement is closed.', 'This cannot be undone. A new consent can be recorded later.'] })) return;
        // Every consent in force for the purpose, so none is left allowing it.
        await act(live.map(c => ['PATCH', `consents/${c.id}`, { status: 'revoked' }]), `Consent for ${spec.label} revoked.`);
      }));
      section.append(element('p', `${spec.label}: consent is in force.`), revoke);
    } else if (engagement.status !== 'closed') {
      section.append(grantForm(engagement, purpose, spec, act));
    }
  }
  return section;
}

// A draft is not usable until an owner says its authorization reference and window are right.
export function activationSection(engagement, context) {
  const { session, act } = context;
  if (engagement.status !== 'draft' || session.role === 'staff_reviewer') return element('div');
  const section = element('section');
  section.append(element('h3', 'Activation'));
  section.append(element('p', 'This engagement is a draft. No evidence can be submitted until an owner activates it.'));
  if (session.role !== 'owner') {
    section.append(element('p', 'Only an owner activates an engagement.'));
    return section;
  }
  const activate = element('button', 'Activate engagement', { type: 'button' });
  activate.addEventListener('click', () => guard(activate, async () => {
    if (await confirmDialog({ title: 'Activate this engagement?', confirm: 'Activate', danger: false,
      lines: [`Authorization reference: ${engagement.authorization_reference}`,
        `Window: ${when(engagement.not_before)} to ${when(engagement.not_after)}`,
        'Activating records your confirmation that the reference and window are correct. It gives no consent: record consent separately.'] })) {
      await act(['PATCH', `engagements/${engagement.id}`, { status: 'active' }], 'Engagement activated.');
    }
  }));
  section.append(activate);
  return section;
}

// Registers a program revision, which evidence is then submitted against.
export function revisionForm(engagement, act) {
  const form = element('form', null, { 'aria-label': 'Register a revision' });
  form.append(element('h3', 'Register a revision'), element('p', 'Synthetic values only. Evidence is submitted against a registered revision.'));
  const source = field(form, 'Source revision', element('input', null, { required: '', maxlength: '64' }));
  const elf = field(form, 'Program ELF SHA-256 (64 lowercase hexadecimal characters)', element('input', null,
    { required: '', maxlength: '64', pattern: '[0-9a-f]{64}', title: '64 lowercase hexadecimal characters', autocomplete: 'off', spellcheck: 'false' }));
  form.append(element('button', 'Register revision'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, () => act(['POST', 'revisions', { engagement_id: engagement.id, source_revision: source.value.trim(), elf_sha256: elf.value }], 'Revision registered.'));
  });
  return form;
}

// Starts an engagement as a draft. `create` receives the record, or null and a problem to say.
export function startEngagementForm(create) {
  const details = element('details');
  details.append(element('summary', 'Start an engagement'));
  const form = element('form', null, { 'aria-label': 'Start an engagement' });
  form.append(element('p', 'Synthetic values only. The engagement starts as a draft: an owner activates it, and consent is recorded separately.'));
  const title = field(form, 'Title', element('input', null, { required: '', maxlength: '200' }));
  const reference = field(form, 'Authorization reference', element('input', null, { required: '', maxlength: '200' }));
  const program = field(form, 'Target program identifier', element('input', null, { required: '', maxlength: '64' }));
  const from = field(form, 'Window starts (UTC date)', element('input', null, { type: 'date', required: '' }));
  const to = field(form, 'Window ends (UTC date, that whole day included)', element('input', null, { type: 'date', required: '' }));
  form.append(element('button', 'Start engagement'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, async () => {
      const not_before = Date.parse(`${from.value}T00:00:00Z`);
      const not_after = Date.parse(`${to.value}T23:59:59Z`);
      if (!(not_after > not_before)) return create(null, 'The window must end after it starts.');
      if (await create({ title: title.value.trim(), authorization_reference: reference.value.trim(), target_program_id: program.value.trim(), not_before, not_after })) {
        form.reset();
        details.open = false;
      }
    });
  });
  details.append(form);
  return details;
}
