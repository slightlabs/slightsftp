/**
 * Browser file portal: end users sign in at /files and manage their files with
 * the same virtual paths and virtual-path permissions they have over SFTP/FTP.
 *
 * Portal sessions use their own cookie and never grant access to the admin API.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { pipelineStages } from './stream-pipeline';
import express, { Request, Response, NextFunction } from 'express';
import { DatabaseManager } from './database';
import { Session, SessionStore, endSignIns, newSessionToken } from './sessions';
import { holdsMappedFolder, resolveUserPath, ResolvedUserPath } from './path-utils';
import './express-types';
import { vpAllows } from './access-policy';
import { requiresPasswordChange, validateNewPassword, timingDummyHash, verifyPasswordHashAsync } from './password';
import { User, VirtualPath } from './types';
import logger from './logger';
import { hashStage, uploadChecksum, uploadHasher } from './checksum';
import QRCode from 'qrcode';
import { createShare, describeShare, shareUrl, ShareError } from './shares';
import { getLoginGuard, TOO_MANY_ATTEMPTS, userIpAllowed } from './login-guard';
import { accountActive, accountProblemMessage, signInRefusal } from './account-status';
import { TWO_FACTOR_SETUP_REQUIRED, TotpAlreadyEnabledError, TwoFactorRequiredError, beginTotpSetup, checkSecondFactor, confirmTotpSetup, disableTotp, mustSetUpTwoFactor, renewRecoveryCodes, twoFactorRequired } from './two-factor';
import { QuotaExceededError, getQuotaManager, quotaLimiter } from './quota';
import { getLimiter, sendFileThrottled, throttle } from './bandwidth';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { deleteFileAsync, purgeItem, restoreItem } from './recycle-bin';
import { checksumsEnabled } from './checksum';
import { cloudPath, cloudTarget, isCloudPath, parentKey, parseCloudPath, receiveCloudFile, sendCloudFile } from './cloud-storage';
import { PortalUploads } from './portal-uploads';
import { HttpError, UserFiles, ZipDownloads, searchFiles, sendPreview, sendZip } from './portal-files';
import { errorMessage, errorCode } from './service-errors';

export const PORTAL_COOKIE = 'portalSession';
export const PORTAL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_TTL_MS = PORTAL_SESSION_TTL_MS;

type VpPermission = 'canRead' | 'canWrite' | 'canDelete' | 'canList' | 'canCreateDir' | 'canRename';

type PortalSession = Session;

export interface PortalOptions {
  /** record an activity entry (and push it to admin GUIs) */
  logActivity: (username: string, action: string, filePath: string, success: boolean, extra?: { bytes?: number; checksum?: string }) => void;
  secureCookies: () => boolean;
}

/**
 * Does the mapping grant `perm` for an operation at `virtual`? Virtual paths
 * loaded from the database always carry explicit booleans; "Apply to
 * subdirectories" limits how deep they reach.
 */
// the folder's flag, and whether it reaches this deep (access-policy.ts)
const allowed = (vp: VirtualPath, perm: VpPermission, virtual: string) => vpAllows(vp, perm, virtual);

function normalizeVirtual(p: unknown): string {
  if (typeof p !== 'string' || p.length === 0) return '/';
  const posix = p.replace(/\\/g, '/');
  if (posix.split('/').includes('..')) throw new HttpError(403, 'No access to this path');
  return path.posix.normalize('/' + posix).replace(/(.)\/$/, '$1');
}

/** What a session may do while two-factor sign-in has to be set up first. */
const TWO_FACTOR_SETUP_ALLOWED = new Set(['/2fa/setup', '/2fa/enable', '/me', '/logout']);

/** Returns what to call when the server stops. */
export function registerPortalRoutes(app: express.Application, db: DatabaseManager, options: PortalOptions): () => void {
  // in the database, so a restart does not sign portal users out (sessions.ts)
  const sessions = new SessionStore(db, 'portal', SESSION_TTL_MS);
  const router = express.Router();

  const currentUser = (req: Request): { session: PortalSession; user: User } | null => {
    const id = req.cookies?.[PORTAL_COOKIE];
    const session = sessions.get(id); // undefined once expired
    if (!session) return null;
    const user = db.getUser(session.username);
    if (!user || !user.portalEnabled || !accountActive(user)) {
      sessions.delete(id);
      return null;
    }
    // the user's IP allow-list applies to every request, not only to signing in
    if (!userIpAllowed(user, req.ip)) return null;
    return { session, user };
  };

  const requireUser = (req: Request, res: Response, next: NextFunction) => {
    const current = currentUser(req);
    if (!current) {
      res.status(401).json({ error: 'Please sign in' });
      return;
    }
    if (current.session.mustChangePassword && req.path !== '/change-password' && req.path !== '/me' && req.path !== '/logout') {
      res.status(403).json({ error: 'Password change required', requirePasswordChange: true });
      return;
    }
    if (!current.session.mustChangePassword && !TWO_FACTOR_SETUP_ALLOWED.has(req.path) && mustSetUpTwoFactor(db, current.user, current.session)) {
      res.status(403).json({ error: TWO_FACTOR_SETUP_REQUIRED, requireTwoFactorSetup: true });
      return;
    }
    req.portalUser = current.user;
    req.portalSession = current.session;
    next();
  };

  /** Resolve a client path and check one virtual-path permission. */
  const resolveFor = (user: User, rawPath: unknown, perm: VpPermission): ResolvedUserPath & { virtual: string } => {
    const virtual = normalizeVirtual(rawPath);
    const resolved = resolveUserPath(db.getEffectiveVirtualPaths(user.id!), virtual);
    if (!resolved) throw new HttpError(403, 'No access to this path');
    if (!allowed(resolved.virtualPath, perm, virtual)) throw new HttpError(403, 'Permission denied');
    return { ...resolved, virtual };
  };

  /** What the user may do inside the folder `virtual` (drives the portal's buttons). */
  const permissionsAt = (user: User, virtual: string) => {
    const resolved = resolveUserPath(db.getEffectiveVirtualPaths(user.id!), virtual);
    const vp = resolved?.virtualPath;
    const perms: Record<VpPermission, boolean> = { canRead: false, canWrite: false, canDelete: false, canList: false, canCreateDir: false, canRename: false };
    // listing acts on the folder itself; everything else on the entries in it
    const entry = path.posix.join(virtual, 'entry');
    if (vp) (Object.keys(perms) as VpPermission[]).forEach(k => { perms[k] = allowed(vp, k, k === 'canList' ? virtual : entry); });
    return perms;
  };

  const handle = (fn: (req: Request, res: Response) => Promise<void> | void) => async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (res.headersSent || res.destroyed) {
        // a download that broke off half-way: cut the connection, so the browser sees it failed
        if (errorCode(err) !== 'ERR_STREAM_PREMATURE_CLOSE') logger.warn('Portal download broken off:', errorMessage(err));
        res.destroy();
      } else if (err instanceof HttpError) {
        // (an upload that has to continue elsewhere says where)
        const { offset } = err as { offset?: number };
        res.status(err.status).json({ error: errorMessage(err), ...(offset === undefined ? {} : { offset }) });
      } else if (errorCode(err) === 'ENOENT') {
        res.status(404).json({ error: 'Not found' });
      } else if (errorCode(err) === 'ENOTDIR' || errorCode(err) === 'EISDIR') {
        res.status(400).json({ error: errorCode(err) === 'ENOTDIR' ? 'Not a folder' : 'This is a folder' });
      } else if (errorCode(err) === 'ENAMETOOLONG') {
        res.status(400).json({ error: 'The name is too long' });
      } else if (errorCode(err) === 'EEXIST' || errorCode(err) === 'ENOTEMPTY') {
        res.status(409).json({ error: errorCode(err) === 'EEXIST' ? 'Already exists' : 'Folder is not empty' });
      } else {
        logger.error('Portal error:', err);
        res.status(500).json({ error: 'Internal error' });
      }
    }
  };

  // ── auth ────────────────────────────────────────────────────────────────
  router.post('/login', handle(async (req, res) => {
    const { username, password } = req.body || {};
    const guard = getLoginGuard(db);
    const ip = req.ip;
    if (guard.isBanned(ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS);
    const user = typeof username === 'string' ? db.getUser(username) : undefined;
    const mayTry = !!user && !!user.portalEnabled && !!user.passwordEnabled && userIpAllowed(user, ip) && typeof password === 'string';
    // unknown accounts, and those without portal access, take as long to reject as a wrong password
    if (!mayTry) await verifyPasswordHashAsync(timingDummyHash(), String(password || 'x'));
    const passwordOk = mayTry && await verifyUserPassword(db, user, password);
    if (guard.isBanned(ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS); // meanwhile, by a burst of guesses
    if (!mayTry || !passwordOk) {
      options.logActivity(String(username || 'unknown'), 'PORTAL_LOGIN_FAILED', '/', false);
      guard.recordFailure(ip, 'file portal', String(username || ''));
      throw new HttpError(401, 'Invalid username or password');
    }
    const problem = accountProblemMessage(user);
    if (problem) {
      options.logActivity(user.username, 'PORTAL_LOGIN_FAILED', signInRefusal(user), false);
      guard.recordFailure(ip, 'file portal', user.username);
      throw new HttpError(403, problem);
    }
    const second = checkSecondFactor(db, user, req.body?.totp);
    if (second !== 'ok') {
      if (second === 'invalid') {
        options.logActivity(user.username, 'PORTAL_LOGIN_FAILED', 'Invalid two-factor code', false);
        guard.recordFailure(ip, 'file portal', user.username);
      }
      res.status(401).json({ error: second === 'required' ? 'Enter the code from your authenticator app' : 'Invalid two-factor code', requireTotp: true });
      return;
    }
    guard.recordSuccess(ip);
    const id = newSessionToken();
    const mustChangePassword = !isDirectoryUser(user) && requiresPasswordChange(user, password);
    sessions.create(id, { username: user.username, createdAt: Date.now(), mustChangePassword });
    res.cookie(PORTAL_COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: options.secureCookies(), maxAge: SESSION_TTL_MS, path: '/' });
    options.logActivity(user.username, 'PORTAL_LOGIN', '/', true);
    res.json({
      success: true,
      username: user.username,
      ...(mustChangePassword ? { requirePasswordChange: true } : {}),
      ...(!mustChangePassword && mustSetUpTwoFactor(db, user) ? { requireTwoFactorSetup: true } : {}),
    });
  }));

  router.post('/logout', (req, res) => {
    const id = req.cookies?.[PORTAL_COOKIE];
    if (id) sessions.delete(id);
    res.clearCookie(PORTAL_COOKIE, { path: '/' });
    res.json({ success: true });
  });

  router.use(requireUser);

  router.get('/me', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const usage = user.quotaBytes ? await getQuotaManager(db).usage(user) : null;
    res.json({
      username: user.username,
      requirePasswordChange: req.portalSession!.mustChangePassword,
      totpEnabled: !!user.totpEnabled,
      ...(user.totpEnabled ? { recoveryCodesLeft: user.recoveryCodes?.length ?? 0, twoFactorRequired: twoFactorRequired(db, user) } : {}),
      ...(mustSetUpTwoFactor(db, user, req.portalSession!) ? { requireTwoFactorSetup: true } : {}),
      roots: db.getEffectiveVirtualPaths(user.id!).map(vp => vp.virtualPath),
      ...(usage ? { usedBytes: usage.usedBytes, quotaBytes: usage.quotaBytes } : {}),
    });
  }));

  router.post('/change-password', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const session: PortalSession = req.portalSession!;
    const { newPassword, currentPassword } = req.body || {};
    if (isDirectoryUser(user)) throw new HttpError(400, 'Your password is managed by your organisation\'s directory');
    // guessing the current password with a stolen session counts like a failed sign-in
    const guard = getLoginGuard(db);
    if (guard.isBanned(req.ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS);
    const passwordOk = session.mustChangePassword || await db.checkPasswordAsync(user.username, String(currentPassword || ''));
    if (guard.isBanned(req.ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS);
    if (!passwordOk) {
      guard.recordFailure(req.ip, 'password change', user.username);
      throw new HttpError(401, 'Current password is incorrect');
    }
    const problem = validateNewPassword(newPassword);
    if (problem) throw new HttpError(400, problem);
    if (await db.checkPasswordAsync(user.username, newPassword)) throw new HttpError(400, 'The new password must be different from the current one');
    db.updateUser(user.username, { password: newPassword, mustChangePassword: false });
    session.mustChangePassword = false;
    const token = req.cookies?.[PORTAL_COOKIE];
    sessions.passwordChanged(token);
    // other sign-ins of this account (portal and admin GUI) end with the old password
    endSignIns(db, user.username, { portal: token });
    options.logActivity(user.username, 'PORTAL_PASSWORD_CHANGED', '/', true);
    res.json({ success: true });
  }));

  // ── two-factor sign-in ─────────────────────────────────────────────────
  router.post('/2fa/setup', handle(async (req, res) => {
    const user: User = req.portalUser!;
    try {
      res.json(await beginTotpSetup(db, user.username));
    } catch (err) {
      if (err instanceof TotpAlreadyEnabledError) throw new HttpError(409, err.message);
      throw err;
    }
  }));

  router.post('/2fa/enable', handle((req, res) => {
    const user: User = req.portalUser!;
    let confirmed: string[] | null;
    try {
      confirmed = confirmTotpSetup(db, user.username, req.body?.code);
    } catch (err) {
      if (err instanceof TotpAlreadyEnabledError) throw new HttpError(409, err.message);
      throw err;
    }
    if (!confirmed) throw new HttpError(400, 'That code is not valid. Check the time on your phone and try again.');
    options.logActivity(user.username, 'PORTAL_2FA_ENABLED', '/', true);
    res.json({ success: true, recoveryCodes: confirmed });
  }));

  router.post('/2fa/disable', handle((req, res) => {
    const user: User = req.portalUser!;
    // guessing codes with a stolen session counts like a failed sign-in
    const guard = getLoginGuard(db);
    if (guard.isBanned(req.ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS);
    let off: boolean;
    try {
      off = disableTotp(db, user.username, req.body?.code);
    } catch (err) {
      if (err instanceof TwoFactorRequiredError) throw new HttpError(409, err.message);
      throw err;
    }
    if (!off) {
      guard.recordFailure(req.ip, 'two-factor sign-in', user.username);
      throw new HttpError(400, 'Invalid two-factor code');
    }
    options.logActivity(user.username, 'PORTAL_2FA_DISABLED', '/', true);
    res.json({ success: true });
  }));

  // new recovery codes; the old ones stop working
  router.post('/2fa/recovery-codes', handle((req, res) => {
    const user: User = req.portalUser!;
    const guard = getLoginGuard(db);
    if (guard.isBanned(req.ip)) throw new HttpError(429, TOO_MANY_ATTEMPTS);
    const recoveryCodes = renewRecoveryCodes(db, user.username, req.body?.code);
    if (!recoveryCodes) {
      guard.recordFailure(req.ip, 'two-factor sign-in', user.username);
      throw new HttpError(400, 'Invalid two-factor code');
    }
    options.logActivity(user.username, 'PORTAL_2FA_RECOVERY_CODES', '/', true);
    res.json({ recoveryCodes });
  }));

  // ── files ───────────────────────────────────────────────────────────────
  router.get('/list', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const virtual = normalizeVirtual(req.query.path);
    const files = await new UserFiles(db, user).list(virtual);
    options.logActivity(user.username, 'PORTAL_LIST', virtual, true);
    res.json({ path: virtual, permissions: permissionsAt(user, virtual), files });
  }));

  router.get('/search', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const virtual = normalizeVirtual(req.query.path);
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    if (!query) throw new HttpError(400, 'Type something to search for');
    const { results, truncated } = await searchFiles(new UserFiles(db, user), virtual, query, () => res.destroyed);
    const inFolder = virtual === '/' ? '/' : virtual + '/';
    options.logActivity(user.username, 'PORTAL_SEARCH', virtual, true);
    res.json({
      path: virtual,
      truncated,
      // each result may be in a folder with other permissions
      files: results.map(({ virtual: found, ...file }) => ({ ...file, name: found.slice(inFolder.length), permissions: permissionsAt(user, path.posix.dirname(found)) })),
    });
  }));

  // ── several files as one ZIP ────────────────────────────────────────────
  const zips = new ZipDownloads();

  router.post('/zip', handle(async (req, res) => {
    const user: User = req.portalUser!;
    res.status(201).json(await zips.prepare(new UserFiles(db, user), user.username, normalizeVirtual(req.body?.path), req.body?.names, normalizeVirtual));
  }));

  router.get('/zip/:id', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const pending = zips.take(user.username, String(req.params.id));
    if (!pending) throw new HttpError(404, 'This download has expired. Start it again from your files.');
    await sendZip(res, new UserFiles(db, user), pending, getLimiter(db, user, 'download'),
      virtual => options.logActivity(user.username, 'PORTAL_DOWNLOAD', virtual, true));
  }));

  // A video is fetched in many pieces: one log entry per file every ten minutes is enough,
  // but reading any piece of a file leaves at least one
  const previewed = new Map<string, number>();
  const logPreview = (username: string, virtual: string, partial: boolean) => {
    const key = `${username}\0${virtual}`;
    if (partial && Date.now() - (previewed.get(key) ?? 0) < 600_000) return;
    if (previewed.size > 5000) previewed.clear();
    previewed.set(key, Date.now());
    options.logActivity(username, 'PORTAL_DOWNLOAD', virtual, true);
  };

  router.get('/preview', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const virtual = normalizeVirtual(req.query.path);
    await sendPreview(req, res, db, new UserFiles(db, user), virtual, getLimiter(db, user, 'download'),
      () => logPreview(user.username, virtual, !!req.headers.range));
  }));

  router.get('/download', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const target = resolveFor(user, req.query.path, 'canRead');
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      const entry = await cloud.backend.stat(cloud.key);
      if (!entry) throw new HttpError(404, 'Not found');
      if (entry.isDir) throw new HttpError(400, 'Cannot download a folder');
      options.logActivity(user.username, 'PORTAL_DOWNLOAD', target.virtual, true);
      await sendCloudFile(res, cloud.backend, cloud.key, entry, getLimiter(db, user, 'download'));
      return;
    }
    const stat = await fs.promises.stat(target.localPath);
    if (stat.isDirectory()) throw new HttpError(400, 'Cannot download a folder');
    options.logActivity(user.username, 'PORTAL_DOWNLOAD', target.virtual, true);
    await sendFileThrottled(res, target.localPath, path.basename(target.localPath), getLimiter(db, user, 'download'));
  }));

  router.put('/upload', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const target = resolveFor(user, req.query.path, 'canWrite');
    if (target.virtual === '/' || path.basename(target.localPath) === '') throw new HttpError(400, 'A file name is required');
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      const { backend, key } = cloud;
      if (!(await backend.stat(parentKey(key)))?.isDir) throw new HttpError(404, 'Folder not found');
      const existing = await backend.stat(key);
      if (existing?.isDir) throw new HttpError(409, 'A folder with that name exists');
      const quota = getQuotaManager(db);
      const replaced = existing?.size || 0;
      if (user.quotaBytes) {
        try {
          await quota.assertRoom(user, Number(req.headers['content-length'] || 0) - replaced);
        } catch (err) {
          if (err instanceof QuotaExceededError) throw new HttpError(413, err.message);
          throw err;
        }
      }
      const stages: NodeJS.ReadWriteStream[] = [];
      if (user.quotaBytes) stages.push(quotaLimiter(quota, user, replaced));
      const limiter = getLimiter(db, user, 'upload');
      if (limiter) stages.push(throttle(limiter));
      let stored: { size: number; sha256: string };
      try {
        stored = await receiveCloudFile(req, stages, backend, key);
      } catch (err) {
        if (err instanceof QuotaExceededError) {
          quota.invalidate(user.username);
          options.logActivity(user.username, 'PORTAL_UPLOAD_DENIED (quota exceeded)', target.virtual, false);
          throw new HttpError(413, err.message);
        }
        throw err;
      }
      options.logActivity(user.username, 'PORTAL_UPLOAD', target.virtual, true, { bytes: stored.size, checksum: checksumsEnabled(db) ? stored.sha256 : undefined });
      res.status(201).json({ success: true, path: target.virtual, size: stored.size });
      return;
    }
    const parent = path.dirname(target.localPath);
    if (!(await fs.promises.stat(parent).catch(() => null))?.isDirectory()) throw new HttpError(404, 'Folder not found');
    if ((await fs.promises.stat(target.localPath).catch(() => null))?.isDirectory()) throw new HttpError(409, 'A folder with that name exists');

    // Storage quota: check the declared size first, then enforce while streaming
    const quota = getQuotaManager(db);
    const replaced = (await fs.promises.stat(target.localPath).catch(() => null))?.size || 0;
    const declared = Number(req.headers['content-length'] || 0);
    if (user.quotaBytes) {
      try {
        await quota.assertRoom(user, declared - replaced);
      } catch (err) {
        if (err instanceof QuotaExceededError) throw new HttpError(413, err.message);
        throw err;
      }
    }

    // Write to a temp file first so an aborted upload never leaves a truncated file
    const temp = path.join(parent, `.${crypto.randomBytes(12).toString('hex')}.part`);
    const hasher = uploadHasher(db); // checksum computed on the way in
    try {
      const stages: NodeJS.ReadWriteStream[] = [];
      if (user.quotaBytes) stages.push(quotaLimiter(quota, user, replaced));
      const limiter = getLimiter(db, user, 'upload');
      if (limiter) stages.push(throttle(limiter));
      stages.push(hashStage(hasher));
      await pipelineStages(req, ...stages, fs.createWriteStream(temp, { flags: 'wx' }));
      await fs.promises.rename(temp, target.localPath);
    } catch (err) {
      await fs.promises.rm(temp, { force: true });
      if (err instanceof QuotaExceededError) {
        quota.invalidate(user.username);
        options.logActivity(user.username, 'PORTAL_UPLOAD_DENIED (quota exceeded)', target.virtual, false);
        throw new HttpError(413, err.message);
      }
      throw err;
    }
    const size = (await fs.promises.stat(target.localPath)).size;
    options.logActivity(user.username, 'PORTAL_UPLOAD', target.virtual, true, { bytes: size, checksum: await uploadChecksum(db, target.localPath, hasher) });
    res.status(201).json({ success: true, path: target.virtual, size });
  }));

  // large files, in pieces that can be continued (portal-uploads.ts)
  const uploads = new PortalUploads(db, { resolve: (user, virtual) => resolveFor(user, virtual, 'canWrite'), logActivity: options.logActivity });
  router.post('/uploads', handle(async (req, res) => { res.json(await uploads.begin(req.portalUser!, req.body)); }));
  router.get('/uploads/:id', handle(async (req, res) => { res.json(await uploads.state(req.portalUser!, String(req.params.id))); }));
  router.put('/uploads/:id', handle(async (req, res) => {
    const offset = Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'offset is required');
    res.json(await uploads.append(req.portalUser!, String(req.params.id), offset, req));
  }));
  router.delete('/uploads/:id', handle(async (req, res) => { await uploads.cancel(req.portalUser!, String(req.params.id)); res.json({ success: true }); }));

  router.post('/mkdir', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const target = resolveFor(user, req.body?.path, 'canCreateDir');
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      if (await cloud.backend.stat(cloud.key)) throw new HttpError(409, 'Already exists');
      if (!(await cloud.backend.stat(parentKey(cloud.key)))?.isDir) throw new HttpError(404, 'Folder not found');
      await cloud.backend.mkdir(cloud.key);
    } else {
      await fs.promises.mkdir(target.localPath);
    }
    options.logActivity(user.username, 'PORTAL_MKDIR', target.virtual, true);
    res.status(201).json({ success: true });
  }));

  router.post('/rename', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const from = resolveFor(user, req.body?.from, 'canRename');
    const to = resolveFor(user, req.body?.to, 'canRename');
    if (isCloudPath(from.localPath) || isCloudPath(to.localPath)) {
      const a = cloudTarget(db, from.localPath);
      const b = cloudTarget(db, to.localPath);
      if (!a || !b || a.connectionId !== b.connectionId) throw new HttpError(400, 'Cannot move between different storage locations');
      const root = parseCloudPath(from.virtualPath.localPath);
      if (!a.key || (root && cloudPath(root.connectionId, root.prefix) === from.localPath) || holdsMappedFolder(db.getEffectiveVirtualPaths(user.id!), from.localPath)) throw new HttpError(403, 'Cannot rename a shared root folder');
      await a.backend.rename(a.key, b.key);
      options.logActivity(user.username, 'PORTAL_RENAME', `${from.virtual} -> ${to.virtual}`, true);
      res.json({ success: true });
      return;
    }
    if (holdsMappedFolder(db.getEffectiveVirtualPaths(user.id!), from.localPath)) throw new HttpError(403, 'Cannot rename a shared root folder');
    if (await fs.promises.stat(to.localPath).catch(() => null)) {
      // "a" -> "A" on a case-insensitive disk is the same file, not a clash
      const same = await Promise.all([fs.promises.realpath(from.localPath), fs.promises.realpath(to.localPath)])
        .then(([a, b]) => a === b && from.localPath !== to.localPath, () => false);
      if (!same) throw new HttpError(409, 'Already exists');
    }
    await fs.promises.rename(from.localPath, to.localPath);
    options.logActivity(user.username, 'PORTAL_RENAME', `${from.virtual} -> ${to.virtual}`, true);
    res.json({ success: true });
  }));

  router.delete('/file', handle(async (req, res) => {
    const user: User = req.portalUser!;
    const target = resolveFor(user, req.query.path, 'canDelete');
    const cloud = cloudTarget(db, target.localPath);
    if (cloud) {
      const root = parseCloudPath(target.virtualPath.localPath);
      if (root && cloudPath(root.connectionId, root.prefix) === target.localPath) throw new HttpError(403, 'Cannot delete a shared root folder');
      const entry = await cloud.backend.stat(cloud.key);
      if (!entry) throw new HttpError(404, 'Not found');
      // cloud files are deleted directly (the recycle bin is for local folders)
      if (entry.isDir) await cloud.backend.rmdir(cloud.key);
      else await cloud.backend.remove(cloud.key);
      getQuotaManager(db).invalidate(user.username);
      options.logActivity(user.username, 'PORTAL_DELETE', target.virtual, true);
      res.json({ success: true });
      return;
    }
    if (target.localPath === path.resolve(target.virtualPath.localPath)) throw new HttpError(403, 'Cannot delete a shared root folder');
    const stat = await fs.promises.stat(target.localPath);
    if (stat.isDirectory()) {
      await fs.promises.rmdir(target.localPath);
    } else {
      await deleteFileAsync(db, user.username, target.virtual, target.localPath);
    }
    getQuotaManager(db).invalidate(user.username);
    options.logActivity(user.username, 'PORTAL_DELETE', target.virtual, true);
    res.json({ success: true });
  }));

  // ── recycle bin (own items) ───────────────────────────────────────────
  const ownTrash = (req: Request) => {
    const user: User = req.portalUser!;
    const item = db.getTrashItem(Number(req.params.id));
    if (!item || item.username !== user.username) throw new HttpError(404, 'Not in the recycle bin');
    return item;
  };

  router.get('/trash', (req, res) => {
    const user: User = req.portalUser!;
    res.json(db.listTrashItems(user.username).map(({ trashPath, originalPath, ...rest }) => rest));
  });

  router.post('/trash/:id/restore', handle((req, res) => {
    const item = ownTrash(req);
    // the folder may have been taken away, or made read-only, since: restoring adds
    // a file to it, so that must be allowed now
    const target = resolveFor(req.portalUser!, item.virtualPath, 'canWrite');
    if (path.resolve(target.localPath) !== item.originalPath) throw new HttpError(403, 'No access to this path');
    restoreItem(db, item);
    getQuotaManager(db).invalidate(item.username);
    options.logActivity(item.username, 'PORTAL_RESTORE', item.virtualPath, true);
    res.json({ success: true });
  }));

  router.delete('/trash/:id', handle((req, res) => {
    const item = ownTrash(req);
    purgeItem(db, item);
    options.logActivity(item.username, 'PORTAL_PURGE', item.virtualPath, true);
    res.json({ success: true });
  }));

  // ── share links ─────────────────────────────────────────────────────────
  router.get('/shares', (req, res) => {
    const user: User = req.portalUser!;
    res.json(db.listShares(user.username).map(sh => describeShare(sh, shareUrl(req, sh.token))));
  });

  router.post('/shares', handle(async (req, res) => {
    const user: User = req.portalUser!;
    try {
      const share = await createShare(db, user, req.body || {});
      options.logActivity(user.username, share.type === 'upload' ? 'SHARE_CREATED_UPLOAD' : 'SHARE_CREATED', share.virtualPath, true);
      res.status(201).json(describeShare(share, shareUrl(req, share.token)));
    } catch (err) {
      if (err instanceof ShareError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }));

  const ownShare = (req: Request) => {
    const user: User = req.portalUser!;
    const share = db.getShare(Number(req.params.id));
    if (!share || share.owner !== user.username) throw new HttpError(404, 'Link not found');
    return share;
  };

  router.delete('/shares/:id', handle((req, res) => {
    const share = ownShare(req);
    db.revokeShare(share.id!);
    options.logActivity(share.owner, 'SHARE_REVOKED', share.virtualPath, true);
    res.json({ success: true });
  }));

  router.get('/shares/:id/qr.svg', handle(async (req, res) => {
    const share = ownShare(req);
    const svg = await QRCode.toString(shareUrl(req, share.token), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').send(svg);
  }));

  app.use('/portal/api', router);
  return () => uploads.close();
}
