/** The configuration database: web GUI and file portal sign-in sessions (see db/core.ts for the layers). */
import { StoredSession } from './core';
import { ActivityStore } from './activity';

export abstract class WebSessionStore extends ActivityStore {
  // Sign-in sessions (web GUI and portal)
  createSession(session: StoredSession): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('INSERT OR REPLACE INTO web_sessions (tokenHash, kind, username, createdAt, mustChangePassword, sso) VALUES (?, ?, ?, ?, ?, ?)',
      [session.tokenHash, session.kind, session.username, session.createdAt, session.mustChangePassword ? 1 : 0, session.sso ? 1 : 0]);
  }

  getSession(kind: StoredSession['kind'], tokenHash: string): StoredSession | undefined {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec('SELECT tokenHash, kind, username, createdAt, mustChangePassword, sso FROM web_sessions WHERE tokenHash = ? AND kind = ?', [tokenHash, kind]);
    if (!result.length) return undefined;
    const [hash, k, username, createdAt, mustChange, sso] = result[0].values[0];
    return { tokenHash: String(hash), kind: k as StoredSession['kind'], username: String(username), createdAt: Number(createdAt), mustChangePassword: mustChange === 1, sso: sso === 1 };
  }

  updateSession(kind: StoredSession['kind'], tokenHash: string, fields: { mustChangePassword: boolean }): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('UPDATE web_sessions SET mustChangePassword = ? WHERE tokenHash = ? AND kind = ?', [fields.mustChangePassword ? 1 : 0, tokenHash, kind]);
  }

  deleteSession(kind: StoredSession['kind'], tokenHash: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM web_sessions WHERE tokenHash = ? AND kind = ?', [tokenHash, kind]);
  }

  deleteSessionsForUser(kind: StoredSession['kind'], username: string, exceptTokenHash?: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM web_sessions WHERE kind = ? AND username = ? AND tokenHash != ?', [kind, username, exceptTokenHash ?? '']);
  }

  deleteSessionsBefore(kind: StoredSession['kind'], createdBefore: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM web_sessions WHERE kind = ? AND createdAt < ?', [kind, createdBefore]);
  }
}
