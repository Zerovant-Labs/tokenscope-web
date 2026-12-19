// O08: a local identity provider for synthetic accounts. It stands where a
// reviewed external provider would; none has been selected or reviewed.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export const POLICY = Object.freeze({
  idleMs: 15 * 60_000,
  sessionMs: 8 * 3600_000,
  inviteMs: 24 * 3600_000,
  enrollmentMs: 10 * 60_000,
  confirmAttempts: 5,
  freeFailures: 5, // per account and source, and per account for the second factor
  sourceFailures: 20, // per source, across every account it tries
  backoffMs: 1000,
  maxBackoffMs: 5 * 60_000,
  quietMs: 15 * 60_000, // a source's record is forgotten after this long
  maxThrottled: 10_000,
  sweepMs: 60_000,
  recoveryCodes: 8,
  totpStepMs: 30_000,
});
export const STAFF_ROLES = Object.freeze(['staff_admin', 'staff_reviewer']);

export class AuthError extends Error {}
// Every refusal reads the same to the caller.
const fail = () => { throw new AuthError('authentication failed'); };

export const newId = prefix => `${prefix}_${randomBytes(8).toString('hex')}`;
const secretToken = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');

// RFC 6238 with HMAC-SHA-1, six digits.
export function totpAt(secretHex, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', Buffer.from(secretHex, 'hex')).update(message).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export function createIdentity({ now = Date.now, deliver = () => {}, observe = () => {}, maxThrottled = POLICY.maxThrottled } = {}) {
  const accounts = new Map();
  const logins = new Map();
  const invites = new Map();
  const enrollments = new Map();
  const sessions = new Map();
  const throttled = new Map();
  // Which issuer subject is which account: set by an operator, never by a token.
  const links = new Map();
  let swept = now();
  // An account belongs to one organization, or to staff. The same address in two
  // organizations is two unrelated accounts, so neither can affect the other.
  const loginKey = (organizationId, email) => `${organizationId ?? 'staff'}\n${email}`;
  const dummySalt = randomBytes(16);

  const hash = (password, salt) => derive(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

  // No delay for the first `free - 1` failures, then 1 s doubling to a ceiling.
  // Nothing locks: every wait ends, and refused attempts do not lengthen it.
  const delay = (failures, free) => failures < free ? 0 : Math.min(POLICY.maxBackoffMs, POLICY.backoffMs * 2 ** (failures - free));

  // Counts an attempt before it is checked, so parallel guesses cannot outrun it.
  function reserve(key, free) {
    const entry = throttled.get(key) || { failures: 0, until: 0 };
    throttled.delete(key); // re-insert, so eviction takes the least recently used
    throttled.set(key, entry);
    if (throttled.size > maxThrottled) throttled.delete(throttled.keys().next().value);
    entry.failures += 1;
    entry.until = now() + delay(entry.failures, free);
  }
  const waiting = key => now() < (throttled.get(key)?.until ?? 0);

  // Drops what can no longer be used. Runs on use, at most once a minute.
  function sweep() {
    swept = now();
    for (const map of [invites, enrollments]) for (const [key, entry] of map) if (swept > entry.expires) map.delete(key);
    for (const [key, session] of sessions) if (expired(session)) sessions.delete(key);
    for (const [key, entry] of throttled) if (swept > entry.until + POLICY.quietMs) throttled.delete(key);
  }
  const maybeSweep = () => { if (now() - swept >= POLICY.sweepMs) sweep(); };
  const expired = session => now() - session.seen > POLICY.idleMs || now() - session.created > POLICY.sessionMs;

  function endSessions(accountId) {
    for (const [key, session] of sessions) if (session.accountId === accountId) sessions.delete(key);
  }
  function dropPending(accountId) {
    for (const map of [invites, enrollments]) {
      for (const [key, entry] of map) if (entry.accountId === accountId) map.delete(key);
    }
  }
  function sendInvite(account) {
    dropPending(account.id);
    const token = secretToken();
    invites.set(digest(token), { accountId: account.id, expires: now() + POLICY.inviteMs });
    // Delivery is out of band. The token is never returned to the inviter.
    deliver({ email: account.email, organizationId: account.organizationId, token });
  }

  function invite({ organizationId = null, email, staffRole = null }) {
    maybeSweep();
    if ((organizationId === null) !== STAFF_ROLES.includes(staffRole)) throw new Error('staff and customer accounts are separate');
    const key = loginKey(organizationId, email);
    const existing = accounts.get(logins.get(key));
    // An account restored without its ledger waits for the operator, not for an invitation.
    if (existing && ['active', 'quarantined'].includes(existing.status)) return null;
    if (existing && existing.status !== 'disabled') {
      sendInvite(existing);
      return existing.id;
    }
    const account = { id: newId('acc'), organizationId, email, realm: organizationId ? 'customer' : 'staff', staffRole,
      status: 'invited', factorFailures: 0, factorUntil: 0 };
    accounts.set(account.id, account);
    logins.set(key, account.id);
    sendInvite(account);
    return account.id;
  }

  function startEnrollment(account) {
    const enrollmentId = secretToken();
    const totpSecret = randomBytes(20).toString('hex');
    enrollments.set(digest(enrollmentId), { accountId: account.id, totpSecret, expires: now() + POLICY.enrollmentMs, attempts: 0 });
    return { enrollment_id: enrollmentId, totp_secret: totpSecret };
  }

  // Sets the password and starts MFA enrollment. No session exists until a code confirms it.
  // Reports an authentication event, then refuses if it failed.
  const seen = (kind, account, organizationId, outcome, extra) => observe({ kind, accountId: account?.id ?? null,
    organizationId: account ? account.organizationId : organizationId ?? null, outcome, ...extra });
  const refuse = (kind, account, organizationId, extra) => {
    seen(kind, account, organizationId, 'denied', extra);
    fail();
  };

  async function enroll({ token, password }) {
    maybeSweep();
    const key = digest(token);
    const entry = invites.get(key);
    invites.delete(key);
    const account = entry && accounts.get(entry.accountId);
    if (!account || account.status === 'disabled' || now() > entry.expires) refuse('enrollment', account, null);
    const salt = randomBytes(16);
    const passwordHash = await hash(password, salt);
    if (account.status === 'disabled') refuse('enrollment', account);
    Object.assign(account, { salt, passwordHash, status: 'enrolling' });
    return startEnrollment(account);
  }

  function counterFor(secretHex, code, after = -1) {
    const current = Math.floor(now() / POLICY.totpStepMs);
    for (const counter of [current - 1, current, current + 1]) {
      if (counter > after && timingSafeEqual(Buffer.from(totpAt(secretHex, counter)), Buffer.from(code))) return counter;
    }
    return null;
  }

  function confirm({ enrollment_id: enrollmentId, totp }) {
    maybeSweep();
    const key = digest(enrollmentId);
    const entry = enrollments.get(key);
    const account = entry && accounts.get(entry.accountId);
    if (!account || account.status === 'disabled' || now() > entry.expires || ++entry.attempts > POLICY.confirmAttempts) refuse('enrollment', account, null);
    const counter = counterFor(entry.totpSecret, totp);
    if (counter === null) refuse('enrollment', account);
    enrollments.delete(key);
    const codes = Array.from({ length: POLICY.recoveryCodes }, () => randomBytes(10).toString('hex'));
    Object.assign(account, { status: 'active', totpSecret: entry.totpSecret, lastCounter: counter,
      recovery: new Set(codes.map(digest)), factorFailures: 0, factorUntil: 0 });
    endSessions(account.id);
    seen('enrollment', account, null, 'allowed');
    return { account_id: account.id, recovery_codes: codes };
  }

  /*
   * Password first, then the second factor. Two separate limits:
   *  - by source, for every failure. It is keyed to the source, so someone who
   *    knows only an address cannot delay its owner signing in from elsewhere;
   *  - by account, only after the right password, so second-factor guessing
   *    stays slow however many sources it comes from.
   * Unknown addresses are throttled alike. Every refusal reads the same.
   */
  async function verify(kind, organizationId, email, password, source, secondFactor) {
    maybeSweep();
    const key = loginKey(organizationId, email);
    const mine = `${source}\n${key}`;
    if (waiting(source) || waiting(mine)) refuse(kind, null, organizationId, { throttled: true });
    reserve(source, POLICY.sourceFailures);
    reserve(mine, POLICY.freeFailures);
    const account = accounts.get(logins.get(key));
    const usable = account?.status === 'active';
    const candidate = await hash(password, usable ? account.salt : dummySalt);
    if (!usable || account.status !== 'active' || now() < account.factorUntil || !timingSafeEqual(candidate, account.passwordHash)) refuse(kind, account, organizationId);
    account.factorFailures += 1;
    account.factorUntil = now() + delay(account.factorFailures, POLICY.freeFailures);
    if (!secondFactor(account)) refuse(kind, account);
    account.factorFailures = 0;
    account.factorUntil = 0;
    throttled.delete(mine);
    // One success refunds only itself, so an own account cannot reset a source.
    const from = throttled.get(source);
    if (from) {
      from.failures -= 1;
      from.until = now() + delay(from.failures, POLICY.sourceFailures);
    }
    return account;
  }

  async function login({ organization_id: organizationId = null, email, password, totp }, source = 'local') {
    const account = await verify('session', organizationId, email, password, source, a => {
      const counter = counterFor(a.totpSecret, totp, a.lastCounter);
      if (counter === null) return false;
      a.lastCounter = counter; // a code works once
      return true;
    });
    const token = secretToken();
    sessions.set(digest(token), { id: newId('ses'), accountId: account.id, created: now(), seen: now(), assurance: 'mfa' });
    seen('session', account, null, 'allowed');
    return { token, account_id: account.id };
  }

  // A verified OIDC identity becomes a session only if an operator linked that issuer
  // subject to an active account of the organization asked for (or to staff). The
  // organization is the caller's request, checked here, never a claim in the token.
  // Missing assurance is refused, and staff need multi-factor assurance.
  async function loginOidc({ organizationId = null, issuer, subject, assurance }, source = 'local') {
    maybeSweep();
    if (waiting(source)) refuse('session', null, organizationId, { throttled: true });
    reserve(source, POLICY.sourceFailures);
    const account = accounts.get(links.get(`${issuer}\n${subject}`));
    const allowed = account?.status === 'active' && (account.organizationId ?? null) === organizationId
      && (assurance === 'mfa' || (assurance === 'single' && account.realm === 'customer'));
    if (!allowed) refuse('session', account ?? null, organizationId);
    const from = throttled.get(source);
    if (from) {
      from.failures -= 1;
      from.until = now() + delay(from.failures, POLICY.sourceFailures);
    }
    const token = secretToken();
    sessions.set(digest(token), { id: newId('ses'), accountId: account.id, created: now(), seen: now(), assurance, via: 'oidc' });
    seen('session', account, null, 'allowed');
    return { token, account_id: account.id };
  }
  const refuseOidc = (organizationId, source = 'local') => {
    reserve(source, POLICY.sourceFailures);
    refuse('session', null, organizationId);
  };

  // Lost second factor: password and one recovery code start a new enrollment.
  async function recover({ organization_id: organizationId = null, email, password, recovery_code: code }, source = 'local') {
    const account = await verify('recovery', organizationId, email, password, source, a => a.recovery.delete(digest(code)));
    seen('recovery', account, null, 'allowed');
    endSessions(account.id);
    dropPending(account.id);
    Object.assign(account, { status: 'enrolling', totpSecret: undefined, recovery: new Set() });
    return startEnrollment(account);
  }

  // Lost password, or both factors. An operator action with no HTTP route; how the
  // requester is identified is an operating policy that does not exist yet.
  function operatorReset(accountId) {
    const account = accounts.get(accountId);
    if (!account || account.status === 'disabled') return false;
    endSessions(accountId);
    // A reset says the account's old proofs cannot be trusted, and a federated link is one of them.
    for (const [k, id] of links) if (id === accountId) links.delete(k);
    Object.assign(account, { status: 'invited', passwordHash: undefined, totpSecret: undefined, recovery: new Set(), factorFailures: 0, factorUntil: 0 });
    sendInvite(account);
    observe({ kind: 'reset', accountId, organizationId: account.organizationId, outcome: 'allowed' });
    return true;
  }

  function authenticate(token) {
    maybeSweep();
    const key = digest(token || '');
    const session = sessions.get(key);
    if (!session) return null;
    const account = accounts.get(session.accountId);
    if (!account || account.status !== 'active' || expired(session)) {
      sessions.delete(key);
      return null;
    }
    session.seen = now();
    return { accountId: account.id, realm: account.realm, organizationId: account.organizationId, staffRole: account.staffRole,
      assurance: session.assurance };
  }

  return {
    invite, enroll, confirm, login, loginOidc, refuseOidc, recover, operatorReset, authenticate, sweep,
    // Operator action, no HTTP route: tie an issuer's subject to an existing account.
    link(accountId, issuer, subject) {
      const key = `${issuer}\n${subject}`;
      if (!accounts.has(accountId) || typeof issuer !== 'string' || typeof subject !== 'string' || !issuer || !subject) throw new Error('unknown account');
      if (links.has(key) && links.get(key) !== accountId) throw new Error('that identity is linked to another account');
      links.set(key, accountId);
    },
    // What an operator-supplied list may be matched against: an account by organization and email, never created by it.
    find(organizationId, email) {
      const account = accounts.get(logins.get(loginKey(organizationId ?? null, email)));
      return account && { id: account.id, status: account.status, realm: account.realm };
    },
    // Staff who have enrolled (an invitation not yet accepted does not count).
    enrolledStaff: () => [...accounts.values()].filter(a => a.realm === 'staff' && a.status !== 'invited').length,
    // Operator action: end a federated identity's tie to an account, and with it every session that tie made.
    unlink(accountId, issuer, subject) {
      const key = `${issuer}\n${subject}`;
      if (links.get(key) !== accountId) return false;
      links.delete(key);
      for (const [k, session] of sessions) if (session.accountId === accountId && session.via === 'oidc') sessions.delete(k);
      return true;
    },
    held: () => ({ invites: invites.size, enrollments: enrollments.size, sessions: sessions.size, throttled: throttled.size }),
    logout(token) {
      const session = sessions.get(digest(token || ''));
      if (!session) return;
      sessions.delete(digest(token));
      seen('signout', accounts.get(session.accountId), null, 'allowed');
    },
    disable(accountId) {
      const account = accounts.get(accountId);
      if (!account) return;
      account.status = 'disabled';
      endSessions(accountId);
      dropPending(accountId);
    },
    // After a restore with no ledger, nothing says who was revoked since the backup, so
    // no account is trusted until an operator reauthorizes it. Disabled ones stay disabled.
    quarantineAll() {
      for (const account of accounts.values()) {
        if (account.status === 'disabled') continue;
        endSessions(account.id);
        dropPending(account.id);
        for (const [k, id] of links) if (id === account.id) links.delete(k);
        Object.assign(account, { status: 'quarantined', passwordHash: undefined, totpSecret: undefined, recovery: new Set() });
      }
    },
    quarantined: () => [...accounts.values()].filter(a => a.status === 'quarantined')
      .map(a => ({ account_id: a.id, realm: a.realm, organization_id: a.organizationId, staff_role: a.staffRole, email: a.email })),
    // Deletion: the account, its address and everything keyed by it.
    remove(accountId) {
      const account = accounts.get(accountId);
      if (!account) return;
      endSessions(accountId);
      dropPending(accountId);
      const key = loginKey(account.organizationId, account.email);
      if (logins.get(key) === accountId) logins.delete(key);
      for (const held of throttled.keys()) if (held.endsWith(`\n${key}`)) throttled.delete(held);
      for (const [k, id] of links) if (id === accountId) links.delete(k);
      accounts.delete(accountId);
    },
    // Accounts only. Sessions, invitations and pending enrollments are not kept.
    snapshot: () => [...accounts.values()].map(a => ({ ...a, salt: a.salt?.toString('base64'),
      passwordHash: a.passwordHash?.toString('base64'), recovery: a.recovery && [...a.recovery] })),
    load(saved) {
      for (const a of saved) {
        const account = { ...a, salt: a.salt && Buffer.from(a.salt, 'base64'),
          passwordHash: a.passwordHash && Buffer.from(a.passwordHash, 'base64'), recovery: a.recovery && new Set(a.recovery) };
        accounts.set(account.id, account);
        logins.set(loginKey(account.organizationId, account.email), account.id);
      }
    },
    describe: accountId => {
      const a = accounts.get(accountId);
      return a && { account_id: a.id, realm: a.realm, organization_id: a.organizationId, staff_role: a.staffRole };
    },
    // The caller's own sessions, named by an identifier that is not the token.
    sessionsOf(accountId, token) {
      sweep();
      return [...sessions].filter(([, s]) => s.accountId === accountId)
        .map(([key, s]) => ({ id: s.id, created_at: s.created, last_seen_at: s.seen, current: key === digest(token) }));
    },
    endSession(accountId, sessionId) {
      for (const [key, s] of sessions) {
        if (s.accountId === accountId && s.id === sessionId) {
          sessions.delete(key);
          seen('signout', accounts.get(accountId), null, 'allowed');
          return true;
        }
      }
      return false;
    },
    emailOf: accountId => accounts.get(accountId)?.email,
    isActive: accountId => accounts.get(accountId)?.status === 'active',
    // Staff accounts and where each stands; never a password, factor or token.
    staffAccounts() {
      return [...accounts.values()].filter(a => a.realm === 'staff').map(a => ({ account_id: a.id, email: a.email, role: a.staffRole, status: a.status }));
    },
    isReviewer(accountId) {
      const account = accounts.get(accountId);
      return !!account && account.status === 'active' && account.staffRole === 'staff_reviewer';
    },
  };
}
