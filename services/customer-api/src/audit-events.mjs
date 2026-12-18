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
//    sealed checkpoint that the rest of the chain still verifies from;
//  - rotation: keys have ids. Changing the current key writes an epoch that both the
//    old and the new key seal over the chain's last event, so the chain stays one
//    continuous, verifiable chain. A key needed to verify any epoch must stay available;
//    without it the chain does not verify and the service does not start.
//
//   node src/audit-events.mjs <data directory>/audit   verifies every chain
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DISPOSITIONS = Object.freeze(['allowed', 'denied', 'rejected']);
const ACTIONS = ['create', 'read', 'list', 'update', 'delete', 'redeem', 'export', 'upload', 'authenticate', 'signout', 'reset', 'purge', 'backup', 'restore'];
const CHAIN = /^(org_[0-9a-f]{16}|system|ledger)$/;
const FIRST_KID = 'k1';
export const LEDGER = 'ledger';

const idOrNull = (value, prefix = '[a-z]{3}') => typeof value === 'string' && new RegExp(`^${prefix}_[0-9a-f]{16}$`).test(value) ? value : null;
export const sealEntry = (key, chain, body) => createHmac('sha256', key).update(`${chain}\n${JSON.stringify(body)}`).digest('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';
export const DEFAULT_MAX_EVENTS = 100_000;
export class RollbackError extends Error {}
export class KeyError extends Error {}
const atomic = (file, text) => {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600, flush: true });
  renameSync(`${file}.tmp`, file);
};
const readJson = file => {
  try {
    return JSON.parse(read(file));
  } catch {
    return null;
  }
};
const readBase = (dir, chain) => readJson(join(dir, `${chain}.base`));
const readHead = (dir, chain) => readJson(join(dir, `${chain}.head`));
export const readEpochs = (dir, chain) => readJson(join(dir, `${chain}.epochs`));

// Keys have ids. A bare key is key k1, which is how a log written before rotation reads.
export function keyRing(keying) {
  if (keying && typeof keying.get === 'function') return keying;
  const keys = new Map(Buffer.isBuffer(keying) ? [[FIRST_KID, keying]] : Object.entries(keying ?? {}));
  return { get: kid => keys.get(kid), kids: () => [...keys.keys()] };
}

// The checkpoint left where pruned events were: sealed, so it cannot be invented.
const baseBody = base => ({ seq: base.seq, mac: base.mac, kid: base.kid });
const sealBase = (ring, chain, base) => ({ ...base, seal: sealEntry(ring.get(base.kid), `${chain}#base`, baseBody(base)) });
const baseValid = (ring, chain, base) => !base || (Number.isSafeInteger(base.seq) && typeof base.mac === 'string' && !!ring.get(base.kid)
  && same(base.seal, sealEntry(ring.get(base.kid), `${chain}#base`, baseBody(base))));

// One rotation: the old and the new key each seal the chain's last event, and the move.
const linkText = (chain, previous, epoch) => `rotate\n${chain}\n${previous}>${epoch.kid}\n${epoch.link.seq}\n${epoch.link.mac}`;
const sealLink = (key, chain, previous, epoch) => createHmac('sha256', key).update(linkText(chain, previous, epoch)).digest('hex');

// Valid when every event follows the one before it, carries the right MAC under the key
// of its epoch, every rotation is sealed by both keys over the event it follows, and
// the last event is the one the head names. A key that is missing makes it invalid.
export function verifyChain(chain, text, keying, head, base = null, epochs = null) {
  const ring = keyRing(keying);
  const eras = epochs?.length ? epochs : [{ kid: FIRST_KID, from: 1 }];
  const items = [];
  const offset = base?.seq ?? 0;
  let valid = baseValid(ring, chain, base) && eras[0].from === 1;
  for (let i = 1; i < eras.length && valid; i += 1) {
    const epoch = eras[i];
    const key = ring.get(epoch.kid);
    const old = ring.get(eras[i - 1].kid);
    valid = !!key && !!old && epoch.from > eras[i - 1].from && epoch.link?.seq === epoch.from - 1
      && same(epoch.link.seal_prev, sealLink(old, chain, eras[i - 1].kid, epoch)) && same(epoch.link.seal_next, sealLink(key, chain, eras[i - 1].kid, epoch));
  }
  const kidAt = seq => eras.findLast(e => e.from <= seq).kid;
  let previous = base?.mac ?? null;
  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const { mac, ...body } = JSON.parse(line);
      const key = ring.get(kidAt(body.seq));
      valid &&= !!key && body.seq === offset + items.length + 1 && body.prev === previous && same(mac, sealEntry(key, chain, body));
      previous = mac;
      items.push({ ...body, mac });
    } catch {
      valid = false;
    }
  }
  // The event each rotation names is the one in the chain, where it has not been pruned.
  for (const epoch of eras.slice(1)) {
    const at = epoch.link && (items.find(e => e.seq === epoch.link.seq)?.mac ?? (base?.seq === epoch.link.seq ? base.mac : undefined));
    valid &&= at === undefined || at === epoch.link.mac;
  }
  valid &&= head ? head.seq === offset + items.length && head.mac === previous : items.length === 0 && !base;
  return { items, integrity: { valid, count: items.length, head: head ?? null, pruned_before: offset, key_ids: eras.map(e => e.kid) } };
}

export function createAuditTrail({ dir, now, newId, key: supplied, keys, current, anchorFile, maxEvents = DEFAULT_MAX_EVENTS, resetAnchor = false }) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 2) throw new Error('maxEvents is a whole number of at least 2');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Keys: given by the operator (never stored here), or the one generated beside the log.
  let ring;
  if (keys) {
    ring = keyRing(keys);
    for (const kid of ring.kids()) if (!(Buffer.isBuffer(ring.get(kid)) && ring.get(kid).length === 32)) throw new Error('every audit key is 32 bytes');
  } else if (supplied) {
    if (!(Buffer.isBuffer(supplied) && supplied.length === 32)) throw new Error('the audit key is 32 bytes');
    ring = keyRing(supplied);
  } else {
    const file = join(dir, 'audit.key');
    if (!existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    ring = keyRing(readFileSync(file));
  }
  let now_kid = current ?? (keys ? (ring.kids().length === 1 ? ring.kids()[0] : null) : FIRST_KID);
  if (!now_kid || !ring.get(now_kid)) throw new KeyError('the current audit key is not among the keys supplied');
  const currentKey = () => ring.get(now_kid);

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
  const chains = () => [...new Set(readdirSync(dir).filter(f => /^(org_[0-9a-f]{16}|system|ledger)\.(jsonl|head)$/.test(f)).map(f => f.split('.')[0]))];
  const erasOf = chain => readEpochs(dir, chain) ?? [{ kid: FIRST_KID, from: 1 }];

  // Every key a chain's epochs name must be present, or nothing here can be trusted.
  for (const chain of chains()) {
    for (const epoch of erasOf(chain)) if (!ring.get(epoch.kid)) throw new KeyError(`key ${epoch.kid} is needed to verify the ${chain} chain and was not supplied`);
  }

  // Moves a chain to the current key, with the seals that tie the two together.
  function rotateChain(chain) {
    const head = headOf(chain);
    if (!head) return;
    const eras = erasOf(chain);
    // An epoch that no event was written under is not an epoch: it is taken back, so rotating
    // twice with nothing between, or back again, leaves one clear move.
    const before = eras.length;
    while (eras.length > 1 && eras.at(-1).from === head.seq + 1) eras.pop();
    const previous = eras.at(-1).kid;
    if (previous !== now_kid) {
      const epoch = { kid: now_kid, from: head.seq + 1, link: { seq: head.seq, mac: head.mac } };
      epoch.link.seal_prev = sealLink(ring.get(previous), chain, previous, epoch);
      epoch.link.seal_next = sealLink(currentKey(), chain, previous, epoch);
      eras.push(epoch);
    }
    if (eras.length !== before || previous !== now_kid) atomic(join(dir, `${chain}.epochs`), JSON.stringify(eras));
  }

  // The anchor: the newest event of each chain, sealed, in a file the operator keeps elsewhere.
  function anchor() {
    if (!anchorFile) return;
    const pins = {};
    for (const chain of chains()) if (headOf(chain)) pins[chain] = headOf(chain);
    atomic(anchorFile, JSON.stringify({ version: 1, kid: now_kid, pins, seal: sealEntry(currentKey(), 'anchor', pins) }));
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
    const anchorKey = ring.get(saved?.kid ?? FIRST_KID);
    if (!saved?.pins || !anchorKey || !same(saved.seal, sealEntry(anchorKey, 'anchor', saved.pins))) throw new RollbackError('the audit anchor does not verify');
    for (const [chain, pin] of Object.entries(saved.pins)) {
      const current_ = named(chain) && readHead(dir, chain);
      const base = readBase(dir, chain);
      const { items, integrity } = verifyChain(chain, read(file(chain)), ring, current_, base, readEpochs(dir, chain));
      const at = items.find(e => e.seq === pin.seq);
      // The pinned event is in the chain, or it was pruned and the checkpoint is at or past it.
      const held = at ? at.mac === pin.mac : base && (base.seq > pin.seq || (base.seq === pin.seq && base.mac === pin.mac));
      if (!integrity.valid || !current_ || current_.seq < pin.seq || !held) throw new RollbackError(`the ${chain} audit chain is older than its anchor`);
    }
  }
  // A crash between an event and its head leaves the log one event ahead. That one event is
  // sealed and follows the head's own, so the head is moved on to it. Anything else stays invalid.
  function repairHead(chain) {
    const head = readHead(dir, chain);
    const base = readBase(dir, chain);
    const epochs = readEpochs(dir, chain);
    const text = read(file(chain));
    const last = text.split('\n').filter(Boolean).at(-1);
    if (!last) return;
    let candidate;
    try {
      const { mac, seq } = JSON.parse(last);
      candidate = { seq, mac };
    } catch {
      return;
    }
    if (candidate.seq !== (head?.seq ?? 0) + 1 || (head && head.mac === candidate.mac)) return;
    if (verifyChain(chain, text, ring, candidate, base, epochs).integrity.valid) atomic(join(dir, `${chain}.head`), JSON.stringify(candidate));
  }
  for (const chain of chains()) repairHead(chain);
  checkAnchor();
  for (const chain of chains()) rotateChain(chain);

  // Drops the oldest events past the limit, behind a sealed checkpoint. Not the ledger:
  // a restore needs every entry made after its backup.
  function prune(chain) {
    const lines = read(file(chain)).split('\n').filter(Boolean);
    if (chain === LEDGER || lines.length <= maxEvents) return;
    const drop = lines.length - maxEvents;
    const last = JSON.parse(lines[drop - 1]);
    const kid = erasOf(chain).findLast(e => e.from <= last.seq).kid;
    // The checkpoint first: a crash between the two steps leaves a chain that still verifies.
    atomic(join(dir, `${chain}.base`), JSON.stringify(sealBase(ring, chain, { seq: last.seq, mac: last.mac, kid })));
    atomic(file(chain), `${lines.slice(drop).join('\n')}\n`);
    counts.set(chain, lines.length - drop);
  }

  // Appends one sealed entry. `make` builds the body from the next sequence number and the previous MAC.
  function append(chain, make) {
    const head = headOf(named(chain));
    // A chain with no events yet begins under the current key, whatever an empty chain once said.
    // One with events moves to the current key first, if it is not already there.
    if (!head) {
      const first = readEpochs(dir, chain);
      if (now_kid !== FIRST_KID && first?.at(-1)?.kid !== now_kid) atomic(join(dir, `${chain}.epochs`), JSON.stringify([{ kid: now_kid, from: 1 }]));
      else if (now_kid === FIRST_KID && first) rmSync(join(dir, `${chain}.epochs`));
    } else rotateChain(chain);
    const body = make((head?.seq ?? 0) + 1, head?.mac ?? null);
    const mac = sealEntry(currentKey(), chain, body);
    appendFileSync(file(chain), `${JSON.stringify({ ...body, mac })}\n`, { mode: 0o600, flush: true });
    const next = { seq: body.seq, mac };
    atomic(join(dir, `${chain}.head`), JSON.stringify(next));
    heads.set(chain, next);
    counts.set(chain, countOf(chain) + 1);
    // Pruned in blocks, so most events cost one append.
    if (chain !== LEDGER && countOf(chain) > maxEvents + Math.max(1, Math.floor(maxEvents / 10))) prune(chain);
    anchor();
  }

  anchor();
  return {
    // Throws if the event cannot be kept; the caller must not carry on as if it were.
    record(chain, { principal, realm, action, type, id, engagementId, outcome, count = 1 }) {
      if (!ACTIONS.includes(action) || !DISPOSITIONS.includes(outcome) || !/^[a-z]{1,32}$/.test(type)
        || !Number.isSafeInteger(count) || count < 1) throw new Error('unrecognized audit event');
      if (chain === LEDGER) throw new Error('unrecognized audit chain');
      append(chain, (seq, prev) => ({ id: newId('aud'), seq, prev,
        organization_id: idOrNull(chain, 'org'), created_at: now(), actor_id: idOrNull(principal?.accountId, 'acc'),
        realm: ['customer', 'staff', 'system'].includes(realm) ? realm : principal?.realm === 'staff' ? 'staff' : 'customer',
        action, resource_type: type, resource_id: idOrNull(id), engagement_id: idOrNull(engagementId, 'eng'), outcome, count }));
    },
    // What a restore must not undo: sealed and chained like the rest.
    ledger: {
      add: entry => append(LEDGER, (seq, prev) => ({ seq, prev, ...entry })),
      position: () => headOf(LEDGER)?.seq ?? 0,
    },
    // Read back from disk, so a change to the file shows.
    read: chain => verifyChain(named(chain), read(file(chain)), ring, headOf(chain), readBase(dir, chain), readEpochs(dir, chain)),
    // Moves every chain to another key the operator has supplied. The old key stays needed.
    rotate(kid) {
      if (!ring.get(kid)) throw new KeyError('that key was not supplied');
      now_kid = kid;
      for (const chain of chains()) rotateChain(chain);
      anchor();
    },
    ring,
    currentKeyId: () => now_kid,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.argv[2];
  const supplied = process.env.CUSTOMER_API_AUDIT_KEYS ? JSON.parse(process.env.CUSTOMER_API_AUDIT_KEYS)
    : process.env.CUSTOMER_API_AUDIT_KEY ? { [FIRST_KID]: process.env.CUSTOMER_API_AUDIT_KEY } : null;
  const key = supplied ? Object.fromEntries(Object.entries(supplied).map(([kid, hex]) => [kid, Buffer.from(hex, 'hex')])) : readFileSync(join(dir, 'audit.key'));
  // The recovery ledger is sealed the same way and is checked with the rest.
  const chains = new Set(readdirSync(dir).filter(f => /\.(jsonl|head)$/.test(f)).map(f => f.replace(/\.(jsonl|head)$/, '')));
  for (const chain of chains) {
    const { integrity } = verifyChain(chain, read(join(dir, `${chain}.jsonl`)), key, readHead(dir, chain), readBase(dir, chain), readEpochs(dir, chain));
    console.log(`${integrity.valid ? 'ok     ' : 'CHANGED'} ${chain} ${integrity.count} event(s)`);
    if (!integrity.valid) process.exitCode = 1;
  }
}
