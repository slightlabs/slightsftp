/**
 * Two-factor sign-in (TOTP) shared by the desktop app, the web admin GUI and
 * the file portal: self-service setup, verification with replay protection,
 * and safe user objects for clients.
 */
import * as crypto from 'crypto';
import { ConflictError } from './service-errors';
import QRCode from 'qrcode';
import { DatabaseManager } from './database';
import { TotpReplayGuard, generateTotpSecret, otpauthUrl, verifyTotp } from './totp';
import { User } from './types';

const replayGuards = new WeakMap<DatabaseManager, TotpReplayGuard>();

function replayGuard(db: DatabaseManager): TotpReplayGuard {
  let guard = replayGuards.get(db);
  if (!guard) {
    guard = new TotpReplayGuard();
    replayGuards.set(db, guard);
  }
  return guard;
}

export type SecondFactorResult = 'ok' | 'required' | 'invalid';

// ── recovery codes ──────────────────────────────────────────────────────────

/** Codes given out at a time. Each works once, in place of a code from the app. */
export const RECOVERY_CODE_COUNT = 10;
// no 0/O, 1/I/L: they are read from paper. 31 characters, 12 of them: 59 bits, so a plain hash is enough
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE = /^[A-Z2-9]{12}$/;

const normalizeRecovery = (code: unknown) => String(code ?? '').toUpperCase().replace(/[\s-]/g, '');
const hashRecovery = (code: string) => crypto.createHash('sha256').update(code).digest('hex');

/** New recovery codes, replacing the user's old ones; only their hashes are stored. */
function issueRecoveryCodes(db: DatabaseManager, username: string): string[] {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    Array.from({ length: 12 }, () => RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)]).join(''));
  db.updateUser(username, { recoveryCodes: codes.map(hashRecovery) });
  return codes.map(c => c.match(/.{4}/g)!.join('-'));
}

/** Use up a recovery code; false when it is not one of the user's unused codes. */
function useRecoveryCode(db: DatabaseManager, username: string, code: string): boolean {
  // read again: the same code may have been used since the caller loaded the user
  const left = db.getUser(username)?.recoveryCodes ?? [];
  const hash = hashRecovery(code);
  if (!left.includes(hash)) return false;
  const rest = left.filter(c => c !== hash);
  db.updateUser(username, { recoveryCodes: rest });
  db.logActivity({ listenerId: null, username, action: '2FA_RECOVERY_CODE_USED', path: `${rest.length} left`, success: true });
  return true;
}

/** New recovery codes for a user with two-factor sign-in on; takes a current code. null: wrong code. */
export function renewRecoveryCodes(db: DatabaseManager, username: string, code: unknown): string[] | null {
  const user = db.getUser(username);
  if (!user?.totpEnabled || checkSecondFactor(db, user, code) !== 'ok') return null;
  return issueRecoveryCodes(db, username);
}

// ── who must use it ─────────────────────────────────────────────────────────

/** Setting `requireTwoFactor`: nobody, everyone who may use the admin GUI, or every user. */
export type TwoFactorPolicy = 'off' | 'gui' | 'all';

export function twoFactorPolicy(db: Pick<DatabaseManager, 'getSetting'>): TwoFactorPolicy {
  const value = db.getSetting('requireTwoFactor');
  return value === 'gui' || value === 'all' ? value : 'off';
}

/** Must this user use two-factor sign-in (server setting, or one of their groups)? */
export function twoFactorRequired(db: DatabaseManager, user: User): boolean {
  const policy = twoFactorPolicy(db);
  if (policy === 'all' || (policy === 'gui' && user.guiEnabled)) return true;
  // (test doubles may have no groups)
  return !!user.id && typeof (db as Partial<DatabaseManager>).getUserGroups === 'function'
    && (db.getUserGroups(user.id) || []).some(g => g.requireTwoFactor);
}

/**
 * Must they set it up before going on? Not after a single sign-on: there
 * multi-factor sign-in is up to the identity provider.
 */
export function mustSetUpTwoFactor(db: DatabaseManager, user: User, session: { sso?: boolean } = {}): boolean {
  return !session.sso && !user.totpEnabled && twoFactorRequired(db, user);
}

export const TWO_FACTOR_SETUP_REQUIRED = 'Set up two-factor sign-in to continue';

/** Check the second factor (a code from the app, or a recovery code) for a user who already passed the password check. */
export function checkSecondFactor(db: DatabaseManager, user: User, code: unknown): SecondFactorResult {
  if (!user.totpEnabled || !user.totpSecret) return 'ok';
  if (code === undefined || code === null || String(code).trim() === '') return 'required';
  const recovery = normalizeRecovery(code);
  if (RECOVERY_CODE.test(recovery)) return useRecoveryCode(db, user.username, recovery) ? 'ok' : 'invalid';
  return replayGuard(db).check(user.username, user.totpSecret, code) ? 'ok' : 'invalid';
}

export interface TotpSetup {
  secret: string;
  otpauthUrl: string;
  qrSvg: string;
}

/**
 * Setup while two-factor sign-in is on would let anyone holding a session
 * (no code needed) replace the user's authenticator with their own: it must
 * be turned off first, which takes a current code.
 */
/** A conflict (HTTP 409) for the REST API, see service-errors.ts. */
export class TotpAlreadyEnabledError extends ConflictError {
  constructor() {
    super('Two-factor sign-in is already on. Turn it off first (with a code from your app) to set up a new authenticator.');
  }
}

/** Start (or restart) setup: a new pending secret the user must confirm. */
export async function beginTotpSetup(db: DatabaseManager, username: string): Promise<TotpSetup> {
  if (db.getUser(username)?.totpEnabled) throw new TotpAlreadyEnabledError();
  const secret = generateTotpSecret();
  db.updateUser(username, { totpPendingSecret: secret });
  const url = otpauthUrl(secret, username);
  return { secret, otpauthUrl: url, qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1 }) };
}

/** Confirm setup with a code from the authenticator app: the recovery codes (shown once), or null when the code is wrong. */
export function confirmTotpSetup(db: DatabaseManager, username: string, code: unknown): string[] | null {
  const user = db.getUser(username);
  if (!user?.totpPendingSecret) return null;
  if (user.totpEnabled) throw new TotpAlreadyEnabledError();
  if (verifyTotp(user.totpPendingSecret, code) === null) return null;
  db.updateUser(username, { totpSecret: user.totpPendingSecret, totpPendingSecret: null, totpEnabled: true });
  // the confirmation code may not be reused to sign in
  replayGuard(db).check(username, user.totpPendingSecret, code);
  return issueRecoveryCodes(db, username);
}

/** Refused: the administrator requires two-factor sign-in. */
export class TwoFactorRequiredError extends ConflictError {
  constructor() {
    super('Your administrator requires two-factor sign-in, so it cannot be turned off');
  }
}

/** Turn 2FA off; requires a current code when it is on. */
export function disableTotp(db: DatabaseManager, username: string, code: unknown): boolean {
  const user = db.getUser(username);
  if (!user) return false;
  if (user.totpEnabled && twoFactorRequired(db, user)) throw new TwoFactorRequiredError();
  if (user.totpEnabled && checkSecondFactor(db, user, code) !== 'ok') return false;
  db.updateUser(username, { totpEnabled: false });
  return true;
}

/** Never send password hashes, TOTP secrets or recovery codes to a client. */
export function publicUser<T extends Partial<User>>(user: T): Omit<T, 'password' | 'totpSecret' | 'totpPendingSecret' | 'recoveryCodes'> {
  const { password: _p, totpSecret: _s, totpPendingSecret: _ps, recoveryCodes: _rc, ...rest } = user;
  return rest;
}
