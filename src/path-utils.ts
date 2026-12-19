import * as fs from 'fs';
import * as path from 'path';
import { VirtualPath } from './types';
import { cloudPath, isCloudPath, joinKey, parseCloudPath } from './cloud-storage';
import { errorCode } from './service-errors';

export interface ResolvedUserPath {
  virtualPath: VirtualPath;
  localPath: string;
}

/**
 * Map a client-supplied virtual path (e.g. "/docs/a.txt") onto the local
 * filesystem using the user's virtual path table.
 *
 * Returns null when no virtual path matches, when the request contains ".."
 * segments, or when the resolved path would escape the matched local root.
 * The most specific (longest) virtual path wins. Cloud virtual paths resolve
 * to "cloud://<connectionId>/<key>" (see cloud-storage.ts).
 */
export function resolveUserPath(virtualPaths: VirtualPath[], requestedPath: string): ResolvedUserPath | null {
  const lexical = resolveLexically(virtualPaths, requestedPath);
  if (!lexical) return null;
  if (lexical.root && escapesRoot(lexical.root, lexical.resolved.localPath)) return null;
  return lexical.resolved;
}

/**
 * resolveUserPath without blocking the event loop on the symlink check.
 *
 * realRoots (optional, e.g. one per SFTP session) remembers the real path of
 * each mapped folder, saving a realpath per request. It fails closed: if a
 * folder's symlink is re-pointed meanwhile, paths are still compared with the
 * real path it had, so the new location counts as outside.
 */
export async function resolveUserPathAsync(virtualPaths: VirtualPath[], requestedPath: string, realRoots?: Map<string, string>): Promise<ResolvedUserPath | null> {
  const lexical = resolveLexically(virtualPaths, requestedPath);
  if (!lexical) return null;
  if (lexical.root) {
    let realRoot = realRoots?.get(lexical.root);
    if (realRoot === undefined) {
      realRoot = await fs.promises.realpath(lexical.root).catch(() => undefined);
      if (realRoot !== undefined) realRoots?.set(lexical.root, realRoot);
    }
    // a folder that does not exist yet cannot contain links, so nothing escapes it
    if (realRoot !== undefined && await escapesRealRootAsync(realRoot, lexical.resolved.localPath)) return null;
  }
  return lexical.resolved;
}

/**
 * The checks that need no filesystem: "..", the matching mapping, staying
 * under its folder. `root` is set for local folders, whose symlinks the
 * caller still has to check (escapesRoot).
 */
function resolveLexically(virtualPaths: VirtualPath[], requestedPath: string): { resolved: ResolvedUserPath; root?: string } | null {
  const raw = (requestedPath || '/').replace(/\\/g, '/');
  if (raw.split('/').includes('..')) return null;

  const normalized = path.posix.normalize('/' + raw);
  const vp = matchVirtualPath(virtualPaths, normalized);
  if (!vp) return null;
  const vpNorm = normalizeVirtualRoot(vp.virtualPath);
  const relative = vpNorm === '/' ? normalized : normalized.slice(vpNorm.length);
  if (isCloudPath(vp.localPath)) {
    // cloud folders: "cloud://<id>/<prefix>/<relative>" (".." was refused above)
    const cloud = parseCloudPath(vp.localPath);
    if (!cloud) return null;
    return { resolved: { virtualPath: vp, localPath: cloudPath(cloud.connectionId, joinKey(cloud.prefix, relative)) } };
  }
  const root = path.resolve(vp.localPath);
  const localPath = path.resolve(root, '.' + (relative || '/'));
  if (localPath !== root && !localPath.startsWith(root + path.sep)) return null;
  return { resolved: { virtualPath: vp, localPath }, root };
}

/**
 * The cloud location of a virtual path, or null when the path is not inside a
 * cloud mapping. Lexical only (no file system access): object stores have no
 * symlinks, so this is all resolveUserPath does for them.
 */
export function resolveCloudUserPath(virtualPaths: VirtualPath[], requestedPath: string): ResolvedUserPath | null {
  const lexical = resolveLexically(virtualPaths, requestedPath);
  return lexical && isCloudPath(lexical.resolved.localPath) ? lexical.resolved : null;
}

/** "/docs/" → "/docs", "docs" → "/docs", "" → "/". */
export function normalizeVirtualRoot(virtualPath: string): string {
  return path.posix.normalize('/' + (virtualPath || '/').replace(/\\/g, '/')).replace(/(.)\/$/, '$1');
}

/** A client path as an absolute, normalised virtual path ("a/../b" → "/b"; never above "/"). */
export function normalizeClientPath(requestedPath: string | undefined | null): string {
  return path.posix.normalize('/' + (requestedPath || '/').replace(/\\/g, '/')).replace(/(.)\/$/, '$1');
}

/**
 * The user's virtual path that contains `virtualPath` (already normalised), the
 * most specific one first; null when the path is outside every mapping. There
 * is deliberately no fallback to "the first mapping": a path the user was not
 * given does not exist for them.
 */
export function matchVirtualPath<T extends Pick<VirtualPath, 'virtualPath'>>(virtualPaths: T[], virtualPath: string): T | null {
  const normalized = normalizeClientPath(virtualPath);
  let best: T | null = null;
  let bestLength = -1;
  for (const vp of virtualPaths) {
    const vpNorm = normalizeVirtualRoot(vp.virtualPath);
    const matches = vpNorm === '/' || normalized === vpNorm || normalized.startsWith(vpNorm + '/');
    if (matches && vpNorm.length > bestLength) {
      best = vp;
      bestLength = vpNorm.length;
    }
  }
  return best;
}

/**
 * Folders that exist only to lead to the user's mappings. A user given "/docs"
 * and "/photos/2024" (but no "/") sees "/" with "docs" and "photos", and
 * "/photos" with "2024". Returns the child names when `virtualPath` is such a
 * folder, or null when the path lies inside a mapping or leads nowhere.
 */
export function virtualFolderChildren(virtualPaths: Array<Pick<VirtualPath, 'virtualPath'>>, virtualPath: string): string[] | null {
  const normalized = normalizeClientPath(virtualPath);
  if (matchVirtualPath(virtualPaths, normalized)) return null;
  const prefix = normalized === '/' ? '/' : normalized + '/';
  const children = new Set<string>();
  for (const vp of virtualPaths) {
    const vpNorm = normalizeVirtualRoot(vp.virtualPath);
    if (vpNorm.startsWith(prefix)) children.add(vpNorm.slice(prefix.length).split('/')[0]);
  }
  children.delete('');
  return children.size ? Array.from(children).sort((a, b) => a.localeCompare(b)) : null;
}

/** The virtual-path permission flags. */
export type VpPermissionKey = 'canRead' | 'canWrite' | 'canAppend' | 'canDelete' | 'canList' | 'canCreateDir' | 'canRename';

/**
 * Whether a mapping's permissions reach `virtualPath`, honouring "Apply to
 * subdirectories". With it off, the permissions cover the mapped folder and
 * the entries directly inside it, nothing deeper: listing works in the mapped
 * folder only (canList acts on a folder's contents) and every other
 * operation only on entries whose parent is the mapped folder.
 */
export function permissionReaches(vp: Pick<VirtualPath, 'virtualPath' | 'applyToSubdirs'>, perm: VpPermissionKey, virtualPath: string): boolean {
  if (vp.applyToSubdirs !== false) return true;
  const root = normalizeVirtualRoot(vp.virtualPath);
  const target = normalizeClientPath(virtualPath);
  const folder = perm === 'canList' ? target : path.posix.dirname(target);
  return folder === root;
}

/**
 * Does the mapping grant `perm` at `virtualPath` (flag on, and in reach)? A
 * flag that is absent counts as on, as in the database, where every flag
 * defaults to on.
 */
export function vpAllows(vp: Pick<VirtualPath, 'virtualPath' | 'applyToSubdirs' | VpPermissionKey> | null | undefined, perm: VpPermissionKey, virtualPath: string): boolean {
  if (!vp) return false;
  return vp[perm] !== false && permissionReaches(vp, perm, virtualPath);
}

/** Is `localPath` (local or cloud://) itself the folder one of the user's mappings points at? */
export function isMappedFolder(virtualPaths: Array<Pick<VirtualPath, 'localPath'>>, localPath: string): boolean {
  return virtualPaths.some(vp => relationToMapping(vp.localPath, localPath) === 'same');
}

/**
 * Is one of the user's mapped folders at `localPath`, or somewhere below it?
 * Such a folder is not theirs to move or remove: the administrator's mapping
 * (and everyone else using the folder) would lose it, and a nested mapping
 * has permissions of its own that the folder above it does not decide.
 */
export function holdsMappedFolder(virtualPaths: Array<Pick<VirtualPath, 'localPath'>>, localPath: string): boolean {
  return virtualPaths.some(vp => relationToMapping(vp.localPath, localPath) !== null);
}

/** Where a mapping's folder lies as seen from `localPath`: there, below it, or neither (null). */
function relationToMapping(mapped: string, localPath: string): 'same' | 'below' | null {
  if (isCloudPath(mapped) !== isCloudPath(localPath)) return null;
  if (!isCloudPath(localPath)) {
    const from = path.resolve(localPath);
    const to = path.resolve(mapped);
    return from === to ? 'same' : inside(from, to) ? 'below' : null;
  }
  try {
    const from = parseCloudPath(localPath);
    const to = parseCloudPath(mapped);
    if (!from || !to || from.connectionId !== to.connectionId) return null;
    if (from.prefix === to.prefix) return 'same';
    return !from.prefix || to.prefix.startsWith(`${from.prefix}/`) ? 'below' : null;
  } catch {
    return null; // an invalid stored path never resolves anyway
  }
}

/** Thrown when a path resolves (through a symlink) outside the user's folders. */
export class PathEscapeError extends Error {
  constructor(public readonly localPath: string) {
    super('Permission denied');
    this.name = 'PathEscapeError';
  }
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * True when localPath, once symlinks are followed, lies outside root.
 *
 * The lexical check in resolveUserPath stops "..", but a symlink inside a
 * shared folder (e.g. docs/etc -> /etc) would still lead out of it. Resolve
 * the real path of the deepest part of localPath that exists (the rest is
 * about to be created) and compare it with the real path of root. A dangling
 * symlink counts as an escape: writing through it would create its target.
 * A root that does not exist yet cannot contain links, so nothing escapes it.
 */
export function escapesRoot(root: string, localPath: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return false;
  }
  let current = path.resolve(localPath);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return !inside(realRoot, path.join(real, ...rest));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(errorCode(err) ?? '')) return true;
      // exists as an entry but can't be resolved: a dangling (or looping) link
      try {
        fs.lstatSync(current);
        return true;
      } catch { /* really missing: look at its parent */ }
    }
    const parent = path.dirname(current);
    if (parent === current) return true;
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/** escapesRoot without blocking the event loop (same rules, same answers). */
export async function escapesRootAsync(root: string, localPath: string): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(root);
  } catch {
    return false;
  }
  return escapesRealRootAsync(realRoot, localPath);
}

/** escapesRootAsync for a root whose real path is already known. */
async function escapesRealRootAsync(realRoot: string, localPath: string): Promise<boolean> {
  let current = path.resolve(localPath);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await fs.promises.realpath(current);
      return !inside(realRoot, path.join(real, ...rest));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(errorCode(err) ?? '')) return true;
      // exists as an entry but can't be resolved: a dangling (or looping) link
      if (await fs.promises.lstat(current).then(() => true, () => false)) return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return true;
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * The stats of one entry of a folder listing, or null when it should not be
 * listed: it vanished, or it is a symlink that leads outside `root` (the mapped
 * folder). Listings used to stat every entry through its links, which showed
 * the size and times of files outside the user's folders.
 */
export async function statListedEntry(root: string, entryPath: string): Promise<fs.Stats | null> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(entryPath);
  } catch {
    return null;
  }
  if (!st.isSymbolicLink()) return st;
  if (await escapesRootAsync(root, entryPath)) return null;
  return fs.promises.stat(entryPath).catch(() => null);
}

/** Throw PathEscapeError when localPath leads outside root through a symlink. */
export function assertInsideRoot(root: string, localPath: string): string {
  if (escapesRoot(root, localPath)) throw new PathEscapeError(localPath);
  return localPath;
}
