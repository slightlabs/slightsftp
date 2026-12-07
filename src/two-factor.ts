/**
 * Two-factor sign-in (TOTP) shared by the desktop app, the web admin GUI and
 * the file portal: self-service setup, verification with replay protection,
 * and safe user objects for clients.
 */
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

/** Check the second factor for a user who already passed the password check. */
export function checkSecondFactor(db: DatabaseManager, user: User, code: unknown): SecondFactorResult {
  if (!user.totpEnabled || !user.totpSecret) return 'ok';
  if (code === undefined || code === null || String(code).trim() === '') return 'required';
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

/** Confirm setup with a code from the authenticator app. */
export function confirmTotpSetup(db: DatabaseManager, username: string, code: unknown): boolean {
  const user = db.getUser(username);
  if (!user?.totpPendingSecret) return false;
  if (user.totpEnabled) throw new TotpAlreadyEnabledError();
  if (verifyTotp(user.totpPendingSecret, code) === null) return false;
  db.updateUser(username, { totpSecret: user.totpPendingSecret, totpPendingSecret: null, totpEnabled: true });
  // the confirmation code may not be reused to sign in
  replayGuard(db).check(username, user.totpPendingSecret, code);
  return true;
}

/** Turn 2FA off; requires a current code when it is on. */
export function disableTotp(db: DatabaseManager, username: string, code: unknown): boolean {
  const user = db.getUser(username);
  if (!user) return false;
  if (user.totpEnabled && checkSecondFactor(db, user, code) !== 'ok') return false;
  db.updateUser(username, { totpEnabled: false });
  return true;
}

/** Never send password hashes or TOTP secrets to a client. */
export function publicUser<T extends Partial<User>>(user: T): Omit<T, 'password' | 'totpSecret' | 'totpPendingSecret'> {
  const { password: _p, totpSecret: _s, totpPendingSecret: _ps, ...rest } = user;
  return rest;
}
