/**
 * The first administrator. A fresh install gets one `admin` account, exactly
 * once: an operator who deletes or renames it must not get it back on the next
 * restart.
 *
 * Its password is SLIGHTSFTP_ADMIN_PASSWORD when that is set, otherwise a random
 * one kept in initial-admin-password.txt next to config.db until the admin has
 * chosen their own. (Versions before 1.15.2 used the published `admin123`.)
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import logger from './logger';
import { validateNewPassword } from './password';

export const DEFAULT_ADMIN_SEEDED = 'defaultAdminSeeded';
export const INITIAL_PASSWORD_FILE = 'initial-admin-password.txt';

/** Letters and digits that cannot be mistaken for one another (no 0/O, 1/l/I). */
const PASSWORD_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const PASSWORD_LENGTH = 16;

export function generatePassword(): string {
  return Array.from({ length: PASSWORD_LENGTH }, () => PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)]).join('');
}

/** Where the generated password is kept; null for an in-memory database. */
export function initialPasswordFile(db: DatabaseManager): string | null {
  return db.filePath === ':memory:' ? null : path.join(path.dirname(path.resolve(db.filePath)), INITIAL_PASSWORD_FILE);
}

/**
 * The generated password of an `admin` who has not signed in yet, else null.
 * Once the password has been changed the file is deleted.
 */
export function readInitialPassword(db: DatabaseManager): string | null {
  const file = initialPasswordFile(db);
  if (!file || !fs.existsSync(file)) return null;
  if (!db.getUser('admin')?.mustChangePassword) {
    fs.rmSync(file, { force: true });
    return null;
  }
  return fs.readFileSync(file, 'utf8').trim() || null;
}

/**
 * True when the default admin should be created now: never seeded before and
 * the database has no users. Existing installs (users present) are marked as
 * seeded so a later deletion of `admin` is permanent.
 */
export function shouldSeedDefaultAdmin(db: DatabaseManager): boolean {
  if (db.getSetting(DEFAULT_ADMIN_SEEDED) === 'true') return false;
  if (db.getAllUsers().length > 0) {
    db.setSetting(DEFAULT_ADMIN_SEEDED, 'true');
    return false;
  }
  return true;
}

/** Create the default admin if this is a fresh install; returns its id, or null. */
export function seedDefaultAdmin(db: DatabaseManager, env: NodeJS.ProcessEnv = process.env): number | null {
  if (!shouldSeedDefaultAdmin(db)) return null;

  let chosen = env.SLIGHTSFTP_ADMIN_PASSWORD || '';
  const problem = chosen ? validateNewPassword(chosen) : null;
  if (problem) {
    logger.warn(`SLIGHTSFTP_ADMIN_PASSWORD is not used, a password was generated instead: ${problem}`);
    chosen = '';
  }
  const password = chosen || generatePassword();

  // written before the account exists: an unwritable folder must stop the start,
  // not leave an account whose password nobody knows
  const file = initialPasswordFile(db);
  if (!chosen && file) {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, password + '\n', { mode: 0o600, flag: 'wx' });
  }

  const id = db.createUser({
    username: 'admin',
    password,
    passwordEnabled: true,
    publicKey: '',
    guiEnabled: true,
    mustChangePassword: !chosen,
  });
  db.setSetting(DEFAULT_ADMIN_SEEDED, 'true');
  return id;
}
