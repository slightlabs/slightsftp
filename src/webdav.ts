/**
 * WebDAV access to users' files at /webdav/ on the web server: map it as a
 * network drive in Windows Explorer, connect from macOS Finder (Go → Connect
 * to Server), or use any WebDAV client (rclone, Cyberduck, WinSCP, davfs2).
 *
 * Same rules as SFTP, FTP and the file portal: the user's (and their groups')
 * virtual paths and virtual-path permissions, quota, bandwidth limits, IP
 * allow-list, brute-force protection, the recycle bin and the activity log.
 * Off unless the "webdavEnabled" setting is on; only users with web file access
 * (portalEnabled) may use it. HTTP Basic authentication, so use HTTPS.
 * Accounts with two-factor sign-in cannot use WebDAV (Basic auth has no place
 * for a code).
 *
 * Implements RFC 4918 class 1 plus the advisory locks Windows and macOS need to
 * write (locks are acknowledged but not enforced).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable, Transform } from 'stream';
import { pipelineStages } from './stream-pipeline';
import express, { Request, Response } from 'express';
import { DatabaseManager } from './database';
import { User, VirtualPath } from './types';
import { holdsMappedFolder, resolveUserPathAsync, statListedEntry, virtualFolderChildren } from './path-utils';
import './express-types';
import { vpAllows } from './access-policy';
import { CloudTarget, cloudPath, cloudTarget, parseCloudPath, receiveCloudFile } from './cloud-storage';
import { getLoginGuard } from './login-guard';
import { maySignIn } from './account-status';
import { twoFactorRequired } from './two-factor';
import { verifyUserPassword, isDirectoryUser } from './credentials';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import { QuotaExceededError, getQuotaManager, quotaLimiter } from './quota';
import { getLimiter, throttle } from './bandwidth';
import { deleteFileAsync } from './recycle-bin';
import { checksumsEnabled, hashStage, uploadChecksum, uploadHasher } from './checksum';
import logger from './logger';
import { errorCode } from './service-errors';

export const WEBDAV_SETTING = 'webdavEnabled';
export const WEBDAV_MOUNT = '/webdav';
const REALM = 'SLightSFTP WebDAV';
/** A successful Basic sign-in is remembered this long (clients send it on every request). */
const CREDENTIAL_TTL_MS = 5 * 60_000;

type Perm = 'canRead' | 'canWrite' | 'canDelete' | 'canList' | 'canCreateDir' | 'canRename';

export interface WebdavOptions {
  logActivity: (username: string, action: string, filePath: string, success: boolean, extra?: { bytes?: number; checksum?: string }) => void;
}

class DavError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

interface Entry { name: string; isDir: boolean; size: number; mtime: Date }

/** A resolved path in one of the user's mappings (local folder or cloud bucket). */
interface Target {
  virtual: string;
  vp: VirtualPath;
  localPath: string;
  cloud: CloudTarget | null;
}

export function webdavEnabled(db: DatabaseManager): boolean {
  try { return db.getSetting(WEBDAV_SETTING) === 'true'; } catch { return false; }
}

/** Text for XML. Characters XML 1.0 has no way to carry (file names may hold them) become U+FFFD. */
// eslint-disable-next-line no-control-regex
const xml = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** "/a b/c" -> "/webdav/a%20b/c" (collections end with "/"). */
function href(virtual: string, isDir: boolean): string {
  const encoded = virtual.split('/').map(encodeURIComponent).join('/');
  const base = WEBDAV_MOUNT + (encoded === '/' ? '/' : encoded);
  return isDir && !base.endsWith('/') ? `${base}/` : base;
}

/** The virtual path in a request URL path below the mount ("/a%20b/" -> "/a b"). */
function virtualFromUrlPath(urlPath: string): string {
  const segments: string[] = [];
  for (const raw of urlPath.split('/')) {
    if (!raw) continue;
    let seg: string;
    try { seg = decodeURIComponent(raw); } catch { throw new DavError(400, 'Bad path'); }
    if (seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) throw new DavError(403, 'No access to this path');
    segments.push(seg);
  }
  return '/' + segments.join('/');
}

function etag(e: Entry): string {
  return `W/"${e.size.toString(16)}-${e.mtime.getTime().toString(16)}"`;
}

function mapError(err: unknown): DavError {
  if (err instanceof DavError) return err;
  switch (errorCode(err)) {
    case 'ENOENT': return new DavError(404, 'Not found');
    case 'ENOTDIR': return new DavError(409, 'A parent is not a folder');
    case 'EISDIR': return new DavError(405, 'This is a folder');
    case 'EEXIST': return new DavError(405, 'Already exists');
    case 'ENAMETOOLONG': return new DavError(400, 'The name is too long');
    case 'ENOTEMPTY': return new DavError(409, 'Folder is not empty');
    case 'EACCES':
    case 'EPERM': return new DavError(403, 'Permission denied');
  }
  if (err instanceof QuotaExceededError) return new DavError(507, err.message);
  logger.error('WebDAV error:', err);
  return new DavError(500, 'Internal error');
}

// ── storage: the same operations on a local folder or a cloud bucket ───────
async function statT(t: Target): Promise<Entry | null> {
  if (t.cloud) {
    const e = await t.cloud.backend.stat(t.cloud.key);
    return e ? { name: path.posix.basename(t.virtual), isDir: e.isDir, size: e.isDir ? 0 : e.size, mtime: e.mtime || new Date(0) } : null;
  }
  try {
    const st = await fs.promises.stat(t.localPath);
    return { name: path.posix.basename(t.virtual), isDir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtime };
  } catch (err) {
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return null;
    throw err;
  }
}

async function listT(t: Target): Promise<Entry[]> {
  if (t.cloud) {
    return (await t.cloud.backend.list(t.cloud.key)).map(e => ({ name: e.name, isDir: e.isDir, size: e.isDir ? 0 : e.size, mtime: e.mtime || new Date(0) }));
  }
  const out: Entry[] = [];
  const root = path.resolve(t.vp.localPath);
  for (const name of await fs.promises.readdir(t.localPath)) {
    // vanished entries and links that lead out of the mapped folder are left out, so
    // listings never show them and recursive DELETE / COPY never walk through them
    const st = await statListedEntry(root, path.join(t.localPath, name));
    if (st) out.push({ name, isDir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtime });
  }
  return out;
}

function childT(t: Target, name: string): Target {
  return {
    ...t,
    virtual: path.posix.join(t.virtual, name),
    localPath: t.cloud ? t.localPath : path.join(t.localPath, name),
    cloud: t.cloud ? { ...t.cloud, key: t.cloud.key ? `${t.cloud.key}/${name}` : name } : null,
  };
}

function parentT(t: Target): Target {
  return {
    ...t,
    virtual: path.posix.dirname(t.virtual),
    localPath: t.cloud ? t.localPath : path.dirname(t.localPath),
    cloud: t.cloud ? { ...t.cloud, key: t.cloud.key.includes('/') ? t.cloud.key.slice(0, t.cloud.key.lastIndexOf('/')) : '' } : null,
  };
}

/** The folder a mapping points at: never deleted, moved or replaced over WebDAV. */
function isMappingRoot(t: Target): boolean {
  if (t.cloud) {
    const root = parseCloudPath(t.vp.localPath);
    return !!root && cloudPath(root.connectionId, root.prefix) === cloudPath(t.cloud.connectionId, t.cloud.key);
  }
  return path.resolve(t.localPath) === path.resolve(t.vp.localPath);
}

async function openRead(t: Target, start?: number, end?: number): Promise<Readable> {
  if (!t.cloud) return fs.createReadStream(t.localPath, start !== undefined ? { start, end } : {});
  const source = await t.cloud.backend.read(t.cloud.key, start);
  if (end === undefined) return source;
  let left = end - (start || 0) + 1;
  const part = new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (left <= 0) return cb();
      const piece = chunk.length > left ? chunk.subarray(0, left) : chunk;
      left -= piece.length;
      cb(null, piece);
    },
  });
  // pipe() does not pass errors on: a download that breaks off must end this one
  source.once('error', err => part.destroy(err));
  return source.pipe(part);
}

/** Write a file from a stream (atomically for local folders): size and checksum. */
async function writeT(db: DatabaseManager, t: Target, body: Readable, stages: NodeJS.ReadWriteStream[]): Promise<{ size: number; checksum?: string }> {
  if (t.cloud) {
    const stored = await receiveCloudFile(body, stages, t.cloud.backend, t.cloud.key);
    return { size: stored.size, checksum: checksumsEnabled(db) ? stored.sha256 : undefined };
  }
  const parent = path.dirname(t.localPath);
  const temp = path.join(parent, `.${crypto.randomBytes(12).toString('hex')}.part`);
  const hasher = uploadHasher(db);
  try {
    await pipelineStages(body, ...stages, hashStage(hasher), fs.createWriteStream(temp, { flags: 'wx' }));
    await fs.promises.rename(temp, t.localPath);
  } catch (err) {
    await fs.promises.rm(temp, { force: true });
    throw err;
  }
  const size = (await fs.promises.stat(t.localPath)).size;
  return { size, checksum: await uploadChecksum(db, t.localPath, hasher) };
}

async function mkdirT(t: Target): Promise<void> {
  if (t.cloud) await t.cloud.backend.mkdir(t.cloud.key);
  else await fs.promises.mkdir(t.localPath);
}

// ── the handler ───────────────────────────────────────────────────────────
export function createWebdavHandler(db: DatabaseManager, options: WebdavOptions): express.RequestHandler {
  /** sha256(user \0 password) -> what the sign-in was checked against */
  const signedIn = new Map<string, { username: string; check: string; until: number }>();
  const credentialCheck = (user: User) => (isDirectoryUser(user) ? 'directory' : String(user.password || ''));

  /** HTTP Basic sign-in; null after answering the request (401 / 403 / 429). */
  async function authenticate(req: Request, res: Response): Promise<User | null> {
    const challenge = (message: string) => {
      res.setHeader('WWW-Authenticate', `Basic realm="${REALM}", charset="UTF-8"`);
      res.status(401).type('text/plain').send(message);
      return null;
    };
    const header = req.headers.authorization || '';
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
    if (!m) return challenge('Sign in with your SLightSFTP username and password');
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const username = colon >= 0 ? decoded.slice(0, colon) : decoded;
    const password = colon >= 0 ? decoded.slice(colon + 1) : '';
    const ip = req.ip;
    const guard = getLoginGuard(db);
    const refuseBanned = () => {
      res.status(429).type('text/plain').send('Too many failed attempts. Try again later.');
      return null;
    };
    if (guard.isBanned(ip)) return refuseBanned();
    const key = crypto.createHash('sha256').update(`${username}\0${password}`).digest('hex');
    const user = username ? db.getUser(username) : undefined;
    const usable = (u: User | undefined): u is User => !!u && !!u.portalEnabled && !!u.passwordEnabled && maySignIn(u, ip);

    const cached = signedIn.get(key);
    if (cached && cached.until > Date.now() && user && usable(user) && cached.username === user.username && cached.check === credentialCheck(user)) {
      if (!user.totpEnabled && !user.mustChangePassword && !twoFactorRequired(db, user)) return user;
    }
    signedIn.delete(key);

    // refusals before the password check take as long as a wrong password, so
    // response times do not tell which accounts exist
    if (!password || !usable(user)) await verifyPasswordHashAsync(timingDummyHash(), password || 'x');
    const passwordOk = usable(user) && !!password && await verifyUserPassword(db, user, password, true);
    if (guard.isBanned(ip)) return refuseBanned(); // meanwhile, by a burst of guesses
    if (!usable(user) || !passwordOk) {
      options.logActivity(username || 'unknown', 'WEBDAV_LOGIN_FAILED', '/', false);
      guard.recordFailure(ip, 'WebDAV', username);
      return challenge('Invalid username or password');
    }
    guard.recordSuccess(ip);
    if (user.totpEnabled || twoFactorRequired(db, user)) {
      options.logActivity(user.username, 'WEBDAV_LOGIN_FAILED', 'two-factor accounts cannot use WebDAV', false);
      res.status(403).type('text/plain').send('Accounts with two-factor sign-in cannot use WebDAV. Use the web file portal or SFTP.');
      return null;
    }
    if (user.mustChangePassword) {
      res.status(403).type('text/plain').send('Change your password in the web file portal first.');
      return null;
    }
    if (signedIn.size > 10_000) signedIn.clear(); // bound the memory a flood of accounts could take
    signedIn.set(key, { username: user.username, check: credentialCheck(user), until: Date.now() + CREDENTIAL_TTL_MS });
    options.logActivity(user.username, 'WEBDAV_LOGIN', '/', true);
    return user;
  }

  /** A path in the user's mappings, or a folder that only leads to mappings ("virtual"). */
  async function locate(user: User, virtual: string): Promise<{ kind: 'virtual'; children: string[] } | { kind: 'target'; t: Target } | null> {
    const vps = db.getEffectiveVirtualPaths(user.id!);
    const children = virtualFolderChildren(vps, virtual);
    if (children) return { kind: 'virtual', children };
    const resolved = await resolveUserPathAsync(vps, virtual);
    if (!resolved) return virtual === '/' ? { kind: 'virtual', children: [] } : null; // no folders yet: an empty drive

    return { kind: 'target', t: { virtual, vp: resolved.virtualPath, localPath: resolved.localPath, cloud: cloudTarget(db, resolved.localPath) } };
  }

  // the folder's flag, and whether it reaches this deep (access-policy.ts)
  const can = (t: Target, perm: Perm, at = t.virtual) => vpAllows(t.vp, perm, at);
  const need = (t: Target, perm: Perm, at?: string) => {
    if (!can(t, perm, at)) throw new DavError(403, 'Permission denied');
  };
  async function requireTarget(user: User, virtual: string): Promise<Target> {
    const found = await locate(user, virtual);
    if (!found) throw new DavError(404, 'Not found');
    if (found.kind === 'virtual') throw new DavError(403, 'This folder is read-only');
    return found.t;
  }

  // ── PROPFIND ──
  function propResponse(virtual: string, e: Entry): string {
    const props = e.isDir
      ? '<D:resourcetype><D:collection/></D:resourcetype>'
      : `<D:resourcetype/><D:getcontentlength>${e.size}</D:getcontentlength><D:getcontenttype>${xml(contentType(e.name))}</D:getcontenttype><D:getetag>${xml(etag(e))}</D:getetag>`;
    return `<D:response><D:href>${xml(href(virtual, e.isDir))}</D:href><D:propstat><D:prop>`
      + `<D:displayname>${xml(e.name || '/')}</D:displayname>${props}`
      + `<D:getlastmodified>${e.mtime.toUTCString()}</D:getlastmodified><D:creationdate>${e.mtime.toISOString()}</D:creationdate>`
      + '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>'
      + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  }

  async function propfind(user: User, virtual: string, req: Request, res: Response): Promise<void> {
    const depth = String(req.headers.depth ?? 'infinity');
    const found = await locate(user, virtual);
    if (!found) throw new DavError(404, 'Not found');
    const responses: string[] = [];
    if (found.kind === 'virtual') {
      responses.push(propResponse(virtual, { name: path.posix.basename(virtual), isDir: true, size: 0, mtime: new Date(0) }));
      if (depth !== '0') {
        for (const name of found.children) {
          const child = path.posix.join(virtual, name);
          const sub = await locate(user, child);
          const e = sub?.kind === 'target' ? await statT(sub.t).catch(() => null) : null;
          responses.push(propResponse(child, e ? { ...e, name } : { name, isDir: true, size: 0, mtime: new Date(0) }));
        }
      }
    } else {
      const t = found.t;
      const e = await statT(t);
      if (!e) throw new DavError(404, 'Not found');
      // a file's properties: listing its folder or reading it is enough
      if (e.isDir ? !can(t, 'canList') : !(can(t, 'canRead') || can(t, 'canList', path.posix.dirname(virtual)))) throw new DavError(403, 'Permission denied');
      responses.push(propResponse(virtual, e));
      if (e.isDir && depth !== '0') {
        for (const c of (await listT(t)).sort((a, b) => a.name.localeCompare(b.name))) responses.push(propResponse(path.posix.join(virtual, c.name), c));
      }
    }
    res.status(207).type('application/xml; charset=utf-8')
      .send(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`);
  }

  // ── GET / HEAD ──
  async function get(user: User, virtual: string, req: Request, res: Response, head: boolean): Promise<void> {
    const found = await locate(user, virtual);
    if (!found) throw new DavError(404, 'Not found');
    if (found.kind === 'virtual' || (await statT(found.t))?.isDir) {
      // a folder in a browser: a plain list of links
      const names = found.kind === 'virtual'
        ? found.children.map(n => ({ name: n, isDir: true }))
        : (need(found.t, 'canList'), (await listT(found.t)).sort((a, b) => a.name.localeCompare(b.name)));
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      const items = names.map(n => `<li><a href="${xml(href(path.posix.join(virtual, n.name), n.isDir))}">${xml(n.name)}${n.isDir ? '/' : ''}</a></li>`).join('');
      res.type('text/html; charset=utf-8').send(head ? '' : `<!DOCTYPE html><title>${xml(virtual)}</title><h1>${xml(virtual)}</h1><ul>${items}</ul>`);
      return;
    }
    const t = found.t;
    need(t, 'canRead');
    const e = await statT(t);
    if (!e) throw new DavError(404, 'Not found');
    res.setHeader('ETag', etag(e));
    res.setHeader('Last-Modified', e.mtime.toUTCString());
    res.setHeader('Accept-Ranges', 'bytes');
    res.type(contentType(e.name));
    // this origin also serves the admin GUI: a user's .html or .svg must never run as a page here
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.attachment(e.name);
    let start: number | undefined;
    let end: number | undefined;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2]) && e.size > 0) {
      start = range[1] ? Number(range[1]) : Math.max(0, e.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), e.size - 1) : e.size - 1;
      if (start > end || start >= e.size) {
        res.setHeader('Content-Range', `bytes */${e.size}`);
        res.status(416).end();
        return;
      }
      res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${e.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
    } else {
      res.setHeader('Content-Length', String(e.size));
    }
    if (head) { res.end(); return; }
    // clients read files in pieces: one log entry per download, at its start
    if (!start) options.logActivity(user.username, 'WEBDAV_DOWNLOAD', virtual, true, { bytes: e.size });
    const limiter = getLimiter(db, user, 'download');
    const source = await openRead(t, start, end);
    await pipelineStages(source, ...(limiter ? [throttle(limiter)] : []), res);
  }

  // ── PUT ──
  async function put(user: User, virtual: string, req: Request, res: Response): Promise<void> {
    const t = await requireTarget(user, virtual);
    need(t, 'canWrite');
    if (isMappingRoot(t)) throw new DavError(405, 'Cannot replace a shared folder');
    const parent = await statT(parentT(t));
    if (!parent?.isDir) throw new DavError(409, 'The folder does not exist');
    const existing = await statT(t);
    if (existing?.isDir) throw new DavError(405, 'A folder with that name exists');
    const quota = getQuotaManager(db);
    const replaced = existing?.size || 0;
    if (user.quotaBytes) await quota.assertRoom(user, Number(req.headers['content-length'] || 0) - replaced);
    const stages: NodeJS.ReadWriteStream[] = [];
    if (user.quotaBytes) stages.push(quotaLimiter(quota, user, replaced));
    const limiter = getLimiter(db, user, 'upload');
    if (limiter) stages.push(throttle(limiter));
    let stored: { size: number; checksum?: string };
    try {
      stored = await writeT(db, t, req, stages);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        quota.invalidate(user.username);
        options.logActivity(user.username, 'WEBDAV_UPLOAD_DENIED (quota exceeded)', virtual, false);
      }
      throw err;
    }
    quota.invalidate(user.username);
    // the empty file a client creates before writing the real content is not an upload
    if (stored.size > 0 || !existing) options.logActivity(user.username, 'WEBDAV_UPLOAD', virtual, true, { bytes: stored.size, checksum: stored.checksum });
    res.status(existing ? 204 : 201).end();
  }

  /** Is another of the user's shared folders in there (with permissions of its own)? */
  const holdsShared = (user: User, t: Target) => holdsMappedFolder(db.getEffectiveVirtualPaths(user.id!), t.localPath);

  // ── DELETE ──
  async function removeTree(user: User, t: Target): Promise<void> {
    need(t, 'canDelete');
    if (!t.cloud) {
      // lstat: a symlink is removed itself, never walked into (its target may be
      // another folder of the user's, or somewhere they were never given)
      const st = await fs.promises.lstat(t.localPath).catch(() => null);
      if (!st) throw new DavError(404, 'Not found');
      if (!st.isDirectory()) {
        await deleteFileAsync(db, user.username, t.virtual, t.localPath);
        return;
      }
      // every entry, not the listing: that hides links leading outside, which must still go
      for (const name of await fs.promises.readdir(t.localPath)) await removeTree(user, childT(t, name));
      await fs.promises.rmdir(t.localPath);
      return;
    }
    const e = await statT(t);
    if (!e) throw new DavError(404, 'Not found');
    if (e.isDir) {
      for (const c of await listT(t)) await removeTree(user, childT(t, c.name));
      await t.cloud.backend.rmdir(t.cloud.key);
    } else {
      await t.cloud.backend.remove(t.cloud.key); // cloud files are deleted directly (no recycle bin)
    }
  }

  async function del(user: User, virtual: string, res: Response): Promise<void> {
    const t = await requireTarget(user, virtual);
    if (isMappingRoot(t) || holdsShared(user, t)) throw new DavError(403, 'Cannot delete a shared folder');
    await removeTree(user, t);
    getQuotaManager(db).invalidate(user.username);
    options.logActivity(user.username, 'WEBDAV_DELETE', virtual, true);
    res.status(204).end();
  }

  // ── MKCOL ──
  async function mkcol(user: User, virtual: string, req: Request, res: Response): Promise<void> {
    if (Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding']) throw new DavError(415, 'MKCOL with a body is not supported');
    const t = await requireTarget(user, virtual);
    need(t, 'canCreateDir');
    if (await statT(t)) throw new DavError(405, 'Already exists');
    if (!(await statT(parentT(t)))?.isDir) throw new DavError(409, 'The parent folder does not exist');
    await mkdirT(t);
    options.logActivity(user.username, 'WEBDAV_MKDIR', virtual, true);
    res.status(201).end();
  }

  // ── COPY / MOVE ──
  function destination(req: Request): string {
    const raw = String(req.headers.destination || '');
    if (!raw) throw new DavError(400, 'Destination header required');
    let pathname: string;
    try { pathname = new URL(raw, `http://${req.headers.host || 'localhost'}`).pathname; } catch { throw new DavError(400, 'Bad Destination'); }
    if (pathname !== WEBDAV_MOUNT && !pathname.startsWith(`${WEBDAV_MOUNT}/`)) throw new DavError(502, 'Destination is on another server');
    return virtualFromUrlPath(pathname.slice(WEBDAV_MOUNT.length));
  }

  async function copyTree(user: User, from: Target, to: Target): Promise<void> {
    need(from, 'canRead');
    const e = await statT(from);
    if (!e) throw new DavError(404, 'Not found');
    if (e.isDir) {
      need(to, 'canCreateDir');
      await mkdirT(to);
      for (const c of await listT(from)) await copyTree(user, childT(from, c.name), childT(to, c.name));
      return;
    }
    need(to, 'canWrite');
    const quota = getQuotaManager(db);
    if (user.quotaBytes) await quota.assertRoom(user, e.size);
    await writeT(db, to, await openRead(from), user.quotaBytes ? [quotaLimiter(quota, user, 0)] : []);
  }

  /**
   * How two existing or planned places relate on disk (or in the bucket),
   * whatever mapping, link or spelling leads to them. 'renamed': the same entry
   * spelled in another case ("a" -> "A" on Windows and macOS).
   */
  async function relation(from: Target, to: Target): Promise<'same' | 'renamed' | 'from inside to' | 'to inside from' | null> {
    if (!!from.cloud !== !!to.cloud) return null;
    let a = from.localPath;
    let b = to.localPath;
    let sep = '/';
    if (!from.cloud) {
      sep = path.sep;
      a = await fs.promises.realpath(from.localPath);
      b = await fs.promises.realpath(to.localPath)
        .catch(async () => path.join(await fs.promises.realpath(path.dirname(to.localPath)), path.basename(to.localPath)));
      if (a === b && from.localPath !== to.localPath && from.localPath.toLowerCase() === to.localPath.toLowerCase()) {
        const [x, y] = await Promise.all([fs.promises.lstat(from.localPath), fs.promises.lstat(to.localPath)]);
        if (x.dev === y.dev && x.ino === y.ino) return 'renamed';
      }
    }
    if (a === b) return 'same';
    const within = (inner: string, outer: string) => inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
    return within(a, b) ? 'from inside to' : within(b, a) ? 'to inside from' : null;
  }

  async function copyOrMove(user: User, virtual: string, req: Request, res: Response, move: boolean): Promise<void> {
    const from = await requireTarget(user, virtual);
    const toVirtual = destination(req);
    const to = await requireTarget(user, toVirtual);
    if (toVirtual === virtual) throw new DavError(403, 'Source and destination are the same');
    if (toVirtual.startsWith(`${virtual}/`)) throw new DavError(409, 'Cannot copy or move a folder into itself');
    if (!(await statT(from))) throw new DavError(404, 'Not found');
    if (!(await statT(parentT(to)))?.isDir) throw new DavError(409, 'The destination folder does not exist');
    if (isMappingRoot(to) || (move && isMappingRoot(from))) throw new DavError(403, 'Cannot replace or move a shared folder');
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    // Replacing the destination deletes it first: never when that would take the source with it
    const related = await relation(from, to);
    if (related === 'same' || (related === 'renamed' && !move)) throw new DavError(403, 'Source and destination are the same');
    if (related === 'to inside from') throw new DavError(409, 'Cannot copy or move a folder into itself');
    if (related === 'from inside to') throw new DavError(409, 'Cannot replace a folder with something inside it');
    if (move && holdsShared(user, from)) throw new DavError(403, 'Cannot replace or move a shared folder');
    const existing = related === 'renamed' ? null : await statT(to);
    if (existing && holdsShared(user, to)) throw new DavError(403, 'Cannot replace or move a shared folder');
    if (existing && !overwrite) throw new DavError(412, 'The destination exists');
    if (move) {
      need(from, 'canRename');
      need(to, 'canRename');
    }
    const sameStorage = (!from.cloud && !to.cloud) || (from.cloud && to.cloud && from.cloud.connectionId === to.cloud.connectionId);
    if (!move || !sameStorage) {
      // a copy reads the source and creates the destination: refuse before anything is replaced
      need(from, 'canRead');
      need(to, (await statT(from))!.isDir ? 'canCreateDir' : 'canWrite');
    }
    if (existing) await removeTree(user, to); // needs Delete there; files go to the recycle bin

    if (move && sameStorage) {
      if (from.cloud) await from.cloud.backend.rename(from.cloud.key, to.cloud!.key);
      else await fs.promises.rename(from.localPath, to.localPath);
    } else {
      await copyTree(user, from, to);
      if (move) await removeTree(user, from);
    }
    getQuotaManager(db).invalidate(user.username);
    options.logActivity(user.username, move ? 'WEBDAV_RENAME' : 'WEBDAV_COPY', `${virtual} -> ${toVirtual}`, true);
    res.status(existing ? 204 : 201).end();
  }

  // ── LOCK / UNLOCK / PROPPATCH: what Windows and macOS need to write ──
  async function lock(user: User, virtual: string, req: Request, res: Response): Promise<void> {
    const found = await locate(user, virtual);
    if (!found) throw new DavError(404, 'Not found');
    if (found.kind === 'target') {
      const t = found.t;
      if (!(await statT(t))) {
        // RFC 4918 9.10.4: locking an unmapped URL creates an empty file
        need(t, 'canWrite');
        if (!(await statT(parentT(t)))?.isDir) throw new DavError(409, 'The folder does not exist');
        await writeT(db, t, Readable.from([]), []);
        res.status(201);
      } else {
        need(t, 'canWrite');
      }
    }
    const ifHeader = /<(opaquelocktoken:[^<>]+)>/.exec(String(req.headers.if || ''));
    const token = ifHeader ? ifHeader[1] : `opaquelocktoken:${crypto.randomUUID()}`;
    const timeout = 'Second-3600';
    res.setHeader('Lock-Token', `<${token}>`);
    if (res.statusCode !== 201) res.status(200);
    res.type('application/xml; charset=utf-8').send(
      '<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
      + '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
      + `<D:depth>${req.headers.depth === '0' ? '0' : 'infinity'}</D:depth>`
      + `<D:timeout>${timeout}</D:timeout><D:locktoken><D:href>${xml(token)}</D:href></D:locktoken>`
      + `<D:lockroot><D:href>${xml(href(virtual, false))}</D:href></D:lockroot>`
      + '</D:activelock></D:lockdiscovery></D:prop>');
  }

  function proppatch(virtual: string, req: Request, res: Response): void {
    // properties are not stored; report each one as set so clients carry on (Windows sets file times)
    const body = String(req.davBody || '');
    const namespaces = new Map<string, string>();
    for (const m of body.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*"([^"]*)"/g)) namespaces.set(m[1] || '', m[2]);
    const names = new Set<string>();
    for (const m of body.matchAll(/<(?:[\w.-]+:)?prop>([\s\S]*?)<\/(?:[\w.-]+:)?prop>/g)) {
      for (const n of m[1].matchAll(/<(?:([\w.-]+):)?([\w.-]+)[\s/>]/g)) names.add(`${n[1] || ''}|${n[2]}`);
    }
    // each property echoed in its own namespace, as the client named it
    const props = [...names].map(key => {
      const [prefix, name] = key.split('|');
      const ns = namespaces.get(prefix) ?? '';
      return prefix ? `<${prefix}:${name} xmlns:${prefix}="${xml(ns)}"/>` : `<${name} xmlns="${xml(ns)}"/>`;
    }).join('');
    res.status(207).type('application/xml; charset=utf-8')
      .send(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"><D:response><D:href>${xml(href(virtual, false))}</D:href>`
        + `<D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  /** Small XML bodies (PROPFIND, PROPPATCH, LOCK); never file contents. */
  async function readSmallBody(req: Request): Promise<string> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new DavError(413, 'Request body too large');
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  const ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK';

  return async (req: Request, res: Response) => {
    if (!webdavEnabled(db)) {
      res.status(404).type('text/plain').send('WebDAV is not enabled on this server');
      return;
    }
    res.setHeader('DAV', '1, 2');
    res.setHeader('MS-Author-Via', 'DAV');
    try {
      const user = await authenticate(req, res);
      if (!user) return;
      const virtual = virtualFromUrlPath(req.path);
      if (['PROPFIND', 'PROPPATCH', 'LOCK'].includes(req.method)) req.davBody = await readSmallBody(req);
      switch (req.method) {
        case 'OPTIONS': res.setHeader('Allow', ALLOW); res.status(200).end(); return;
        case 'PROPFIND': await propfind(user, virtual, req, res); return;
        case 'GET': await get(user, virtual, req, res, false); return;
        case 'HEAD': await get(user, virtual, req, res, true); return;
        case 'PUT': await put(user, virtual, req, res); return;
        case 'DELETE': await del(user, virtual, res); return;
        case 'MKCOL': await mkcol(user, virtual, req, res); return;
        case 'COPY': await copyOrMove(user, virtual, req, res, false); return;
        case 'MOVE': await copyOrMove(user, virtual, req, res, true); return;
        case 'LOCK': await lock(user, virtual, req, res); return;
        case 'UNLOCK': res.status(204).end(); return;
        case 'PROPPATCH': await requireTarget(user, virtual); proppatch(virtual, req, res); return;
        default: res.setHeader('Allow', ALLOW); res.status(405).end();
      }
    } catch (err) {
      const e = mapError(err);
      if (res.headersSent) { res.destroy(); return; }
      res.status(e.status).type('text/plain').send(e.message);
    }
  };
}

const TYPES: Record<string, string> = {
  txt: 'text/plain', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json',
  xml: 'application/xml', csv: 'text/csv', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp',
  mp3: 'audio/mpeg', mp4: 'video/mp4', mov: 'video/quicktime',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function contentType(name: string): string {
  return TYPES[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
}
