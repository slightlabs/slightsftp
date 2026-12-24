/**
 * Share links (/s/<token>): download links for a file or folder, and upload-only
 * "drop box" links into a folder. Links can expire, be password protected,
 * have a download limit and be revoked.
 *
 * Every request re-checks the owner's *current* access, so removing a user's
 * permissions (or the user) also disables their links.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { pipelineStages } from './stream-pipeline';
import express, { Request, Response } from 'express';
import { accountActive } from './account-status';
import { DatabaseManager } from './database';
import { resolveUserPath, statListedEntry } from './path-utils';
import { vpAllows } from './access-policy';
import { hashPassword, verifyPasswordHash, verifyPasswordHashAsync } from './password';
import { Share, ShareType, User } from './types';
import logger from './logger';
import { hashStage, uploadChecksum, uploadHasher } from './checksum';
import { QuotaExceededError, getQuotaManager, quotaLimiter } from './quota';
import { getLimiter, sendFileThrottled, throttle } from './bandwidth';
import { getLoginGuard, TOO_MANY_ATTEMPTS } from './login-guard';
import { checksumsEnabled } from './checksum';
import { cloudTarget, isCloudPath, joinKey, receiveCloudFile, sendCloudFile, statPath } from './cloud-storage';
import { errorMessage, errorCode } from './service-errors';

const UNLOCK_TTL_MS = 60 * 60 * 1000;
/** How long range requests may continue a download without counting as a new one. */
const CONTINUE_DOWNLOAD_MS = 60 * 60 * 1000;

export class ShareError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function newShareToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function shareUrl(req: Request, token: string): string {
  return `${req.protocol}://${req.get('host')}/s/${token}`;
}

export interface CreateShareInput {
  path: string;
  type: ShareType;
  password?: string;
  expiresInDays?: number;
  maxDownloads?: number;
}

/** Validate and store a new share for `owner`. Throws ShareError on bad input. */
export async function createShare(db: DatabaseManager, owner: User, input: CreateShareInput): Promise<Share> {
  const type: ShareType = input.type === 'upload' ? 'upload' : 'download';
  const virtual = normalizeVirtual(input.path);
  const resolved = resolveUserPath(db.getEffectiveVirtualPaths(owner.id!), virtual);
  const found = resolved ? await statPath(db, resolved.localPath) : null;
  if (!resolved || !found) throw new ShareError(404, 'File or folder not found');
  const isDir = found.isDir;

  if (type === 'upload') {
    if (!isDir) throw new ShareError(400, 'Upload links must point to a folder');
    if (!shareAllowed(resolved.virtualPath, 'upload', true, virtual)) throw new ShareError(403, 'You cannot upload to this folder');
  } else {
    if (!shareAllowed(resolved.virtualPath, 'download', isDir, virtual)) throw new ShareError(403, 'You cannot share this item');
  }

  const days = input.expiresInDays === undefined || input.expiresInDays === null ? undefined : Number(input.expiresInDays);
  if (days !== undefined && (!Number.isFinite(days) || days <= 0 || days > 3650)) throw new ShareError(400, 'Expiry must be between 1 and 3650 days');
  const maxDownloads = input.maxDownloads === undefined || input.maxDownloads === null ? null : Number(input.maxDownloads);
  if (maxDownloads !== null && (!Number.isInteger(maxDownloads) || maxDownloads < 1)) throw new ShareError(400, 'Download limit must be a positive whole number');
  if (input.password !== undefined && input.password !== '' && String(input.password).length < 4) throw new ShareError(400, 'Link passwords need at least 4 characters');

  const share: Share = {
    token: newShareToken(),
    owner: owner.username,
    type,
    virtualPath: virtual,
    passwordHash: input.password ? hashPassword(String(input.password)) : null,
    expiresAt: days ? new Date(Date.now() + days * 86_400_000).toISOString() : null,
    maxDownloads: type === 'download' ? maxDownloads : null,
  };
  share.id = db.createShare(share);
  return db.getShare(share.id)!;
}

/**
 * May the owner's mapping back a share of this kind at `virtual`? Upload links
 * need Write inside the folder; a shared file needs Read; a shared folder needs
 * List and Read. "Apply to subdirectories" is honoured (vpAllows).
 */
function shareAllowed(vp: Parameters<typeof vpAllows>[0], type: ShareType, isDir: boolean, virtual: string): boolean {
  const inside = path.posix.join(virtual, 'entry');
  if (type === 'upload') return vpAllows(vp, 'canWrite', inside);
  if (!isDir) return vpAllows(vp, 'canRead', virtual);
  return vpAllows(vp, 'canList', virtual) && vpAllows(vp, 'canRead', inside);
}

/** Public view of a share (never includes the password hash). */
export function describeShare(share: Share, url?: string) {
  const { passwordHash, ...rest } = share;
  return { ...rest, url, hasPassword: !!passwordHash, status: shareStatus(share) };
}

export function shareStatus(share: Share): 'active' | 'revoked' | 'expired' | 'exhausted' {
  if (share.revoked) return 'revoked';
  if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) return 'expired';
  if (share.type === 'download' && share.maxDownloads && (share.downloadCount || 0) >= share.maxDownloads) return 'exhausted';
  return 'active';
}

function normalizeVirtual(p: unknown): string {
  if (typeof p !== 'string' || !p) return '/';
  const posix = p.replace(/\\/g, '/');
  if (posix.split('/').includes('..')) throw new ShareError(403, 'Invalid path');
  return path.posix.normalize('/' + posix).replace(/(.)\/$/, '$1');
}

/** Names Windows reserves for devices, with or without an extension ("CON", "nul.txt", "COM1"). */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

/**
 * A safe single file name for uploads: no separators, no dot names, no control
 * characters, and nothing Windows would read differently (":" names an
 * alternate data stream of another file, device names, trailing dots / spaces).
 */
export function safeFileName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const base = name.replace(/\\/g, '/').split('/').pop()!.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!base || base === '.' || base === '..' || base.length > 255) return null;
  if (/[<>:"|?*]/.test(base) || /[. ]$/.test(base) || WINDOWS_DEVICE.test(base)) return null;
  return base;
}

export interface ShareRouteOptions {
  logActivity: (username: string, action: string, filePath: string, success: boolean, extra?: { bytes?: number; checksum?: string }) => void;
  secureCookies: () => boolean;
}

export function registerShareRoutes(app: express.Application, db: DatabaseManager, options: ShareRouteOptions): void {
  const unlocked = new Map<string, { shareId: number; expires: number }>();
  /** Forget expired unlocks (and bound the memory many unlocks can take). */
  const sweepUnlocked = () => {
    const now = Date.now();
    for (const [id, u] of unlocked) if (u.expires < now) unlocked.delete(id);
    while (unlocked.size > 10_000) unlocked.delete(unlocked.keys().next().value!);
  };
  /** Drop-box file names being uploaded right now (two uploads never pick the same name). */
  const reserved = new Set<string>();
  const router = express.Router({ mergeParams: true });

  /** Look the share up and confirm it is usable right now. */
  /** Downloads claimed recently, by share, client address and file: their range requests are not new downloads. */
  const downloads = new Map<string, number>();
  const downloadKey = (shareId: number, ip: string | undefined, file: string) => `${shareId}|${ip || ''}|${file}`;
  const rememberDownload = (shareId: number, ip: string | undefined, virtual: string) => {
    const now = Date.now();
    for (const [k, until] of downloads) if (until < now) downloads.delete(k);
    while (downloads.size > 10_000) downloads.delete(downloads.keys().next().value!);
    downloads.set(downloadKey(shareId, ip, virtual), now + CONTINUE_DOWNLOAD_MS);
  };
  const recentDownload = (shareId: number, ip: string | undefined, relative: string) => {
    const share = db.getShare(shareId);
    if (!share) return false;
    // the same virtual path claim() records (a shared file ignores ?path)
    const virtual = relative === '/' ? share.virtualPath : path.posix.join(share.virtualPath, relative);
    const until = downloads.get(downloadKey(shareId, ip, virtual)) ?? downloads.get(downloadKey(shareId, ip, share.virtualPath));
    return until !== undefined && until >= Date.now();
  };

  const load = async (req: Request, opts: { unlock?: boolean; exhaustedOk?: boolean } = {}) => {
    const share = db.getShareByToken(String(req.params.token));
    if (!share || share.revoked) throw new ShareError(404, 'This link does not exist or was revoked');
    const status = shareStatus(share);
    if (status === 'expired') throw new ShareError(410, 'This link has expired');
    if (status === 'exhausted' && !opts.exhaustedOk) throw new ShareError(410, 'This link has reached its download limit');

    // the owner's *current* access, every time: revoking it disables the link
    const owner = db.getUser(share.owner);
    const resolved = owner ? resolveUserPath(db.getEffectiveVirtualPaths(owner.id!), share.virtualPath) : null;
    const found = owner && resolved ? await statPath(db, resolved.localPath).catch(() => null) : null;
    // links belong to the web file portal: an owner who lost web file access loses them too
    if (!owner || !owner.portalEnabled || !accountActive(owner) || !resolved || !found || !shareAllowed(resolved.virtualPath, share.type, found.isDir, share.virtualPath)) {
      throw new ShareError(404, 'This link is no longer available');
    }

    if (opts.unlock !== false && share.passwordHash) {
      const session = unlocked.get(req.cookies?.[`share_${share.id}`] || '');
      if (!session || session.shareId !== share.id || session.expires < Date.now()) {
        throw new ShareError(401, 'Password required');
      }
    }
    return { share, owner, resolved, isDir: found.isDir, found };
  };
  type ShareContext = Awaited<ReturnType<typeof load>>;

  /**
   * Map a path inside a shared folder to disk, refusing anything outside it,
   * and anything the owner may not list / read there (a deeper folder can have
   * other permissions than the shared one).
   */
  const inside = (ctx: ShareContext, rel: unknown, perm: 'canList' | 'canRead') => {
    const relative = normalizeVirtual(rel);
    if (!ctx.isDir) return { virtual: ctx.share.virtualPath, localPath: ctx.resolved.localPath, relative: '/', root: ctx.resolved.localPath };
    const virtual = path.posix.join(ctx.share.virtualPath, relative);
    const target = resolveUserPath(db.getEffectiveVirtualPaths(ctx.owner.id!), virtual);
    const cloud = isCloudPath(ctx.resolved.localPath);
    const root = cloud ? ctx.resolved.localPath : path.resolve(ctx.resolved.localPath);
    const sep = cloud ? '/' : path.sep;
    if (!target || (target.localPath !== root && !target.localPath.startsWith(root + sep))) {
      throw new ShareError(403, 'Invalid path');
    }
    if (!vpAllows(target.virtualPath, perm, virtual)) throw new ShareError(403, 'Permission denied');
    return { virtual, localPath: target.localPath, relative, root: cloud ? root : path.resolve(target.virtualPath.localPath) };
  };

  const handle = (fn: (req: Request, res: Response) => Promise<void> | void) => async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof ShareError) res.status(err.status).json({ error: errorMessage(err) });
      else if (errorCode(err) === 'ENAMETOOLONG') res.status(400).json({ error: 'The name is too long' });
      else if (errorCode(err) === 'ENOENT') res.status(404).json({ error: 'Not found' });
      else {
        logger.error('Share error:', err);
        res.status(500).json({ error: 'Internal error' });
      }
    }
  };

  router.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'share.html'));
  });

  router.get('/info', handle(async (req, res) => {
    const ctx = await load(req, { unlock: false });
    const locked = !!ctx.share.passwordHash && await load(req).then(() => false, () => true);
    res.json({
      type: ctx.share.type,
      name: ctx.found.name || path.posix.basename(ctx.share.virtualPath) || ctx.share.virtualPath,
      isDirectory: ctx.isDir,
      size: ctx.isDir ? null : ctx.found.size,
      // who shared it is only shown once the link is unlocked
      owner: locked ? undefined : ctx.share.owner,
      expiresAt: ctx.share.expiresAt,
      remainingDownloads: ctx.share.maxDownloads ? ctx.share.maxDownloads - (ctx.share.downloadCount || 0) : null,
      requiresPassword: !!ctx.share.passwordHash,
      locked,
    });
  }));

  router.post('/unlock', handle(async (req, res) => {
    const ctx = await load(req, { unlock: false });
    if (!ctx.share.passwordHash) {
      res.json({ success: true });
      return;
    }
    const guard = getLoginGuard(db);
    const ip = req.ip;
    if (guard.isBanned(ip)) throw new ShareError(429, TOO_MANY_ATTEMPTS);
    const { valid } = await verifyPasswordHashAsync(ctx.share.passwordHash, String(req.body?.password || ''));
    if (guard.isBanned(ip)) throw new ShareError(429, TOO_MANY_ATTEMPTS); // meanwhile, by a burst of guesses
    if (!valid) {
      options.logActivity(ctx.share.owner, 'SHARE_UNLOCK_FAILED', ctx.share.virtualPath, false);
      guard.recordFailure(ip, 'share link');
      throw new ShareError(401, 'Wrong password');
    }
    guard.recordSuccess(ip);
    const id = crypto.randomBytes(24).toString('hex');
    sweepUnlocked();
    unlocked.set(id, { shareId: ctx.share.id!, expires: Date.now() + UNLOCK_TTL_MS });
    res.cookie(`share_${ctx.share.id}`, id, { httpOnly: true, sameSite: 'lax', secure: options.secureCookies(), maxAge: UNLOCK_TTL_MS, path: `/s/${ctx.share.token}` });
    res.json({ success: true });
  }));

  router.get('/list', handle(async (req, res) => {
    const ctx = await load(req);
    if (ctx.share.type !== 'download' || !ctx.isDir) throw new ShareError(400, 'Not a shared folder');
    const target = inside(ctx, req.query.path, 'canList');
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      const files = (await cloud.backend.list(cloud.key))
        .map(e => ({ name: e.name, type: e.isDir ? 'directory' : 'file', size: e.isDir ? 0 : e.size, modified: e.isDir ? null : e.mtime }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
      res.json({ path: target.relative, files });
      return;
    }
    const names = await fs.promises.readdir(target.localPath);
    const files = [];
    for (const name of names) {
      // links that lead out of the owner's folder are not listed
      const st = await statListedEntry(target.root, path.join(target.localPath, name));
      if (st) files.push({ name, type: st.isDirectory() ? 'directory' : 'file', size: st.isDirectory() ? 0 : st.size, modified: st.mtime });
    }
    files.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    res.json({ path: target.relative, files });
  }));

  router.get('/download', handle(async (req, res) => {
    // A range request that continues a download this client started (video players,
    // download managers, a resumed download) is not another download: it is neither
    // counted nor refused when that download used up the link's last one
    const relative = normalizeVirtual(req.query.path);
    // (a range from byte 0 is a whole new copy and counts)
    const continuing = /^bytes=\s*[1-9]\d*-/.test(String(req.headers.range || '')) && recentDownload(Number(db.getShareByToken(String(req.params.token))?.id), req.ip, relative);
    const ctx = await load(req, { exhaustedOk: continuing });
    if (ctx.share.type !== 'download') throw new ShareError(400, 'This is an upload link');
    const target = inside(ctx, req.query.path, 'canRead');
    // counted before sending, atomically: concurrent downloads cannot exceed the limit
    const claim = () => {
      if (continuing) return;
      if (!db.claimShareDownload(ctx.share.id!)) throw new ShareError(410, 'This link has reached its download limit');
      rememberDownload(ctx.share.id!, req.ip, target.virtual);
    };
    // HEAD (link previews, scanners, download managers) sends no file: not a download
    const headOnly = (name: string, size: number): boolean => {
      if (req.method !== 'HEAD') return false;
      res.attachment(name);
      res.setHeader('Content-Length', String(size));
      res.end();
      return true;
    };
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      const entry = await cloud.backend.stat(cloud.key);
      if (!entry) throw new ShareError(404, 'Not found');
      if (entry.isDir) throw new ShareError(400, 'Cannot download a folder');
      if (headOnly(entry.name || 'download', entry.size)) return;
      claim();
      options.logActivity(ctx.share.owner, 'SHARE_DOWNLOAD', target.virtual, true);
      await sendCloudFile(res, cloud.backend, cloud.key, entry, getLimiter(db, ctx.owner, 'download'));
      return;
    }
    const stat = await fs.promises.stat(target.localPath);
    if (stat.isDirectory()) throw new ShareError(400, 'Cannot download a folder');
    if (headOnly(path.basename(target.localPath), stat.size)) return;
    claim();
    options.logActivity(ctx.share.owner, 'SHARE_DOWNLOAD', target.virtual, true);
    await sendFileThrottled(res, target.localPath, path.basename(target.localPath), getLimiter(db, ctx.owner, 'download'));
  }));

  router.put('/upload', handle(async (req, res) => {
    const ctx = await load(req);
    if (ctx.share.type !== 'upload') throw new ShareError(400, 'This link does not accept uploads');
    const name = safeFileName(req.query.name);
    if (!name) throw new ShareError(400, 'A valid file name is required');

    const cloud = cloudTarget(db, ctx.resolved.localPath);
    if (cloud) {
      await uploadToCloud(req, res, ctx, cloud, name);
      return;
    }

    // Never overwrite: "report.pdf" becomes "report (1).pdf", ... (names being
    // uploaded by someone else right now count as taken)
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let finalName = name;
    const taken = (n: string) => reserved.has(path.join(ctx.resolved.localPath, n)) || fs.existsSync(path.join(ctx.resolved.localPath, n));
    for (let i = 1; taken(finalName); i++) finalName = `${stem} (${i})${ext}`;

    const finalPath = path.join(ctx.resolved.localPath, finalName);
    reserved.add(finalPath);
    try {
      const temp = path.join(ctx.resolved.localPath, `.${crypto.randomBytes(12).toString('hex')}.part`);
      // Uploads count against the link owner's storage quota
      const quota = getQuotaManager(db);
      if (ctx.owner.quotaBytes) {
        try {
          await quota.assertRoom(ctx.owner, Number(req.headers['content-length'] || 0));
        } catch (err) {
          if (err instanceof QuotaExceededError) throw new ShareError(413, 'This folder is full');
          throw err;
        }
      }
      const hasher = uploadHasher(db); // checksum computed on the way in
      try {
        const stages: NodeJS.ReadWriteStream[] = [];
        if (ctx.owner.quotaBytes) stages.push(quotaLimiter(quota, ctx.owner));
        const limiter = getLimiter(db, ctx.owner, 'upload');
        if (limiter) stages.push(throttle(limiter));
        stages.push(hashStage(hasher));
        await pipelineStages(req, ...stages, fs.createWriteStream(temp, { flags: 'wx' }));
        // a file created meanwhile by other means (SFTP, the portal) is never replaced
        if (fs.existsSync(finalPath)) throw new ShareError(409, 'A file with that name was just added; please upload again');
        await fs.promises.rename(temp, finalPath);
      } catch (err) {
        await fs.promises.rm(temp, { force: true });
        if (err instanceof QuotaExceededError) {
          quota.invalidate(ctx.owner.username);
          throw new ShareError(413, 'This folder is full');
        }
        throw err;
      }
      options.logActivity(ctx.share.owner, 'SHARE_UPLOAD', path.posix.join(ctx.share.virtualPath, finalName), true, {
        bytes: fs.statSync(finalPath).size,
        checksum: await uploadChecksum(db, finalPath, hasher),
      });
      res.status(201).json({ success: true, name: finalName, size: fs.statSync(finalPath).size });
    } finally {
      reserved.delete(finalPath);
    }
  }));

  /** Drop-box upload into a cloud folder (same rules: never overwrite, owner's quota). */
  const uploadToCloud = async (req: Request, res: Response, ctx: ShareContext, cloud: NonNullable<ReturnType<typeof cloudTarget>>, name: string) => {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let finalName = name;
    const reservation = (n: string) => `${ctx.resolved.localPath}/${n}`;
    for (let i = 1; reserved.has(reservation(finalName)) || await cloud.backend.stat(joinKey(cloud.key, finalName)); i++) finalName = `${stem} (${i})${ext}`;
    reserved.add(reservation(finalName));
    try {
      const quota = getQuotaManager(db);
      const stages: NodeJS.ReadWriteStream[] = [];
      if (ctx.owner.quotaBytes) {
        try {
          await quota.assertRoom(ctx.owner, Number(req.headers['content-length'] || 0));
        } catch (err) {
          if (err instanceof QuotaExceededError) throw new ShareError(413, 'This folder is full');
          throw err;
        }
        stages.push(quotaLimiter(quota, ctx.owner));
      }
      const limiter = getLimiter(db, ctx.owner, 'upload');
      if (limiter) stages.push(throttle(limiter));
      let stored: { size: number; sha256: string };
      try {
        stored = await receiveCloudFile(req, stages, cloud.backend, joinKey(cloud.key, finalName));
      } catch (err) {
        if (err instanceof QuotaExceededError) {
          quota.invalidate(ctx.owner.username);
          throw new ShareError(413, 'This folder is full');
        }
        throw err;
      }
      options.logActivity(ctx.share.owner, 'SHARE_UPLOAD', path.posix.join(ctx.share.virtualPath, finalName), true, {
        bytes: stored.size,
        checksum: checksumsEnabled(db) ? stored.sha256 : undefined,
      });
      res.status(201).json({ success: true, name: finalName, size: stored.size });
    } finally {
      reserved.delete(reservation(finalName));
    }
  };

  app.use('/s/:token', router);
}
