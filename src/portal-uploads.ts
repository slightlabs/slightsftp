/**
 * Portal uploads that survive a lost connection. The browser sends a large
 * file in pieces; the server keeps what has arrived in a temporary file and
 * says where to go on, also after the page was reloaded or the server
 * restarted. The finished file replaces the old one in one step.
 *
 *   POST   /uploads            { path, size, lastModified } → { id, offset }
 *   GET    /uploads/:id        → { offset } or { done }
 *   PUT    /uploads/:id?offset=N   the next bytes → { offset } or { done }
 *   DELETE /uploads/:id        give it up
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable, Transform } from 'stream';
import { getLimiter, throttle } from './bandwidth';
import { checksumsEnabled, uploadChecksum } from './checksum';
import { cloudTarget, isCloudPath, parentKey, receiveCloudFile, stagingDir } from './cloud-storage';
import { DatabaseManager } from './database';
import { PortalUpload } from './db/portal-uploads';
import logger from './logger';
import { HttpError, isUploadTemp } from './portal-files';
import { QuotaExceededError, getQuotaManager, quotaLimiter } from './quota';
import { errorMessage } from './service-errors';
import { pipelineStages } from './stream-pipeline';
import { User } from './types';

/** An upload nobody continues is removed after this long. */
export const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_UNFINISHED = 100;
/** How long a finished upload is remembered, for a browser that missed the answer. */
const REMEMBER_DONE_MS = 10 * 60 * 1000;

export interface UploadTarget { virtual: string; localPath: string }
export type UploadState = { offset: number; done?: false } | { done: true; path: string; size: number };

interface Options {
  /** where a portal path leads, for a user allowed to write there (throws otherwise) */
  resolve: (user: User, virtual: unknown) => UploadTarget;
  logActivity: (username: string, action: string, filePath: string, success: boolean, extra?: { bytes?: number; checksum?: string }) => void;
}

/** A request working on an upload. Another one for the same upload takes over, unless it is being finished. */
interface Active { stop: () => void; ended: Promise<unknown> }

export class PortalUploads {
  private active = new Map<string, Active>();
  private finished = new Map<string, { username: string; state: UploadState; at: number }>();
  private timer: NodeJS.Timeout;

  constructor(private db: DatabaseManager, private options: Options) {
    this.timer = setInterval(() => { this.removeStale().catch(err => logger.error('Removing old uploads failed:', err)); }, 60 * 60 * 1000);
    this.timer.unref();
  }

  close(): void { clearInterval(this.timer); }

  /** Start an upload, or find the unfinished one of the same file. */
  async begin(user: User, body: { path?: unknown; size?: unknown; lastModified?: unknown } = {}): Promise<{ id: string; offset: number }> {
    const size = Number(body.size);
    const lastModified = Number(body.lastModified ?? 0);
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'The file size is not valid');
    if (!Number.isSafeInteger(lastModified)) throw new HttpError(400, 'The file date is not valid');
    const target = this.options.resolve(user, body.path);
    const replaced = await this.checkTarget(target);

    const mine = this.db.listPortalUploads(user.username);
    const same = mine.find(u => u.virtualPath === target.virtual && u.localPath === target.localPath && u.size === size && u.lastModified === lastModified);
    if (same) {
      await this.takeOver(same.id);
      // (finished while we waited: then this is a new upload)
      if (this.db.getPortalUpload(same.id)) {
        this.db.touchPortalUpload(same.id);
        return { id: same.id, offset: await received(same) };
      }
    }
    if (mine.length >= MAX_UNFINISHED) throw new HttpError(429, 'You have too many unfinished uploads. Try again tomorrow, or ask your administrator.');
    await this.roomFor(user, size - replaced, target.virtual);
    const id = crypto.randomBytes(12).toString('hex');
    // next to the file it becomes, so that finishing is a rename
    const folder = isCloudPath(target.localPath) ? stagingDir() : path.dirname(target.localPath);
    this.db.savePortalUpload({
      id, username: user.username, virtualPath: target.virtual, localPath: target.localPath, tempPath: path.join(folder, `.${id}.part`), size, lastModified, updatedAt: Date.now(),
    });
    return { id, offset: 0 };
  }

  async state(user: User, id: string): Promise<UploadState> {
    await this.takeOver(id);
    const done = this.finished.get(id);
    if (done && done.username === user.username) return done.state;
    return { offset: await received(this.find(user, id)) };
  }

  /** The bytes from `offset` on. Whatever arrived counts, also when the connection breaks half-way. */
  async append(user: User, id: string, offset: number, body: Readable): Promise<UploadState> {
    await this.takeOver(id);
    const done = this.finished.get(id);
    if (done && done.username === user.username) { body.resume(); return done.state; }
    const upload = this.find(user, id);
    let stop = () => { body.destroy(new Error('Continued by another request')); };
    const work = this.write(user, upload, offset, body, () => { stop = () => undefined; });
    this.active.set(id, { stop: () => stop(), ended: work.catch(() => undefined) });
    try {
      return await work;
    } finally {
      this.active.delete(id);
    }
  }

  async cancel(user: User, id: string): Promise<void> {
    await this.takeOver(id);
    if (this.finished.get(id)?.username === user.username) return; // too late: the file is there
    await this.remove(this.find(user, id));
  }

  /** Remove uploads that were not continued for a day. */
  async removeStale(now = Date.now()): Promise<number> {
    for (const [id, done] of this.finished) if (now - done.at > REMEMBER_DONE_MS) this.finished.delete(id);
    let removed = 0;
    for (const upload of this.db.stalePortalUploads(now - UPLOAD_EXPIRY_MS)) {
      if (this.active.has(upload.id)) continue;
      await this.remove(upload);
      removed++;
    }
    return removed;
  }

  // ── inside ───────────────────────────────────────────────────────────────

  private find(user: User, id: string): PortalUpload {
    const upload = this.db.getPortalUpload(id);
    if (!upload || upload.username !== user.username) throw new HttpError(404, 'This upload has expired. Start it again.');
    return upload;
  }

  /** A browser that lost its connection comes back before the server notices: end the old request first. */
  private async takeOver(id: string): Promise<void> {
    for (let other = this.active.get(id); other; other = this.active.get(id)) {
      other.stop();
      await other.ended;
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  /** The folder must exist and the name not be a folder's. Returns the size of the file to be replaced. */
  private async checkTarget(target: UploadTarget): Promise<number> {
    if (target.virtual === '/' || path.basename(target.localPath) === '') throw new HttpError(400, 'A file name is required');
    const cloud = cloudTarget(this.db, target.localPath);
    const folder = cloud ? await cloud.backend.stat(parentKey(cloud.key))
      : await fs.promises.stat(path.dirname(target.localPath)).then(st => ({ isDir: st.isDirectory() }), () => null);
    if (!folder?.isDir) throw new HttpError(404, 'Folder not found');
    const existing = cloud ? await cloud.backend.stat(cloud.key)
      : await fs.promises.stat(target.localPath).then(st => ({ isDir: st.isDirectory(), size: st.size }), () => null);
    if (existing?.isDir) throw new HttpError(409, 'A folder with that name exists');
    return existing?.size || 0;
  }

  private async roomFor(user: User, bytes: number, virtual: string): Promise<void> {
    try {
      await getQuotaManager(this.db).assertRoom(user, bytes);
    } catch (err) {
      throw this.quotaError(user, virtual, err);
    }
  }

  private quotaError(user: User, virtual: string, err: unknown): unknown {
    if (!(err instanceof QuotaExceededError)) return err;
    getQuotaManager(this.db).invalidate(user.username);
    this.options.logActivity(user.username, 'PORTAL_UPLOAD_DENIED (quota exceeded)', virtual, false);
    return new HttpError(413, err.message);
  }

  private async write(user: User, upload: PortalUpload, offset: number, body: Readable, finishing: () => void): Promise<UploadState> {
    // permissions and folders may have changed since the last piece
    const target = this.options.resolve(user, upload.virtualPath);
    if (target.localPath !== upload.localPath) {
      await this.remove(upload);
      throw new HttpError(409, 'The folder has changed. Start the upload again.');
    }
    const replaced = await this.checkTarget(target);
    const at = await received(upload);
    if (offset !== at) throw Object.assign(new HttpError(409, 'The upload continues at another place'), { offset: at });

    const quota = getQuotaManager(this.db);
    let left = upload.size - at;
    const stages: NodeJS.ReadWriteStream[] = [new Transform({
      transform(chunk: Buffer, _enc, cb) {
        left -= chunk.length;
        if (left < 0) cb(new HttpError(400, 'More data than the file has'));
        else cb(null, chunk);
      },
    })];
    if (user.quotaBytes) {
      await quota.usage(user); // the running figure must exist before it is checked against
      // the old file's size is freed once it is replaced
      stages.push(quotaLimiter(quota, user, Math.max(0, replaced - at)));
    }
    const limiter = getLimiter(this.db, user, 'upload');
    if (limiter) stages.push(throttle(limiter));
    // never through a link somebody put in its place
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
    try {
      await pipelineStages(body, ...stages, fs.createWriteStream(upload.tempPath, { flags: flags as unknown as string, mode: 0o666 }));
    } catch (err) {
      this.db.touchPortalUpload(upload.id);
      if (user.quotaBytes) quota.invalidate(user.username);
      if (err instanceof QuotaExceededError || err instanceof HttpError) await this.remove(upload);
      throw this.quotaError(user, upload.virtualPath, err);
    }
    this.db.touchPortalUpload(upload.id);
    const now = await received(upload);
    if (now < upload.size) return { offset: now };
    finishing(); // from here on another request waits instead of interrupting
    return this.finish(user, upload);
  }

  private async finish(user: User, upload: PortalUpload): Promise<UploadState> {
    const cloud = cloudTarget(this.db, upload.localPath);
    let checksum: string | undefined;
    if (cloud) {
      const stored = await receiveCloudFile(fs.createReadStream(upload.tempPath), [], cloud.backend, cloud.key);
      checksum = checksumsEnabled(this.db) ? stored.sha256 : undefined;
      await fs.promises.rm(upload.tempPath, { force: true });
    } else {
      await fs.promises.rename(upload.tempPath, upload.localPath);
    }
    this.db.deletePortalUpload(upload.id);
    const state: UploadState = { done: true, path: upload.virtualPath, size: upload.size };
    this.finished.set(upload.id, { username: user.username, state, at: Date.now() });
    const log = (sum?: string) => this.options.logActivity(user.username, 'PORTAL_UPLOAD', upload.virtualPath, true, { bytes: upload.size, checksum: sum });
    // reading a large file back takes a while: the browser need not wait for it
    if (cloud) log(checksum);
    else uploadChecksum(this.db, upload.localPath).then(log, (err: unknown) => { logger.warn(`Checksum of an upload failed: ${errorMessage(err)}`); log(); });
    return state;
  }

  private async remove(upload: PortalUpload): Promise<void> {
    // the name is checked: a path from a restored backup is not deleted blindly
    if (isUploadTemp(path.basename(upload.tempPath))) await fs.promises.rm(upload.tempPath, { force: true });
    this.db.deletePortalUpload(upload.id);
    getQuotaManager(this.db).invalidate(upload.username);
  }
}

/** Bytes that have arrived. */
async function received(upload: PortalUpload): Promise<number> {
  const stat = await fs.promises.lstat(upload.tempPath).catch(() => null);
  if (!stat) return 0;
  if (!stat.isFile() || stat.size > upload.size) {
    await fs.promises.rm(upload.tempPath, { force: true }); // not ours: start over
    return 0;
  }
  return stat.size;
}
