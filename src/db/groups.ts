/** The configuration database: user groups, and each user's effective access (own plus groups') (see db/core.ts for the layers). */
import { assertCloudTarget } from '../cloud-storage';
import { VirtualPath, Permission, UserGroup, GroupVirtualPath, GroupPermission } from '../types';
import { PERMISSION_FLAGS, VPATH_FLAGS, vpathFlagValues, normalizeVirtual } from './core';
import { UserStore } from './users';

export abstract class GroupStore extends UserStore {
  protected static cleanGroupName(name: unknown): string {
    const value = typeof name === 'string' ? name.trim() : '';
    if (!value) throw new Error('Group name is required');
    if (value.length > 64) throw new Error('Group name is too long (64 characters at most)');
    if (/[\u0000-\u001f]/.test(value)) throw new Error('Group name contains control characters');
    return value;
  }

  protected groupNameTaken(name: string, exceptId?: number): boolean {
    const rows = this.requireDb().exec('SELECT id FROM user_groups WHERE name = ? COLLATE NOCASE', [name]);
    return !!rows.length && rows[0].values.some(r => r[0] !== exceptId);
  }

  createGroup(group: { name: string; description?: string | null; requireTwoFactor?: boolean }): number {
    const db = this.requireDb();
    const name = GroupStore.cleanGroupName(group.name);
    if (this.groupNameTaken(name)) throw new Error(`A group named "${name}" already exists`);
    db.run('INSERT INTO user_groups (name, description, requireTwoFactor) VALUES (?, ?, ?)', [name, group.description?.trim() || null, group.requireTwoFactor ? 1 : 0]);
    return db.exec('SELECT last_insert_rowid()')[0].values[0][0] as number;
  }

  updateGroup(id: number, changes: { name?: string; description?: string | null; requireTwoFactor?: boolean }): void {
    const db = this.requireDb();
    if (!this.getGroup(id)) throw new Error('Group not found');
    if (changes.name !== undefined) {
      const name = GroupStore.cleanGroupName(changes.name);
      if (this.groupNameTaken(name, id)) throw new Error(`A group named "${name}" already exists`);
      db.run('UPDATE user_groups SET name = ? WHERE id = ?', [name, id]);
    }
    if (changes.description !== undefined) {
      db.run('UPDATE user_groups SET description = ? WHERE id = ?', [changes.description?.trim() || null, id]);
    }
    if (changes.requireTwoFactor !== undefined) {
      db.run('UPDATE user_groups SET requireTwoFactor = ? WHERE id = ?', [changes.requireTwoFactor ? 1 : 0, id]);
    }
  }

  deleteGroup(id: number): void {
    const db = this.requireDb();
    db.transaction(() => {
      // explicit, in case foreign keys are off on this connection
      for (const table of ['group_members', 'group_listeners', 'group_permissions', 'group_virtual_paths']) {
        db.run(`DELETE FROM ${table} WHERE groupId = ?`, [id]);
      }
      db.run('DELETE FROM user_groups WHERE id = ?', [id]);
    });
  }

  protected mapGroup(columns: string[], row: unknown[]): UserGroup {
    const get = (c: string) => row[columns.indexOf(c)];
    const group: UserGroup = { id: get('id') as number, name: get('name') as string, description: (get('description') as string) ?? null, requireTwoFactor: get('requireTwoFactor') === 1, createdAt: get('createdAt') as string };
    if (columns.includes('memberCount')) group.memberCount = Number(get('memberCount'));
    return group;
  }

  getGroup(id: number): UserGroup | undefined {
    const r = this.requireDb().exec(
      'SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.groupId = g.id) AS memberCount FROM user_groups g WHERE g.id = ?', [id]);
    return r.length && r[0].values.length ? this.mapGroup(r[0].columns, r[0].values[0]) : undefined;
  }

  getGroupByName(name: string): UserGroup | undefined {
    const r = this.requireDb().exec('SELECT id FROM user_groups WHERE name = ? COLLATE NOCASE', [name]);
    return r.length && r[0].values.length ? this.getGroup(r[0].values[0][0] as number) : undefined;
  }

  getAllGroups(): UserGroup[] {
    const r = this.requireDb().exec(
      'SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.groupId = g.id) AS memberCount FROM user_groups g ORDER BY g.name COLLATE NOCASE');
    return r.length ? r[0].values.map(row => this.mapGroup(r[0].columns, row)) : [];
  }

  /** User ids of the group's members. */
  getGroupMembers(groupId: number): number[] {
    const r = this.requireDb().exec('SELECT userId FROM group_members WHERE groupId = ? ORDER BY userId', [groupId]);
    return r.length ? r[0].values.map(v => v[0] as number) : [];
  }

  setGroupMembers(groupId: number, userIds: number[]): void {
    const db = this.requireDb();
    if (!this.getGroup(groupId)) throw new Error('Group not found');
    db.transaction(() => {
      db.run('DELETE FROM group_members WHERE groupId = ?', [groupId]);
      for (const userId of new Set(userIds)) db.run('INSERT INTO group_members (groupId, userId) SELECT ?, id FROM users WHERE id = ?', [groupId, userId]);
    });
  }

  /** The groups a user belongs to, by name. */
  getUserGroups(userId: number): UserGroup[] {
    const r = this.requireDb().exec(
      'SELECT g.* FROM user_groups g JOIN group_members m ON m.groupId = g.id WHERE m.userId = ? ORDER BY g.name COLLATE NOCASE', [userId]);
    return r.length ? r[0].values.map(row => this.mapGroup(r[0].columns, row)) : [];
  }

  setUserGroups(userId: number, groupIds: number[]): void {
    const db = this.requireDb();
    db.transaction(() => {
      db.run('DELETE FROM group_members WHERE userId = ?', [userId]);
      for (const groupId of new Set(groupIds)) db.run('INSERT INTO group_members (groupId, userId) SELECT id, ? FROM user_groups WHERE id = ?', [userId, groupId]);
    });
  }

  getGroupListeners(groupId: number): number[] {
    const r = this.requireDb().exec('SELECT listenerId FROM group_listeners WHERE groupId = ? ORDER BY listenerId', [groupId]);
    return r.length ? r[0].values.map(v => v[0] as number) : [];
  }

  subscribeGroupToListener(groupId: number, listenerId: number): void {
    this.requireDb().run('INSERT OR IGNORE INTO group_listeners (groupId, listenerId) VALUES (?, ?)', [groupId, listenerId]);
  }

  unsubscribeGroupFromListener(groupId: number, listenerId: number): void {
    const db = this.requireDb();
    db.run('DELETE FROM group_listeners WHERE groupId = ? AND listenerId = ?', [groupId, listenerId]);
    db.run('DELETE FROM group_permissions WHERE groupId = ? AND listenerId = ?', [groupId, listenerId]);
  }

  setGroupPermission(p: GroupPermission): void {
    const flags = PERMISSION_FLAGS.map(f => (p[f] ? 1 : 0));
    this.requireDb().run(`
      INSERT INTO group_permissions (groupId, listenerId, ${PERMISSION_FLAGS.join(', ')})
      VALUES (?, ?, ${PERMISSION_FLAGS.map(() => '?').join(', ')})
      ON CONFLICT (groupId, listenerId) DO UPDATE SET ${PERMISSION_FLAGS.map(f => `${f} = excluded.${f}`).join(', ')}
    `, [p.groupId, p.listenerId, ...flags]);
  }

  getGroupPermission(groupId: number, listenerId: number): GroupPermission | undefined {
    const r = this.requireDb().exec('SELECT * FROM group_permissions WHERE groupId = ? AND listenerId = ?', [groupId, listenerId]);
    if (!r.length || !r[0].values.length) return undefined;
    const row = r[0].values[0];
    const get = (c: string) => row[r[0].columns.indexOf(c)];
    const out: Record<string, unknown> = { groupId, listenerId };
    for (const f of PERMISSION_FLAGS) out[f] = get(f) === 1;
    return out as unknown as GroupPermission;
  }

  addGroupVirtualPath(vp: GroupVirtualPath): number {
    const db = this.requireDb();
    if (!this.getGroup(vp.groupId)) throw new Error('Group not found');
    assertCloudTarget(this, vp.localPath);
    db.run(`INSERT INTO group_virtual_paths (groupId, virtualPath, localPath, ${VPATH_FLAGS.join(', ')})
            VALUES (?, ?, ?, ${VPATH_FLAGS.map(() => '?').join(', ')})`,
      [vp.groupId, vp.virtualPath, vp.localPath, ...vpathFlagValues(vp)]);
    return db.exec('SELECT last_insert_rowid()')[0].values[0][0] as number;
  }

  updateGroupVirtualPath(vp: GroupVirtualPath): void {
    if (!vp.id) throw new Error('Virtual path ID is required');
    assertCloudTarget(this, vp.localPath);
    this.requireDb().run(`UPDATE group_virtual_paths SET virtualPath = ?, localPath = ?, ${VPATH_FLAGS.map(f => `${f} = ?`).join(', ')}
                          WHERE id = ? AND groupId = ?`,
      [vp.virtualPath, vp.localPath, ...vpathFlagValues(vp), vp.id, vp.groupId]);
  }

  deleteGroupVirtualPath(id: number): void {
    this.requireDb().run('DELETE FROM group_virtual_paths WHERE id = ?', [id]);
  }

  getGroupVirtualPaths(groupId: number): GroupVirtualPath[] {
    const r = this.requireDb().exec('SELECT * FROM group_virtual_paths WHERE groupId = ? ORDER BY id', [groupId]);
    if (!r.length) return [];
    return r[0].values.map(row => {
      const get = (c: string) => row[r[0].columns.indexOf(c)];
      const vp: Record<string, unknown> = { id: get('id'), groupId: get('groupId'), virtualPath: get('virtualPath'), localPath: get('localPath') };
      for (const f of VPATH_FLAGS) vp[f] = get(f) === 1;
      return vp as unknown as GroupVirtualPath;
    });
  }

  // ── effective access: the user's own settings merged with their groups' ──

  /** Listeners the user may sign in to: their own subscriptions and their groups'. */
  getEffectiveUserListeners(userId: number): number[] {
    const r = this.requireDb().exec(`
      SELECT listenerId FROM user_listeners WHERE userId = ?
      UNION
      SELECT gl.listenerId FROM group_listeners gl JOIN group_members m ON m.groupId = gl.groupId WHERE m.userId = ?
      ORDER BY 1`, [userId, userId]);
    return r.length ? r[0].values.map(v => v[0] as number) : [];
  }

  /**
   * Listener-level permissions: what the user's own entry allows plus what any of
   * their groups subscribed to that listener allows (a right granted anywhere counts).
   */
  getEffectivePermission(userId: number, listenerId: number): Permission | undefined {
    const own = this.getPermission(userId, listenerId);
    const r = this.requireDb().exec(`
      SELECT gp.* FROM group_permissions gp
      JOIN group_members m ON m.groupId = gp.groupId
      JOIN group_listeners gl ON gl.groupId = gp.groupId AND gl.listenerId = gp.listenerId
      WHERE m.userId = ? AND gp.listenerId = ?`, [userId, listenerId]);
    const groupRows = r.length ? r[0].values : [];
    if (!own && groupRows.length === 0) return undefined;
    const merged: Record<string, unknown> = { ...(own || {}), userId, listenerId };
    for (const f of PERMISSION_FLAGS) {
      merged[f] = !!own?.[f] || groupRows.some(row => row[r[0].columns.indexOf(f)] === 1);
    }
    return merged as unknown as Permission;
  }

  /**
   * The folders a user sees: their own virtual paths first, then their groups'
   * (by group name). Where two define the same virtual path the first one wins,
   * so a user's own mapping overrides a group's.
   */
  getEffectiveVirtualPaths(userId: number): VirtualPath[] {
    const out = this.getVirtualPaths(userId);
    const seen = new Set(out.map(vp => normalizeVirtual(vp.virtualPath)));
    for (const group of this.getUserGroups(userId)) {
      for (const gvp of this.getGroupVirtualPaths(group.id!)) {
        const key = normalizeVirtual(gvp.virtualPath);
        if (seen.has(key)) continue;
        seen.add(key);
        const { groupId, id, ...rest } = gvp;
        out.push({ ...rest, id, userId, groupId, groupName: group.name });
      }
    }
    return out;
  }

  /** Every group virtual path, for checks across the server (e.g. a cloud connection in use). */
  getAllGroupVirtualPaths(): Array<GroupVirtualPath & { groupName: string }> {
    const out: Array<GroupVirtualPath & { groupName: string }> = [];
    for (const g of this.getAllGroups()) for (const vp of this.getGroupVirtualPaths(g.id!)) out.push({ ...vp, groupName: g.name });
    return out;
  }
}
