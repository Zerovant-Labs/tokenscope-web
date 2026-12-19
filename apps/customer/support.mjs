// Asking staff for help, and reading the answer. A request is text the customer writes: nothing is attached, and staff who
// answer it gain no access to anything else. Closing a request is the customer's.
import { element, field, select, table, when } from './engagements.mjs';
import { guard } from './kit.mjs';

const CATEGORIES = [['question', 'A question'], ['access', 'Access to my organization'], ['data_request', 'My data'], ['incident', 'Something went wrong']];
const STATUS = { open: 'Open: waiting for staff', answered: 'Answered', closed: 'Closed' };

// context: { session, api, base, announce, report, fail, refresh }
export async function supportView({ session, api, base, announce, report, fail, refresh }) {
  const { items } = await api('GET', `${base}/supportrequests`);
  const view = element('div');
  view.append(element('h2', 'Help from staff'));
  view.append(element('p', 'Write to staff about your organization. Do not paste evidence, credentials or customer data here: a request is read by staff administrators, who read nothing else of yours.'));
  const attempt = async (run, done) => {
    try {
      await run();
    } catch (error) {
      return report('Not done: ', error);
    }
    if (await refresh()) announce(done);
    else fail(`${done} It was saved, but the page could not be refreshed. Use Retry to see the current state.`);
  };
  const writer = ['owner', 'member'].includes(session.role);
  const rows = [...items].sort((a, b) => b.created_at - a.created_at).map(r => [when(r.created_at), r.subject, r.message,
    STATUS[r.status] ?? r.status, r.response ? `${r.response} (${when(r.answered_at)})` : 'No answer yet',
    r.status !== 'closed' && writer ? (() => {
      const button = element('button', 'Close', { type: 'button', 'aria-label': `Close request: ${r.subject}` });
      button.addEventListener('click', () => guard(button, () => attempt(() => api('PATCH', `${base}/supportrequests/${r.id}`, { status: 'closed' }), 'Request closed.')));
      return button;
    })() : 'None']);
  view.append(table('Your requests', ['Asked', 'Subject', 'Request', 'State', 'Answer', 'Action'], rows, 'No request yet.'));
  if (!writer) {
    view.append(element('p', 'Owners and members write to staff.'));
    return view;
  }
  const form = element('form', null, { 'aria-label': 'Ask staff' });
  form.append(element('h3', 'Ask staff'));
  const category = field(form, 'Topic', select(CATEGORIES));
  const subject = field(form, 'Subject', element('input', null, { required: '', maxlength: '120', autocomplete: 'off' }));
  const message = field(form, 'What do you need', element('textarea', null, { required: '', maxlength: '2000', rows: '4' }));
  form.append(element('button', 'Send request'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    guard(form, () => attempt(() => api('POST', `${base}/supportrequests`, { category: category.value, subject: subject.value.trim(), message: message.value.trim() }), 'Request sent.'));
  });
  view.append(form);
  return view;
}
