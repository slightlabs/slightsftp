/**
 * Reading many of a portal user's files at once: folder listings, search, ZIP
 * downloads and previews. Every path goes through the user's virtual paths and
 * permissions, like a single listing or download.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable } from 'stream';
import type { Request, Response } from 'express';
import { ZipFile } from 'yazl';
import { RateLimiter, throttle } from './bandwidth';
import { cloudTarget } from './cloud-storage';
import { DatabaseManager } from './database';
import { ResolvedUserPath, resolveUserPathAsync, statListedEntry, virtualFolderChildren, vpAllows, VpPermissionKey } from './path-utils';
import { errorCode } from './service-errors';
import { pipelineStages } from './stream-pipeline';
import { User, VirtualPath } from './types';

/** An error answered to the browser with this status. */
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** The temporary file of an upload in progress: not shown to users. */
export const isUploadTemp = (name: string) => /^\.[0-9a-f]{24}\.part$/.test(name);

/** Files and folders one search or ZIP download may go through. */
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 64;
export const MAX_SEARCH_RESULTS = 200;
const MAX_ZIP_SELECTION = 1000;

export interface ListedFile {
  name: string;
  type: 'file' | 'directory';
  size: number;
  modified: Date | null;
}

/** A user's view of their files: their mappings, with symlink checks remembered for one request. */
export class UserFiles {
  readonly vps: VirtualPath[];
  private realRoots = new Map<string, string>();

  constructor(private db: DatabaseManager, user: User) {
    this.vps = db.getEffectiveVirtualPaths(user.id!);
  }

  async resolve(virtual: string, perm: VpPermissionKey): Promise<ResolvedUserPath> {
    const resolved = await resolveUserPathAsync(this.vps, virtual, this.realRoots);
    if (!resolved) throw new HttpError(403, 'No access to this path');
    if (!vpAllows(resolved.virtualPath, perm, virtual)) throw new HttpError(403, 'Permission denied');
    return resolved;
  }

  /** A folder's contents, folders first. */
  async list(virtual: string): Promise<ListedFile[]> {
    // Folders that only lead to mappings: users without a "/" mapping see their
    // mapped folders as the top level ("/photos" for a mapping at /photos/2024, too)
    const children = virtualFolderChildren(this.vps, virtual);
    if (children) return children.map(name => ({ name, type: 'directory', size: 0, modified: null }));

    const target = await this.resolve(virtual, 'canList');
    const files: ListedFile[] = [];
    const cloud = cloudTarget(this.db, target.localPath);
    if (cloud) {
      for (const e of await cloud.backend.list(cloud.key)) {
        files.push({ name: e.name, type: e.isDir ? 'directory' : 'file', size: e.isDir ? 0 : e.size, modified: e.isDir ? null : e.mtime });
      }
    } else {
      if (!(await fs.promises.stat(target.localPath)).isDirectory()) throw new HttpError(400, 'Not a folder');
      const root = path.resolve(target.virtualPath.localPath);
      for (const name of await fs.promises.readdir(target.localPath)) {
        if (isUploadTemp(name)) continue; // still arriving
        // vanished entries and links that lead out of the mapped folder are left out
        const st = await statListedEntry(root, path.join(target.localPath, name));
        if (st) files.push({ name, type: st.isDirectory() ? 'directory' : 'file', size: st.isDirectory() ? 0 : st.size, modified: st.mtime });
      }
    }
    return files.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
  }

  async stat(virtual: string): Promise<Omit<ListedFile, 'name'>> {
    if (virtualFolderChildren(this.vps, virtual)) return { type: 'directory', size: 0, modified: null };
    const resolved = await resolveUserPathAsync(this.vps, virtual, this.realRoots);
    if (!resolved) throw new HttpError(403, 'No access to this path');
    const cloud = cloudTarget(this.db, resolved.localPath);
    const entry = cloud ? await cloud.backend.stat(cloud.key) : null;
    if (cloud && !entry) throw new HttpError(404, 'Not found');
    if (entry) return { type: entry.isDir ? 'directory' : 'file', size: entry.size, modified: entry.mtime };
    const st = await fs.promises.stat(resolved.localPath);
    return { type: st.isDirectory() ? 'directory' : 'file', size: st.size, modified: st.mtime };
  }

  /**
   * Everything below a folder, as far as the user may list it. Folders that
   * cannot be read are skipped, as are links back to a folder being walked.
   */
  async *walk(virtual: string, budget: { left: number }, ancestors: string[] = []): AsyncGenerator<ListedFile & { virtual: string }> {
    let files: ListedFile[];
    let real = virtual;
    try {
      files = await this.list(virtual);
      const resolved = virtualFolderChildren(this.vps, virtual) ? null : await resolveUserPathAsync(this.vps, virtual, this.realRoots);
      if (resolved && !cloudTarget(this.db, resolved.localPath)) real = await fs.promises.realpath(resolved.localPath);
    } catch (err) {
      if (ancestors.length === 0) throw err;
      return;
    }
    if (ancestors.includes(real) || ancestors.length >= MAX_DEPTH) return;
    for (const file of files) {
      if (--budget.left < 0) throw new HttpError(413, `That is more than ${MAX_ENTRIES.toLocaleString('en-US')} files and folders. Choose fewer.`);
      const child = path.posix.join(virtual, file.name);
      yield { ...file, virtual: child };
      if (file.type === 'directory') yield* this.walk(child, budget, [...ancestors, real]);
    }
  }

  async mayRead(virtual: string): Promise<boolean> {
    return this.resolve(virtual, 'canRead').then(() => true, () => false);
  }

  /** Open a file for reading (checked again: permissions may have changed since it was listed). */
  async open(virtual: string): Promise<Readable> {
    const target = await this.resolve(virtual, 'canRead');
    const cloud = cloudTarget(this.db, target.localPath);
    return cloud ? cloud.backend.read(cloud.key) : fs.createReadStream(target.localPath);
  }
}

// ── search ───────────────────────────────────────────────────────────────

export interface SearchResult extends ListedFile {
  virtual: string;
}

/** Files and folders below `virtual` whose name contains every word of `query`. */
export async function searchFiles(files: UserFiles, virtual: string, query: string, stopped: () => boolean): Promise<{ results: SearchResult[]; truncated: boolean }> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: SearchResult[] = [];
  try {
    for await (const entry of files.walk(virtual, { left: MAX_ENTRIES })) {
      if (stopped()) break;
      const name = entry.name.toLowerCase();
      if (!words.every(w => name.includes(w))) continue;
      if (results.length >= MAX_SEARCH_RESULTS) return { results, truncated: true };
      results.push(entry);
    }
  } catch (err) {
    // too many files to look through: what was found so far
    if (err instanceof HttpError && err.status === 413) return { results, truncated: true };
    throw err;
  }
  return { results, truncated: false };
}

// ── ZIP downloads ────────────────────────────────────────────────────────

interface ZipEntry {
  virtual: string;
  /** path inside the archive */
  name: string;
  isDir: boolean;
  modified: Date | null;
}

interface PendingZip {
  id: string;
  fileName: string;
  entries: ZipEntry[];
  expires: number;
}

/**
 * A ZIP download takes two requests: the first checks the selection (and can
 * show an error in the page), the second is the browser's download. Between
 * them the selection is kept here: one per user, for a minute.
 */
export class ZipDownloads {
  private pending = new Map<string, PendingZip>();

  async prepare(files: UserFiles, username: string, folder: string, names: unknown, normalize: (p: unknown) => string): Promise<{ id: string; files: number }> {
    if (!Array.isArray(names) || names.length === 0) throw new HttpError(400, 'Choose some files first');
    if (names.length > MAX_ZIP_SELECTION) throw new HttpError(413, `Choose at most ${MAX_ZIP_SELECTION} files and folders`);
    const budget = { left: MAX_ENTRIES };
    const found = new Map<string, ZipEntry>();
    const inFolder = folder === '/' ? '/' : folder + '/';
    const add = (virtual: string, isDir: boolean, modified: Date | null) =>
      found.set(virtual, { virtual, name: virtual.slice(inFolder.length).replace(/\\/g, '_'), isDir, modified });

    for (const name of names) {
      if (typeof name !== 'string' || !name) throw new HttpError(400, 'Choose some files first');
      const virtual = normalize(inFolder + name); // refuses ".."
      if (!virtual.startsWith(inFolder) || virtual === inFolder) throw new HttpError(400, 'Not in this folder');
      const st = await files.stat(virtual);
      if (st.type === 'file') {
        await files.resolve(virtual, 'canRead');
        add(virtual, false, st.modified);
        continue;
      }
      add(virtual, true, st.modified);
      for await (const entry of files.walk(virtual, budget)) {
        if (entry.type === 'directory') add(entry.virtual, true, entry.modified);
        else if (await files.mayRead(entry.virtual)) add(entry.virtual, false, entry.modified);
      }
    }
    const entries = [...found.values()];
    const fileCount = entries.filter(e => !e.isDir).length;
    if (!fileCount) throw new HttpError(400, 'There are no files to download');

    const base = names.length === 1 ? path.posix.basename(names[0]) : path.posix.basename(folder);
    const id = crypto.randomBytes(16).toString('hex');
    for (const [user, p] of this.pending) if (p.expires < Date.now()) this.pending.delete(user);
    this.pending.set(username, { id, fileName: `${base || 'files'}.zip`, entries, expires: Date.now() + 60_000 });
    return { id, files: fileCount };
  }

  /** The prepared selection (once), or null. */
  take(username: string, id: string): PendingZip | null {
    const pending = this.pending.get(username);
    if (!pending || pending.id !== id) return null;
    this.pending.delete(username);
    return pending.expires < Date.now() ? null : pending;
  }
}

/** Stream a prepared selection as a ZIP file; nothing is stored on the server. */
export async function sendZip(res: Response, files: UserFiles, pending: PendingZip, limiter: RateLimiter | null, onFile: (virtual: string) => void): Promise<void> {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  let current: Readable | undefined;
  zip.on('error', err => output.destroy(err as Error));
  for (const entry of pending.entries) {
    const mtime = entry.modified ?? new Date();
    if (entry.isDir) {
      zip.addEmptyDirectory(entry.name, { mtime });
      continue;
    }
    // opened one after another, as the archive reaches them
    zip.addReadStreamLazy(entry.name, { mtime, compressionLevel: 1 }, cb => {
      files.open(entry.virtual).then(stream => {
        current = stream;
        onFile(entry.virtual);
        cb(null, stream);
      }, err => cb(err, undefined as never));
    });
  }
  zip.end();
  res.attachment(pending.fileName);
  res.type('application/zip');
  try {
    await pipelineStages(output, ...(limiter ? [throttle(limiter)] : []), res);
  } finally {
    current?.destroy(); // a cancelled download lets go of the file it was reading
  }
}

// ── previews ─────────────────────────────────────────────────────────────

/** Types a browser can show without running anything in them: no HTML or SVG. */
const PREVIEW_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf',
};
const TEXT_EXTENSIONS = new Set(['txt', 'md', 'csv', 'tsv', 'log', 'json', 'xml', 'yml', 'yaml', 'ini', 'conf', 'cfg', 'sql', 'sh', 'ps1', 'bat', 'py', 'js', 'ts', 'css', 'html', 'htm']);
/** Text files are shown up to this size. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;

export function previewType(name: string): string | null {
  const ext = path.posix.extname(name).slice(1).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return 'text/plain; charset=utf-8'; // also HTML and scripts: shown, never run
  return PREVIEW_TYPES[ext] ?? null;
}

/** Send a file to be shown in the page. */
export async function sendPreview(req: Request, res: Response, db: DatabaseManager, files: UserFiles, virtual: string, limiter: RateLimiter | null, logRead: () => void): Promise<void> {
  const type = previewType(virtual);
  if (!type) throw new HttpError(415, 'This kind of file has no preview');
  const target = await files.resolve(virtual, 'canRead');
  const st = await files.stat(virtual);
  if (st.type === 'directory') throw new HttpError(400, 'This is a folder');
  logRead();

  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, no-cache');
  // should a browser ever treat a file as a page, it can run nothing and is not this site
  // (the browser's own PDF viewer does not work sandboxed)
  res.setHeader('Content-Security-Policy', type === 'application/pdf' ? "script-src 'none'; frame-ancestors 'none'" : "default-src 'none'; sandbox; frame-ancestors 'none'");

  const cloud = cloudTarget(db, target.localPath);
  const throttled = limiter ? [throttle(limiter)] : [];
  if (type.startsWith('text/')) {
    const truncated = st.size > TEXT_PREVIEW_BYTES;
    if (truncated) res.setHeader('X-Preview-Truncated', 'true');
    if (cloud) {
      const source = await cloud.backend.read(cloud.key);
      await pipelineStages(source, firstBytes(TEXT_PREVIEW_BYTES), ...throttled, res).finally(() => source.destroy());
    } else {
      await pipelineStages(fs.createReadStream(target.localPath, { end: TEXT_PREVIEW_BYTES - 1 }), ...throttled, res);
    }
    return;
  }
  if (!cloud && !limiter) {
    // with ranges, so a video can be wound forward
    await new Promise<void>((resolve, reject) => {
      res.sendFile(target.localPath, { dotfiles: 'allow', cacheControl: false }, err => {
        if (err && !res.headersSent && errorCode(err) !== 'ECONNABORTED') reject(err);
        else resolve();
      });
    });
    return;
  }
  res.setHeader('Content-Length', String(st.size));
  await pipelineStages(cloud ? await cloud.backend.read(cloud.key) : fs.createReadStream(target.localPath), ...throttled, res);
}

/** Pass on the first `limit` bytes and end there. */
async function* limitBytes(source: AsyncIterable<Buffer>, limit: number): AsyncGenerator<Buffer> {
  let left = limit;
  for await (const chunk of source) {
    yield chunk.subarray(0, left);
    left -= chunk.length;
    if (left <= 0) return;
  }
}
const firstBytes = (limit: number) => ((source: AsyncIterable<Buffer>) => limitBytes(source, limit)) as unknown as NodeJS.ReadWriteStream;
