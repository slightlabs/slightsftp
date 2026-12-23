/**
 * User groups — administration shared by the REST API and the desktop app.
 *
 * A group gives its members listener access, listener-level permissions and
 * folders (virtual paths). A member's effective access is their own settings
 * plus their groups' (see DatabaseManager.getEffective*): a permission granted
 * anywhere counts, and a user's own folder overrides a group folder with the
 * same virtual path.
 */
import { DatabaseManager } from './database';
import { GroupPermission, GroupVirtualPath, UserGroup } from './types';

export const PERMISSION_KEYS = ['canRead', 'canCreate', 'canEdit', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename'] as const;
export const FOLDER_KEYS = ['canRead', 'canWrite', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename', 'applyToSubdirs'] as const;

export interface GroupListenerAccess {
  listenerId: number;
  permissions: Record<typeof PERMISSION_KEYS[number], boolean>;
}

export interface GroupDetail extends UserGroup {
  members: string[];
  listeners: GroupListenerAccess[];
  folders: Array<Omit<GroupVirtualPath, 'groupId'>>;
}

/** Everything the edit form shows for one group. */
export function describeGroup(db: DatabaseManager, id: number): GroupDetail | undefined {
  const group = db.getGroup(id);
  if (!group) return undefined;
  const memberIds = new Set(db.getGroupMembers(id));
  const members = db.getAllUsers().filter(u => memberIds.has(u.id!)).map(u => u.username).sort();
  const listeners = db.getGroupListeners(id).map(listenerId => {
    const p = db.getGroupPermission(id, listenerId);
    const permissions = Object.fromEntries(PERMISSION_KEYS.map(k => [k, p ? p[k] : true])) as GroupListenerAccess['permissions'];
    return { listenerId, permissions };
  });
  const folders = db.getGroupVirtualPaths(id).map(({ groupId: _g, ...rest }) => rest);
  return { ...group, members, listeners, folders };
}

export function listGroups(db: DatabaseManager): UserGroup[] {
  return db.getAllGroups();
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Input of the group form, checked before anything is written. */
interface GroupInput {
  name?: string;
  description?: string | null;
  requireTwoFactor?: boolean;
  members?: string[];
  listeners?: Array<{ listenerId: number; permissions?: Partial<GroupListenerAccess['permissions']> }>;
  folders?: Array<Partial<Omit<GroupVirtualPath, 'groupId'>> & { virtualPath: string; localPath: string }>;
}

function validateInput(db: DatabaseManager, raw: unknown, creating: boolean): GroupInput {
  if (!isObject(raw)) throw new Error('Invalid group');
  const out: GroupInput = {};
  if (raw.name !== undefined || creating) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('Group name is required');
    out.name = raw.name;
  }
  if (raw.description !== undefined) {
    if (raw.description !== null && typeof raw.description !== 'string') throw new Error('Description must be text');
    if (typeof raw.description === 'string' && raw.description.length > 500) throw new Error('Description is too long (500 characters at most)');
    out.description = raw.description as string | null;
  }
  if (raw.requireTwoFactor !== undefined) {
    if (typeof raw.requireTwoFactor !== 'boolean') throw new Error('requireTwoFactor must be true or false');
    out.requireTwoFactor = raw.requireTwoFactor;
  }
  if (raw.members !== undefined) {
    if (!Array.isArray(raw.members) || raw.members.some(m => typeof m !== 'string')) throw new Error('Members must be a list of usernames');
    const unknown = (raw.members as string[]).filter(m => !db.getUser(m));
    if (unknown.length) throw new Error(`Unknown user: ${unknown.join(', ')}`);
    out.members = raw.members as string[];
  }
  if (raw.listeners !== undefined) {
    if (!Array.isArray(raw.listeners)) throw new Error('Listeners must be a list');
    out.listeners = raw.listeners.map((l: unknown) => {
      const listenerId = isObject(l) ? Number(l.listenerId) : NaN;
      if (!Number.isInteger(listenerId) || !db.getListener(listenerId)) throw new Error(`Unknown listener: ${isObject(l) ? String(l.listenerId) : String(l)}`);
      const permissions = isObject(l) && isObject(l.permissions) ? l.permissions : {};
      for (const [k, v] of Object.entries(permissions)) {
        if (!(PERMISSION_KEYS as readonly string[]).includes(k) || typeof v !== 'boolean') throw new Error(`Invalid permission: ${k}`);
      }
      return { listenerId, permissions: permissions as Partial<GroupListenerAccess['permissions']> };
    });
  }
  if (raw.folders !== undefined) {
    if (!Array.isArray(raw.folders)) throw new Error('Folders must be a list');
    const seen = new Set<string>();
    out.folders = raw.folders.map((f: unknown) => {
      if (!isObject(f)) throw new Error('Invalid folder');
      const virtualPath = typeof f.virtualPath === 'string' ? f.virtualPath.trim() : '';
      const localPath = typeof f.localPath === 'string' ? f.localPath.trim() : '';
      if (!virtualPath.startsWith('/')) throw new Error('A folder\'s virtual path must start with /');
      if (!localPath) throw new Error(`Folder ${virtualPath}: local path is required`);
      let end = virtualPath.length;
      while (end > 0 && virtualPath[end - 1] === '/') end--; // trailing slashes, without a backtracking regex
      const key = virtualPath.slice(0, end) || '/';
      if (seen.has(key)) throw new Error(`Folder ${virtualPath} is listed twice`);
      seen.add(key);
      const folder: NonNullable<typeof out.folders>[number] = { virtualPath, localPath };
      if (f.id !== undefined) folder.id = Number(f.id);
      for (const k of FOLDER_KEYS) if (f[k] !== undefined) folder[k] = f[k] === true;
      return folder;
    });
  }
  return out;
}

/** Apply a validated input to group `id` (members, listeners and folders are replaced when given). */
function apply(db: DatabaseManager, id: number, input: GroupInput): void {
  if (input.members) {
    const ids = input.members.map(m => db.getUser(m)!.id!);
    db.setGroupMembers(id, ids);
  }
  if (input.listeners) {
    const keep = new Set(input.listeners.map(l => l.listenerId));
    for (const old of db.getGroupListeners(id)) if (!keep.has(old)) db.unsubscribeGroupFromListener(id, old);
    for (const l of input.listeners) {
      db.subscribeGroupToListener(id, l.listenerId);
      const permissions = Object.fromEntries(PERMISSION_KEYS.map(k => [k, l.permissions?.[k] !== false])) as GroupListenerAccess['permissions'];
      db.setGroupPermission({ groupId: id, listenerId: l.listenerId, ...permissions } as GroupPermission);
    }
  }
  if (input.folders) {
    const existing = new Map(db.getGroupVirtualPaths(id).map(f => [f.id!, f]));
    const kept = new Set<number>();
    for (const f of input.folders) {
      if (f.id !== undefined && existing.has(f.id)) {
        db.updateGroupVirtualPath({ ...f, id: f.id, groupId: id } as GroupVirtualPath);
        kept.add(f.id);
      } else {
        const { id: _ignored, ...rest } = f;
        kept.add(db.addGroupVirtualPath({ ...rest, groupId: id } as GroupVirtualPath));
      }
    }
    for (const old of existing.keys()) if (!kept.has(old)) db.deleteGroupVirtualPath(old);
  }
}

export function createGroup(db: DatabaseManager, raw: unknown): GroupDetail {
  const input = validateInput(db, raw, true);
  let id = 0;
  db.transactionally(() => {
    id = db.createGroup({ name: input.name!, description: input.description, requireTwoFactor: input.requireTwoFactor });
    apply(db, id, input);
  });
  return describeGroup(db, id)!;
}

export function updateGroup(db: DatabaseManager, id: number, raw: unknown): GroupDetail {
  if (!db.getGroup(id)) throw new Error('Group not found');
  const input = validateInput(db, raw, false);
  db.transactionally(() => {
    db.updateGroup(id, { name: input.name, description: input.description, requireTwoFactor: input.requireTwoFactor });
    apply(db, id, input);
  });
  return describeGroup(db, id)!;
}

export function deleteGroup(db: DatabaseManager, id: number): UserGroup {
  const group = db.getGroup(id);
  if (!group) throw new Error('Group not found');
  db.deleteGroup(id);
  return group;
}

/** Group names of each user, for the users list. */
export function groupNamesByUser(db: DatabaseManager): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const user of db.getAllUsers()) out[user.username] = db.getUserGroups(user.id!).map(g => g.name);
  return out;
}
