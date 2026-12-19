// Organization rename, record data-key rotation and paging of the lists that are not plain collections: who may do each, what is on the record.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryRecordStore } from '../src/record-store.mjs';
import { world } from './helpers.mjs';

test('only an owner renames the organization, the name is trimmed, and each rename is on the record', async () => {
  const w = world();
  const all = await w.twoTenants();
  const url = all.a.base;
  for (const who of [all.a.writer, all.a.viewer, all.b.owner, all.reviewer, all.admin]) {
    const [status] = await w.call('PATCH', url, who.token, { name: 'Hijacked' });
    assert.ok([403, 404].includes(status), `${who.email} got ${status}`);
  }
  assert.equal((await w.call('PATCH', url, undefined, { name: 'x' }))[0], 401);
  for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(201) }, {}, { name: 'ok', id: 'org_0000000000000000' }, { name: 5 }]) {
    assert.equal((await w.call('PATCH', url, all.a.owner.token, bad))[0], 400, JSON.stringify(bad));
  }
  const renamed = await w.ok('PATCH', url, all.a.owner.token, { name: '  Renamed synthetic organization  ' });
  assert.equal(renamed.name, 'Renamed synthetic organization');
  assert.equal(renamed.id, all.a.id);
  assert.equal((await w.ok('GET', url, all.a.writer.token)).name, 'Renamed synthetic organization');
  assert.equal((await w.ok('GET', all.b.base, all.b.owner.token)).name, 'bravo', 'another tenant is untouched');
  const events = (await w.ok('GET', `${url}/audit`, all.a.owner.token)).items;
  assert.ok(events.some(e => e.action === 'update' && e.resource_type === 'organization' && e.outcome === 'allowed' && e.resource_id === all.a.id));
  assert.ok(events.some(e => e.action === 'update' && e.resource_type === 'organization' && e.outcome === 'denied'), 'a refused rename is on the record too');
});

test('data-key rotation is for a staff administrator with a second factor, needs a durable store, and says nothing secret', async () => {
  const w = world();
  const all = await w.twoTenants();
  assert.equal((await w.call('POST', '/v1/operations/data-key', undefined))[0], 401);
  for (const who of [all.a.owner, all.reviewer]) assert.equal((await w.call('POST', '/v1/operations/data-key', who.token))[0], 403);
  // No durable store in this world: refused, and the refusal says so.
  const [status, payload] = await w.call('POST', '/v1/operations/data-key', all.admin.token);
  assert.deepEqual([status, payload.error], [409, 'no durable record store is configured']);
});

test('with a store that can rotate, the rotation answers with a version only and is audited as allowed, or as rejected when it fails', async () => {
  const base = memoryRecordStore();
  let version = 1;
  let failing = false;
  const store = { ...base, rotateKey: async () => { if (failing) throw new Error('database said: secret detail'); version += 1; return { version }; } };
  const w = world({ recordStore: store });
  await w.service.loadRecords();
  const all = await w.twoTenants();
  const [status, payload] = await w.call('POST', '/v1/operations/data-key', all.admin.token);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(payload).sort(), ['rotated_at', 'version']);
  assert.equal(payload.version, 2);
  failing = true;
  const [failed, body] = await w.call('POST', '/v1/operations/data-key', all.admin.token);
  assert.deepEqual([failed, body.error], [503, 'the data key was not rotated']);
  assert.ok(!JSON.stringify(body).includes('secret detail'));
  const events = (await w.ok('GET', '/v1/audit', all.admin.token)).items.filter(e => e.resource_type === 'datakey');
  assert.deepEqual(events.map(e => [e.action, e.outcome]), [['update', 'allowed'], ['update', 'rejected']]);
  assert.ok(!JSON.stringify(events).includes('secret detail'));
});

test('the other list routes are paged too, with a total and a cursor', async () => {
  const w = world();
  const all = await w.twoTenants();
  const first = await w.ok('GET', `${all.a.base}/audit?limit=5`, all.a.owner.token);
  assert.equal(first.items.length, 5);
  assert.ok(first.total > 5 && first.next_after, 'the audit trail has more and says how many');
  assert.ok(first.integrity, 'the integrity summary is still there');
  const second = await w.ok('GET', `${all.a.base}/audit?limit=5&after=${first.next_after}`, all.a.owner.token);
  assert.equal(second.items[0].seq, first.items.at(-1).seq + 1);
  const sessions = await w.ok('GET', '/v1/sessions', all.a.owner.token);
  assert.equal(sessions.total, sessions.items.length);
  const staff = await w.ok('GET', '/v1/staff/accounts?limit=1', all.admin.token);
  assert.equal(staff.items.length, 1);
  assert.ok(staff.total >= 3 && staff.next_after);
  const next = await w.ok('GET', `/v1/staff/accounts?limit=500&after=${encodeURIComponent(staff.next_after)}`, all.admin.token);
  assert.equal(next.items.length, staff.total - 1);
  assert.equal((await w.call('GET', '/v1/staff/accounts?limit=0', all.admin.token))[0], 400);
});

test('an owner edits the organization profile; invalid values are refused, and the history names fields, never values', async () => {
  const w = world();
  const all = await w.twoTenants();
  const url = all.a.base;
  const secret = 'private.person@tenant.test';
  const updated = await w.ok('PATCH', url, all.a.owner.token, { contact_email: secret, notification_email: 'alerts@tenant.test', locale: 'en-GB', time_zone: 'Europe/London' });
  assert.deepEqual([updated.contact_email, updated.locale, updated.time_zone], [secret, 'en-GB', 'Europe/London']);
  assert.equal(updated.profile_changes, undefined);
  assert.equal((await w.ok('GET', url, all.a.viewer.token)).contact_email, secret, 'members read the profile');
  for (const bad of [{ contact_email: 'not an address' }, { contact_email: 'x@real-company.com' }, { locale: 'English' }, { time_zone: 'Mars/Base' }, { time_zone: '../etc' }, { extra: 1 }, {}]) {
    assert.equal((await w.call('PATCH', url, all.a.owner.token, bad))[0], 400, JSON.stringify(bad));
  }
  for (const who of [all.a.writer, all.a.viewer, all.b.owner]) assert.ok([403, 404].includes((await w.call('PATCH', url, who.token, { locale: 'fr' }))[0]));
  // The same value again changes nothing and is not a history entry; null clears.
  await w.ok('PATCH', url, all.a.owner.token, { locale: 'en-GB' });
  const cleared = await w.ok('PATCH', url, all.a.owner.token, { notification_email: null, name: 'Profile org' });
  assert.equal(cleared.notification_email, null);
  const history = await w.ok('GET', `${url}/profilechanges`, all.a.owner.token);
  assert.deepEqual(history.items.map(c => c.fields), [['notification_email', 'name'], ['contact_email', 'notification_email', 'locale', 'time_zone']]);
  assert.ok(history.items.every(c => c.by === all.a.owner.id || typeof c.by === 'string'));
  assert.ok(!JSON.stringify(history).includes(secret) && !JSON.stringify(history).includes('Europe/London'));
  for (const who of [all.a.writer, all.a.viewer]) assert.ok([403, 404].includes((await w.call('GET', `${url}/profilechanges`, who.token))[0]));
  assert.equal((await w.call('GET', `${all.b.base}/profilechanges`, all.a.owner.token))[0] >= 400, true);
});
