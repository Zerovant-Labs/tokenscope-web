// O17: who did what, to which engagement, when, and how it ended, in a log that
// shows if it was changed. An event is built from the fields below only, so
// record contents, free text, addresses, digests and tokens cannot reach it.
//
// Each organization has its own chain, and there is one for events that belong
// to none. Every event carries the MAC of the one before it, and a head file
// names the last. Nothing is ever dropped or rewritten by the service.
//
//   node src/audit-events.mjs <data directory>/audit   verifies every chain
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DISPOSITIONS = Object.freeze(['allowed', 'denied', 'rejected']);
const ACTIONS = ['create', 'read', 'list', 'update', 'delete', 'redeem', 'export', 'upload', 'authenticate', 'signout', 'reset', 'purge', 'backup', 'restore'];
const CHAIN = /^(org_[0-9a-f]{16}|system)$/;

const idOrNull = (value, prefix = '[a-z]{3}') => typeof value === 'string' && new RegExp(`^${prefix}_[0-9a-f]{16}$`).test(value) ? value : null;
export const sealEntry = (key, chain, body) => createHmac('sha256', key).update(`${chain}\n${JSON.stringify(body)}`).digest('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';

function loadKey(dir) {
  const file = join(dir, 'audit.key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
  return readFileSync(file);
}

// Valid when every event follows the one before it, carries the right MAC, and
// the last is the one the head names.
export function verifyChain(chain, text, key, head) {
  const items = [];
  let valid = true;
  let previous = null;
  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const { mac, ...body } = JSON.parse(line);
      valid &&= body.seq === items.length + 1 && body.prev === previous && same(mac, sealEntry(key, chain, body));
      previous = mac;
      items.push({ ...body, mac });
    } catch {
      valid = false;
    }
  }
  valid &&= head ? head.seq === items.length && head.mac === previous : items.length === 0;
  return { items, integrity: { valid, count: items.length, head: head ?? null } };
}

const readHead = (dir, chain) => {
  try {
    return JSON.parse(read(join(dir, `${chain}.head`)));
  } catch {
    return null;
  }
};

export function createAuditTrail({ dir, now, newId }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = loadKey(dir);
  const heads = new Map();
  const headOf = chain => {
    if (!heads.has(chain)) heads.set(chain, readHead(dir, chain));
    return heads.get(chain);
  };
  const named = chain => {
    if (!CHAIN.test(chain)) throw new Error('unrecognized audit chain');
    return chain;
  };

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
      appendFileSync(join(dir, `${chain}.jsonl`), `${JSON.stringify({ ...body, mac })}\n`, { mode: 0o600, flush: true });
      const next = { seq: body.seq, mac };
      writeFileSync(join(dir, `${chain}.head.tmp`), JSON.stringify(next), { mode: 0o600, flush: true });
      renameSync(join(dir, `${chain}.head.tmp`), join(dir, `${chain}.head`));
      heads.set(chain, next);
    },
    // Read back from disk, so a change to the file shows.
    read: chain => verifyChain(named(chain), read(join(dir, `${chain}.jsonl`)), key, headOf(chain)),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = process.argv[2];
  const key = readFileSync(join(dir, 'audit.key'));
  // The recovery ledger is sealed the same way and is checked with the rest.
  const chains = new Set(readdirSync(dir).filter(f => /\.(jsonl|head)$/.test(f)).map(f => f.replace(/\.(jsonl|head)$/, '')));
  for (const chain of chains) {
    const { integrity } = verifyChain(chain, read(join(dir, `${chain}.jsonl`)), key, readHead(dir, chain));
    console.log(`${integrity.valid ? 'ok     ' : 'CHANGED'} ${chain} ${integrity.count} event(s)`);
    if (!integrity.valid) process.exitCode = 1;
  }
}
