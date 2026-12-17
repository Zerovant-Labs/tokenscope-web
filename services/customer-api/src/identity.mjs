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
  maxFailures: 5,
  lockMs: 15 * 60_000,
  recoveryCodes: 8,
  totpStepMs: 30_000,
});
export const STAFF_ROLES = Object.freeze(['staff_admin', 'staff_reviewer']);

export class AuthError extends Error {}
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

export function createIdentity({ now = Date.now, deliver = () => {} } = {}) {
  const accounts = new Map();
  const logins = new Map();
  const invites = new Map();
  const enrollments = new Map();
  const sessions = new Map();
  // An account belongs to one organization, or to staff. The same address in two
  // organizations is two unrelated accounts, so neither can affect the other.
  const loginKey = (organizationId, email) => `${organizationId ?? 'staff'}\n${email}`;
  const dummySalt = randomBytes(16);

  const hash = (password, salt) => derive(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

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
    if ((organizationId === null) !== STAFF_ROLES.includes(staffRole)) throw new Error('staff and customer accounts are separate');
    const key = loginKey(organizationId, email);
    const existing = accounts.get(logins.get(key));
    if (existing && existing.status === 'active') return null;
    if (existing && existing.status !== 'disabled') {
      sendInvite(existing);
      return existing.id;
    }
    const account = { id: newId('acc'), organizationId, email, realm: organizationId ? 'customer' : 'staff', staffRole,
      status: 'invited', failures: 0, lockedUntil: 0 };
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
  async function enroll({ token, password }) {
    const key = digest(token);
    const entry = invites.get(key);
    invites.delete(key);
    const account = entry && accounts.get(entry.accountId);
    if (!account || account.status === 'disabled' || now() > entry.expires) fail();
    const salt = randomBytes(16);
    const passwordHash = await hash(password, salt);
    if (account.status === 'disabled') fail();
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
    const key = digest(enrollmentId);
    const entry = enrollments.get(key);
    const account = entry && accounts.get(entry.accountId);
    if (!account || account.status === 'disabled' || now() > entry.expires || ++entry.attempts > POLICY.maxFailures) fail();
    const counter = counterFor(entry.totpSecret, totp);
    if (counter === null) fail();
    enrollments.delete(key);
    const codes = Array.from({ length: POLICY.recoveryCodes }, () => randomBytes(10).toString('hex'));
    Object.assign(account, { status: 'active', totpSecret: entry.totpSecret, lastCounter: counter,
      recovery: new Set(codes.map(digest)), failures: 0, lockedUntil: 0 });
    endSessions(account.id);
    return { account_id: account.id, recovery_codes: codes };
  }

  // Password first, then the second factor. The attempt is counted before the
  // slow hash, so parallel guesses cannot outrun the lock.
  async function verify(organizationId, email, password, secondFactor) {
    const account = accounts.get(logins.get(loginKey(organizationId, email)));
    const usable = account && account.status === 'active' && now() >= account.lockedUntil;
    if (usable && ++account.failures >= POLICY.maxFailures) account.lockedUntil = now() + POLICY.lockMs;
    const candidate = await hash(password, usable ? account.salt : dummySalt);
    if (!usable || account.status !== 'active' || !timingSafeEqual(candidate, account.passwordHash) || !secondFactor(account)) fail();
    account.failures = 0;
    account.lockedUntil = 0;
    return account;
  }

  async function login({ organization_id: organizationId = null, email, password, totp }) {
    const account = await verify(organizationId, email, password, a => {
      const counter = counterFor(a.totpSecret, totp, a.lastCounter);
      if (counter === null) return false;
      a.lastCounter = counter; // a code works once
      return true;
    });
    const token = secretToken();
    sessions.set(digest(token), { accountId: account.id, created: now(), seen: now() });
    return { token, account_id: account.id };
  }

  // Lost second factor: password and one recovery code start a new enrollment.
  async function recover({ organization_id: organizationId = null, email, password, recovery_code: code }) {
    const account = await verify(organizationId, email, password, a => a.recovery.delete(digest(code)));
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
    Object.assign(account, { status: 'invited', passwordHash: undefined, totpSecret: undefined, recovery: new Set(), failures: 0, lockedUntil: 0 });
    sendInvite(account);
    return true;
  }

  function authenticate(token) {
    const key = digest(token || '');
    const session = sessions.get(key);
    if (!session) return null;
    const account = accounts.get(session.accountId);
    if (!account || account.status !== 'active' || now() - session.seen > POLICY.idleMs || now() - session.created > POLICY.sessionMs) {
      sessions.delete(key);
      return null;
    }
    session.seen = now();
    return { accountId: account.id, realm: account.realm, organizationId: account.organizationId, staffRole: account.staffRole };
  }

  return {
    invite, enroll, confirm, login, recover, operatorReset, authenticate,
    logout: token => sessions.delete(digest(token || '')),
    disable(accountId) {
      const account = accounts.get(accountId);
      if (!account) return;
      account.status = 'disabled';
      endSessions(accountId);
      dropPending(accountId);
    },
    isActive: accountId => accounts.get(accountId)?.status === 'active',
    isReviewer(accountId) {
      const account = accounts.get(accountId);
      return !!account && account.status === 'active' && account.staffRole === 'staff_reviewer';
    },
  };
}
