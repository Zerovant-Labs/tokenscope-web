// Sign-in limits are per source, and behind a proxy the source is the caller the proxy names, never one a caller names for itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateConfiguration } from '../src/production.mjs';
import { clientSource, parseTrusted } from '../src/source.mjs';

const proxies = parseTrusted('127.0.0.1, 10.1.0.0/16, ::1');

test('without a trusted proxy the socket peer is the source, whatever the header says', () => {
  assert.equal(clientSource('203.0.113.9', '198.51.100.7'), '203.0.113.9');
  assert.equal(clientSource('203.0.113.9', '198.51.100.7', proxies), '203.0.113.9', 'an untrusted peer cannot name its source');
  assert.equal(clientSource('::ffff:127.0.0.1', undefined, proxies), '127.0.0.1');
});

test('from a trusted proxy the first address from the right that is not a proxy is the caller', () => {
  assert.equal(clientSource('127.0.0.1', '198.51.100.7', proxies), '198.51.100.7');
  // A caller who sends its own header to the proxy cannot pose as someone else: the proxy appended the real address.
  assert.equal(clientSource('127.0.0.1', '192.0.2.99, 198.51.100.7', proxies), '198.51.100.7');
  assert.equal(clientSource('127.0.0.1', '198.51.100.7, 10.1.4.4', proxies), '198.51.100.7', 'a chain of proxies is skipped');
  assert.equal(clientSource('::1', '2001:db8::1', proxies), '2001:db8::1');
  assert.equal(clientSource('127.0.0.1', '10.1.2.3', proxies), '10.1.2.3', 'all trusted: the leftmost');
});

test('a header that does not parse is ignored whole, and bad configuration is named', () => {
  for (const bad of ['unknown', '1.2.3.4, <script>', '', '1.1.1.1,'.repeat(25)]) assert.equal(clientSource('127.0.0.1', bad, proxies), '127.0.0.1');
  assert.throws(() => parseTrusted('10.0.0.0/33'), /only IPv4 ranges/);
  assert.throws(() => parseTrusted('proxy.example'), /not an address/);
  assert.throws(() => parseTrusted('2001:db8::/32'), /only IPv4/);
  assert.ok(validateConfiguration({ CUSTOMER_API_TRUSTED_PROXIES: 'nope' }).some(p => /TRUSTED_PROXIES/.test(p)));
  assert.ok(!validateConfiguration({ CUSTOMER_API_TRUSTED_PROXIES: '127.0.0.1,10.0.0.0/8' }).some(p => /TRUSTED_PROXIES/.test(p)));
});

test('over HTTP, a caller behind a trusted proxy that keeps failing waits and another does not; an untrusted peer\'s header changes nothing', async () => {
  const { createHttpServer } = await import('../src/server.mjs');
  const { world, PASSWORD } = await import('./helpers.mjs');
  const w = world();
  w.service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const person = await w.enroll(w.outbox.at(-1));
  const run = async (trustedProxies, body) => {
    const server = createHttpServer(w.service, { trustedProxies });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    // Failures name other addresses, so only the source (not the account) is worn down.
    const login = async (forwarded, totp, email = person.email) => (await fetch(`http://127.0.0.1:${port}/v1/staff/sessions`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded },
      body: JSON.stringify({ email, password: PASSWORD, totp: totp ?? '000000' }) })).status;
    try { await body(login); } finally { server.close(); server.closeAllConnections?.(); }
  };
  await run([{ ip: '127.0.0.1' }], async login => {
    for (let i = 0; i < 40; i += 1) await login('198.51.100.1', undefined, `nobody${i}@staff.test`);
    assert.equal(await login('198.51.100.1', w.code(person.secret)), 401, 'the caller that kept failing waits, even with the right code');
    assert.equal(await login('198.51.100.2', w.code(person.secret, 1)), 201, 'another caller behind the same proxy signs in');
  });
  // Another service: nothing trusted, so the same peer is the source however many addresses it claims.
  const w2 = world();
  w2.service.identity.invite({ email: 'admin@staff.test', staffRole: 'staff_admin' });
  const other = await w2.enroll(w2.outbox.at(-1));
  const server = createHttpServer(w2.service);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const post = async (forwarded, totp, email = other.email) => (await fetch(`http://127.0.0.1:${server.address().port}/v1/staff/sessions`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded }, body: JSON.stringify({ email, password: PASSWORD, totp }) })).status;
  try {
    for (let i = 0; i < 40; i += 1) await post(`198.51.100.${i + 10}`, '000000', `nobody${i}@staff.test`);
    assert.equal(await post('198.51.100.200', w2.code(other.secret)), 401, 'a claimed address does not reset the wait');
  } finally { server.close(); server.closeAllConnections?.(); }
});
