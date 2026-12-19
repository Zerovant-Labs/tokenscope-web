// The receiving end of Scan's monitor event delivery (tokenscope-scan.monitor-event.v1, docs/scanner.md of Scan): an HMAC-SHA256 over the
// exact body bytes with a shared secret, the delivery id (subscription:sequence) as the idempotency key, and the content digest that
// tells a repeat from a conflicting event reusing an id. Pure helpers; the service decides which organization a subscription belongs to.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const EVENT_SCHEMA = 'tokenscope-scan.monitor-event.v1';
export const FRESHNESS_SCHEMA = 'tokenscope-scan.monitor-freshness.v1';
export const RETEST_SCHEMA = 'tokenscope-scan.retest-requests.v1';

// A secret is at least 32 bytes after trimming.
export function secretFrom(bytes) {
  const text = Buffer.from(bytes).toString('utf8').trim();
  if (Buffer.byteLength(text) < 32) throw new Error('the monitor delivery secret is shorter than 32 bytes');
  return Buffer.from(text, 'utf8');
}

export function signBody(secret, body) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}
export function signatureValid(secret, body, header) {
  if (typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const expected = Buffer.from(signBody(secret, body));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Scan computes the key over the event serialized in its own field order; the same order is rebuilt here.
const observation = o => o && { address: o.address, cluster: o.cluster, observed_slot: o.observed_slot, loader: o.loader, deploy_slot: o.deploy_slot, elf_sha256: o.elf_sha256,
  upgrade_authority: o.upgrade_authority, configuration_scope: o.configuration_scope, configuration_sha256: o.configuration_sha256 };
export function contentSha256(e) {
  const ordered = { sequence: e.sequence, subscription: e.subscription, address: e.address, cluster: e.cluster, kind: e.kind, observed_slot: e.observed_slot, changed: e.changed,
    indeterminate: e.indeterminate, report_freshness: e.report_freshness, previous: observation(e.previous), current: observation(e.current), retest: e.retest };
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}
export const deliveryId = e => `${e.subscription}:${e.sequence}`;

export const ack = (status, lastSequence, reason = null) => ({ status, last_sequence: lastSequence, ...(reason && { reason }) });

// What a subscription's stored events say about freshness, in Scan's document shape. Reads no clock; never-observed is unknown, not current.
export function freshnessOf(subscription, address, events) {
  const latest = [...events].sort((a, b) => a.event.sequence - b.event.sequence).at(-1)?.event;
  const observed = [...events].map(e => e.event.observed_slot).filter(Number.isInteger).sort((a, b) => a - b).at(-1) ?? null;
  const state = latest ? latest.report_freshness : 'unknown';
  const meaning = { current: 'Current means no tracked change was seen, not that behavior is unchanged.', stale: 'Stale: a tracked value changed since the report was saved.',
    unknown: 'Unknown: nothing was verified, or some values could not be. This is not the same as unchanged.' }[state] ?? 'Unknown.';
  return { schema: FRESHNESS_SCHEMA, subscription, address, report_freshness: state, meaning, last_observed_slot: observed, slots_since_observed: null, never_observed: observed === null,
    note: 'An unobserved subscription is unknown, never current. No finalized slot is known here, so slots since the observation are not computed.' };
}
