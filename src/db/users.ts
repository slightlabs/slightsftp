/** The configuration database: users, their folders, listeners and listener permissions (see db/core.ts for the layers). */
import { assertCloudTarget } from '../cloud-storage';
import { User, VirtualPath, Permission, Listener } from '../types';
import { hashPassword, timingDummyHash, verifyPasswordHash, verifyPasswordHashAsync } from '../password';
import { normalizeTlsMode } from './core';
import { Columns, SqlValue, rowObject } from '../sqlite';
import { RecordStore } from './records';

/** The stored list of recovery code hashes (JSON). */
function parseCodes(stored: unknown): string[] {
  if (typeof stored !== 'string' || !stored) return [];
  try {
    const list: unknown = JSON.parse(stored);
    return Array.isArray(list) ? list.filter((c): c is string => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

export abstract class UserStore extends RecordStore {
  // User operations
  createUser(user: User): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const hashedPassword = user.password ? this.hashPassword(user.password) : null;
    this.detachTrash(user.username); // left by an account deleted before deleteUser did this
    this.db.run(`
      INSERT INTO users (username, password, passwordEnabled, publicKey, guiEnabled, mustChangePassword, portalEnabled, allowedIps, quotaBytes, uploadLimitKBps, downloadLimitKBps, authSource, guiRole, disabled, expiresAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      user.username,
      hashedPassword,
      user.passwordEnabled ? 1 : 0,
      user.publicKey || null,
      user.guiEnabled ? 1 : 0,
      user.mustChangePassword ? 1 : 0,
      user.portalEnabled ? 1 : 0,
      user.allowedIps || null,
      user.quotaBytes || null,
      user.uploadLimitKBps || null,
      user.downloadLimitKBps || null,
      user.authSource === 'ldap' ? 'ldap' : 'local',
      user.guiRole === 'viewer' ? 'viewer' : 'admin',
      user.disabled ? 1 : 0,
      user.expiresAt || null
    ]);
    
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  /**
   * Deleted files of an account that is gone: administrators can still restore
   * them, but a later account with the same name must not get at them.
   */
  private detachTrash(username: string): void {
    this.db!.run('UPDATE trash_items SET username = ? WHERE username = ?', [`${username} (deleted account)`, username]);
  }

  getUser(username: string): User | undefined {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM users WHERE username = ?', [username]);
    if (result.length === 0 || result[0].values.length === 0) return undefined;
    
    return this.mapUserFromRow(result[0].columns, result[0].values[0]);
  }

  getAllUsers(): User[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM users');
    if (result.length === 0) return [];
    
    return result[0].values.map(row => this.mapUserFromRow(result[0].columns, row));
  }

  updateUser(username: string, user: Partial<User>): void {
    if (!this.db) throw new Error('Database not initialized');
    
    const updates: string[] = [];
    const values: unknown[] = [];

    if (user.password !== undefined) {
      updates.push('password = ?');
      values.push(user.password ? this.hashPassword(user.password) : null);
    }
    if (user.passwordEnabled !== undefined) {
      updates.push('passwordEnabled = ?');
      values.push(user.passwordEnabled ? 1 : 0);
    }
    if (user.publicKey !== undefined) {
      updates.push('publicKey = ?');
      values.push(user.publicKey || null);
    }
    if (user.guiEnabled !== undefined) {
      updates.push('guiEnabled = ?');
      values.push(user.guiEnabled ? 1 : 0);
    }
    if (user.mustChangePassword !== undefined) {
      updates.push('mustChangePassword = ?');
      values.push(user.mustChangePassword ? 1 : 0);
    }
    if (user.portalEnabled !== undefined) {
      updates.push('portalEnabled = ?');
      values.push(user.portalEnabled ? 1 : 0);
    }
    if (user.allowedIps !== undefined) {
      updates.push('allowedIps = ?');
      values.push(user.allowedIps || null);
    }
    if (user.quotaBytes !== undefined) {
      updates.push('quotaBytes = ?');
      values.push(user.quotaBytes || null);
    }
    if (user.uploadLimitKBps !== undefined) {
      updates.push('uploadLimitKBps = ?');
      values.push(user.uploadLimitKBps || null);
    }
    if (user.downloadLimitKBps !== undefined) {
      updates.push('downloadLimitKBps = ?');
      values.push(user.downloadLimitKBps || null);
    }
    if (user.guiRole !== undefined) {
      updates.push('guiRole = ?');
      values.push(user.guiRole === 'viewer' ? 'viewer' : 'admin');
    }
    if (user.authSource !== undefined) {
      updates.push('authSource = ?');
      values.push(user.authSource === 'ldap' ? 'ldap' : 'local');
    }
    if (user.disabled !== undefined) {
      updates.push('disabled = ?');
      values.push(user.disabled ? 1 : 0);
    }
    if (user.expiresAt !== undefined) {
      updates.push('expiresAt = ?');
      values.push(user.expiresAt || null);
    }
    if (user.recoveryCodes !== undefined) {
      updates.push('recoveryCodes = ?');
      values.push(user.recoveryCodes.length ? JSON.stringify(user.recoveryCodes) : null);
    }
    if (user.totpPendingSecret !== undefined) {
      updates.push('totpPendingSecret = ?');
      values.push(this.seal(user.totpPendingSecret) || null);
    }
    if (user.totpSecret !== undefined) {
      updates.push('totpSecret = ?');
      values.push(this.seal(user.totpSecret) || null);
    }
    if (user.totpEnabled !== undefined) {
      updates.push('totpEnabled = ?');
      values.push(user.totpEnabled ? 1 : 0);
      if (!user.totpEnabled) {
        // turning 2FA off always forgets the secret and the recovery codes
        updates.push('totpSecret = NULL', 'totpPendingSecret = NULL', 'recoveryCodes = NULL');
      }
    }

    if (updates.length === 0) return;

    values.push(username);
    this.db.run(`UPDATE users SET ${updates.join(', ')} WHERE username = ?`, values);
  }

  /**
   * Delete a user and everything that grants access as them. Done explicitly:
   * sql.js turns foreign keys off when it exports the database, so ON DELETE
   * CASCADE does not run on saved databases, and API tokens / share links are
   * keyed by user name: a later account with the same name must not inherit them.
   */
  deleteUser(username: string): void {
    if (!this.db) throw new Error('Database not initialized');
    const user = this.getUser(username);
    const db = this.db;
    // all or nothing: never a user without their tokens revoked
    db.transaction(() => {
      if (user?.id !== undefined) {
        for (const table of ['virtual_paths', 'permissions', 'user_listeners', 'group_members']) {
          db.run(`DELETE FROM ${table} WHERE userId = ?`, [user.id]);
        }
      }
      db.run('DELETE FROM api_tokens WHERE username = ?', [username]);
      db.run('DELETE FROM shares WHERE owner = ?', [username]);
      db.run('DELETE FROM web_sessions WHERE username = ?', [username]);
      this.detachTrash(username);
      db.run('DELETE FROM users WHERE username = ?', [username]);
    });
  }

  /**
   * Protocol (SFTP/FTP) password authentication: requires password auth to be
   * enabled for the user.
   */
  verifyPassword(username: string, password: string): boolean {
    const user = this.getUser(username);
    if (!user || !user.passwordEnabled) return false;
    return this.checkPassword(username, password);
  }

  /**
   * Check a user's password (used by GUI logins too). Legacy unsalted hashes are
   * transparently upgraded to scrypt on success.
   */
  checkPassword(username: string, password: string): boolean {
    if (!this.db) throw new Error('Database not initialized');
    const user = this.getUser(username);
    if (!user || !user.password) return false;

    const { valid, needsRehash } = verifyPasswordHash(user.password, password);
    if (valid && needsRehash) {
      this.db.run('UPDATE users SET password = ? WHERE username = ?', [hashPassword(password), username]);
    }
    return valid;
  }

  /** checkPassword without blocking the event loop (all login paths use this). */
  async checkPasswordAsync(username: string, password: string): Promise<boolean> {
    if (!this.db) throw new Error('Database not initialized');
    const user = this.getUser(username);
    if (!user || !user.password) {
      await verifyPasswordHashAsync(timingDummyHash(), password || 'x');
      return false;
    }
    const { valid, needsRehash } = await verifyPasswordHashAsync(user.password, password);
    if (valid && needsRehash && this.db) {
      this.db.run('UPDATE users SET password = ? WHERE username = ?', [hashPassword(password), username]);
    }
    return valid;
  }

  // Virtual path operations
  addVirtualPath(vpath: VirtualPath): number {
    if (!this.db) throw new Error('Database not initialized');
    assertCloudTarget(this, vpath.localPath);
    
    this.db.run(`
      INSERT INTO virtual_paths (userId, virtualPath, localPath, canRead, canWrite, canAppend, canDelete, canList, canCreateDir, canRename, applyToSubdirs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [vpath.userId, vpath.virtualPath, vpath.localPath, 
        vpath.canRead !== false ? 1 : 0,
        vpath.canWrite !== false ? 1 : 0,
        vpath.canAppend !== false ? 1 : 0,
        vpath.canDelete || false ? 1 : 0,
        vpath.canList !== false ? 1 : 0,
        vpath.canCreateDir || false ? 1 : 0,
        vpath.canRename || false ? 1 : 0,
        vpath.applyToSubdirs !== false ? 1 : 0]);
    
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  getVirtualPaths(userId: number): VirtualPath[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM virtual_paths WHERE userId = ?', [userId]);
    if (result.length === 0) return [];
    
    return result[0].values.map(row => ({
      id: row[0] as number,
      userId: row[1] as number,
      virtualPath: row[2] as string,
      localPath: row[3] as string,
      canRead: (row[4] as number) === 1,
      canWrite: (row[5] as number) === 1,
      canAppend: (row[6] as number) === 1,
      canDelete: (row[7] as number) === 1,
      canList: (row[8] as number) === 1,
      canCreateDir: (row[9] as number) === 1,
      canRename: (row[10] as number) === 1,
      applyToSubdirs: (row[11] as number) === 1
    }));
  }

  updateVirtualPath(vpath: VirtualPath): void {
    if (!this.db) throw new Error('Database not initialized');
    if (!vpath.id) throw new Error('Virtual path ID is required');
    assertCloudTarget(this, vpath.localPath);
    
    this.db.run(`
      UPDATE virtual_paths 
      SET virtualPath = ?, localPath = ?, canRead = ?, canWrite = ?, canAppend = ?, 
          canDelete = ?, canList = ?, canCreateDir = ?, canRename = ?, applyToSubdirs = ?
      WHERE id = ?
    `, [vpath.virtualPath, vpath.localPath,
        vpath.canRead !== false ? 1 : 0,
        vpath.canWrite !== false ? 1 : 0,
        vpath.canAppend !== false ? 1 : 0,
        vpath.canDelete || false ? 1 : 0,
        vpath.canList !== false ? 1 : 0,
        vpath.canCreateDir || false ? 1 : 0,
        vpath.canRename || false ? 1 : 0,
        vpath.applyToSubdirs !== false ? 1 : 0,
        vpath.id]);
  }

  deleteVirtualPath(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    
    this.db.run('DELETE FROM virtual_paths WHERE id = ?', [id]);
  }

  // Listener operations
  createListener(listener: Listener): number {
    if (!this.db) throw new Error('Database not initialized');
    
    this.db.run(`
      INSERT INTO listeners (name, protocol, bindingIp, port, enabled, tlsMode)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [
      listener.name,
      listener.protocol,
      listener.bindingIp,
      listener.port,
      listener.enabled ? 1 : 0,
      normalizeTlsMode(listener.tlsMode)
    ]);
    
    const result = this.db.exec('SELECT last_insert_rowid() as id');
    return result[0].values[0][0] as number;
  }

  getListener(id: number): Listener | undefined {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM listeners WHERE id = ?', [id]);
    if (result.length === 0 || result[0].values.length === 0) return undefined;
    
    return this.mapListenerFromRow(result[0].columns, result[0].values[0]);
  }

  getAllListeners(): Listener[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM listeners');
    if (result.length === 0) return [];
    
    return result[0].values.map(row => this.mapListenerFromRow(result[0].columns, row));
  }

  updateListener(id: number, listener: Partial<Listener>): void {
    if (!this.db) throw new Error('Database not initialized');
    
    const updates: string[] = [];
    const values: unknown[] = [];

    if (listener.name !== undefined) {
      updates.push('name = ?');
      values.push(listener.name);
    }
    if (listener.protocol !== undefined) {
      updates.push('protocol = ?');
      values.push(listener.protocol);
    }
    if (listener.bindingIp !== undefined) {
      updates.push('bindingIp = ?');
      values.push(listener.bindingIp);
    }
    if (listener.port !== undefined) {
      updates.push('port = ?');
      values.push(listener.port);
    }
    if (listener.enabled !== undefined) {
      updates.push('enabled = ?');
      values.push(listener.enabled ? 1 : 0);
    }
    if (listener.tlsMode !== undefined) {
      updates.push('tlsMode = ?');
      values.push(normalizeTlsMode(listener.tlsMode));
    }

    if (updates.length === 0) return;

    values.push(id);
    this.db.run(`UPDATE listeners SET ${updates.join(', ')} WHERE id = ?`, values);
  }

  deleteListener(id: number): void {
    if (!this.db) throw new Error('Database not initialized');
    
    // explicit for the same reason as deleteUser; the activity log keeps its history
    const db = this.db;
    db.transaction(() => {
      db.run('DELETE FROM permissions WHERE listenerId = ?', [id]);
      db.run('DELETE FROM user_listeners WHERE listenerId = ?', [id]);
      db.run('DELETE FROM group_permissions WHERE listenerId = ?', [id]);
      db.run('DELETE FROM group_listeners WHERE listenerId = ?', [id]);
      db.run('DELETE FROM listeners WHERE id = ?', [id]);
    });
  }

  // Permission operations
  setPermission(permission: Permission): void {
    if (!this.db) throw new Error('Database not initialized');
    
    // Check if exists
    const existing = this.db.exec(
      'SELECT id FROM permissions WHERE userId = ? AND listenerId = ?',
      [permission.userId, permission.listenerId]
    );

    if (existing.length > 0 && existing[0].values.length > 0) {
      // Update
      this.db.run(`
        UPDATE permissions SET
          canRead = ?, canCreate = ?, canEdit = ?, canAppend = ?, canDelete = ?,
          canList = ?, canCreateDir = ?, canRename = ?
        WHERE userId = ? AND listenerId = ?
      `, [
        permission.canRead ? 1 : 0,
        permission.canCreate ? 1 : 0,
        permission.canEdit ? 1 : 0,
        permission.canAppend ? 1 : 0,
        permission.canDelete ? 1 : 0,
        permission.canList ? 1 : 0,
        permission.canCreateDir ? 1 : 0,
        permission.canRename ? 1 : 0,
        permission.userId,
        permission.listenerId
      ]);
    } else {
      // Insert
      this.db.run(`
        INSERT INTO permissions (userId, listenerId, canRead, canCreate, canEdit, canAppend, canDelete, canList, canCreateDir, canRename)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        permission.userId,
        permission.listenerId,
        permission.canRead ? 1 : 0,
        permission.canCreate ? 1 : 0,
        permission.canEdit ? 1 : 0,
        permission.canAppend ? 1 : 0,
        permission.canDelete ? 1 : 0,
        permission.canList ? 1 : 0,
        permission.canCreateDir ? 1 : 0,
        permission.canRename ? 1 : 0
      ]);
    }
    
  }

  getPermission(userId: number, listenerId: number): Permission | undefined {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec(
      'SELECT * FROM permissions WHERE userId = ? AND listenerId = ?',
      [userId, listenerId]
    );
    
    if (result.length === 0 || result[0].values.length === 0) return undefined;
    
    return this.mapPermissionFromRow(result[0].columns, result[0].values[0]);
  }

  getUserPermissions(userId: number): Permission[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT * FROM permissions WHERE userId = ?', [userId]);
    if (result.length === 0) return [];
    
    return result[0].values.map(row => this.mapPermissionFromRow(result[0].columns, row));
  }

  /** Run fn in one transaction (several changes written together, or none). */
  transactionally<T>(fn: () => T): T {
    return this.requireDb().transaction(fn);
  }

  // User-Listener association
  subscribeUserToListener(userId: number, listenerId: number): void {
    if (!this.db) throw new Error('Database not initialized');
    
    // Check if exists
    const existing = this.db.exec(
      'SELECT id FROM user_listeners WHERE userId = ? AND listenerId = ?',
      [userId, listenerId]
    );

    if (existing.length === 0 || existing[0].values.length === 0) {
      this.db.run(`
        INSERT INTO user_listeners (userId, listenerId)
        VALUES (?, ?)
      `, [userId, listenerId]);
    }
  }

  unsubscribeUserFromListener(userId: number, listenerId: number): void {
    if (!this.db) throw new Error('Database not initialized');
    
    this.db.run('DELETE FROM user_listeners WHERE userId = ? AND listenerId = ?', [userId, listenerId]);
  }

  getUserListeners(userId: number): number[] {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT listenerId FROM user_listeners WHERE userId = ?', [userId]);
    if (result.length === 0) return [];
    
    return result[0].values.map(row => row[0] as number);
  }

  /**
   * Replace a user's listener subscriptions, listener permissions and virtual
   * paths in one go (the "Edit User" dialog in the GUI).
   */
  replaceUserAccess(
    userId: number,
    listenerIds: number[],
    virtualPaths: Array<Partial<VirtualPath>>,
    permissions: Array<Partial<Permission>> = []
  ): void {
    const currentListeners = this.getUserListeners(userId);
    for (const listenerId of currentListeners) {
      if (!listenerIds.includes(listenerId)) {
        this.unsubscribeUserFromListener(userId, listenerId);
      }
    }
    for (const listenerId of listenerIds) {
      if (!currentListeners.includes(listenerId)) {
        this.subscribeUserToListener(userId, listenerId);
      }
    }

    for (const perm of permissions) {
      this.setPermission({ ...perm, userId } as Permission);
    }

    for (const vp of this.getVirtualPaths(userId)) {
      this.deleteVirtualPath(vp.id!);
    }
    for (const vp of virtualPaths) {
      this.addVirtualPath({
        userId,
        virtualPath: vp.virtualPath!,
        localPath: vp.localPath!,
        canRead: vp.canRead,
        canWrite: vp.canWrite,
        canAppend: vp.canAppend,
        canDelete: vp.canDelete,
        canList: vp.canList,
        canCreateDir: vp.canCreateDir,
        canRename: vp.canRename,
        applyToSubdirs: vp.applyToSubdirs
      } as VirtualPath);
    }
  }

  protected mapUserFromRow(columns: string[], row: SqlValue[]): User {
    const obj = rowObject<Columns<User>>(columns, row);
    
    return {
      id: obj.id,
      username: obj.username,
      password: obj.password,
      passwordEnabled: obj.passwordEnabled === 1,
      publicKey: obj.publicKey,
      guiEnabled: obj.guiEnabled === 1,
      mustChangePassword: obj.mustChangePassword === 1,
      portalEnabled: obj.portalEnabled === 1,
      allowedIps: obj.allowedIps || null,
      totpEnabled: obj.totpEnabled === 1,
      totpSecret: this.unseal(obj.totpSecret, 'a two-factor secret') || null,
      totpPendingSecret: this.unseal(obj.totpPendingSecret, 'a two-factor secret') || null,
      quotaBytes: obj.quotaBytes || null,
      uploadLimitKBps: obj.uploadLimitKBps || null,
      downloadLimitKBps: obj.downloadLimitKBps || null,
      authSource: obj.authSource === 'ldap' ? 'ldap' : 'local',
      guiRole: obj.guiRole === 'viewer' ? 'viewer' : 'admin',
      disabled: obj.disabled === 1,
      expiresAt: obj.expiresAt || null,
      recoveryCodes: parseCodes(obj.recoveryCodes),
      createdAt: obj.createdAt
    };
  }

  protected mapListenerFromRow(columns: string[], row: SqlValue[]): Listener {
    const obj = rowObject<Columns<Listener>>(columns, row);
    
    return {
      id: obj.id,
      name: obj.name,
      protocol: obj.protocol,
      bindingIp: obj.bindingIp,
      port: obj.port,
      enabled: obj.enabled === 1,
      tlsMode: normalizeTlsMode(obj.tlsMode),
      createdAt: obj.createdAt
    };
  }

  protected mapPermissionFromRow(columns: string[], row: SqlValue[]): Permission {
    const obj = rowObject<Columns<Permission>>(columns, row);
    
    return {
      id: obj.id,
      userId: obj.userId,
      listenerId: obj.listenerId,
      canRead: obj.canRead === 1,
      canCreate: obj.canCreate === 1,
      canEdit: obj.canEdit === 1,
      canAppend: obj.canAppend === 1,
      canDelete: obj.canDelete === 1,
      canList: obj.canList === 1,
      canCreateDir: obj.canCreateDir === 1,
      canRename: obj.canRename === 1
    };
  }
}
