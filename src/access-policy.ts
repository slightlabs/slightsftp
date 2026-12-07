/**
 * Who may do what to a path, in one place for every protocol.
 *
 * Two layers grant rights:
 *  - the user's listener permission (SFTP / FTP only): what they may do on
 *    that listener at all. No entry for the listener means no restriction
 *    at this layer.
 *  - the folder (virtual path) the path falls in: its flags, and whether
 *    they reach this deep ("Apply to subdirectories"), see vpAllows.
 *
 * SFTP and FTP need both (protocolAllows); WebDAV, the file portal and share
 * links have no listener and use the folder layer alone (vpAllows).
 * Turning a client path into a local path, symlink checks included, is
 * path-utils.ts (resolveUserPathAsync).
 */
import { Permission, VirtualPath } from './types';
import { matchVirtualPath, vpAllows, VpPermissionKey } from './path-utils';

export { vpAllows } from './path-utils';
export type { VpPermissionKey } from './path-utils';

/** The actions a listener permission grants. */
export type ListenerAction = 'canRead' | 'canCreate' | 'canEdit' | 'canAppend' | 'canDelete' | 'canList' | 'canCreateDir' | 'canRename';

/** The folder flag each listener action also needs: creating and editing both write. */
export const FOLDER_FLAG_FOR: Readonly<Record<ListenerAction, VpPermissionKey>> = {
  canRead: 'canRead',
  canCreate: 'canWrite',
  canEdit: 'canWrite',
  canAppend: 'canAppend',
  canDelete: 'canDelete',
  canList: 'canList',
  canCreateDir: 'canCreateDir',
  canRename: 'canRename',
};

type FolderLike = Pick<VirtualPath, 'virtualPath' | 'applyToSubdirs' | VpPermissionKey>;

/**
 * May the user do `action` at `virtualPath` (absolute, normalized) over SFTP
 * or FTP? Their listener permission (when they have one) and the folder the
 * path falls in must both allow it. Outside every folder: no.
 */
export function protocolAllows(
  virtualPaths: FolderLike[],
  listenerPermission: Partial<Pick<Permission, ListenerAction>> | null | undefined,
  action: ListenerAction,
  virtualPath: string,
): boolean {
  const flag = FOLDER_FLAG_FOR[action];
  if (!flag) return false;
  if (listenerPermission && !listenerPermission[action]) return false;
  return vpAllows(matchVirtualPath(virtualPaths, virtualPath), flag, virtualPath);
}

/**
 * What an SFTP OPEN for writing may do: 'full' (create, overwrite, edit),
 * 'append' (only add to the end of an existing file) or null.
 */
export function writeAccess(allows: (action: ListenerAction) => boolean, exists: boolean, truncate: boolean): 'full' | 'append' | null {
  if (!exists) return allows('canCreate') ? 'full' : null;
  if (allows('canEdit')) return 'full';
  if (!truncate && allows('canAppend')) return 'append';
  return null;
}
