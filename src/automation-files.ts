/**
 * What automatic actions (automations.ts) do to files: move, copy or delete one
 * file of a user, on this computer or in cloud storage. Every path goes through
 * the user's virtual paths and symlink checks, so an action never leaves the
 * user's folders. An existing file is never overwritten silently: the new one
 * gets another name, or (when the rule says so) the old one is replaced through
 * the recycle bin.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { CloudTarget, cloudTarget, joinKey, renameCloudReplacing } from './cloud-storage';
import { DatabaseManager } from './database';
import { normalizeVirtualRoot, resolveUserPathAsync } from './path-utils';
import { isUploadTemp } from './portal-files';
import { getQuotaManager } from './quota';
import { deleteFileAsync, renameReplacing, trashDir } from './recycle-bin';
import { errorCode } from './service-errors';
import { User, VirtualPath } from './types';

export type ConflictRule = 'rename' | 'replace';

/** One file of a user, as an action sees it. */
export interface UserFile {
  virtual: string;
  localPath: string;
  size: number;
  /** last change (ms) */
  mtime: number;
  /** when the file arrived here or was last touched (ms): an upload may keep an old modification time */
  touched: number;
}

const alreadyThere = () => new Error('The file is in the target folder already');
const notFound = () => Object.assign(new Error('The file is no longer there'), { code: 'ENOENT' });

/** The file at a virtual path, or null (missing, a folder, a link, or outside the user's folders). */
export async function userFile(db: DatabaseManager, vps: VirtualPath[], virtual: string): Promise<UserFile | null> {
  const resolved = await resolveUserPathAsync(vps, virtual);
  if (!resolved) return null;
  const cloud = cloudTarget(db, resolved.localPath);
  if (cloud) {
    const entry = await cloud.backend.stat(cloud.key);
    if (!entry || entry.isDir) return null;
    return { virtual, localPath: resolved.localPath, size: entry.size, mtime: entry.mtime.getTime(), touched: entry.mtime.getTime() };
  }
  const st = await fs.promises.lstat(resolved.localPath).catch(err => {
    if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return null;
    throw err;
  });
  return st?.isFile() ? localFile(virtual, resolved.localPath, st) : null;
}

const localFile = (virtual: string, localPath: string, st: fs.Stats): UserFile =>
  ({ virtual, localPath, size: st.size, mtime: st.mtimeMs, touched: Math.max(st.mtimeMs, st.ctimeMs) });

/** Is `virtual` the folder `folder`, or below it? */
export function isUnder(virtual: string, folder: string): boolean {
  return folder === '/' || virtual === folder || virtual.startsWith(`${folder}/`);
}

/**
 * Every file at or below a virtual folder; links are not followed, uploads in
 * progress and the recycle bin are left out. Folders for which `skip` answers
 * true are not entered. A folder the user does not have yields nothing.
 */
export async function* userFilesBelow(db: DatabaseManager, vps: VirtualPath[], folder: string, skip: (virtual: string) => boolean): AsyncGenerator<UserFile> {
  const mapped = new Set(vps.map(vp => normalizeVirtualRoot(vp.virtualPath)));
  // the folder itself, and mappings that lie below it
  const starts = new Set([folder, ...[...mapped].filter(root => root !== folder && isUnder(root, folder))]);
  const bin = path.resolve(trashDir(db));

  for (const start of starts) {
    if (skip(start)) continue;
    const resolved = await resolveUserPathAsync(vps, start);
    if (!resolved) continue;
    const cloud = cloudTarget(db, resolved.localPath);
    const pending = [{ virtual: start, at: cloud ? cloud.key : resolved.localPath }];
    while (pending.length) {
      const dir = pending.pop()!;
      const enter = (virtual: string, at: string) => {
        // another mapping there hides what lies below: it is walked on its own
        if (!mapped.has(virtual) && !skip(virtual)) pending.push({ virtual, at });
      };
      if (cloud) {
        const entries = await cloud.backend.list(dir.at).catch(err => {
          if (errorCode(err) === 'ENOENT') return [];
          throw err;
        });
        for (const e of entries) {
          const virtual = path.posix.join(dir.virtual, e.name);
          const key = joinKey(dir.at, e.name);
          if (e.isDir) enter(virtual, key);
          else yield { virtual, localPath: `cloud://${cloud.connectionId}/${key}`, size: e.size, mtime: e.mtime.getTime(), touched: e.mtime.getTime() };
        }
        continue;
      }
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir.at, { withFileTypes: true });
      } catch (err) {
        // a folder that went meanwhile, or that the user does not have; anything else is worth reporting
        if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) continue;
        throw err;
      }
      for (const e of entries) {
        const virtual = path.posix.join(dir.virtual, e.name);
        const full = path.join(dir.at, e.name);
        if (e.isDirectory()) {
          if (path.resolve(full) !== bin) enter(virtual, full);
        } else if (e.isFile() && !isUploadTemp(e.name)) {
          const st = await fs.promises.lstat(full).catch(() => null);
          if (st?.isFile()) yield localFile(virtual, full, st);
        }
      }
    }
  }
}

/** "report.csv" → "report.csv", "report (2).csv", "report (3).csv", ... */
function* namesFor(name: string): Generator<string> {
  yield name;
  const ext = path.posix.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; i <= 9999; i++) yield `${stem} (${i})${ext}`;
}

const tooMany = () => new Error('Too many files with that name in the target folder');

/** Reserve a free name in a local folder by creating it empty (nobody else can take it meanwhile). */
async function claimName(dir: string, name: string): Promise<string> {
  for (const candidate of namesFor(name)) {
    try {
      await (await fs.promises.open(path.join(dir, candidate), 'wx')).close();
      return candidate;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
    }
  }
  throw tooMany();
}

/**
 * Move a file to a free name in a folder on the same disk: it appears there
 * with its content at once, and nothing is ever overwritten. Null when the
 * file system (or its owner's rights) does not allow hard links.
 */
async function linkFree(from: string, dir: string, name: string): Promise<string | null> {
  for (const candidate of namesFor(name)) {
    const to = path.join(dir, candidate);
    try {
      await fs.promises.link(from, to);
    } catch (err) {
      const code = errorCode(err) ?? '';
      if (code === 'EEXIST') continue;
      if (['EXDEV', 'ENOENT', 'ENOSPC'].includes(code)) throw err;
      return null;
    }
    try {
      await fs.promises.unlink(from);
    } catch (err) {
      await fs.promises.unlink(to).catch(() => undefined); // it stays where it was
      throw err;
    }
    return candidate;
  }
  throw tooMany();
}

async function freeCloudName(target: CloudTarget, name: string): Promise<string> {
  for (const candidate of namesFor(name)) {
    if (!(await target.backend.stat(joinKey(target.key, candidate)))) return candidate;
  }
  throw tooMany();
}

/** Refuse to go on when the file changed while it was being copied. */
async function assertUnchanged(db: DatabaseManager, vps: VirtualPath[], file: UserFile): Promise<void> {
  const now = await userFile(db, vps, file.virtual);
  if (!now) throw notFound();
  if (now.size !== file.size || now.mtime !== file.mtime) throw new Error('The file changed while it was being copied');
}

/** Copy a file (from wherever it is) to a hidden temporary file in a local folder. */
async function copyToTemp(db: DatabaseManager, file: UserFile, dir: string): Promise<string> {
  const temp = path.join(dir, `.${crypto.randomBytes(12).toString('hex')}.part`);
  try {
    const cloud = cloudTarget(db, file.localPath);
    if (cloud) await pipeline(await cloud.backend.read(cloud.key), fs.createWriteStream(temp, { flags: 'wx' }));
    else await fs.promises.copyFile(file.localPath, temp, fs.constants.COPYFILE_EXCL);
    const time = new Date(file.mtime);
    await fs.promises.utimes(temp, time, time);
    return temp;
  } catch (err) {
    await fs.promises.rm(temp, { force: true });
    throw err;
  }
}

/** Put the local file `from` into `dir` as `name`, by the conflict rule; returns the name it got. */
async function placeLocal(db: DatabaseManager, user: User, from: string, dir: string, virtualDir: string, name: string, conflict: ConflictRule): Promise<string> {
  if (conflict === 'replace') {
    const target = path.join(dir, name);
    const existing = await fs.promises.lstat(target).catch(() => null);
    if (existing?.isDirectory()) throw new Error(`"${name}" is a folder in the target folder`);
    if (existing) {
      await renameReplacing(db, user.username, path.posix.join(virtualDir, name), from, target);
      return name;
    }
  }
  const linked = await linkFree(from, dir, name);
  if (linked) return linked;
  const claimed = await claimName(dir, name);
  try {
    await fs.promises.rename(from, path.join(dir, claimed));
  } catch (err) {
    await fs.promises.unlink(path.join(dir, claimed)).catch(() => undefined);
    throw err;
  }
  return claimed;
}

/**
 * Move or copy a file into another of the user's folders (created when
 * missing). Returns the virtual path it now has there.
 */
export async function transferFile(db: DatabaseManager, user: User, vps: VirtualPath[], file: UserFile, virtualDir: string, options: { copy: boolean; conflict: ConflictRule }): Promise<string> {
  const resolved = await resolveUserPathAsync(vps, virtualDir);
  if (!resolved) throw new Error(`${user.username} has no folder ${virtualDir}`);
  const { copy, conflict } = options;
  const quota = getQuotaManager(db);
  if (copy) await quota.assertRoom(user, file.size);

  const name = path.posix.basename(file.virtual);
  const source = cloudTarget(db, file.localPath);
  const target = cloudTarget(db, resolved.localPath);
  const same = target
    ? source?.connectionId === target.connectionId && source.key === joinKey(target.key, name)
    : !source && path.resolve(resolved.localPath, name) === path.resolve(file.localPath);
  if (same) throw alreadyThere();
  let final: string;

  if (target) {
    const existing = await target.backend.stat(joinKey(target.key, name));
    if (existing?.isDir && conflict === 'replace') throw new Error(`"${name}" is a folder in the target folder`);
    const replaces = !!existing && conflict === 'replace';
    final = replaces ? name : await freeCloudName(target, name);
    const to: CloudTarget = { ...target, key: joinKey(target.key, final) };
    if (!copy && source?.connectionId === target.connectionId) {
      if (replaces) await renameCloudReplacing(source, to);
      else await source.backend.rename(source.key, to.key);
    } else {
      // the object appears (or changes) only once it has arrived whole
      await to.backend.write(to.key, source ? await source.backend.read(source.key) : fs.createReadStream(file.localPath));
      await assertUnchanged(db, vps, file).catch(async err => {
        if (!replaces) await to.backend.remove(to.key).catch(() => undefined);
        throw err;
      });
      if (!copy) await removeSource(file.localPath, source, replaces ? null : () => to.backend.remove(to.key));
    }
  } else {
    const dir = resolved.localPath;
    await fs.promises.mkdir(dir, { recursive: true });
    // the same folder by another way (a link, or another spelling)
    if (!source && await fs.promises.realpath(dir) === await fs.promises.realpath(path.dirname(file.localPath))) throw alreadyThere();
    let moved: string | null = null;
    if (!copy && !source) {
      try {
        moved = await placeLocal(db, user, file.localPath, dir, virtualDir, name, conflict);
      } catch (err) {
        if (errorCode(err) !== 'EXDEV') throw err; // another disk: copy, then delete
      }
    }
    if (moved === null) {
      const temp = await copyToTemp(db, file, dir);
      try {
        await assertUnchanged(db, vps, file);
        moved = await placeLocal(db, user, temp, dir, virtualDir, name, conflict);
      } finally {
        await fs.promises.rm(temp, { force: true });
      }
      const copied = path.join(dir, moved);
      if (!copy) await removeSource(file.localPath, source, conflict === 'replace' ? null : () => fs.promises.unlink(copied));
    }
    final = moved;
  }
  quota.invalidate(user.username);
  return path.posix.join(virtualDir, final);
}

/**
 * The original of a file that has been copied elsewhere completely. When it
 * cannot be deleted the copy is taken back, or a scheduled rule would make
 * another one at every run.
 */
async function removeSource(localPath: string, cloud: CloudTarget | null, undo: (() => Promise<unknown>) | null): Promise<void> {
  try {
    if (cloud) await cloud.backend.remove(cloud.key);
    else await fs.promises.unlink(localPath);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return; // gone already: the copy is the only one left
    await undo?.().catch(() => undefined);
    throw err;
  }
}

/** Delete a file: into the recycle bin when it is on (cloud storage has none). */
export async function deleteUserFile(db: DatabaseManager, user: User, file: UserFile): Promise<'trashed' | 'deleted'> {
  const cloud = cloudTarget(db, file.localPath);
  let outcome: 'trashed' | 'deleted' = 'deleted';
  if (cloud) await cloud.backend.remove(cloud.key);
  else outcome = await deleteFileAsync(db, user.username, file.virtual, file.localPath);
  getQuotaManager(db).invalidate(user.username);
  return outcome;
}
