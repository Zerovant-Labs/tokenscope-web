// O17: who did what, to which engagement, when, and how it ended, in a log that
// shows if it was changed. An event is built from the fields below only, so
// record contents, free text, addresses, digests and tokens cannot reach it.
//
// Each organization has its own chain, and there is one for events that belong
// to none. Every event carries the MAC of the one before it, and a head file
// names the last. Nothing is ever dropped or rewritten by the service.
//
// Three limits are bounded here, and what each does not cover is in contract.md:
//  - key: the MAC key can be supplied by the operator instead of stored beside the log;
//  - rollback: an optional anchor file, kept elsewhere, names the newest event of
//    each chain, so a log or head that is put back to an older state is noticed;
//  - growth: a chain keeps at most `maxEvents`; older events are dropped behind a
//    sealed checkpoint that the rest of the chain still verifies from.
//
//   node src/audit-events.mjs <data directory>/audit   verifies every chain
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DISPOSITIONS = Object.freeze(['allowed', 'denied', 'rejected']);
const ACTIONS = ['create', 'read', 'list', 'update', 'delete', 'redeem', 'export', 'upload', 'authenticate', 'signout', 'reset', 'purge', 'backup', 'restore'];
const CHAIN = /^(org_[0-9a-f]{16}|system)$/;

const idOrNull = (value, prefix = '[a-z]{3}') => typeof value === 'string' && new RegExp(`^${prefix}_[0-9a-f]{16}$`).test(value) ? value : null;
export const sealEntry = (key, chain, body) => createHmac('sha256', key).update(`${chain}\n${JSON.stringify(body)}`).digest('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';
export const DEFAULT_MAX_EVENTS = 100_000;
export class RollbackError extends Error {}
const atomic = (file, text) => {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600, flush: true });
  renameSync(`${file}.tmp`, file);
};
// The checkpoint left where pruned events were: sealed, so it cannot be invented.
const sealBase = (key, chain, base) => ({ ...base, seal: sealEntry(key, `${chain}#base`, base) });
const readBase = (dir, chain) => {
  try {
    return JSON.parse(read(join(dir, `${chain}.base`)));
  } catch {
    return null;
  }
};
const baseValid = (key, chain, base) => !base || (Number.isSafeInteger(base.seq) && typeof base.mac === 'string'
  && same(base.seal, sealEntry(key, `${chain}#base`, { seq: base.seq, mac: base.mac })));

function loadKey(dir, supplied) {
  if (supplied) return supplied;
  const file = join(dir, 'audit.key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
  return readFileSync(file);
}

// Valid when every event follows the one before it, carries the right MAC, and
// the last is the one the head names.
export function verifyChain(chain, text, key, head, base = null) {
  const items = [];
  const offset = base?.seq ?? 0;
  let valid = baseValid(key, chain, base);
  let previous = base?.mac ?? null;
  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const { mac, ...body } = JSON.parse(line);
      valid &&= body.seq === offset + items.length + 1 && body.prev === previous && same(mac, sealEntry(key, chain, body));
      previous = mac;
      items.push({ ...body, mac });
    } catch {
      valid = false;
    }
  }
  valid &&= head ? head.seq === offset + items.length && head.mac === previous : items.length === 0 && !base;
  return { items, integrity: { valid, count: items.length, head: head ?? null, pruned_before: offset } };
}

const readHead = (dir, chain) => {
  try {
    return JSON.parse(read(join(dir, `${chain}.head`)));
  } catch {
    return null;
  }
};

export function createAuditTrail({ dir, now, newId, key: supplied, anchorFile, maxEvents = DEFAULT_MAX_EVENTS, resetAnchor = false }) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 2) throw new Error('maxEvents is a whole number of at least 2');
  if (supplied && !(Buffer.isBuffer(supplied) && supplied.length === 32)) throw new Error('the audit key is 32 bytes');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = loadKey(dir, supplied);
  const heads = new Map();
  const counts = new Map();
  const headOf = chain => {
    if (!heads.has(chain)) heads.set(chain, readHead(dir, chain));
    return heads.get(chain);
  };
  const named = chain => {
    if (!CHAIN.test(chain)) throw new Error('unrecognized audit chain');
    return chain;
  };
  const file = chain => join(dir, `${chain}.jsonl`);
  const countOf = chain => {
    if (!counts.has(chain)) counts.set(chain, read(file(chain)).split('\n').filter(Boolean).length);
    return counts.get(chain);
  };

  // The anchor: the newest event of each chain, sealed, in a file the operator keeps elsewhere.
  const chains = () => [...new Set(readdirSync(dir).filter(f => /^(org_[0-9a-f]{16}|system)\.(jsonl|head)$/.test(f)).map(f => f.split('.')[0]))];
  function anchor() {
    if (!anchorFile) return;
    const pins = {};
    for (const chain of chains()) if (headOf(chain)) pins[chain] = headOf(chain);
    atomic(anchorFile, JSON.stringify({ version: 1, pins, seal: sealEntry(key, 'anchor', pins) }));
  }
  // A log older than its anchor, or missing what the anchor names, has been put back or cut.
  function checkAnchor() {
    if (!anchorFile || resetAnchor || !existsSync(anchorFile)) return;
    let saved;
    try {
      saved = JSON.parse(read(anchorFile));
    } catch {
      throw new RollbackError('the audit anchor is damaged');
    }
    if (!saved?.pins || !same(saved.seal, sealEntry(key, 'anchor', saved.pins))) throw new RollbackError('the audit anchor does not verify');
    for (const [chain, pin] of Object.entries(saved.pins)) {
      const current = named(chain) && readHead(dir, chain);
      const { items, integrity } = verifyChain(chain, read(file(chain)), key, current, readBase(dir, chain));
      const at = items.find(e => e.seq === pin.seq);
      // The pinned event is in the chain, or it was pruned and the checkpoint is at or past it.
      const base = readBase(dir, chain);
      const held = at ? at.mac === pin.mac : base && (base.seq > pin.seq || (base.seq === pin.seq && base.mac === pin.mac));
      if (!integrity.valid || !current || current.seq < pin.seq || !held) throw new RollbackError(`the ${chain} audit chain is older than its anchor`);
    }
  }
  checkAnchor();

  // Drops the oldest events past the limit, behind a sealed checkpoint.
  function prune(chain) {
    const lines = read(file(chain)).split('\n').filter(Boolean);
    if (lines.length <= maxEvents) return;
    const drop = lines.length - maxEvents;
    const last = JSON.parse(lines[drop - 1]);
    // The checkpoint first: a crash between the two steps leaves a chain that still verifies.
    atomic(join(dir, `${chain}.base`), JSON.stringify(sealBase(key, chain, { seq: last.seq, mac: last.mac })));
    atomic(file(chain), `${lines.slice(drop).join('\n')}\n`);
    counts.set(chain, lines.length - drop);
  }

  anchor();
  return {
    // Throws if the event cannot be kept; the caller must not carry on as if it were.
    record(chain, { principal, realm, action, type, id, engagementId, outcome, count = 1 }) {
      if (!ACTIONS.includes(action) || !DISPOSITIONS.includes(outcome) || !/^[a-z]{1,32}$/.test(type)
        || !Number.isSafeInteger(count) || count < 1) throw new Error('unrecognized audit event');
      const head = headOf(named(chain));
      const body = { id: newId('aud'), seq: (head?.seq ?? 0) + 1, prev: head?.mac ?? null,
        organization_id: idOrNull(chain, 'org'), created_at: now(), actor_id: idOrNull(principal?.accountId, 'acc'),
        realm: ['customer', 'staff', 'system'].includes(realm) ? realm : principal?.realm === 'staff' ? 'staff' : 'customer',
        action, resource_type: type, resource_id: idOrNull(id), engagement_id: idOrNull(engagementId, 'eng'), outcome, count };
      const mac = sealEntry(key, chain, body);
      appendFileSync(file(chain), `${JSON.stringify({ ...body, mac })}\n`, { mode: 0o600, flush: true });
      const next = { seq: body.seq, mac };
      atomic(join(dir, `${chain}.head`), JSON.stringify(next));
      heads.set(chain, next);
      counts.set(chain, countOf(chain) + 1);
      // Pruned in blocks, so most events cost one append.
      if (countOf(chain) > maxEvents + Math.max(1, Math.floor(maxEvents / 10))) prune(chain);
      anchor();
    },
    // Read back from disk, so a change to the file shows.
    read: chain => verifyChain(named(chain), read(file(chain)), key, headOf(chain), readBase(dir, chain)),
    key,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.argv[2];
  const hex = process.env.CUSTOMER_API_AUDIT_KEY;
  const key = hex ? Buffer.from(hex, 'hex') : readFileSync(join(dir, 'audit.key'));
  // The recovery ledger is sealed the same way and is checked with the rest.
  const chains = new Set(readdirSync(dir).filter(f => /\.(jsonl|head)$/.test(f)).map(f => f.replace(/\.(jsonl|head)$/, '')));
  for (const chain of chains) {
    const { integrity } = verifyChain(chain, read(join(dir, `${chain}.jsonl`)), key, readHead(dir, chain), readBase(dir, chain));
    console.log(`${integrity.valid ? 'ok     ' : 'CHANGED'} ${chain} ${integrity.count} event(s)`);
    if (!integrity.valid) process.exitCode = 1;
  }
}
