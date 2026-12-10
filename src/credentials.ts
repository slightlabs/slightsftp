/**
 * One place that decides whether a password is right, for local users
 * (salted hash in the database) and directory users (LDAP / AD).
 *
 * Both local (scrypt on the thread pool) and directory checks return a Promise.
 */
import { DatabaseManager } from './database';
import { ldapVerify, readLdapSettings } from './ldap-auth';
import { DEFAULT_ADMIN_PASSWORD } from './password';
import { User } from './types';

export function isDirectoryUser(user: Pick<User, 'authSource'> | undefined | null): boolean {
  return user?.authSource === 'ldap';
}

/**
 * @param protocol true for SFTP / FTP logins, which also require password
 *                 authentication to be enabled for the user, and where the published
 *                 default password never works (those clients cannot change it)
 */
export function verifyUserPassword(db: DatabaseManager, user: User, password: string, protocol = false): boolean | Promise<boolean> {
  if (protocol && !user.passwordEnabled) return false;
  if (isDirectoryUser(user)) return ldapVerify(readLdapSettings(db), user.username, password);
  // async scrypt: a flood of login attempts must not stall transfers and the GUI
  if (typeof (db as Partial<DatabaseManager>).checkPasswordAsync !== 'function') {
    // test doubles without the async method
    return protocol
      ? db.verifyPassword(user.username, password) && password !== DEFAULT_ADMIN_PASSWORD
      : db.checkPassword(user.username, password);
  }
  // the password is always checked, so the answer takes equally long whatever was tried
  const matches = db.checkPasswordAsync(user.username, password);
  return protocol ? matches.then(ok => ok && password !== DEFAULT_ADMIN_PASSWORD) : matches;
}
