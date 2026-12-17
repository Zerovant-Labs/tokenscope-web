// O19: encrypted backup of synthetic records, artifacts, accounts and the audit
// trail, and restoration into an empty data directory.
//
// A backup is older than the service it replaces. Deletions and withdrawals of
// access made since are kept in a ledger beside the data, and replayed, so that
// restoring does not bring back what was removed.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sealEntry, verifyChain } from './audit-events.mjs';

const MAGIC = Buffer.from('TSCB1');
const LEDGER = 'ledger';
export const DEFAULT_BACKUP_MS = 3600_000;
export const DEFAULT_BACKUPS_KEPT = 24;

export class RecoveryError extends Error {}

const checkKey = key => {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new RecoveryError('the backup key is 32 bytes');
};

// The whole backup is one AES-256-GCM message, so any change to it is refused.
export function sealBackup(snapshot, key) {
  checkKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(JSON.stringify(snapshot)), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

export function openBackup(backup, key) {
  checkKey(key);
  try {
    if (!backup.subarray(0, 5).equals(MAGIC)) throw new Error('not a backup');
    const decipher = createDecipheriv('aes-256-gcm', key, backup.subarray(5, 17), { authTagLength: 16 });
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(backup.subarray(17, 33));
    return JSON.parse(Buffer.concat([decipher.update(backup.subarray(33)), decipher.final()]).toString('utf8'));
  } catch {
    throw new RecoveryError('the backup is damaged, incomplete or under another key');
  }
}

const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';
const readHead = (dir, chain) => {
  try {
    return JSON.parse(read(join(dir, `${chain}.head`)));
  } catch {
    return null;
  }
};
const chainFiles = (dir, chain) => ({ text: read(join(dir, `${chain}.jsonl`)), head: readHead(dir, chain) });
const chainNames = dir => existsSync(dir)
  ? [...new Set(readdirSync(dir).filter(f => /\.(jsonl|head)$/.test(f)).map(f => f.replace(/\.(jsonl|head)$/, '')))] : [];
function writeChain(dir, chain, { text, head }) {
  if (text) writeFileSync(join(dir, `${chain}.jsonl`), text, { mode: 0o600 });
  if (head) writeFileSync(join(dir, `${chain}.head`), JSON.stringify(head), { mode: 0o600 });
}

// Changes a restore must not undo: identifiers and new values only.
export function createLedger(dir) {
  const key = () => readFileSync(join(dir, 'audit.key'));
  let head = readHead(dir, LEDGER);
  return {
    add(entry) {
      const body = { seq: (head?.seq ?? 0) + 1, prev: head?.mac ?? null, ...entry };
      const mac = sealEntry(key(), LEDGER, body);
      appendFileSync(join(dir, `${LEDGER}.jsonl`), `${JSON.stringify({ ...body, mac })}\n`, { mode: 0o600, flush: true });
      head = { seq: body.seq, mac };
      writeFileSync(join(dir, `${LEDGER}.head`), JSON.stringify(head), { mode: 0o600, flush: true });
    },
    position: () => head?.seq ?? 0,
  };
}

// The audit directory as a backup carries it. A chain that fails is not copied silently.
export function dumpTrail(dir) {
  const key = readFileSync(join(dir, 'audit.key'));
  const chains = {};
  for (const chain of chainNames(dir)) {
    const files = chainFiles(dir, chain);
    if (!verifyChain(chain, files.text, key, files.head).integrity.valid) throw new RecoveryError(`the ${chain} chain does not verify`);
    chains[chain] = files;
  }
  return { key: key.toString('base64'), chains };
}

/*
 * Writes the trail of a restored service and returns the ledger entries made
 * after the backup. With the old directory present, its newer chains are kept;
 * a chain or ledger that does not verify, or does not continue the backup's,
 * stops the restore and is left as it is.
 */
export function restoreTrail(dir, snapshot, survivingDir) {
  if (existsSync(dir) && readdirSync(dir).length) throw new RecoveryError('the audit directory is not empty');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = Buffer.from(snapshot.key, 'base64');
  writeFileSync(join(dir, 'audit.key'), key, { flag: 'wx', mode: 0o600 });
  const surviving = survivingDir ? chainNames(survivingDir) : [];
  let entries = null;
  for (const chain of new Set([...Object.keys(snapshot.chains), ...surviving])) {
    const backed = snapshot.chains[chain] ?? { text: '', head: null };
    let chosen = backed;
    if (surviving.includes(chain)) {
      const current = chainFiles(survivingDir, chain);
      const { items, integrity } = verifyChain(chain, current.text, key, current.head);
      const continues = !backed.head || items[backed.head.seq - 1]?.mac === backed.head.mac;
      if (!integrity.valid || !continues) throw new RecoveryError(`the surviving ${chain} chain does not continue the backup`);
      chosen = current;
      if (chain === LEDGER) entries = items.slice(backed.head?.seq ?? 0);
    } else if (chain === LEDGER && survivingDir && backed.head) {
      throw new RecoveryError('the surviving ledger is missing');
    }
    writeChain(dir, chain, chosen);
  }
  // A surviving directory with no ledger means nothing was ever withdrawn.
  if (survivingDir && existsSync(join(survivingDir, 'audit.key'))) entries ??= [];
  return entries;
}

// Writes one backup and keeps the newest few. Deleted data lives on in older
// backups until they are removed, so the number kept bounds how long.
export function writeBackup(backup, dir, at, keep = DEFAULT_BACKUPS_KEPT) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `backup-${at}.bin`);
  writeFileSync(file, backup, { flag: 'wx', mode: 0o600, flush: true });
  const own = readdirSync(dir).filter(f => /^backup-\d+\.bin$/.test(f))
    .sort((a, b) => Number(a.slice(7, -4)) - Number(b.slice(7, -4)));
  for (const old of own.slice(0, -keep)) rmSync(join(dir, old));
  return file;
}
