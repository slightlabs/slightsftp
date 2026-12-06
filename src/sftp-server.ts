import { randomBytes } from 'crypto';
import * as ssh2 from 'ssh2';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { Listener, User, Permission } from './types';
import { EventEmitter } from 'events';
import logger from './logger';
import { loadOrCreateHostKey } from './tls';
import { getLoginGuard, userIpAllowed } from './login-guard';
import { findAuthorizedKey, parseAuthorizedKeys } from './authorized-keys';
import { UploadHasher, uploadChecksum, uploadHasher } from './checksum';
import { getQuotaManager } from './quota';
import { getLimiter } from './bandwidth';
import { deleteFileAsync } from './recycle-bin';
import { verifyUserPassword } from './credentials';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import { maxConnections, preAuthTimeoutMs } from './connection-limits';
import { FORCE_CLOSE_AFTER_MS, waitUntilIdle } from './drain';
import { sshAlgorithmProfile, sshServerAlgorithms } from './crypto-policy';
import { SessionTransferStats, TransferHandle, TransferTracker } from './transfers';
import {
  PathEscapeError, VpPermissionKey, matchVirtualPath, statListedEntry, normalizeClientPath, resolveUserPathAsync, virtualFolderChildren, vpAllows,
} from './path-utils';
import { CloudEntry, CloudTarget, StagedDownload, cloudTarget, entryMode, isCloudPath, stagingFile } from './cloud-storage';

let cryptoModeLogged = false;

/** Failed password / signed-key attempts one SSH connection may make (OpenSSH's MaxAuthTries). */
export const MAX_AUTH_ATTEMPTS = 6;

/**
 * Say once whether ssh2 is using its native crypto binding. Without it SFTP
 * runs about half as fast (the binding is optional, so a missed build fails
 * silently). It cannot be built for Electron, whose BoringSSL handles
 * AES-GCM natively anyway, so only a missing binding under Node warns.
 */
function logSshCryptoMode(): void {
  if (cryptoModeLogged) return;
  cryptoModeLogged = true;
  let native = false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    native = Boolean(require('ssh2/lib/protocol/crypto.js').bindingAvailable);
  } catch { /* layout changed: report the fallback */ }
  if (native) logger.info('SFTP: native ssh2 crypto binding active');
  else if (process.versions.electron) logger.debug('SFTP: ssh2 using Electron built-in crypto (no native binding)');
  else logger.warn('SFTP: ssh2 native crypto binding not available; transfers run at roughly half speed. Reinstall with build tools (python3, make, g++) and run `npm rebuild ssh2`.');
}
// SFTP constants (from ssh2-streams)
const SFTP_STATUS_CODE = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  OP_UNSUPPORTED: 8
};

const SFTP_OPEN_MODE = {
  READ: 0x00000001,
  WRITE: 0x00000002,
  APPEND: 0x00000004,
  CREAT: 0x00000008,
  TRUNC: 0x00000010,
  EXCL: 0x00000020
};

/** An SFTP handle on a cloud file: the client reads / writes a local staging copy. */
interface CloudFile {
  target: CloudTarget;
  temp: string;
  download?: StagedDownload;
}

/**
 * A file the client has open. Reads and writes run on libuv's thread pool;
 * `pending` counts those in flight so the fd is never closed (and its number
 * handed to another open) underneath them.
 */
interface OpenFile {
  path: string;
  localPath: string;
  /** opened with the READ flag (Read permission checked): only then may READs use it */
  read: boolean;
  write: boolean;
  appendOnly?: boolean;
  bytes: number;
  end: number;
  live: TransferHandle;
  cloud?: CloudFile;
  /** hashes an upload into an empty file as it arrives (no read-back at CLOSE) */
  hasher?: UploadHasher;
  pending: number;
  drained: Array<() => void>;
  /** byte ranges of READs / WRITEs in flight (see rangeTurn) */
  ranges: Set<InFlightRange>;
  /** opened with O_APPEND: the kernel writes at the end, whatever the offset */
  appendMode?: boolean;
  /** the user's quota usage being measured: WRITEs wait for it (see OPEN) */
  quotaReady?: Promise<void>;
}

/** End an operation counted in `pending` that did not go through onFd. */
function releasePending(open: OpenFile): void {
  if (--open.pending === 0) open.drained.splice(0).forEach(fn => fn());
}

/** Note on the file when its quota measurement is done, so later WRITEs no longer wait. */
function trackQuotaReady(open: OpenFile, ready: Promise<void> | undefined): void {
  if (!ready) return;
  open.quotaReady = ready;
  ready.then(() => { if (open.quotaReady === ready) open.quotaReady = undefined; });
}

interface InFlightRange { start: number; end: number; write: boolean; done: Promise<void> }

/**
 * Run an fs call on an open file's fd, counted in `pending` from now on, even
 * while it waits for `after` (an overlapping request it must follow).
 */
function onFd<T>(open: OpenFile, op: (done: (err: NodeJS.ErrnoException | null, value?: T) => void) => void, after?: Promise<void> | null): Promise<T> {
  open.pending++;
  const run = () => new Promise<T>((resolve, reject) => op((err, value) => {
    if (--open.pending === 0) open.drained.splice(0).forEach(fn => fn());
    if (err) reject(err);
    else resolve(value as T);
  }));
  return after ? after.then(run) : run();
}

/**
 * The SFTP spec lets a server run non-overlapping READs and WRITEs on a file
 * in parallel, but overlapping ones must take effect in the order they were
 * received. Registers [start, end) and returns what it has to wait for (null:
 * nothing) and the call that marks it finished.
 */
function rangeTurn(open: OpenFile, start: number, end: number, write: boolean): { after: Promise<void> | null; finish: () => void } {
  const blockers: Promise<void>[] = [];
  for (const r of open.ranges) {
    // with O_APPEND every write lands at the end of the file, so writes go
    // one at a time in the order received (as they did when they were synchronous)
    const overlaps = open.appendMode || (r.start < end && start < r.end);
    if (overlaps && (write || r.write)) blockers.push(r.done);
  }
  let finished!: () => void;
  const entry: InFlightRange = { start, end, write, done: new Promise<void>(resolve => { finished = resolve; }) };
  open.ranges.add(entry);
  return {
    after: blockers.length ? Promise.all(blockers).then(() => undefined) : null,
    finish: () => { open.ranges.delete(entry); finished(); },
  };
}

/** Resolves once no fs call is in flight on the file. */
function whenIdle(open: OpenFile): Promise<void> {
  return open.pending === 0 ? Promise.resolve() : new Promise(resolve => open.drained.push(resolve));
}

/**
 * Longest READ answered, as OpenSSH's sftp-server does: the client chooses the
 * length (up to 4 GB) and a short read is legal, so larger requests get less.
 */
const MAX_READ_LENGTH = 256 * 1024 - 1024;

/** fs.realpath (the JavaScript implementation, like the realpathSync it replaces), as a promise. */
function realpathOf(p: string): Promise<string> {
  return new Promise((resolve, reject) => fs.realpath(p, (err, real) => err ? reject(err) : resolve(real)));
}

/** Directory entries sent per READDIR reply (clients ask until EOF). */
const READDIR_PAGE = 128;

function withCloud<T>(db: DatabaseManager, localPath: string, fn: (t: CloudTarget) => Promise<T>): Promise<T> {
  return Promise.resolve().then(() => fn(cloudTarget(db, localPath)!));
}

/**
 * Open a cloud object: reads stream it into the staging file (READs wait for
 * the bytes they need); edits that keep existing content download it first.
 */
async function openCloudFile(db: DatabaseManager, localPath: string, flags: number) {
  const target = cloudTarget(db, localPath)!;
  const write = flags & (SFTP_OPEN_MODE.WRITE | SFTP_OPEN_MODE.APPEND | SFTP_OPEN_MODE.CREAT);
  const existing = await target.backend.stat(target.key);
  if (existing?.isDir) throw Object.assign(new Error('Is a folder'), { code: 'EISDIR' });
  if ((flags & SFTP_OPEN_MODE.EXCL) && existing) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
  if (!existing && !(write && (flags & SFTP_OPEN_MODE.CREAT))) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
  const temp = stagingFile();
  const fd = fs.openSync(temp, 'w+', 0o600);
  const cloud: CloudFile = { target, temp };
  try {
    const keep = !!existing && !(flags & SFTP_OPEN_MODE.TRUNC);
    if (keep && existing!.size > 0) {
      cloud.download = new StagedDownload(fd, await target.backend.read(target.key));
      if (write) await cloud.download.ready(Number.MAX_SAFE_INTEGER);
    }
    return {
      fd,
      cloud,
      size: write && keep ? existing!.size : 0,
      replacedSize: write && existing && (flags & SFTP_OPEN_MODE.TRUNC) ? existing.size : 0,
    };
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** On CLOSE: upload a written staging file (returns its checksum), then remove it. */
async function finishCloudFile(db: DatabaseManager, cloud: CloudFile, write: boolean, hasher?: UploadHasher): Promise<string | undefined> {
  try {
    if (!write) {
      cloud.download?.cancel();
      return undefined;
    }
    const sum = await uploadChecksum(db, cloud.temp, hasher);
    await cloud.target.backend.write(cloud.target.key, fs.createReadStream(cloud.temp));
    return sum;
  } finally {
    fs.rmSync(cloud.temp, { force: true });
  }
}

function discardCloudFile(cloud: CloudFile): void {
  cloud.download?.cancel();
  fs.rmSync(cloud.temp, { force: true });
}

interface ClientSession {
  client: any;
  username: string;
  ipAddress: string;
  connectedAt: Date;
}

export class SFTPServer extends EventEmitter {
  private server: ssh2.Server | null = null;
  private listener: Listener;
  private db: DatabaseManager;
  private hostKeys: Buffer[] = [];
  /** files: names still to send (local folders); entries: the whole listing (cloud / virtual folders) */
  private dirHandles: Map<string, { path: string; root?: string; files: string[]; next?: number; entries?: CloudEntry[]; sentAll: boolean; client: any }> | null = null;
  private idleTimeoutMs: number = 300000; // 5 minutes default
  /** every SSH connection, signed in or not (stop() disconnects them) */
  private connections = new Set<any>();
  private clientTimeouts: Map<any, NodeJS.Timeout> = new Map();
  private activeSessions: Map<string, ClientSession> = new Map();
  private transfers = new TransferTracker();

  constructor(listener: Listener, db: DatabaseManager, idleTimeoutMs?: number) {
    super();
    this.listener = listener;
    this.db = db;
    if (idleTimeoutMs !== undefined) {
      this.idleTimeoutMs = idleTimeoutMs;
    }
    this.generateHostKeys();
  }

  private generateHostKeys(): void {
    // A stable, persisted host key: regenerating it would make every client
    // warn that the server identity changed after each restart
    this.hostKeys.push(loadOrCreateHostKey());
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = new ssh2.Server({
        hostKeys: this.hostKeys,
        // no SHA-1 unless the "compatible" profile is chosen (crypto-policy.ts)
        algorithms: sshServerAlgorithms(this.db) as any,
      }, (client) => {
        logger.debug('SFTP client connected');
        // SFTP is request/response: without TCP_NODELAY each small reply can wait
        // for the peer's delayed ACK (~40 ms), throttling uploads to a few hundred KB/s
        (client as any).setNoDelay?.(true);
        this.connections.add(client);
        client.once('close', () => this.connections.delete(client));
        // ssh2 always advertises "ssh-rsa" (SHA-1 signatures) next to rsa-sha2-* for an
        // RSA host key, whatever the algorithm list says; enforce the modern profile here
        if (sshAlgorithmProfile(this.db) === 'modern') {
          client.on('handshake', (negotiated: any) => {
            if (negotiated?.serverHostKey === 'ssh-rsa') {
              logger.warn(`SFTP client ${(client as any)._sock?.remoteAddress || 'unknown'} only supports SHA-1 (ssh-rsa) host key signatures; disconnected (set SSH algorithms to "compatible" to allow it)`);
              client.end();
            }
          });
        }
        const sessionId = `sftp_${Date.now()}_${randomBytes(6).toString('hex')}`;
        const ipAddress = (client as any)._sock?.remoteAddress || 'unknown';
        const remotePort = (client as any)._sock?.remotePort || 0;

        let username: string | undefined;
        let authenticatedUser: User | undefined;
        let userPermissions: Permission | undefined;

        // Brute-force protection: banned addresses are dropped immediately
        const guard = getLoginGuard(this.db);
        if (guard.isBanned(ipAddress)) {
          logger.warn(`SFTP connection from banned address ${ipAddress} refused`);
          client.on('error', () => undefined);
          client.end();
          return;
        }
        // Unauthenticated connections may not linger: sign in within PRE_AUTH_TIMEOUT_MS
        const authTimeout = preAuthTimeoutMs();
        const authTimer = setTimeout(() => {
          logger.warn(`SFTP client ${ipAddress} did not sign in within ${authTimeout / 1000}s; disconnecting`);
          // end() waits for a handshake that may never come: drop the socket itself
          (client as any)._sock?.destroy?.();
          client.end();
        }, authTimeout);
        authTimer.unref?.();
        client.once('ready', () => clearTimeout(authTimer));
        client.once('close', () => clearTimeout(authTimer));

        // "none" and key-probe attempts are normal parts of the SSH handshake;
        // only real password / signed public-key attempts count as failures
        let failedAttempts = 0;
        const countFailure = (ctx: any) => {
          if (ctx.method === 'password' || (ctx.method === 'publickey' && ctx.signature)) {
            failedAttempts++;
            guard.recordFailure(ipAddress, 'SFTP', ctx.username);
          }
        };
        // One connection may not keep guessing: after MAX_AUTH_ATTEMPTS failures, or
        // once the address is banned (by this connection or another), hang up
        const hangUpIfDone = () => {
          if (failedAttempts >= MAX_AUTH_ATTEMPTS || guard.isBanned(ipAddress)) {
            logger.warn(`SFTP client ${ipAddress}: too many failed sign-in attempts; disconnecting`);
            client.end();
          }
        };
        // A refusal before the password is checked (unknown user, wrong listener, address
        // not allowed) waits as long as a wrong password would, so response times do
        // not tell which accounts exist
        const refuse = (ctx: any) => {
          const done = () => {
            countFailure(ctx);
            ctx.reject();
            hangUpIfDone();
          };
          if (ctx.method === 'password') verifyPasswordHashAsync(timingDummyHash(), String(ctx.password || 'x')).then(done, done);
          else done();
        };

        client.on('authentication', (ctx) => {
          username = ctx.username;
          // banned meanwhile (e.g. by attempts on other connections): no more tries here
          if (guard.isBanned(ipAddress)) {
            ctx.reject();
            client.end();
            return;
          }
          const user = this.db.getUser(username);

          if (!user) {
            this.emit('activity', {
              listenerId: this.listener.id!,
              username: username,
              action: `LOGIN_FAILED (User not found) [${ipAddress}:${remotePort}]`,
              path: '/',
              success: false
            });
            return refuse(ctx);
          }

          const userListeners = this.db.getEffectiveUserListeners(user.id!);
          if (!userListeners.includes(this.listener.id!)) {
            this.emit('activity', {
              listenerId: this.listener.id!,
              username: username,
              action: `LOGIN_FAILED (Not authorized for this listener) [${ipAddress}:${remotePort}]`,
              path: '/',
              success: false
            });
            return refuse(ctx);
          }

          if (!userIpAllowed(user, ipAddress)) {
            this.emit('activity', {
              listenerId: this.listener.id!,
              username: username,
              action: `LOGIN_FAILED (IP not allowed) [${ipAddress}:${remotePort}]`,
              path: '/',
              success: false
            });
            return refuse(ctx);
          }

          if (ctx.method === 'password' && user.passwordEnabled) {
            const finish = (ok: boolean) => {
              if (ok) {
                // Track active session
                this.activeSessions.set(sessionId, {
                  client,
                  username: username!,
                  ipAddress,
                  connectedAt: new Date()
                });

                authenticatedUser = user;
                userPermissions = this.db.getEffectivePermission(user.id!, this.listener.id!);
                this.emit('activity', {
                  listenerId: this.listener.id!,
                  username: username,
                  action: `LOGIN (password${user.authSource === 'ldap' ? ', directory' : ''}) [${ipAddress}:${remotePort}]`,
                  path: '/',
                  success: true
                });
                guard.recordSuccess(ipAddress);
                return ctx.accept();
              }
              this.emit('activity', {
                listenerId: this.listener.id!,
                username: username,
                action: `LOGIN_FAILED (Invalid password) [${ipAddress}:${remotePort}]`,
                path: '/',
                success: false
              });
              countFailure(ctx);
              ctx.reject();
              return hangUpIfDone();
            };
            // verified off the event loop (scrypt thread pool / LDAP)
            const verdict = verifyUserPassword(this.db, user, ctx.password, true);
            if (typeof verdict === 'boolean') return finish(verdict);
            verdict.then(finish, () => finish(false));
            return;
          } else if (ctx.method === 'publickey' && user.publicKey) {
            const key = findAuthorizedKey(parseAuthorizedKeys(user.publicKey), ctx.key.data);
            if (key) {
              if (!ctx.signature) {
                // Key probe: tell the client this key would be accepted, so it signs
                return ctx.accept();
              }
              // The signature proves the client holds the private key - always verify it
              if (key.verify(ctx.blob!, ctx.signature, (ctx as any).hashAlgo)) {
                this.activeSessions.set(sessionId, {
                  client,
                  username: username,
                  ipAddress,
                  connectedAt: new Date()
                });

                authenticatedUser = user;
                userPermissions = this.db.getEffectivePermission(user.id!, this.listener.id!);
                this.emit('activity', {
                  listenerId: this.listener.id!,
                  username: username,
                  action: `LOGIN (publickey ${key.fingerprint}${key.comment ? ' ' + key.comment : ''}) [${ipAddress}:${remotePort}]`,
                  path: '/',
                  success: true
                });
                guard.recordSuccess(ipAddress);
                return ctx.accept();
              }
            }
          }

          this.emit('activity', {
            listenerId: this.listener.id!,
            username: username,
            action: `LOGIN_FAILED (Invalid public key or auth method) [${ipAddress}:${remotePort}]`,
            path: '/',
            success: false
          });
          countFailure(ctx);
          ctx.reject();
          hangUpIfDone();
        });

        client.on('ready', () => {
          logger.info(`SFTP client authenticated: ${username}`);

          // Set up idle timeout for this client
          this.resetIdleTimeout(client, username!);

          client.on('session', (accept) => {
            const session = accept();

            session.on('sftp', (accept) => {
              const sftp = accept();
              const virtualPaths = this.db.getEffectiveVirtualPaths(authenticatedUser!.id!);

              // File handles opened with write access (checked in OPEN)
              const writableHandles = new Set<number>();
              // Open files: logged as one UPLOAD / DOWNLOAD (with size) when closed
              const openFiles = new Map<number, OpenFile>();
              const quota = getQuotaManager(this.db);

              // Handles left open when the client goes away: close them, and
              // discard (never upload) half-written cloud files
              let channelClosed = false;
              const releaseHandles = () => {
                channelClosed = true;
                for (const [fd, open] of openFiles) {
                  open.live.end();
                  whenIdle(open).then(() => {
                    fs.close(fd, () => undefined);
                    if (open.cloud) discardCloudFile(open.cloud);
                  });
                }
                openFiles.clear();
                writableHandles.clear();
              };
              // The client is done (EOF on the channel): close our side too. OpenSSH's
              // sftp waits for that before it exits, so without it `sftp -b` scripts
              // hung after their last command until the idle timeout dropped them.
              sftp.once('end', () => {
                releaseHandles();
                try { sftp.end(); } catch { /* channel already gone */ }
              });
              sftp.once('close', releaseHandles);
              client.once('close', releaseHandles);

              const cloudAttrs = (e: CloudEntry) => {
                const t = Math.floor(e.mtime.getTime() / 1000);
                return { mode: entryMode(e), uid: 0, gid: 0, size: e.size, atime: t, mtime: t };
              };
              const cloudStatus = (reqId: number, err: any) => sftp.status(reqId,
                err?.code === 'ENOENT' ? SFTP_STATUS_CODE.NO_SUCH_FILE : SFTP_STATUS_CODE.FAILURE, err?.code ? undefined : String(err?.message || ''));

              // Map a client (virtual) path to a local path or "cloud://<id>/<key>".
              // Paths outside the user's mappings, ".." above them and symlinks that
              // lead out of them throw PathEscapeError (answered PERMISSION_DENIED).
              // Real paths of the mapped folders, found on first use (see resolveUserPathAsync)
              const realRoots = new Map<string, string>();
              // ensureRoot: check the mapped folder is there (and create it) even after
              // the first request; used by requests that write or list, so a folder
              // removed mid-session comes back when needed. Stats skip the check.
              const pathMapper = async (virtualPath: string, ensureRoot = false): Promise<string> => {
                const normalized = normalizeClientPath(virtualPath);
                const vp = matchVirtualPath(virtualPaths, normalized);
                if (!vp) throw new PathEscapeError(normalized);
                if (!isCloudPath(vp.localPath) && (ensureRoot || !realRoots.has(path.resolve(vp.localPath)))
                  && !(await fs.promises.stat(vp.localPath).then(() => true, () => false))) {
                  // the mapped folder itself is created on first use (never anything below it)
                  await fs.promises.mkdir(vp.localPath, { recursive: true })
                    .catch(err => logger.warn('Error creating mapped folder:', err));
                }
                const resolved = await resolveUserPathAsync(virtualPaths, normalized, realRoots);
                if (!resolved) throw new PathEscapeError(normalized);
                return resolved.localPath;
              };

              /*
               * Requests on paths, in the order the SFTP spec asks for ("requests
               * relating to the same file in the order in which they are received"):
               * read-only ones (STAT, LSTAT, OPENDIR, REALPATH, OPEN for reading) run
               * side by side; one that changes something (MKDIR, RMDIR, REMOVE, RENAME,
               * SETSTAT, OPEN for writing) starts after every request before it has
               * finished, and every request after it waits for it.
               */
              let lastChange: Promise<void> = Promise.resolve();
              let readsSinceChange = new Set<Promise<void>>();
              const ordered = (kind: 'read' | 'change', run: () => Promise<void>): Promise<void> => {
                const settled = (p: Promise<void>) => p.then(() => undefined, () => undefined);
                if (kind === 'read') {
                  const p = lastChange.then(run);
                  const tracked = settled(p);
                  readsSinceChange.add(tracked);
                  tracked.then(() => readsSinceChange.delete(tracked));
                  return p;
                }
                const before = Promise.all([lastChange, ...readsSinceChange]);
                readsSinceChange = new Set();
                const p = before.then(run);
                lastChange = settled(p);
                return p;
              };

              // Folders that only lead to mappings (e.g. "/" for a user given /docs and /photos)
              const virtualFolder = (virtualPath: string) => virtualFolderChildren(virtualPaths, virtualPath);
              const now = () => Math.floor(Date.now() / 1000);
              const virtualFolderAttrs = () => ({ mode: fs.constants.S_IFDIR | 0o555, uid: 0, gid: 0, size: 0, atime: now(), mtime: now() });

              // Listener-level permission keys and the virtual-path flag each one needs
              const vpPermMap: Record<keyof Permission, VpPermissionKey | undefined> = {
                canRead: 'canRead', canCreate: 'canWrite', canEdit: 'canWrite', canAppend: 'canAppend',
                canDelete: 'canDelete', canList: 'canList', canCreateDir: 'canCreateDir', canRename: 'canRename',
              } as any;

              // Both the listener-level permission (when the user has one for this
              // listener) and the virtual path's permission must allow the action
              const checkPermission = (action: keyof Permission, virtualPath: string = '/'): boolean => {
                const normalized = normalizeClientPath(virtualPath);
                const vp = matchVirtualPath(virtualPaths, normalized);
                const vpPermKey = vpPermMap[action];
                if (!vp || !vpPermKey) return false;
                const allowed = vpAllows(vp, vpPermKey, normalized);
                const result = userPermissions ? Boolean(userPermissions[action]) && allowed : allowed;
                logger.debug(`[PERMISSION CHECK] ${action} ${normalized} via ${vp.virtualPath}: ${result}`);
                return result;
              };

              /**
               * Write access for an OPEN: 'full' (create / overwrite / edit), 'append'
               * (only add to the end of an existing file) or null.
               */
              const writeAccess = (filename: string, exists: boolean, truncate: boolean): 'full' | 'append' | null => {
                if (!exists) return checkPermission('canCreate', filename) ? 'full' : null;
                if (checkPermission('canEdit', filename)) return 'full';
                if (!truncate && checkPermission('canAppend', filename)) return 'append';
                return null;
              };

              const logActivity = (action: string, filePath: string, success: boolean, bytes?: number, checksum?: string) => {
                this.emit('activity', {
                  listenerId: this.listener.id!,
                  username: username!,
                  action,
                  path: filePath,
                  bytes,
                  checksum,
                  success
                });
              };

              const statAttrs = (st: fs.Stats) => ({
                mode: st.mode, uid: st.uid, gid: st.gid, size: st.size,
                atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000)
              });

              // A path that leads out of the user's folders through a symlink makes
              // pathMapper throw PathEscapeError: answer that request PERMISSION_DENIED
              // instead of letting the exception escape the event handler
              const registerRequest = sftp.on.bind(sftp) as (event: string, handler: (...args: any[]) => void) => void;
              (sftp as any).on = (event: string, handler: (...args: any[]) => void) => {
                if (!/^[A-Z]+$/.test(event)) return registerRequest(event, handler);
                const refuse = (reqId: number, args: any[], err: unknown) => {
                  if (!(err instanceof PathEscapeError)) {
                    logger.error(`SFTP ${event} failed:`, err);
                    if (!channelClosed) sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                    return;
                  }
                  logActivity('PATH_ESCAPE_DENIED', typeof args[0] === 'string' ? args[0] : '', false);
                  if (!channelClosed) sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                };
                return registerRequest(event, (reqId: number, ...args: any[]) => {
                  try {
                    const result: any = handler(reqId, ...args);
                    // async handlers: the same answer for a path that escapes, later
                    if (result && typeof result.then === 'function') result.then(undefined, (err: unknown) => refuse(reqId, args, err));
                  } catch (err) {
                    if (!(err instanceof PathEscapeError)) throw err;
                    refuse(reqId, args, err);
                  }
                });
              };

              // SFTP command handlers
              sftp.on('OPEN', (reqId, filename, flags, attrs) => {
                const writeFlag = flags & (SFTP_OPEN_MODE.WRITE | SFTP_OPEN_MODE.APPEND | SFTP_OPEN_MODE.CREAT);
                const readFlag = flags & SFTP_OPEN_MODE.READ;
                const truncate = !!(flags & SFTP_OPEN_MODE.TRUNC);
                const appendFlag = !!(flags & SFTP_OPEN_MODE.APPEND);
                const deny = () => {
                  logActivity('OPEN_DENIED', filename, false);
                  sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                };
                if (virtualFolder(filename)) return deny(); // a folder that only leads to mappings
                if (readFlag && !checkPermission('canRead', filename)) return deny();
                // cheap first check before touching the disk: some write permission at all
                if (writeFlag && !checkPermission('canCreate', filename) && !checkPermission('canEdit', filename) && !checkPermission('canAppend', filename)) {
                  return deny();
                }

                const replyHandle = (fd: number) => {
                  const handleBuffer = Buffer.alloc(4);
                  handleBuffer.writeUInt32BE(fd, 0);
                  logActivity('OPEN', filename, true);
                  sftp.handle(reqId, handleBuffer);
                };

                const openCloud = async (realPath: string): Promise<void> => {
                  try {
                    let access: 'full' | 'append' | null = null;
                    if (writeFlag) {
                      const existing = await withCloud(this.db, realPath, t => t.backend.stat(t.key));
                      access = writeAccess(filename, !!existing, truncate);
                      if (!access) return deny();
                    }
                    const { fd, cloud, size, replacedSize } = await openCloudFile(this.db, realPath, flags);
                    if (channelClosed) {
                      // the client left while the file was being opened
                      fs.close(fd, () => undefined);
                      discardCloudFile(cloud);
                      return;
                    }
                    if (writeFlag) {
                      writableHandles.add(fd);
                      if (replacedSize && authenticatedUser?.quotaBytes) quota.adjust(username!, -replacedSize);
                    }
                    openFiles.set(fd, {
                      path: filename,
                      localPath: realPath,
                      read: !!readFlag,
                      write: !!writeFlag,
                      appendOnly: access === 'append',
                      bytes: 0,
                      end: size,
                      live: this.transfers.start(sessionId, filename, writeFlag ? 'upload' : 'download'),
                      cloud,
                      hasher: writeFlag && size === 0 ? uploadHasher(this.db) : undefined,
                      pending: 0,
                      drained: [],
                      ranges: new Set()
                    });
                    trackQuotaReady(openFiles.get(fd)!, quotaReady);
                    replyHandle(fd);
                  } catch (err: any) {
                    logActivity('OPEN_FAILED', filename, false);
                    if (!channelClosed) cloudStatus(reqId, err);
                  }
                };

                const openLocal = async (realPath: string): Promise<void> => {
                  try {
                    let access: 'full' | 'append' | null = null;
                    let previousSize = 0;
                    if (writeFlag) {
                      const existing = await fs.promises.stat(realPath).catch(() => undefined);
                      access = writeAccess(filename, !!existing, truncate);
                      if (!access) return deny();
                      // a truncating overwrite frees the old file's space for the quota
                      if (authenticatedUser?.quotaBytes && truncate && existing) previousSize = existing.size;
                    }
                    const handle = await new Promise<number>((resolve, reject) =>
                      fs.open(realPath, this.convertSFTPFlags(flags), 0o644, (err, fd) => err ? reject(err) : resolve(fd)));
                    let end = 0;
                    try {
                      if (writeFlag) end = await new Promise<number>(resolve => fs.fstat(handle, (err, st) => resolve(err ? 0 : st.size)));
                    } finally {
                      // the client left while the file was being opened
                      if (channelClosed) fs.close(handle, () => undefined);
                    }
                    if (channelClosed) return;
                    if (writeFlag) {
                      writableHandles.add(handle);
                      if (previousSize) quota.adjust(username!, -previousSize);
                    }
                    openFiles.set(handle, {
                      path: filename,
                      localPath: realPath,
                      read: !!readFlag,
                      write: !!writeFlag,
                      appendOnly: access === 'append',
                      bytes: 0,
                      end,
                      live: this.transfers.start(sessionId, filename, writeFlag ? 'upload' : 'download'),
                      // with O_APPEND bytes land in arrival order, not offset order: read the file back
                      hasher: writeFlag && end === 0 && !appendFlag ? uploadHasher(this.db) : undefined,
                      pending: 0,
                      drained: [],
                      ranges: new Set(),
                      appendMode: appendFlag
                    });
                    trackQuotaReady(openFiles.get(handle)!, quotaReady);
                    replyHandle(handle);
                  } catch (err: any) {
                    logger.warn('SFTP OPEN error:', err);
                    logActivity('OPEN_FAILED', filename, false);
                    if (channelClosed) return;
                    if (err?.code === 'ENOENT') {
                      sftp.status(reqId, SFTP_STATUS_CODE.NO_SUCH_FILE);
                    } else if (err?.code === 'EACCES' || err?.code === 'EPERM') {
                      sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                    } else {
                      sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                    }
                  }
                };

                // A user with a quota: usage must be known before this file's WRITEs
                // are checked. Measuring can take a full walk of their folders
                // (after a delete or rename), so it starts now but nothing waits for
                // it here: in the ordered turn it would hold up every later request
                // of the session. Only this file's WRITEs wait (see quotaReady).
                const quotaReady = writeFlag && authenticatedUser?.quotaBytes
                  ? quota.usage(authenticatedUser).then(() => undefined, () => undefined)
                  : undefined;

                return ordered(writeFlag ? 'change' : 'read', async () => {
                  const realPath = await pathMapper(filename, !!writeFlag);
                  await (isCloudPath(realPath) ? openCloud(realPath) : openLocal(realPath));
                });
              });

              sftp.on('READ', (reqId, handle, offset, length) => {
                this.resetIdleTimeout(client, username!);

                const handleNum = handle.readUInt32BE(0);
                // only a handle this session opened: never another fd of the server process
                const open = openFiles.get(handleNum);
                if (!open) return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Invalid handle');
                // a handle opened only for writing was never checked for Read permission
                // (a cloud file's staging copy is readable, so the fd alone does not stop it)
                if (!open.read) {
                  logActivity('READ_DENIED (not opened for reading)', open.path, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                const staged = open.cloud?.download;
                if (staged && !staged.done && staged.written < offset + length) {
                  // a cloud file still downloading: answer once these bytes are here
                  staged.ready(offset + length).then(
                    () => sftp.emit('READ', reqId, handle, offset, length),
                    () => sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Cloud download failed')
                  );
                  return;
                }
                const buffer = Buffer.allocUnsafe(Math.min(length, MAX_READ_LENGTH));
                const turn = rangeTurn(open, offset, offset + buffer.length, false);
                onFd<number>(open, done => fs.read(handleNum, buffer, 0, buffer.length, offset, done), turn.after).finally(turn.finish).then(bytesRead => {
                  open.bytes += bytesRead;
                  open.live.add(bytesRead);
                  if (channelClosed) return;
                  if (bytesRead === 0) return sftp.status(reqId, SFTP_STATUS_CODE.EOF);
                  // Bandwidth limit: pace replies (clients pipeline requests, so this sets the rate)
                  const wait = getLimiter(this.db, authenticatedUser, 'download')?.delayFor(bytesRead) || 0;
                  const chunk = buffer.subarray(0, bytesRead);
                  if (wait > 0) setTimeout(() => sftp.data(reqId, chunk), wait);
                  else sftp.data(reqId, chunk);
                }, err => {
                  logger.warn('SFTP READ error:', err);
                  if (!channelClosed) sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                });
              });

              sftp.on('WRITE', (reqId, handle, offset, data) => {
                this.resetIdleTimeout(client, username!);

                // We don't have the filename in WRITE: write permission (listener AND
                // virtual path) was checked in OPEN, which records writable handles
                const handleNum = handle.readUInt32BE(0);
                const open = openFiles.get(handleNum);
                if (!open || !writableHandles.has(handleNum)) {
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                if (open.quotaReady) {
                  // usage still being measured: checked once it is known. WRITEs that
                  // wait resume in the order they arrived, and count as pending so a
                  // CLOSE behind them waits too.
                  open.pending++;
                  open.quotaReady.then(() => {
                    try {
                      writeChunk(reqId, handleNum, open, offset, data);
                    } finally {
                      releasePending(open);
                    }
                  });
                  return;
                }
                writeChunk(reqId, handleNum, open, offset, data);
              });

              const writeChunk = (reqId: number, handleNum: number, open: OpenFile, offset: number, data: Buffer) => {
                if (channelClosed) return;

                // Append permission only: add to the end, never change existing bytes
                if (open.appendOnly && offset < open.end) {
                  logActivity('WRITE_DENIED (append only)', open.path, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED, 'You may only append to this file');
                }

                // Storage quota: only growth of the file counts. With O_APPEND the kernel
                // writes at the end whatever the offset, so every byte is growth.
                const growth = open.appendMode ? data.length : Math.max(0, offset + data.length - open.end);
                if (growth && authenticatedUser?.quotaBytes && quota.wouldExceed(authenticatedUser, growth)) {
                  logActivity('WRITE_DENIED (quota exceeded)', open.path, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Storage quota exceeded');
                }
                // Claim the growth now: pipelined WRITEs still in flight must not count it again
                if (growth) {
                  open.end += growth;
                  quota.adjust(username!, growth);
                }
                open.hasher?.update(offset, data);

                const turn = rangeTurn(open, offset, offset + data.length, true);
                onFd<number>(open, done => fs.write(handleNum, data, 0, data.length, offset, done), turn.after).finally(turn.finish).then(() => {
                  open.bytes += data.length;
                  open.live.add(data.length);
                  if (channelClosed) return;
                  const uploadWait = getLimiter(this.db, authenticatedUser, 'upload')?.delayFor(data.length) || 0;
                  if (uploadWait > 0) setTimeout(() => sftp.status(reqId, SFTP_STATUS_CODE.OK), uploadWait);
                  else sftp.status(reqId, SFTP_STATUS_CODE.OK);
                }, err => {
                  if (growth) {
                    quota.adjust(username!, -growth); // those bytes never landed
                    // and the file did not grow, unless a later write has extended it since
                    if (open.appendMode || open.end === offset + data.length) open.end -= growth;
                  }
                  open.hasher?.giveUp();
                  logger.warn('SFTP WRITE error:', err);
                  if (!channelClosed) sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                });
              };

              sftp.on('CLOSE', (reqId, handle) => {
                // Try to parse as a directory handle first
                const handleStr = handle.toString();
                const dirHandle = this.dirHandles?.get(handleStr);
                if (dirHandle && dirHandle.client !== client) return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Invalid handle');
                if (dirHandle && this.dirHandles) {
                  logger.debug(`[CLOSE] Closing directory handle: ${handleStr}`);
                  this.dirHandles.delete(handleStr);
                  return sftp.status(reqId, SFTP_STATUS_CODE.OK);
                }
                
                // Otherwise treat as file handle
                const handleNum = handle.readUInt32BE(0);
                const transfer = openFiles.get(handleNum);
                // only a handle this session opened: never another fd of the server process
                if (!transfer) return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Invalid handle');
                // forget the handle now (later requests on it fail), close the fd
                // once the reads / writes already accepted have finished
                writableHandles.delete(handleNum);
                openFiles.delete(handleNum);
                transfer.live.end();
                // the client may have gone while the fd was closing: log, but do not answer
                const reply = (code: number, message?: string) => { if (!channelClosed) sftp.status(reqId, code, message); };
                const finish = (closeErr: NodeJS.ErrnoException | null) => {
                  if (transfer.cloud) {
                    finishCloudFile(this.db, transfer.cloud, transfer.write, transfer.hasher).then(sum => {
                      if (transfer.write) logActivity('UPLOAD', transfer.path, true, transfer.bytes, sum);
                      else logActivity('DOWNLOAD', transfer.path, true, transfer.bytes);
                      reply(SFTP_STATUS_CODE.OK);
                    }, (err: any) => {
                      logger.error(`Cloud upload of ${transfer.path} failed: ${err?.message || err}`);
                      logActivity('UPLOAD_FAILED', transfer.path, false, transfer.bytes);
                      reply(SFTP_STATUS_CODE.FAILURE, 'Upload to cloud storage failed');
                    });
                    return;
                  }
                  if (closeErr) {
                    logger.warn('SFTP CLOSE error:', closeErr);
                    return reply(SFTP_STATUS_CODE.FAILURE);
                  }
                  if (transfer.write) {
                    // checksum the finished file (writes may arrive out of order)
                    uploadChecksum(this.db, transfer.localPath, transfer.hasher)
                      .then(sum => logActivity('UPLOAD', transfer.path, true, transfer.bytes, sum));
                  } else {
                    logActivity('DOWNLOAD', transfer.path, true, transfer.bytes);
                  }
                  reply(SFTP_STATUS_CODE.OK);
                };
                whenIdle(transfer).then(() => fs.close(handleNum, finish));
              });

              sftp.on('OPENDIR', (reqId, dirPath) => {
                logger.debug(`[OPENDIR] Request ${reqId} for path: ${dirPath}`);
                
                // Reset idle timeout on activity
                this.resetIdleTimeout(client, username!);
                
                const children = virtualFolder(dirPath);
                if (children) {
                  const handleId = `dir_${randomBytes(12).toString('hex')}`;
                  if (!this.dirHandles) this.dirHandles = new Map();
                  const entries: CloudEntry[] = children.map(name => ({ name, isDir: true, size: 0, mtime: new Date() }));
                  this.dirHandles.set(handleId, { path: dirPath, files: [], entries, sentAll: false, client });
                  logActivity('OPENDIR', dirPath, true);
                  return sftp.handle(reqId, Buffer.from(handleId));
                }

                const permResult = checkPermission('canList', dirPath);
                logger.debug(`[OPENDIR] Permission check result: ${permResult}`);
                
                if (!permResult) {
                  logger.debug(`[OPENDIR] DENIED - No permission for: ${dirPath}`);
                  logActivity('OPENDIR_DENIED', dirPath, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }

                return ordered('read', async () => {
                  const realPath = await pathMapper(dirPath, true);
                  const handleId = `dir_${randomBytes(12).toString('hex')}`;
                  if (!this.dirHandles) this.dirHandles = new Map();

                  if (isCloudPath(realPath)) {
                    try {
                      const entries = await withCloud(this.db, realPath, t => t.backend.list(t.key));
                      // the client left meanwhile: its handles are already cleaned up, add none
                      if (channelClosed) return;
                      this.dirHandles.set(handleId, { path: realPath, files: [], entries, sentAll: false, client });
                    } catch (err: any) {
                      logActivity('OPENDIR_FAILED', dirPath, false);
                      if (channelClosed) return;
                      return cloudStatus(reqId, err);
                    }
                  } else {
                    let files: string[];
                    try {
                      files = await fs.promises.readdir(realPath);
                    } catch (err) {
                      logger.warn('[OPENDIR] Error:', err);
                      logActivity('OPENDIR_FAILED', dirPath, false);
                      if (channelClosed) return;
                      return sftp.status(reqId, SFTP_STATUS_CODE.NO_SUCH_FILE);
                    }
                    if (channelClosed) return;
                    // entries are stat'ed and sent a page at a time by READDIR
                    // the mapped folder: entries that are links leading out of it are not listed
                    const root = path.resolve(matchVirtualPath(virtualPaths, normalizeClientPath(dirPath))!.localPath);
                    this.dirHandles.set(handleId, { path: realPath, root, files, next: 0, sentAll: false, client });
                  }
                  logActivity('OPENDIR', dirPath, true);
                  sftp.handle(reqId, Buffer.from(handleId));
                });
              });

              sftp.on('READDIR', (reqId, handle) => {
                this.resetIdleTimeout(client, username!);
                const handleData = this.dirHandles?.get(handle.toString());
                if (!handleData || handleData.client !== client) {
                  return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                }
                if (handleData.sentAll) return sftp.status(reqId, SFTP_STATUS_CODE.EOF);

                // Cloud and virtual folders: the listing is already in memory, send it whole
                if (handleData.entries) {
                  handleData.sentAll = true;
                  return sftp.name(reqId, handleData.entries.map(e => {
                    const attrs = cloudAttrs(e);
                    return { filename: e.name, longname: this.formatLongname(e.name, { mode: attrs.mode, size: e.size, mtime: e.mtime } as any), attrs };
                  }));
                }

                // Local folders: stat the next page of names in parallel (off the event loop)
                const { path: dirPath, files } = handleData;
                const root = handleData.root ?? dirPath;
                const sendPage = (): void => {
                  const start = handleData.next ?? 0;
                  if (start >= files.length) {
                    handleData.sentAll = true;
                    return sftp.status(reqId, SFTP_STATUS_CODE.EOF);
                  }
                  const names = files.slice(start, start + READDIR_PAGE);
                  handleData.next = start + names.length; // claimed before the stats run
                  Promise.all(names.map(file => statListedEntry(root, path.join(dirPath, file)).then(stats => !stats ? null : ({
                    filename: file,
                    longname: this.formatLongname(file, stats),
                    attrs: {
                      mode: stats.mode,
                      uid: stats.uid,
                      gid: stats.gid,
                      size: stats.size,
                      atime: Math.floor(stats.atimeMs / 1000),
                      mtime: Math.floor(stats.mtimeMs / 1000)
                    }
                  })).catch(err => {
                    // removed since OPENDIR, or a dangling symlink: leave it out
                    logger.debug(`[READDIR] Cannot stat ${file}: ${err?.code || err}`);
                    return null;
                  }))).then(list => {
                    if (channelClosed) return;
                    const entries = list.filter((e): e is NonNullable<typeof e> => e !== null);
                    // a page where nothing could be stat'ed: move on rather than send an empty reply
                    if (!entries.length) return sendPage();
                    sftp.name(reqId, entries);
                  });
                };
                sendPage();
              });

              // Attributes of an open file (clients ask after OPEN, e.g. for the size)
              sftp.on('FSTAT', (reqId, handle) => {
                this.resetIdleTimeout(client, username!);
                const handleNum = handle.readUInt32BE(0);
                const open = openFiles.get(handleNum);
                if (!open) return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Invalid handle');
                if (open.cloud) {
                  if (open.write) {
                    const now = Math.floor(Date.now() / 1000);
                    return sftp.attrs(reqId, { mode: fs.constants.S_IFREG | 0o644, uid: 0, gid: 0, size: open.end, atime: now, mtime: now });
                  }
                  withCloud(this.db, open.localPath, t => t.backend.stat(t.key)).then(entry => {
                    if (!entry) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
                    sftp.attrs(reqId, cloudAttrs(entry));
                  }).catch((err: any) => cloudStatus(reqId, err));
                  return;
                }
                onFd<fs.Stats>(open, done => fs.fstat(handleNum, done)).then(stats => {
                  sftp.attrs(reqId, {
                    mode: stats.mode, uid: stats.uid, gid: stats.gid, size: stats.size,
                    atime: Math.floor(stats.atimeMs / 1000), mtime: Math.floor(stats.mtimeMs / 1000)
                  });
                }, () => sftp.status(reqId, SFTP_STATUS_CODE.FAILURE));
              });

              // Setting attributes: only timestamps are applied (clients preserve the
              // original modification time after an upload). Ownership and mode are
              // accepted and ignored: they belong to the server account, not the user.
              const hasTimes = (attrs: any) => attrs && typeof attrs.mtime === 'number' && typeof attrs.atime === 'number';

              sftp.on('SETSTAT', (reqId, filePath, attrs) => {
                this.resetIdleTimeout(client, username!);
                if (!checkPermission('canEdit', filePath) && !checkPermission('canCreate', filePath)) {
                  logActivity('SETSTAT_DENIED', filePath, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                return ordered('change', async () => {
                  const realPath = await pathMapper(filePath, true);
                  if (isCloudPath(realPath)) return sftp.status(reqId, SFTP_STATUS_CODE.OK); // object stores keep their own times
                  try {
                    await fs.promises.stat(realPath);
                    if (hasTimes(attrs)) await fs.promises.utimes(realPath, attrs.atime, attrs.mtime);
                    sftp.status(reqId, SFTP_STATUS_CODE.OK);
                  } catch (err: any) {
                    sftp.status(reqId, err?.code === 'ENOENT' ? SFTP_STATUS_CODE.NO_SUCH_FILE : SFTP_STATUS_CODE.FAILURE);
                  }
                });
              });

              sftp.on('FSETSTAT', (reqId, handle, attrs) => {
                this.resetIdleTimeout(client, username!);
                const handleNum = handle.readUInt32BE(0);
                const open = openFiles.get(handleNum);
                if (!open) return sftp.status(reqId, SFTP_STATUS_CODE.FAILURE, 'Invalid handle');
                if (open.cloud || !open.write || !hasTimes(attrs)) return sftp.status(reqId, SFTP_STATUS_CODE.OK);
                onFd<void>(open, done => fs.futimes(handleNum, attrs.atime, attrs.mtime, done)).then(
                  () => sftp.status(reqId, SFTP_STATUS_CODE.OK),
                  () => sftp.status(reqId, SFTP_STATUS_CODE.FAILURE)
                );
              });

              // STAT follows symlinks, LSTAT does not
              const statRequest = (kind: 'STAT' | 'LSTAT') => (reqId: number, filePath: string) => {
                this.resetIdleTimeout(client, username!);
                if (virtualFolder(filePath)) return sftp.attrs(reqId, virtualFolderAttrs());
                return ordered('read', async () => {
                  const realPath = await pathMapper(filePath);
                  try {
                    let attrs;
                    if (isCloudPath(realPath)) {
                      const entry = await withCloud(this.db, realPath, t => t.backend.stat(t.key));
                      if (!entry) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
                      attrs = cloudAttrs(entry);
                    } else {
                      attrs = statAttrs(kind === 'STAT' ? await fs.promises.stat(realPath) : await fs.promises.lstat(realPath));
                    }
                    logActivity(kind, filePath, true);
                    sftp.attrs(reqId, attrs);
                  } catch (err: any) {
                    logActivity(`${kind}_FAILED`, filePath, false);
                    if (isCloudPath(realPath)) cloudStatus(reqId, err);
                    else sftp.status(reqId, SFTP_STATUS_CODE.NO_SUCH_FILE);
                  }
                });
              };
              sftp.on('STAT', statRequest('STAT'));
              sftp.on('LSTAT', statRequest('LSTAT'));

              sftp.on('REMOVE', (reqId, filePath) => {
                if (!checkPermission('canDelete', filePath)) {
                  logActivity('REMOVE_DENIED', filePath, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                return ordered('change', async () => {
                  const realPath = await pathMapper(filePath, true);
                  if (isCloudPath(realPath)) {
                    // cloud files are deleted directly (the recycle bin is for local folders)
                    try {
                      await withCloud(this.db, realPath, async t => {
                        if ((await t.backend.stat(t.key))?.isDir) throw new Error('Is a folder');
                        await t.backend.remove(t.key);
                      });
                      logActivity('REMOVE', filePath, true);
                      quota.invalidate(username!);
                      sftp.status(reqId, SFTP_STATUS_CODE.OK);
                    } catch (err: any) {
                      logActivity('REMOVE_FAILED', filePath, false);
                      cloudStatus(reqId, err);
                    }
                    return;
                  }
                  try {
                    const outcome = await deleteFileAsync(this.db, username!, filePath, realPath);
                    logActivity(outcome === 'trashed' ? 'REMOVE (to recycle bin)' : 'REMOVE', filePath, true);
                    quota.invalidate(username!);
                    sftp.status(reqId, SFTP_STATUS_CODE.OK);
                  } catch (err) {
                    logActivity('REMOVE_FAILED', filePath, false);
                    sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                  }
                });
              });

              sftp.on('RMDIR', (reqId, dirPath) => {
                if (!checkPermission('canDelete', dirPath)) {
                  logActivity('RMDIR_DENIED', dirPath, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                return ordered('change', async () => {
                  const realPath = await pathMapper(dirPath, true);
                  try {
                    if (isCloudPath(realPath)) await withCloud(this.db, realPath, t => t.backend.rmdir(t.key));
                    else await fs.promises.rmdir(realPath);
                    logActivity('RMDIR', dirPath, true);
                    sftp.status(reqId, SFTP_STATUS_CODE.OK);
                  } catch (err: any) {
                    logActivity('RMDIR_FAILED', dirPath, false);
                    if (isCloudPath(realPath)) cloudStatus(reqId, err);
                    else sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                  }
                });
              });

              sftp.on('MKDIR', (reqId, dirPath, attrs) => {
                if (!checkPermission('canCreateDir', dirPath)) {
                  logActivity('MKDIR_DENIED', dirPath, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                return ordered('change', async () => {
                  const realPath = await pathMapper(dirPath, true);
                  try {
                    if (isCloudPath(realPath)) await withCloud(this.db, realPath, t => t.backend.mkdir(t.key));
                    else await fs.promises.mkdir(realPath, { recursive: true });
                    logActivity('MKDIR', dirPath, true);
                    sftp.status(reqId, SFTP_STATUS_CODE.OK);
                  } catch (err: any) {
                    logActivity('MKDIR_FAILED', dirPath, false);
                    if (isCloudPath(realPath)) cloudStatus(reqId, err);
                    else sftp.status(reqId, SFTP_STATUS_CODE.FAILURE);
                  }
                });
              });

              sftp.on('RENAME', (reqId, oldPath, newPath) => {
                const label = `${oldPath} -> ${newPath}`;
                if (!checkPermission('canRename', oldPath) || !checkPermission('canRename', newPath)) {
                  logActivity('RENAME_DENIED', label, false);
                  return sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED);
                }
                // A rename never silently destroys a file: replacing an existing one needs
                // the Delete permission on it, and the old file goes to the recycle bin
                const refuseReplace = () => {
                  logActivity('RENAME_DENIED (target exists)', label, false);
                  sftp.status(reqId, SFTP_STATUS_CODE.PERMISSION_DENIED, 'A file with that name already exists');
                };
                return ordered('change', async () => {
                  const realOldPath = await pathMapper(oldPath, true);
                  const realNewPath = await pathMapper(newPath, true);
                  if (isCloudPath(realOldPath) || isCloudPath(realNewPath)) {
                    const from = isCloudPath(realOldPath) ? cloudTarget(this.db, realOldPath) : null;
                    const to = isCloudPath(realNewPath) ? cloudTarget(this.db, realNewPath) : null;
                    if (!from || !to || from.connectionId !== to.connectionId) {
                      // moving between this computer and a bucket (or two buckets) is a copy, not a rename
                      logActivity('RENAME_FAILED', label, false);
                      return sftp.status(reqId, SFTP_STATUS_CODE.OP_UNSUPPORTED, 'Cannot move between different storage locations');
                    }
                    try {
                      const existing = from.key === to.key ? null : await to.backend.stat(to.key);
                      if (existing) {
                        if (existing.isDir || !checkPermission('canDelete', newPath)) return refuseReplace();
                        await to.backend.remove(to.key);
                        logActivity('REMOVE (replaced by rename)', newPath, true);
                        quota.invalidate(username!);
                      }
                      await from.backend.rename(from.key, to.key);
                      logActivity('RENAME', label, true);
                      sftp.status(reqId, SFTP_STATUS_CODE.OK);
                    } catch (err: any) {
                      logActivity('RENAME_FAILED', label, false);
                      cloudStatus(reqId, err);
                    }
                    return;
                  }
                  try {
                    const target = await fs.promises.lstat(realNewPath).catch((err: any) => {
                      if (err?.code === 'ENOENT') return undefined;
                      throw err;
                    });
                    // the same file under another spelling ("a" -> "A" on Windows / macOS) is not a replacement
                    const sameFile = !!target && await fs.promises.stat(realOldPath).then(() => true, () => false)
                      && await realpathOf(realOldPath) === await realpathOf(realNewPath);
                    if (target && !sameFile) {
                      if (target.isDirectory() || !checkPermission('canDelete', newPath)) return refuseReplace();
                      const outcome = await deleteFileAsync(this.db, username!, normalizeClientPath(newPath), realNewPath);
                      logActivity(outcome === 'trashed' ? 'REMOVE (replaced by rename, to recycle bin)' : 'REMOVE (replaced by rename)', newPath, true);
                      quota.invalidate(username!);
                    }
                    await fs.promises.rename(realOldPath, realNewPath);
                    logActivity('RENAME', label, true);
                    sftp.status(reqId, SFTP_STATUS_CODE.OK);
                  } catch (err: any) {
                    logActivity('RENAME_FAILED', label, false);
                    sftp.status(reqId, err?.code === 'ENOENT' ? SFTP_STATUS_CODE.NO_SUCH_FILE : SFTP_STATUS_CODE.FAILURE);
                  }
                });
              });

              sftp.on('REALPATH', (reqId, filePath) => {
                // REALPATH answers with the normalised VIRTUAL path (never the local one):
                // the client uses it in its next requests
                const normalizedPath = path.posix.normalize('/' + (filePath || '/').replace(/\\/g, '/'));
                if (virtualFolder(normalizedPath)) {
                  return sftp.name(reqId, [{ filename: normalizedPath, longname: normalizedPath, attrs: virtualFolderAttrs() }]);
                }
                return ordered('read', async () => {
                  // the path must exist
                  const mapped = await pathMapper(normalizedPath);
                  try {
                    let attrs;
                    if (isCloudPath(mapped)) {
                      const entry = await withCloud(this.db, mapped, t => t.backend.stat(t.key));
                      if (!entry) return sftp.status(reqId, SFTP_STATUS_CODE.NO_SUCH_FILE);
                      attrs = cloudAttrs(entry);
                    } else {
                      attrs = statAttrs(await fs.promises.stat(mapped));
                    }
                    sftp.name(reqId, [{ filename: normalizedPath, longname: normalizedPath, attrs }]);
                  } catch {
                    sftp.status(reqId, SFTP_STATUS_CODE.NO_SUCH_FILE);
                  }
                });
              });
            });
          });
        });

        client.on('error', (err) => {
          logger.warn('SFTP client error:', err);
        });

        client.on('end', () => {
          logger.debug('[CLIENT] End event - client disconnecting');
          logger.debug(`[SESSION] Removing session ${sessionId} for user ${username}`);
          logger.debug(`[SESSION] Sessions before delete: ${this.activeSessions.size}`);
          
          // Remove from active sessions
          this.activeSessions.delete(sessionId);
          this.transfers.endSession(sessionId);
          logger.debug(`[SESSION] Sessions after delete: ${this.activeSessions.size}`);
          
          // Clear idle timeout for this client
          this.clearIdleTimeout(client);
          
          // Clean up only this client's directory handles
          if (this.dirHandles) {
            let removed = 0;
            for (const [handleId, handleData] of this.dirHandles.entries()) {
              if (handleData.client === client) {
                this.dirHandles.delete(handleId);
                removed += 1;
              }
            }
            if (removed > 0) {
              logger.debug(`[DISCONNECT] Cleaned up ${removed} directory handles for disconnected client`);
            }
          }
          
          if (authenticatedUser) {
            this.emit('activity', {
              listenerId: this.listener.id!,
              username: username,
              action: 'LOGOUT',
              path: '/',
              success: true
            });
          }
        });

        client.on('close', () => {
          logger.debug('[CLIENT] Close event - connection closed');
          this.clearIdleTimeout(client);
          this.activeSessions.delete(sessionId);
          this.transfers.endSession(sessionId);
        });
      });

      // Further connections are refused once the listener is full
      (this.server as any).maxConnections = maxConnections(this.db);

      this.server.listen(this.listener.port, this.listener.bindingIp, () => {
        logSshCryptoMode();
        logger.debug(`SFTP server listening on ${this.listener.bindingIp}:${this.listener.port}`);
        this.emit('started');
        resolve();
      });

      this.server.on('error', (err: Error) => {
        logger.error('SFTP server error:', err);
        this.emit('error', err);
        reject(err);
      });
    });
  }

  /**
   * Stop accepting connections, give transfers in progress up to graceMs to
   * finish, then disconnect every client (forcibly if it does not hang up).
   */
  async stop(graceMs = 0): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    if (graceMs > 0 && this.transfers.activeCount() > 0) {
      logger.info(`SFTP listener ${this.listener.name}: waiting up to ${Math.round(graceMs / 1000)}s for ${this.transfers.activeCount()} transfer(s)`);
      await waitUntilIdle(() => this.transfers.activeCount() === 0, graceMs);
    }

    for (const timeout of this.clientTimeouts.values()) clearTimeout(timeout);
    this.clientTimeouts.clear();
    for (const client of this.connections) {
      try { client.end(); } catch { /* already gone */ }
    }
    const force = setTimeout(() => {
      for (const client of this.connections) (client as any)._sock?.destroy?.();
    }, FORCE_CLOSE_AFTER_MS);
    force.unref?.();
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, FORCE_CLOSE_AFTER_MS * 2).unref?.())]);
    clearTimeout(force);

    this.activeSessions.clear();
    logger.debug('SFTP server stopped');
    this.emit('stopped');
  }

  getActiveSessions(): Array<{ sessionId: string; username: string; ipAddress: string; connectedAt: Date } & SessionTransferStats> {
    logger.debug(`[SESSION] getActiveSessions called - Total: ${this.activeSessions.size}`);
    const sessions = Array.from(this.activeSessions.entries()).map(([sessionId, session]) => ({
      sessionId,
      username: session.username,
      ipAddress: session.ipAddress,
      connectedAt: session.connectedAt,
      ...this.transfers.stats(sessionId)
    }));
    logger.debug(`[SESSION] Returning sessions:`, sessions);
    return sessions;
  }

  disconnectSession(sessionId: string): boolean {
    const session = this.activeSessions.get(sessionId);
    if (session) {
      session.client.end();
      this.activeSessions.delete(sessionId);
      return true;
    }
    return false;
  }

  private resetIdleTimeout(client: any, username: string): void {
    // Clear existing timeout
    if (this.clientTimeouts.has(client)) {
      clearTimeout(this.clientTimeouts.get(client)!);
    }
    
    // Set new timeout
    const timeout = setTimeout(() => {
      logger.debug(`[IDLE TIMEOUT] Force disconnecting idle client: ${username}`);
      client.end();
      this.clientTimeouts.delete(client);
    }, this.idleTimeoutMs);
    
    this.clientTimeouts.set(client, timeout);
  }

  private clearIdleTimeout(client: any): void {
    if (this.clientTimeouts.has(client)) {
      clearTimeout(this.clientTimeouts.get(client)!);
      this.clientTimeouts.delete(client);
    }
  }

  /**
   * SFTP open flags → fs.open flags. Numeric, because the string forms cannot
   * say "write without truncating" ('w' always truncates, which would wipe a
   * file being resumed) or "read and write without creating".
   */
  convertSFTPFlags(flags: number): number {
    const C = fs.constants;
    const read = !!(flags & SFTP_OPEN_MODE.READ);
    const write = !!(flags & (SFTP_OPEN_MODE.WRITE | SFTP_OPEN_MODE.APPEND | SFTP_OPEN_MODE.CREAT | SFTP_OPEN_MODE.TRUNC));
    let out = read && write ? C.O_RDWR : write ? C.O_WRONLY : C.O_RDONLY;
    if (flags & SFTP_OPEN_MODE.CREAT) out |= C.O_CREAT;
    if (flags & SFTP_OPEN_MODE.TRUNC) out |= C.O_TRUNC;
    if (flags & SFTP_OPEN_MODE.EXCL) out |= C.O_EXCL;
    if (flags & SFTP_OPEN_MODE.APPEND) out |= C.O_APPEND;
    return out;
  }

  private formatLongname(filename: string, stats: fs.Stats): string {
    const mode = this.formatMode(stats.mode);
    const nlink = 1;
    const uid = stats.uid || 0;
    const gid = stats.gid || 0;
    const size = stats.size;
    const date = stats.mtime.toISOString().substring(0, 10);
    return `${mode} ${nlink} ${uid} ${gid} ${size} ${date} ${filename}`;
  }

  private formatMode(mode: number): string {
    const typeChar = (mode & fs.constants.S_IFDIR) ? 'd' : '-';
    const owner = [
      (mode & fs.constants.S_IRUSR) ? 'r' : '-',
      (mode & fs.constants.S_IWUSR) ? 'w' : '-',
      (mode & fs.constants.S_IXUSR) ? 'x' : '-'
    ].join('');
    const group = [
      (mode & fs.constants.S_IRGRP) ? 'r' : '-',
      (mode & fs.constants.S_IWGRP) ? 'w' : '-',
      (mode & fs.constants.S_IXGRP) ? 'x' : '-'
    ].join('');
    const others = [
      (mode & fs.constants.S_IROTH) ? 'r' : '-',
      (mode & fs.constants.S_IWOTH) ? 'w' : '-',
      (mode & fs.constants.S_IXOTH) ? 'x' : '-'
    ].join('');
    return typeChar + owner + group + others;
  }
}
