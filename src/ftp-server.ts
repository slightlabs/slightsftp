import { randomBytes } from 'crypto';
import { FtpSrv, FileSystem, FtpConnection } from 'ftp-srv';
import type * as net from 'net';
import type * as tls from 'tls';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { Listener, User, Permission, VirtualPath } from './types';
import { EventEmitter } from 'events';
import logger from './logger';
import { getServerCertificate } from './tls';
import { UploadHasher, uploadChecksum, uploadHasher } from './checksum';
import { QuotaExceededError, QuotaManager, getQuotaManager } from './quota';
import { RateLimiter, getLimiter } from './bandwidth';
import { deleteFileAsync, renameReplacing } from './recycle-bin';
import { verifyUserPassword } from './credentials';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import { maxConnections, passiveAddressResolver, preAuthTimeoutMs } from './connection-limits';
import { waitUntilIdle } from './drain';
import { tlsServerOptions } from './crypto-policy';
import { getLoginGuard, TOO_MANY_ATTEMPTS } from './login-guard';
import { maySignIn, signInRefusal } from './account-status';
import { SessionTransferStats, TransferDirection, TransferHandle, TransferTracker } from './transfers';
import { Readable, Transform, Writable } from 'stream';
import { holdsMappedFolder, isMappedFolder, matchVirtualPath, statListedEntry, resolveCloudUserPath, resolveUserPath, resolveUserPathAsync, virtualFolderChildren } from './path-utils';
import { ListenerAction, protocolAllows } from './access-policy';
import { CloudEntry, CloudTarget, cloudTarget, entryMode, isCloudPath, renameCloudReplacing, stagingFile } from './cloud-storage';
import { errorCode } from './service-errors';

// ── ftp-srv internals its typings leave out ─────────────────────────────
interface FtpCommand { directive?: string; arg?: string }
interface FtpCommands { handle(command: unknown): unknown; parse(command: string): FtpCommand }
/** A client connection, with the parts of it this server reads. */
type FtpClient = FtpConnection & {
  socket?: net.Socket;
  commandSocket?: net.Socket;
  username?: string;
  authenticated?: boolean;
  commands?: FtpCommands;
  /** both arguments have defaults (421, 'Closing connection'); the typings give `message` as a number */
  close(code?: number, message?: string): Promise<unknown>;
};
/** The ftp-srv server's listening socket and options (for maxConnections and certificate renewal). */
interface FtpSrvInternals {
  server?: net.Server & { setSecureContext?: (options: tls.SecureContextOptions) => void };
  options?: { tls?: tls.SecureContextOptions | false };
  on(event: 'connect' | 'disconnect', listener: (data: { connection?: FtpClient; id?: string }) => void): unknown;
}
/** What ftp-srv passes to write() / read(): APPE, and REST's offset. */
interface TransferOptions { append?: boolean; start?: number }

interface ClientSession {
  connection: FtpClient;
  username: string;
  ipAddress: string;
  connectedAt: Date;
}

/** A signed-in client that sends no command for this long is disconnected (as over SFTP). */
const IDLE_TIMEOUT_MS = 300_000;

/**
 * Hang up on a client that does not sign in within preAuthMs, or that sends no
 * command for idleMs afterwards. ftp-srv waits for ever by default, so silent
 * connections could use up the listener's connection limit. A command still
 * being carried out (a long transfer) counts as activity.
 */
export function disconnectWhenIdle(connection: FtpClient | undefined, preAuthMs: number, idleMs: number): void {
  const commands = connection?.commands;
  const socket = connection?.commandSocket; // the TCP socket: AUTH TLS wraps it, closing it ends both
  if (!commands || typeof commands.handle !== 'function' || !socket) return;
  let running = 0;
  let timer: NodeJS.Timeout | undefined;
  const hangUp = (message: string) => {
    // the goodbye may have nobody to take it: drop the socket itself soon after
    setTimeout(() => socket.destroy(), 1000).unref?.();
    Promise.resolve(connection.close(421, message)).catch(() => undefined);
  };
  const arm = () => {
    clearTimeout(timer);
    if (socket.destroyed) return;
    timer = setTimeout(() => {
      if (running > 0) return arm();
      logger.debug(`FTP client ${connection.ip}: idle for ${idleMs / 1000}s; disconnecting`);
      hangUp('Idle for too long');
    }, idleMs);
    timer.unref?.();
  };
  const signIn = setTimeout(() => {
    if (connection.authenticated) return;
    logger.warn(`FTP client ${connection.ip} did not sign in within ${preAuthMs / 1000}s; disconnecting`);
    hangUp('Sign-in took too long');
  }, preAuthMs);
  signIn.unref?.();
  socket.once('close', () => { clearTimeout(signIn); clearTimeout(timer); });

  const handle = commands.handle.bind(commands);
  commands.handle = (command: unknown) => {
    running++;
    const done = () => {
      running--;
      if (connection.authenticated) { clearTimeout(signIn); arm(); }
    };
    let result: unknown;
    try { result = handle(command); } catch (err) { done(); throw err; }
    Promise.resolve(result).then(done, done);
    return result;
  };
}

export class FTPServer extends EventEmitter {
  private server: FtpSrv | null = null;
  private listener: Listener;
  private db: DatabaseManager;
  private activeSessions: Map<string, ClientSession> = new Map();
  /**
   * client IP → (connection id → local address its control connection reached),
   * for passive mode. Per connection: clients behind one NAT share an IP, and one
   * of them leaving must not forget the address the others reached.
   */
  private controlAddresses = new Map<string, Map<string, string>>();
  /** ftp-srv connection id → our session, ended on the server's 'disconnect' event */
  private sessionsByConnection = new Map<string, { sessionId: string; username: string }>();
  private transfers = new TransferTracker();

  constructor(listener: Listener, db: DatabaseManager, private readonly idleTimeoutMs = IDLE_TIMEOUT_MS) {
    super();
    this.listener = listener;
    this.db = db;
  }

  async start(): Promise<void> {
    // Explicit FTPS: clients upgrade the control (and data) channel with AUTH TLS / PROT P
    const tlsMode = this.listener.tlsMode || 'none';
    const tls = tlsMode === 'none' ? false : await getServerCertificate({
      certPath: this.db.getSetting('tlsCertPath'),
      keyPath: this.db.getSetting('tlsKeyPath')
    }).then(c => ({ key: c.key, cert: c.cert, ...tlsServerOptions(this.db) }));

    return new Promise((resolve, reject) => {
      this.server = new FtpSrv({
        url: `ftp://${this.listener.bindingIp}:${this.listener.port}`,
        // Behind NAT / in containers: FTP_PASV_URL is the address clients should connect
        // back to, FTP_PASV_MIN / FTP_PASV_MAX the published passive port range
        // FTP_PASV_URL, else the binding address, else (0.0.0.0) the address the client reached
        // ftp-srv accepts a function here too (its typings say string only)
        pasv_url: passiveAddressResolver(this.listener.bindingIp, ip => this.controlAddressFor(ip)) as unknown as string,
        pasv_min: Number(process.env.FTP_PASV_MIN) || 1024,
        pasv_max: Number(process.env.FTP_PASV_MAX) || 65535,
        anonymous: false,
        tls,
        greeting: ['Welcome to SLightSFTP Server']
      });

      // remember which local address each client's control connection reached (for PASV)
      const internals = this.server as unknown as FtpSrvInternals;
      internals.on('connect', ({ connection, id }) => {
        const ip = connection?.ip;
        const local = connection?.commandSocket?.localAddress;
        disconnectWhenIdle(connection, preAuthTimeoutMs(), this.idleTimeoutMs);
        if (ip && local) this.rememberControlAddress(ip, id ?? connection?.id, local);
        if (tlsMode === 'required') requireTlsBeforeSignIn(connection, (user) => {
          this.logActivity(`LOGIN_FAILED (TLS required) [${ip || 'unknown'}]`, user || 'unknown', '/', false);
        });
      });
      // ftp-srv connections never emit 'close' (they drop their listeners when the
      // socket closes); the server's 'disconnect' event is where a session ends
      internals.on('disconnect', ({ connection, id }) => {
        const key = id ?? connection?.id;
        if (connection?.ip) this.forgetControlAddress(connection.ip, key);
        const session = key === undefined ? undefined : this.sessionsByConnection.get(key);
        if (!session || key === undefined) return; // never signed in
        this.sessionsByConnection.delete(key);
        logger.info(`FTP user disconnected: ${session.username}`);
        this.activeSessions.delete(session.sessionId);
        this.transfers.endSession(session.sessionId);
        this.logActivity('LOGOUT', session.username, '/', true);
      });

      this.server.on('login', async ({ connection, username, password }, resolve, reject) => {
        logger.info(`FTP login attempt: ${username}`);
        const sessionId = `ftp_${Date.now()}_${randomBytes(6).toString('hex')}`;
        const ipAddress = connection.ip || 'unknown';
        const remotePort = (connection as FtpClient).socket?.remotePort || 0;

        const guard = getLoginGuard(this.db);
        if (guard.isBanned(ipAddress)) {
          this.logActivity(`LOGIN_REFUSED (IP banned) [${ipAddress}:${remotePort}]`, username, '/', false);
          return reject(new Error(TOO_MANY_ATTEMPTS));
        }

        if (tlsMode === 'required' && !connection.secure) {
          this.logActivity(`LOGIN_FAILED (TLS required) [${ipAddress}:${remotePort}]`, username, '/', false);
          return reject(new Error('This server requires an encrypted connection (AUTH TLS)'));
        }

        // Refusals before the password check take as long as a wrong password, so
        // response times do not tell which accounts exist
        const slowly = () => verifyPasswordHashAsync(timingDummyHash(), String(password || 'x')).catch(() => undefined);
        // banned while the password was checked, by a burst of guesses: whatever the result
        const bannedMeanwhile = () => {
          if (!guard.isBanned(ipAddress)) return false;
          reject(new Error(TOO_MANY_ATTEMPTS));
          return true;
        };
        const user = this.db.getUser(username);
        if (!user) {
          await slowly();
          if (bannedMeanwhile()) return;
          this.logActivity(`LOGIN_FAILED (User not found) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        const userListeners = this.db.getEffectiveUserListeners(user.id!);
        if (!userListeners.includes(this.listener.id!)) {
          await slowly();
          if (bannedMeanwhile()) return;
          this.logActivity(`LOGIN_FAILED (Not authorized for this listener) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        if (!maySignIn(user, ipAddress)) {
          await slowly();
          if (bannedMeanwhile()) return;
          this.logActivity(`LOGIN_FAILED (${signInRefusal(user)}) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        // Verify password
        const passwordOk = user.passwordEnabled ? await verifyUserPassword(this.db, user, password, true) : (await slowly(), false);
        if (bannedMeanwhile()) return;
        if (!passwordOk) {
          this.logActivity(`LOGIN_FAILED (Invalid password) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        const virtualPaths = this.db.getEffectiveVirtualPaths(user.id!);
        const userPermissions = this.db.getEffectivePermission(user.id!, this.listener.id!);

        // Default to first virtual path or root
        const rootPath = virtualPaths.length > 0 ? virtualPaths[0].localPath : process.cwd();
        
        // Track active session
        this.activeSessions.set(sessionId, {
          connection: connection as unknown as FtpClient,
          username,
          ipAddress,
          connectedAt: new Date()
        });
        if (connection?.id) this.sessionsByConnection.set(connection.id, { sessionId, username });

        guard.recordSuccess(ipAddress);
        this.logActivity(`LOGIN (password) [${ipAddress}:${remotePort}]`, username, '/', true);

        // Create custom file system
        const customFS = new CustomFileSystem(
          connection,
          {
            root: rootPath,
            cwd: '/'
          },
          this.db,
          user,
          this.listener,
          userPermissions || this.createDefaultPermission(user.id!, this.listener.id!),
          virtualPaths,
          (action: string, filePath: string, success: boolean, bytes?: number, checksum?: string) => {
            this.logActivity(action, username, filePath, success, bytes, checksum);
          },
          (filePath, direction) => this.transfers.start(sessionId, filePath, direction)
        );

        connection.on('error', (err: unknown) => {
          logger.error('FTP connection error:', err);
        });

        // Completed transfers: one UPLOAD / DOWNLOAD entry with the file size
        const logTransfer = (action: 'UPLOAD' | 'DOWNLOAD') => async (err: unknown, localPath: string) => {
          if (err || !localPath || isCloudPath(localPath)) return;
          const virtual = toVirtualPath(virtualPaths, localPath);
          const size = await fs.promises.stat(localPath).then(st => st.size).catch(() => undefined);
          const checksum = action === 'UPLOAD' ? await uploadChecksum(this.db, localPath, customFS.takeHasher(localPath)) : undefined;
          this.logActivity(action, username, virtual, true, size, checksum);
        };
        connection.on('STOR', logTransfer('UPLOAD'));
        connection.on('RETR', logTransfer('DOWNLOAD'));


        resolve({ fs: customFS });
      });

      // Further connections are refused once the listener is full
      const netServer = internals.server;
      if (netServer) netServer.maxConnections = maxConnections(this.db);

      this.server.listen()
        .then(() => {
          logger.info(`FTP server listening on ${this.listener.bindingIp}:${this.listener.port}`);
          this.emit('started');
          resolve();
        })
        .catch((err: Error) => {
          logger.error('FTP server error:', err);
          this.emit('error', err);
          reject(err);
        });
    });
  }

  /**
   * Give transfers in progress up to graceMs to finish, then close the
   * listener and every client connection.
   */
  private rememberControlAddress(ip: string, connectionId: string | undefined, local: string): void {
    let byConnection = this.controlAddresses.get(ip);
    if (!byConnection) this.controlAddresses.set(ip, byConnection = new Map());
    byConnection.set(String(connectionId ?? ''), local);
  }

  private forgetControlAddress(ip: string, connectionId: string | undefined): void {
    const byConnection = this.controlAddresses.get(ip);
    if (!byConnection) return;
    byConnection.delete(String(connectionId ?? ''));
    if (!byConnection.size) this.controlAddresses.delete(ip);
  }

  /** The local address a control connection from this client IP reached (the most recent one). */
  controlAddressFor(ip: string): string | undefined {
    const byConnection = this.controlAddresses.get(ip);
    return byConnection ? Array.from(byConnection.values()).pop() : undefined;
  }

  /** Use a renewed certificate for new FTPS connections (no restart). */
  updateCertificate(cert: { key: string; cert: string }): boolean {
    const srv = this.server as unknown as FtpSrvInternals | null;
    if (!srv || !srv.options?.tls) return false;
    // explicit FTPS builds a secure context from these options at every AUTH TLS / data connection
    Object.assign(srv.options.tls, { key: cert.key, cert: cert.cert });
    // implicit FTPS: the listening TLS server itself
    if (typeof srv.server?.setSecureContext === 'function') srv.server.setSecureContext(srv.options.tls);
    return true;
  }

  async stop(graceMs = 0): Promise<void> {
    if (!this.server) return;
    if (graceMs > 0 && this.transfers.activeCount() > 0) {
      logger.info(`FTP listener ${this.listener.name}: waiting up to ${Math.round(graceMs / 1000)}s for ${this.transfers.activeCount()} transfer(s)`);
      await waitUntilIdle(() => this.transfers.activeCount() === 0, graceMs);
    }
    // ftp-srv's close() ends every connection as well as the listening socket
    await this.server.close().catch(() => undefined);
    this.activeSessions.clear();
    this.sessionsByConnection.clear();
    logger.info('FTP server stopped');
    this.emit('stopped');
  }

  getActiveSessions(): Array<{ sessionId: string; username: string; ipAddress: string; connectedAt: Date } & SessionTransferStats> {
    return Array.from(this.activeSessions.entries()).map(([sessionId, session]) => ({
      sessionId,
      username: session.username,
      ipAddress: session.ipAddress,
      connectedAt: session.connectedAt,
      ...this.transfers.stats(sessionId)
    }));
  }

  disconnectSession(sessionId: string): boolean {
    const session = this.activeSessions.get(sessionId);
    if (session) {
      session.connection.close();
      this.activeSessions.delete(sessionId);
      return true;
    }
    return false;
  }

  private createDefaultPermission(userId: number, listenerId: number): Permission {
    return {
      userId,
      listenerId,
      canRead: true,
      canCreate: true,
      canEdit: true,
      canAppend: true,
      canDelete: true,
      canList: true,
      canCreateDir: true,
      canRename: true
    };
  }

  private logActivity(action: string, username: string, filePath: string, success: boolean, bytes?: number, checksum?: string): void {
    this.emit('activity', {
      listenerId: this.listener.id!,
      username: username,
      action,
      path: filePath,
      bytes,
      checksum,
      success
    });
  }
}

/**
 * With "TLS required", refuse USER and PASS until the client has switched to
 * TLS (AUTH TLS). Checking at sign-in alone (ftp-srv's login event comes after
 * PASS) refused the session only after the password had crossed the network
 * in the clear.
 */
export function requireTlsBeforeSignIn(connection: FtpClient | undefined, onRefused?: (username?: string) => void): void {
  const commands = connection?.commands;
  if (!commands || typeof commands.handle !== 'function') return;
  const handle = commands.handle.bind(commands);
  commands.handle = (command: unknown) => {
    const parsed = (typeof command === 'string' ? commands.parse(command) : command) as FtpCommand | undefined;
    if ((parsed?.directive === 'USER' || parsed?.directive === 'PASS') && !connection.secure) {
      onRefused?.(parsed.directive === 'USER' ? parsed.arg : connection.username);
      return connection.reply(530, 'This server requires an encrypted connection: use AUTH TLS before signing in');
    }
    return handle(parsed);
  };
}

/** write() / push() of a stream, as the helpers below wrap them. */
type ChunkFn = (chunk: unknown, ...rest: unknown[]) => boolean;
/** A file stream (fs or cloud) whose write() / push() / resume() the helpers below wrap. */
type WrappableStream = EventEmitter & { write?: (chunk: never, ...rest: never[]) => boolean; push?: (chunk: never, ...rest: never[]) => boolean; resume?: () => unknown; destroy(err?: Error): unknown };

/** The size of a chunk (Buffer or string), if it has one. */
function chunkLength(chunk: unknown): number | undefined {
  const length = (chunk as { length?: unknown } | null | undefined)?.length;
  return chunk && typeof length === 'number' ? length : undefined;
}

/**
 * Count bytes flowing through a file stream for the live transfers view without
 * changing how the stream flows: ftp-srv pipes into write streams and attaches
 * its own 'data' handler to read streams, so we wrap write() / push() instead.
 */
function countBytes(stream: WrappableStream, handle: TransferHandle | undefined, method: 'write' | 'push'): void {
  if (!handle) return;
  const original = (stream[method] as ChunkFn).bind(stream);
  stream[method] = (chunk: unknown, ...rest: unknown[]) => {
    const length = chunkLength(chunk);
    if (length !== undefined) handle.add(length);
    return original(chunk, ...rest);
  };
  const end = () => handle.end();
  // Never listen for 'close' here: ftp-srv's STOR emits 'close' *instead of*
  // calling end() when a 'close' listener exists, which would hang the upload.
  stream.once(method === 'write' ? 'finish' : 'end', end);
  stream.once('error', end);
}

/**
 * Bandwidth limits for FTP without changing how ftp-srv drives the streams:
 * uploads report backpressure (write() returns false, 'drain' comes later) and
 * downloads delay the resume() ftp-srv calls after each chunk is sent.
 */
function paceStream(stream: WrappableStream, limiter: RateLimiter | null, kind: 'upload' | 'download'): void {
  if (!limiter) return;
  if (kind === 'upload') {
    const original = (stream.write as ChunkFn).bind(stream);
    stream.write = (chunk: unknown, ...rest: unknown[]) => {
      const ok = original(chunk, ...rest);
      const wait = limiter.delayFor(chunkLength(chunk) || 0);
      if (wait <= 0) return ok;
      setTimeout(() => stream.emit('drain'), wait);
      return false;
    };
  } else {
    // count via push(): a 'data' listener here would start the stream flowing early
    let pending = 0;
    const push = (stream.push as ChunkFn).bind(stream);
    stream.push = (chunk: unknown, ...rest: unknown[]) => {
      pending += chunkLength(chunk) ?? 0;
      return push(chunk, ...rest);
    };
    const resume = (stream.resume as () => unknown).bind(stream);
    stream.resume = () => {
      const wait = limiter.delayFor(pending);
      pending = 0;
      if (wait > 0) setTimeout(resume, wait);
      else resume();
      return stream;
    };
  }
}

/** Abort an upload stream once it would take the user over their storage quota. */
function enforceQuota(stream: WrappableStream, user: User, quota: QuotaManager, onExceeded: () => void): void {
  const original = (stream.write as ChunkFn).bind(stream);
  stream.write = (chunk: unknown, ...rest: unknown[]) => {
    const size = chunkLength(chunk) ?? 0;
    if (quota.wouldExceed(user, size)) {
      onExceeded();
      stream.destroy(new QuotaExceededError(user.quotaBytes!));
      return false;
    }
    quota.adjust(user.username, size);
    return original(chunk, ...rest);
  };
}

/** fs.realpath (the JavaScript implementation, like the realpathSync it replaces), as a promise. */
function realpathOf(p: string): Promise<string> {
  return new Promise((resolve, reject) => fs.realpath(p, (err, real) => err ? reject(err) : resolve(real)));
}

/** Map a local file path back to the user's virtual path (for activity entries). */
export function toVirtualPath(virtualPaths: Array<{ virtualPath: string; localPath: string }>, localPath: string): string {
  const resolved = path.resolve(localPath);
  const sorted = [...virtualPaths].sort((a, b) => b.localPath.length - a.localPath.length);
  for (const vp of sorted) {
    const root = path.resolve(vp.localPath);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      const rel = path.relative(root, resolved).split(path.sep).join('/');
      return path.posix.join(vp.virtualPath || '/', rel) || '/';
    }
  }
  return path.basename(localPath);
}

/** ftp-srv expects fs.Stats-like objects in listings. */
function cloudStat(entry: CloudEntry, name: string) {
  return {
    name,
    size: entry.size,
    mtime: entry.mtime,
    mode: entryMode(entry),
    uid: 0,
    gid: 0,
    isDirectory: () => entry.isDir,
    isFile: () => !entry.isDir,
  };
}

/**
 * An FTP upload into cloud storage: bytes go to a local staging file, and the
 * file is uploaded before 'finish' (so the client's 226 means it is stored).
 */
class CloudUploadStream extends Writable {
  private temp = stagingFile();
  private fd: number | null = null;
  private position = 0;
  private finished = false;
  /** hashes a fresh upload as it arrives (no read-back before sending it to the cloud) */
  private hasher: UploadHasher | undefined;
  bytes = 0;

  constructor(
    private db: DatabaseManager,
    private target: CloudTarget,
    /** what ftp-srv reports as the server path (kept as cloud:// so the STOR logger skips it) */
    public path: string,
    private keep: { from?: Readable; position?: number },
    private onStored: (bytes: number, checksum?: string) => void
  ) {
    super();
    if (!keep.from) this.hasher = uploadHasher(db);
  }

  _construct(callback: (err?: Error | null) => void): void {
    this.fd = fs.openSync(this.temp, 'w+', 0o600);
    if (!this.keep.from) return callback();
    // append / resume: start from the existing object
    const out = fs.createWriteStream('', { fd: this.fd, autoClose: false });
    this.keep.from.pipe(out);
    out.once('finish', () => {
      this.position = this.keep.position ?? out.bytesWritten;
      fs.ftruncateSync(this.fd!, this.position);
      callback();
    });
    out.once('error', callback);
    this.keep.from.once('error', callback);
  }

  _write(chunk: Buffer, _enc: BufferEncoding, callback: (err?: Error | null) => void): void {
    this.hasher?.update(this.position, chunk);
    fs.write(this.fd!, chunk, 0, chunk.length, this.position, err => {
      if (!err) {
        this.position += chunk.length;
        this.bytes += chunk.length;
      } else {
        this.hasher?.giveUp();
      }
      callback(err);
    });
  }

  _final(callback: (err?: Error | null) => void): void {
    fs.closeSync(this.fd!);
    this.fd = null;
    uploadChecksum(this.db, this.temp, this.hasher)
      .then(sum => this.target.backend.write(this.target.key, fs.createReadStream(this.temp)).then(() => sum))
      .then(sum => {
        this.finished = true;
        fs.rmSync(this.temp, { force: true });
        this.onStored(this.bytes, sum);
        callback();
      }, err => callback(err));
  }

  _destroy(err: Error | null, callback: (err?: Error | null) => void): void {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
    if (!this.finished) fs.rmSync(this.temp, { force: true });
    callback(err);
  }
}

export class CustomFileSystem extends FileSystem {
  private db: DatabaseManager;
  private user: User;
  private listener: Listener;
  private permissions: Permission;
  private virtualPaths: VirtualPath[];
  private logCallback: (action: string, path: string, success: boolean, bytes?: number, checksum?: string) => void;
  private track?: (path: string, direction: TransferDirection) => TransferHandle;
  /** hashers of fresh local uploads, by local path, until the STOR logger takes them */
  private hashers = new Map<string, UploadHasher>();
  /** real paths of the mapped folders, found on first use (see resolveUserPathAsync) */
  private realRoots = new Map<string, string>();

  /** The hasher that saw an upload to `localPath`, if any (handed over once). */
  takeHasher(localPath: string): UploadHasher | undefined {
    const hasher = this.hashers.get(localPath);
    this.hashers.delete(localPath);
    return hasher;
  }

  constructor(
    connection: FtpConnection,
    options: { root: string; cwd: string },
    db: DatabaseManager,
    user: User,
    listener: Listener,
    permissions: Permission,
    virtualPaths: VirtualPath[],
    logCallback: (action: string, path: string, success: boolean, bytes?: number, checksum?: string) => void,
    track?: (path: string, direction: TransferDirection) => TransferHandle
  ) {
    super(connection, options);
    this.track = track;
    this.db = db;
    this.user = user;
    this.listener = listener;
    this.permissions = permissions;
    this.virtualPaths = virtualPaths;
    this.logCallback = logCallback;
  }

  /*
   * Every path ftp-srv hands to this file system is the client's own (see
   * ftp-srv's commands/registration): it is always read as a virtual path,
   * never as a path on the server. Reading an absolute client path that
   * happened to start with a mapped folder's server path as that server path
   * applied one mapping's permissions to another mapping's files.
   */

  /** ftp-srv's path resolver: the client path and where it lives on disk. */
  _resolvePath(inputPath: string = '.'): { clientPath: string; fsPath: string } {
    const virtual = this.toVirtual(inputPath);
    const best = resolveUserPath(this.virtualPaths, virtual);
    if (best && !isCloudPath(best.localPath)) return { clientPath: virtual, fsPath: best.localPath };
    // outside every mapping (or out of one through a symlink): it does not exist for this user
    this.logCallback('PATH_ESCAPE_DENIED', virtual, false);
    throw new Error('Permission denied');
  }

  /*
   * The same mapping without blocking the event loop (the symlink checks stat
   * every folder of the path). Every command below uses these: the
   * synchronous one remains for ftp-srv internals that need an answer at once.
   */

  /** _resolvePath, asynchronously. */
  private async resolvePathAsync(inputPath: string = '.'): Promise<{ clientPath: string; fsPath: string }> {
    const virtual = this.toVirtual(inputPath);
    // resolveUserPathAsync checks the path against its mapping's root, symlinks included
    const best = await resolveUserPathAsync(this.virtualPaths, virtual, this.realRoots);
    if (best && !isCloudPath(best.localPath)) return { clientPath: virtual, fsPath: best.localPath };
    this.logCallback('PATH_ESCAPE_DENIED', virtual, false);
    throw new Error('Permission denied');
  }

  /** Where a client path lives on disk (asynchronously). */
  private async mapPathAsync(clientPath: string): Promise<string> {
    return (await this.resolvePathAsync(clientPath)).fsPath;
  }

  /** The absolute virtual path for a client path (which may be relative to the cwd). */
  private toVirtual(clientPath: string = '.'): string {
    const p = (clientPath || '.').replace(/\\/g, '/');
    return path.posix.normalize(p.startsWith('/') ? p : path.posix.join('/', this.cwd || '/', p));
  }

  /** Where a path lives when it is inside a cloud virtual path (null for local paths). */
  private cloud(clientPath?: string): { target: CloudTarget; virtual: string; url: string } | null {
    const virtual = this.toVirtual(clientPath);
    const resolved = resolveCloudUserPath(this.virtualPaths, virtual);
    if (!resolved) return null;
    return { target: cloudTarget(this.db, resolved.localPath)!, virtual, url: resolved.localPath };
  }

  private findVirtualPath(virtualPath: string) {
    // relative names count against the folder they are in, and the most specific virtual path wins
    return matchVirtualPath(this.virtualPaths, this.toVirtual(virtualPath));
  }

  /** Folder names under a path that only leads to mappings ("/" for a user given /docs and /photos). */
  private virtualFolder(clientPath?: string): string[] | null {
    return virtualFolderChildren(this.virtualPaths, this.toVirtual(clientPath));
  }

  /** The listener permission and the folder's flags (access-policy.ts). */
  private checkVpPermission(action: ListenerAction, virtualPath: string): boolean {
    return protocolAllows(this.virtualPaths, this.permissions, action, this.toVirtual(virtualPath));
  }

  /** A directory entry for a folder that only leads to mappings. */
  private virtualFolderStat(name: string) {
    return cloudStat({ name, isDir: true, size: 0, mtime: new Date() }, name);
  }

  get(fileName: string): Promise<unknown> {
    if (this.virtualFolder(fileName)) {
      return Promise.resolve(this.virtualFolderStat(path.posix.basename(this.toVirtual(fileName)) || '/'));
    }
    // details of an entry: allowed to anyone who may download it or list its folder
    if (!this.checkVpPermission('canRead', fileName) && !this.checkVpPermission('canList', path.posix.dirname(this.toVirtual(fileName)))) {
      this.logCallback('GET_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }

    const cloud = this.cloud(fileName);
    if (cloud) {
      return cloud.target.backend.stat(cloud.target.key).then(entry => {
        if (!entry) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
        this.logCallback('GET', fileName, true);
        return cloudStat(entry, fileName);
      });
    }

    return this.mapPathAsync(fileName).then(async realPath => {
      this.logCallback('GET', fileName, true);
      const stat: fs.Stats & { name?: string } = await fs.promises.stat(realPath);
      stat.name = fileName;
      return stat;
    });
  }

  list(dirPath: string = '.'): Promise<unknown[]> {
    const children = this.virtualFolder(dirPath);
    if (children) {
      this.logCallback('LIST', dirPath, true);
      return Promise.resolve(children.map(name => this.virtualFolderStat(name)));
    }
    if (!this.checkVpPermission('canList', dirPath)) {
      this.logCallback('LIST_DENIED', dirPath, false);
      return Promise.reject(new Error('Permission denied'));
    }

    this.logCallback('LIST', dirPath, true);

    const cloud = this.cloud(dirPath);
    if (cloud) {
      return cloud.target.backend.list(cloud.target.key)
        .then(entries => entries.map(e => cloudStat(e, e.name)))
        .catch((err: Error) => {
          this.logCallback('LIST_FAILED', dirPath, false);
          throw err;
        });
    }
    
    // stat objects (with their methods) named after each entry, as ftp-srv's own list
    return this.resolvePathAsync(dirPath).then(async ({ fsPath }) => {
      const names = await fs.promises.readdir(fsPath);
      // links that lead out of the mapped folder are not listed (nor their targets' details)
      const root = path.resolve(this.findVirtualPath(dirPath)!.localPath);
      const entries = await Promise.all(names.map(name => statListedEntry(root, path.join(fsPath, name)).then(
        (stat: (fs.Stats & { name?: string }) | null) => { if (stat) stat.name = name; return stat; },
        () => null // removed meanwhile, or a dangling symlink
      )));
      return entries.filter(Boolean);
    }).catch((err: Error) => {
      this.logCallback('LIST_FAILED', dirPath, false);
      throw err;
    });
  }

  /** ftp-srv reads cwd; its typings call it read-only, but the file system is what moves it. */
  private setCwd(cwd: string): void {
    (this as { cwd: string }).cwd = cwd;
  }

  chdir(dirPath: string = '.'): Promise<string> {
    if (this.virtualFolder(dirPath)) {
      this.setCwd(this.toVirtual(dirPath));
      return Promise.resolve(this.cwd);
    }
    const cloud = this.cloud(dirPath);
    if (!cloud) {
      return this.resolvePathAsync(dirPath).then(async ({ fsPath, clientPath }) => {
        const stat = await fs.promises.stat(fsPath);
        if (!stat.isDirectory()) throw new Error('Not a valid directory');
        this.setCwd(clientPath);
        return clientPath;
      });
    }
    return cloud.target.backend.stat(cloud.target.key).then(entry => {
      if (!entry?.isDir) throw new Error('Not a valid directory');
      this.setCwd(cloud.virtual);
      return cloud.virtual;
    });
  }

  /**
   * May this upload go ahead? New files need Write; replacing or editing an
   * existing file needs Write too; Append alone allows APPE and resuming at
   * (or past) the current end, never changing bytes already there.
   */
  private uploadAllowed(fileName: string, existingSize: number | null, options?: TransferOptions): boolean {
    if (existingSize === null) return this.checkVpPermission('canCreate', fileName);
    if (this.checkVpPermission('canEdit', fileName)) return true;
    const appending = !!options?.append || (Number(options?.start) > 0 && Number(options?.start) >= existingSize);
    return appending && this.checkVpPermission('canAppend', fileName);
  }

  write(fileName: string, options?: TransferOptions): Promise<{ stream: Writable; clientPath?: string }> {
    if (!this.checkVpPermission('canCreate', fileName) && !this.checkVpPermission('canEdit', fileName) && !this.checkVpPermission('canAppend', fileName)) {
      this.logCallback('WRITE_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }

    const cloud = this.cloud(fileName);
    if (cloud) return this.writeCloud(fileName, cloud, options);

    return this.mapPathAsync(fileName).then(async realPath => {
      const existing = await fs.promises.stat(realPath).catch(() => null);
      return this.writeLocal(fileName, realPath, existing, options);
    });
  }

  /** Count `bytes` (negative: freed) before an upload starts; throws when they exceed the quota. */
  private reserve(fileName: string, bytes: number): void {
    const quota = getQuotaManager(this.db);
    if (bytes > 0 && quota.wouldExceed(this.user, bytes)) {
      this.logCallback('WRITE_DENIED (quota exceeded)', fileName, false);
      throw new QuotaExceededError(this.user.quotaBytes!);
    }
    quota.adjust(this.user.username, bytes);
  }

  private writeLocal(fileName: string, realPath: string, existing: fs.Stats | null, options?: TransferOptions): Promise<{ stream: Writable }> {
    if (existing?.isDirectory()) return Promise.reject(new Error('Cannot overwrite a folder'));
    if (!this.uploadAllowed(fileName, existing ? existing.size : null, options)) {
      this.logCallback('WRITE_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }
    this.logCallback('WRITE', fileName, true);

    const quota = getQuotaManager(this.db);
    const hasQuota = !!this.user.quotaBytes;
    const prepare = hasQuota ? quota.usage(this.user).catch(() => undefined) : Promise.resolve();
    // APPE adds to the end; REST + STOR continues at an offset; plain STOR replaces
    const start = Number(options?.start) > 0 ? Number(options?.start) : undefined;
    const flags = options?.append ? 'a' : start !== undefined && existing ? 'r+' : 'w';

    return prepare.then(() => new Promise((resolve, reject) => {
      if (hasQuota && existing) {
        // an overwrite (not append / resume) frees the old file's space; resuming
        // past the end fills the gap with zeros, which count
        if (flags === 'w') quota.adjust(this.user.username, -existing.size);
        else if (flags === 'r+' && start! > existing.size) this.reserve(fileName, start! - existing.size);
      }
      const writeStream = fs.createWriteStream(realPath, { flags, ...(flags === 'r+' ? { start } : {}) });
      // a fresh file (plain STOR) is hashed on the way in; set up first so it
      // sees exactly the chunks that pass the quota check and reach the file
      const hasher = flags === 'w' ? uploadHasher(this.db) : undefined;
      if (hasher) {
        this.hashers.set(realPath, hasher);
        const write = writeStream.write.bind(writeStream) as ChunkFn;
        (writeStream as WrappableStream).write = (chunk: unknown, ...rest: unknown[]) => {
          if (Buffer.isBuffer(chunk)) hasher.append(chunk);
          else hasher.giveUp();
          return write(chunk, ...rest);
        };
        // a failed upload is not logged as UPLOAD, so nothing takes its hasher
        writeStream.once('error', () => this.hashers.delete(realPath));
      }
      countBytes(writeStream, this.track?.(fileName, 'upload'), 'write');
      if (hasQuota) enforceQuota(writeStream, this.user, quota, () => this.logCallback('WRITE_DENIED (quota exceeded)', fileName, false));
      paceStream(writeStream, getLimiter(this.db, this.user, 'upload'), 'upload');
      writeStream.on('error', (err) => {
        this.logCallback('WRITE_FAILED', fileName, false);
        reject(err);
      });
      resolve({ stream: writeStream });
    }));
  }

  read(fileName: string, options?: TransferOptions): Promise<{ stream: Readable; clientPath?: string }> {
    if (!this.checkVpPermission('canRead', fileName)) {
      this.logCallback('READ_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }

    const cloud = this.cloud(fileName);
    if (cloud) return this.readCloud(fileName, cloud, options);

    return this.mapPathAsync(fileName).then(realPath => new Promise((resolve, reject) => {
      this.logCallback('READ', fileName, true);
      const readStream = fs.createReadStream(realPath, options);
      countBytes(readStream, this.track?.(fileName, 'download'), 'push');
      paceStream(readStream, getLimiter(this.db, this.user, 'download'), 'download');
      readStream.on('error', (err) => {
        this.logCallback('READ_FAILED', fileName, false);
        reject(err);
      });
      resolve({ stream: readStream });
    }));
  }

  delete(fileName: string): Promise<unknown> {
    if (!this.checkVpPermission('canDelete', fileName)) {
      this.logCallback('DELETE_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }
    const quota = getQuotaManager(this.db);
    const refuseShared = () => {
      this.logCallback('DELETE_DENIED (shared folder)', fileName, false);
      return Promise.reject(new Error('Cannot remove a shared folder'));
    };

    const cloud = this.cloud(fileName);
    if (cloud) {
      if (isMappedFolder(this.virtualPaths, cloud.url)) return refuseShared();
      const { backend, key } = cloud.target;
      // cloud files are deleted directly (the recycle bin is for local folders)
      return backend.stat(key)
        .then(entry => {
          if (!entry) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
          return entry.isDir ? backend.rmdir(key) : backend.remove(key);
        })
        .then(() => {
          quota.invalidate(this.user.username);
          this.logCallback('DELETE', fileName, true);
        })
        .catch((err: Error) => {
          this.logCallback('DELETE_FAILED', fileName, false);
          throw err;
        });
    }

    // logged once, after it happened (webhooks, syslog and metrics count these)
    return this.mapPathAsync(fileName).then(async realPath => {
      if (isMappedFolder(this.virtualPaths, realPath)) return refuseShared();
      try {
        const stats = await fs.promises.stat(realPath);
        if (stats.isDirectory()) {
          await fs.promises.rmdir(realPath);
          this.logCallback('DELETE', fileName, true);
          return undefined;
        }
        const virtual = toVirtualPath(this.virtualPaths, realPath);
        const outcome = await deleteFileAsync(this.db, this.user.username, virtual, realPath);
        quota.invalidate(this.user.username);
        this.logCallback(outcome === 'trashed' ? 'DELETE (to recycle bin)' : 'DELETE', fileName, true);
        return undefined;
      } catch (err) {
        this.logCallback('DELETE_FAILED', fileName, false);
        throw err;
      }
    });
  }

  mkdir(dirPath: string): Promise<unknown> {
    if (!this.checkVpPermission('canCreateDir', dirPath)) {
      this.logCallback('MKDIR_DENIED', dirPath, false);
      return Promise.reject(new Error('Permission denied'));
    }

    const cloud = this.cloud(dirPath);
    if (cloud) {
      return cloud.target.backend.mkdir(cloud.target.key).then(() => {
        this.logCallback('MKDIR', dirPath, true);
        return cloud.virtual;
      }, (err: Error) => {
        this.logCallback('MKDIR_FAILED', dirPath, false);
        throw err;
      });
    }

    return this.mapPathAsync(dirPath).then(realPath => new Promise((resolve, reject) => {
      fs.mkdir(realPath, { recursive: true }, (err) => {
        if (err) {
          this.logCallback('MKDIR_FAILED', dirPath, false);
          return reject(err);
        }
        this.logCallback('MKDIR', dirPath, true);
        resolve(undefined);
      });
    }));
  }

  rename(fromPath: string, toPath: string): Promise<unknown> {
    const label = `${fromPath} -> ${toPath}`;
    if (!this.checkVpPermission('canRename', fromPath) || !this.checkVpPermission('canRename', toPath)) {
      this.logCallback('RENAME_DENIED', label, false);
      return Promise.reject(new Error('Permission denied'));
    }
    // A rename never silently destroys a file: replacing an existing one needs
    // the Delete permission on it, and the old file goes to the recycle bin
    const refuseReplace = () => {
      this.logCallback('RENAME_DENIED (target exists)', label, false);
      return Promise.reject(new Error('A file with that name already exists'));
    };
    const refuseShared = () => {
      this.logCallback('RENAME_DENIED (shared folder)', label, false);
      return Promise.reject(new Error('Cannot rename a shared folder'));
    };
    const quota = getQuotaManager(this.db);

    const cloudFrom = this.cloud(fromPath);
    const cloudTo = this.cloud(toPath);
    if (cloudFrom || cloudTo) {
      if (!cloudFrom || !cloudTo || cloudFrom.target.connectionId !== cloudTo.target.connectionId) {
        this.logCallback('RENAME_FAILED', label, false);
        return Promise.reject(new Error('Cannot move between different storage locations'));
      }
      if (holdsMappedFolder(this.virtualPaths, cloudFrom.url)) return refuseShared();
      const from = cloudFrom.target;
      const to = cloudTo.target;
      return (async () => {
        const source = await from.backend.stat(from.key);
        if (!source) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
        const existing = from.key === to.key ? null : await to.backend.stat(to.key);
        if (existing) {
          if (existing.isDir || source.isDir || !this.checkVpPermission('canDelete', toPath)) return refuseReplace();
          await renameCloudReplacing(from, to);
          quota.invalidate(this.user.username);
          this.logCallback('DELETE (replaced by rename)', toPath, true);
        } else {
          await from.backend.rename(from.key, to.key);
        }
        this.logCallback('RENAME', `${this.toVirtual(fromPath)} -> ${this.toVirtual(toPath)}`, true);
      })().catch((err: Error) => {
        if (err?.message !== 'A file with that name already exists') this.logCallback('RENAME_FAILED', label, false);
        throw err;
      });
    }

    return (async () => {
      const realFromPath = await this.mapPathAsync(fromPath);
      const realToPath = await this.mapPathAsync(toPath);
      if (holdsMappedFolder(this.virtualPaths, realFromPath)) return refuseShared();
      const target = await fs.promises.lstat(realToPath).catch((err: unknown) => {
        if (errorCode(err) === 'ENOENT') return undefined;
        throw err;
      });
      // the same file under another spelling ("a" -> "A" on Windows / macOS) is not a replacement
      const sameFile = !!target && await fs.promises.stat(realFromPath).then(() => true, () => false)
        && await realpathOf(realFromPath) === await realpathOf(realToPath);
      const replaces = !!target && !sameFile;
      if (replaces && (target.isDirectory() || !this.checkVpPermission('canDelete', toPath))) return refuseReplace();
      try {
        if (replaces) {
          const outcome = await renameReplacing(this.db, this.user.username, toVirtualPath(this.virtualPaths, realToPath), realFromPath, realToPath);
          quota.invalidate(this.user.username);
          this.logCallback(outcome === 'trashed' ? 'DELETE (replaced by rename, to recycle bin)' : 'DELETE (replaced by rename)', toPath, true);
        } else {
          await fs.promises.rename(realFromPath, realToPath);
        }
      } catch (err) {
        this.logCallback('RENAME_FAILED', label, false);
        throw err;
      }
      this.logCallback('RENAME', `${this.toVirtual(fromPath)} -> ${this.toVirtual(toPath)}`, true);
      return undefined;
    })();
  }

  /**
   * SITE CHMOD: accepted and ignored, as in SFTP. File modes belong to the
   * server account, not to the user (who could otherwise make files
   * world-writable or executable on the server).
   */
  chmod(fileName: string, _mode: string): Promise<unknown> {
    if (!this.checkVpPermission('canEdit', fileName)) {
      this.logCallback('CHMOD_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }
    if (this.cloud(fileName)) return Promise.resolve(undefined);
    return this.mapPathAsync(fileName).then(() => undefined); // refuses paths outside the user's folders
  }

  private async writeCloud(fileName: string, cloud: { target: CloudTarget; virtual: string; url: string }, options?: TransferOptions): Promise<{ stream: Writable; clientPath: string }> {
    const { backend, key } = cloud.target;
    const quota = getQuotaManager(this.db);
    const hasQuota = !!this.user.quotaBytes;
    if (hasQuota) await quota.usage(this.user).catch(() => undefined);
    const existing = await backend.stat(key);
    if (existing?.isDir) throw new Error('Cannot overwrite a folder');
    if (!this.uploadAllowed(fileName, existing ? existing.size : null, options)) {
      this.logCallback('WRITE_DENIED', fileName, false);
      throw new Error('Permission denied');
    }
    const keepExisting = !!existing && (options?.append || (options?.start ?? 0) > 0);
    // an overwrite frees the old file's space; a resume only what lies after its offset
    if (hasQuota && existing && !options?.append) this.reserve(fileName, (keepExisting ? Number(options?.start) : 0) - existing.size);
    const from = keepExisting ? await backend.read(key) : undefined;
    this.logCallback('WRITE', fileName, true);

    const stream = new CloudUploadStream(this.db, cloud.target, cloud.url,
      { from, position: options?.append ? undefined : options?.start },
      (bytes, checksum) => this.logCallback('UPLOAD', cloud.virtual, true, bytes, checksum));
    countBytes(stream, this.track?.(fileName, 'upload'), 'write');
    if (hasQuota) enforceQuota(stream, this.user, quota, () => this.logCallback('WRITE_DENIED (quota exceeded)', fileName, false));
    paceStream(stream, getLimiter(this.db, this.user, 'upload'), 'upload');
    stream.on('error', () => this.logCallback('WRITE_FAILED', fileName, false));
    return { stream, clientPath: cloud.virtual };
  }

  private async readCloud(fileName: string, cloud: { target: CloudTarget; virtual: string; url: string }, options?: TransferOptions): Promise<{ stream: Readable; clientPath: string }> {
    const { backend, key } = cloud.target;
    const entry = await backend.stat(key);
    if (!entry) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
    if (entry.isDir) throw new Error('Cannot read a directory');
    const source = await backend.read(key, options?.start || 0);
    this.logCallback('READ', fileName, true);

    // ftp-srv drives this stream (pause / resume per chunk); the source is piped in
    let bytes = 0;
    const stream: Transform & { path?: string } = new Transform({
      transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void) {
        bytes += chunk.length;
        cb(null, chunk);
      },
    });
    stream.path = cloud.url;
    source.once('error', (err: Error) => stream.destroy(err));
    source.pipe(stream);
    countBytes(stream, this.track?.(fileName, 'download'), 'push');
    paceStream(stream, getLimiter(this.db, this.user, 'download'), 'download');
    stream.once('end', () => this.logCallback('DOWNLOAD', cloud.virtual, true, bytes));
    stream.once('error', () => this.logCallback('READ_FAILED', fileName, false));
    return { stream, clientPath: cloud.virtual };
  }

}
