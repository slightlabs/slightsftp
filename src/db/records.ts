/** The configuration database: API tokens, recycle bin, address bans, webhooks, cloud storage connections, share links (see db/core.ts for the layers). */
import { Share, Webhook, StorageConnection } from '../types';
import { isSealed } from '../secret-box';
import { Columns, rowObject } from '../sqlite';
import { SchemaStore } from './schema';

export abstract class RecordStore extends SchemaStore {
  // API tokens (only hashes are stored)
  addApiToken(t: { username: string; name: string; tokenHash: string; hint: string; expiresAt: string | null }): number {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('INSERT INTO api_tokens (username, name, tokenHash, hint, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)',
      [t.username, t.name, t.tokenHash, t.hint, new Date().toISOString(), t.expiresAt]);
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  listApiTokens(username?: string): Array<{ id: number; username: string; name: string; hint: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null }> {
    if (!this.db) throw new Error('Database not initialized');
    const cols = 'id, username, name, hint, createdAt, lastUsedAt, expiresAt';
    const result = username
      ? this.db.exec(`SELECT ${cols} FROM api_tokens WHERE username = ? ORDER BY id DESC`, [username])
      : this.db.exec(`SELECT ${cols} FROM api_tokens ORDER BY id DESC`);
    if (result.length === 0) return [];
    return result[0].values.map(row => {
      return rowObject(result[0].columns, row);
    });
  }

  findApiToken(tokenHash: string): { id: number; username: string; expiresAt: string | null } | undefined {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec('SELECT id, username, expiresAt FROM api_tokens WHERE tokenHash = ?', [tokenHash]);
    if (result.length === 0 || result[0].values.length === 0) return undefined;
    const [id, username, expiresAt] = result[0].values[0];
    return { id: id as number, username: username as string, expiresAt: expiresAt as string | null };
  }

  touchApiToken(id: number): void {
    if (!this.db) return;
    this.db.run('UPDATE api_tokens SET lastUsedAt = ? WHERE id = ?', [new Date().toISOString(), id]);
  }

  deleteApiToken(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM api_tokens WHERE id = ?', [id]);
  }

  // Recycle bin
  addTrashItem(item: { username: string; virtualPath: string; originalPath: string; trashPath: string; size: number }): number {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('INSERT INTO trash_items (username, virtualPath, originalPath, trashPath, size, deletedAt) VALUES (?, ?, ?, ?, ?, ?)',
      [item.username, item.virtualPath, item.originalPath, item.trashPath, item.size, new Date().toISOString()]);
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  listTrashItems(username?: string): Array<{ id: number; username: string; virtualPath: string; originalPath: string; trashPath: string; size: number; deletedAt: string }> {
    if (!this.db) throw new Error('Database not initialized');
    const result = username
      ? this.db.exec('SELECT * FROM trash_items WHERE username = ? ORDER BY id DESC', [username])
      : this.db.exec('SELECT * FROM trash_items ORDER BY id DESC');
    if (result.length === 0) return [];
    return result[0].values.map(row => {
      return rowObject(result[0].columns, row);
    });
  }

  getTrashItem(id: number) {
    return this.listTrashItems().find(i => i.id === id);
  }

  deleteTrashItem(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM trash_items WHERE id = ?', [id]);
  }

  // IP bans (brute-force protection)
  addIpBan(ban: { ip: string; reason: string; bannedAt: string; expiresAt: string }): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('INSERT OR REPLACE INTO ip_bans (ip, reason, bannedAt, expiresAt) VALUES (?, ?, ?, ?)', [ban.ip, ban.reason, ban.bannedAt, ban.expiresAt]);
  }

  getIpBan(ip: string): { ip: string; reason: string; bannedAt: string; expiresAt: string } | undefined {
    return this.listIpBans(ip)[0];
  }

  listIpBans(ip?: string): Array<{ ip: string; reason: string; bannedAt: string; expiresAt: string }> {
    if (!this.db) throw new Error('Database not initialized');
    const result = ip
      ? this.db.exec('SELECT ip, reason, bannedAt, expiresAt FROM ip_bans WHERE ip = ?', [ip])
      : this.db.exec('SELECT ip, reason, bannedAt, expiresAt FROM ip_bans ORDER BY bannedAt DESC');
    if (result.length === 0) return [];
    return result[0].values.map(([ip, reason, bannedAt, expiresAt]) => ({ ip: ip as string, reason: reason as string, bannedAt: bannedAt as string, expiresAt: expiresAt as string }));
  }

  deleteIpBan(ip: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM ip_bans WHERE ip = ?', [ip]);
  }

  // Webhooks
  createWebhook(hook: Webhook): number {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run(`
      INSERT INTO webhooks (name, url, events, format, usernameFilter, pathPrefix, secret, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [hook.name, hook.url, hook.events.join(','), hook.format || 'json', hook.usernameFilter ?? null, hook.pathPrefix ?? null, this.seal(hook.secret) ?? null, hook.enabled === false ? 0 : 1]);
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  updateWebhook(id: number, hook: Partial<Webhook>): void {
    if (!this.db) throw new Error('Database not initialized');
    const fields: Record<string, unknown> = {
      name: hook.name, url: hook.url, events: hook.events?.join(','), format: hook.format,
      usernameFilter: hook.usernameFilter, pathPrefix: hook.pathPrefix, secret: hook.secret === undefined ? undefined : (this.seal(hook.secret) ?? null),
      enabled: hook.enabled === undefined ? undefined : (hook.enabled ? 1 : 0),
    };
    const keys = Object.keys(fields).filter(k => fields[k] !== undefined);
    if (!keys.length) return;
    this.db.run(`UPDATE webhooks SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => fields[k]), id]);
  }

  deleteWebhook(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM webhooks WHERE id = ?', [id]);
  }

  getWebhook(id: number): Webhook | undefined {
    return this.queryWebhooks('SELECT * FROM webhooks WHERE id = ?', [id])[0];
  }

  listWebhooks(): Webhook[] {
    return this.queryWebhooks('SELECT * FROM webhooks ORDER BY id', []);
  }

  recordWebhookDelivery(id: number, status: string): void {
    if (!this.db) return;
    this.db.run('UPDATE webhooks SET lastStatus = ?, lastDeliveredAt = ? WHERE id = ?', [status, new Date().toISOString(), id]);
  }

  protected queryWebhooks(sql: string, params: unknown[]): Webhook[] {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec(sql, params);
    if (result.length === 0) return [];
    return result[0].values.map(row => {
      const obj = rowObject<Omit<Columns<Webhook>, 'events'> & { events: string | null }>(result[0].columns, row);
      const secret = this.unseal(obj.secret, `the signing secret of webhook ${obj.id}`);
      return { ...obj, secret, events: String(obj.events || '').split(',').filter(Boolean), enabled: obj.enabled === 1 } as Webhook;
    });
  }

  /** Every cloud:// local path used by a virtual path, of a user or of a group. */
  getCloudVirtualPathTargets(): string[] {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec(`
      SELECT localPath FROM virtual_paths WHERE localPath LIKE 'cloud://%'
      UNION SELECT localPath FROM group_virtual_paths WHERE localPath LIKE 'cloud://%'`);
    return result.length ? result[0].values.map(r => String(r[0])) : [];
  }

  // Cloud storage connections (config is JSON: bucket, credentials, ...)
  createStorageConnection(conn: StorageConnection): number {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('INSERT INTO storage_connections (name, type, config) VALUES (?, ?, ?)', [conn.name, conn.type, this.seal(JSON.stringify(conn.config || {})) as string]);
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  updateStorageConnection(id: number, conn: Partial<StorageConnection>): void {
    if (!this.db) throw new Error('Database not initialized');
    const fields: Record<string, unknown> = { name: conn.name, type: conn.type, config: conn.config === undefined ? undefined : this.seal(JSON.stringify(conn.config)) };
    const keys = Object.keys(fields).filter(k => fields[k] !== undefined);
    if (!keys.length) return;
    this.db.run(`UPDATE storage_connections SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => fields[k]), id]);
  }

  deleteStorageConnection(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('DELETE FROM storage_connections WHERE id = ?', [id]);
  }

  getStorageConnection(id: number): StorageConnection | undefined {
    return this.queryStorageConnections('SELECT * FROM storage_connections WHERE id = ?', [id])[0];
  }

  listStorageConnections(): StorageConnection[] {
    return this.queryStorageConnections('SELECT * FROM storage_connections ORDER BY id', []);
  }

  protected queryStorageConnections(sql: string, params: unknown[]): StorageConnection[] {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec(sql, params);
    if (result.length === 0) return [];
    return result[0].values.map(row => {
      const obj = rowObject<Omit<StorageConnection, 'config'> & { config: string | null }>(result[0].columns, row);
      let config = {};
      const raw = this.unseal(obj.config, `the credentials of storage connection ${obj.id}`);
      try { config = isSealed(raw) ? {} : JSON.parse(raw || '{}'); } catch { /* corrupt row: treat as empty */ }
      return { ...obj, config } as StorageConnection;
    });
  }

  // Share links
  createShare(share: Share): number {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run(`
      INSERT INTO shares (token, owner, type, virtualPath, passwordHash, expiresAt, maxDownloads)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [share.token, share.owner, share.type, share.virtualPath, share.passwordHash ?? null, share.expiresAt ?? null, share.maxDownloads ?? null]);
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  getShare(id: number): Share | undefined {
    return this.queryShares('SELECT * FROM shares WHERE id = ?', [id])[0];
  }

  getShareByToken(token: string): Share | undefined {
    return this.queryShares('SELECT * FROM shares WHERE token = ?', [token])[0];
  }

  /** All shares, or those created by `owner`, newest first. */
  listShares(owner?: string): Share[] {
    return owner
      ? this.queryShares('SELECT * FROM shares WHERE owner = ? ORDER BY id DESC', [owner])
      : this.queryShares('SELECT * FROM shares ORDER BY id DESC', []);
  }

  revokeShare(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('UPDATE shares SET revoked = 1 WHERE id = ?', [id]);
  }

  recordShareDownload(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('UPDATE shares SET downloadCount = downloadCount + 1 WHERE id = ?', [id]);
  }

  /**
   * Count one download of a share if its download limit allows it, in one
   * statement, so two downloads at the same moment cannot both take the last one.
   * Returns false when the limit is already reached.
   */
  claimShareDownload(id: number): boolean {
    if (!this.db) throw new Error('Database not initialized');
    const changed = this.db.runChanges(
      'UPDATE shares SET downloadCount = downloadCount + 1 WHERE id = ? AND (maxDownloads IS NULL OR maxDownloads <= 0 OR downloadCount < maxDownloads)', [id]);
    return changed > 0;
  }

  protected queryShares(sql: string, params: unknown[]): Share[] {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec(sql, params);
    if (result.length === 0) return [];
    return result[0].values.map(row => {
      const obj = rowObject<Columns<Share>>(result[0].columns, row);
      return { ...obj, revoked: obj.revoked === 1 };
    });
  }

  getListenerUsers(listenerId: number): number[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT userId FROM user_listeners WHERE listenerId = ?', [listenerId]);
    if (result.length === 0) return [];
    
    return result[0].values.map(row => row[0] as number);
  }
}
