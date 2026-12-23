/**
 * May an account be used at all? One rule for every way in: SFTP, FTP, WebDAV,
 * the web GUI, API tokens, the file portal, single sign-on, the desktop app and
 * the share links the user created. An administrator can turn an account off,
 * or let it end on a date; its settings and files stay.
 */
import { userIpAllowed } from './login-guard';
import { User } from './types';

type StatusFields = Pick<User, 'disabled' | 'expiresAt'>;

/** Why the account cannot be used now, or null. */
export function accountProblem(user: StatusFields, now = Date.now()): 'disabled' | 'expired' | null {
  if (user.disabled) return 'disabled';
  if (user.expiresAt && Date.parse(user.expiresAt) <= now) return 'expired';
  return null;
}

export function accountActive(user: StatusFields, now = Date.now()): boolean {
  return accountProblem(user, now) === null;
}

/** The account is active, and `ip` is an address its owner may use it from. */
export function maySignIn(user: StatusFields & { allowedIps?: string | null }, ip: string | undefined | null): boolean {
  return accountActive(user) && userIpAllowed(user, ip);
}

/** For the activity log. */
export function signInRefusal(user: StatusFields): string {
  const problem = accountProblem(user);
  return problem === 'disabled' ? 'Account turned off' : problem === 'expired' ? 'Account expired' : 'IP not allowed';
}

/** Told only to someone who knew the password. */
export function accountProblemMessage(user: StatusFields): string | null {
  const problem = accountProblem(user);
  if (!problem) return null;
  return problem === 'disabled' ? 'This account is turned off. Ask your administrator.' : 'This account has expired. Ask your administrator.';
}

/**
 * An expiry from a form or the REST API: a time (ISO 8601), or a date, which
 * is the last day the account works (server time). Empty: never expires.
 */
export function cleanExpiry(value: unknown): string | null {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  let time: Date;
  if (day) {
    const [y, m, d] = day.slice(1).map(Number);
    time = new Date(y, m - 1, d, 23, 59, 59, 999);
    if (time.getMonth() !== m - 1 || time.getDate() !== d) throw new Error('The expiry date is not valid');
  } else {
    if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) throw new Error('The expiry date is not valid');
    time = new Date(text);
  }
  if (Number.isNaN(time.getTime())) throw new Error('The expiry date is not valid');
  return time.toISOString();
}
