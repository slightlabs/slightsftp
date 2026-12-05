import { randomBytes } from 'crypto';
import { FtpSrv, FileSystem } from 'ftp-srv';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { Listener, User, Permission } from './types';
import { EventEmitter } from 'events';
import logger from './logger';
import { getServerCertificate } from './tls';
import { UploadHasher, uploadChecksum, uploadHasher } from './checksum';
import { QuotaExceededError, QuotaManager, getQuotaManager } from './quota';
import { RateLimiter, getLimiter } from './bandwidth';
import { deleteFileAsync } from './recycle-bin';
import { verifyUserPassword } from './credentials';
import { maxConnections, passiveAddressResolver } from './connection-limits';
import { waitUntilIdle } from './drain';
import { tlsServerOptions } from './crypto-policy';
import { getLoginGuard, TOO_MANY_ATTEMPTS, userIpAllowed } from './login-guard';
import { SessionTransferStats, TransferDirection, TransferHandle, TransferTracker } from './transfers';
import { Readable, Transform, Writable } from 'stream';
import { escapesRoot, escapesRootAsync, matchVirtualPath, normalizeClientPath, resolveCloudUserPath, resolveUserPath, resolveUserPathAsync, virtualFolderChildren, vpAllows, VpPermissionKey } from './path-utils';
import { CloudEntry, CloudTarget, cloudTarget, entryMode, isCloudPath, stagingFile } from './cloud-storage';

interface ClientSession {
  connection: any;
  username: string;
  ipAddress: string;
  connectedAt: Date;
}

export class FTPServer extends EventEmitter {
  private server: FtpSrv | null = null;
  private listener: Listener;
  private db: DatabaseManager;
  private activeSessions: Map<string, ClientSession> = new Map();
  /** client IP → local address its control connection reached (passive mode) */
  private controlAddresses = new Map<string, string>();
  /** ftp-srv connection id → our session, ended on the server's 'disconnect' event */
  private sessionsByConnection = new Map<string, { sessionId: string; username: string }>();
  private transfers = new TransferTracker();

  constructor(listener: Listener, db: DatabaseManager) {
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
        pasv_url: passiveAddressResolver(this.listener.bindingIp, ip => this.controlAddresses.get(ip)) as any,
        pasv_min: Number(process.env.FTP_PASV_MIN) || 1024,
        pasv_max: Number(process.env.FTP_PASV_MAX) || 65535,
        anonymous: false,
        tls,
        greeting: ['Welcome to SLightSFTP Server']
      });

      // remember which local address each client's control connection reached (for PASV)
      (this.server as any).on('connect', ({ connection }: any) => {
        const ip = connection?.ip;
        const local = connection?.commandSocket?.localAddress;
        if (ip && local) this.controlAddresses.set(ip, local);
      });
      // ftp-srv connections never emit 'close' (they drop their listeners when the
      // socket closes); the server's 'disconnect' event is where a session ends
      (this.server as any).on('disconnect', ({ connection, id }: any) => {
        if (connection?.ip) this.controlAddresses.delete(connection.ip);
        const session = this.sessionsByConnection.get(id ?? connection?.id);
        if (!session) return; // never signed in
        this.sessionsByConnection.delete(id ?? connection?.id);
        logger.info(`FTP user disconnected: ${session.username}`);
        this.activeSessions.delete(session.sessionId);
        this.transfers.endSession(session.sessionId);
        this.logActivity('LOGOUT', session.username, '/', true);
      });

      this.server.on('login', async ({ connection, username, password }, resolve, reject) => {
        logger.info(`FTP login attempt: ${username}`);
        const sessionId = `ftp_${Date.now()}_${randomBytes(6).toString('hex')}`;
        const ipAddress = connection.ip || 'unknown';
        const remotePort = (connection as any).socket?.remotePort || 0;

        const guard = getLoginGuard(this.db);
        if (guard.isBanned(ipAddress)) {
          this.logActivity(`LOGIN_REFUSED (IP banned) [${ipAddress}:${remotePort}]`, username, '/', false);
          return reject(new Error(TOO_MANY_ATTEMPTS));
        }

        if (tlsMode === 'required' && !connection.secure) {
          this.logActivity(`LOGIN_FAILED (TLS required) [${ipAddress}:${remotePort}]`, username, '/', false);
          return reject(new Error('This server requires an encrypted connection (AUTH TLS)'));
        }

        const user = this.db.getUser(username);
        if (!user) {
          this.logActivity(`LOGIN_FAILED (User not found) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        const userListeners = this.db.getEffectiveUserListeners(user.id!);
        if (!userListeners.includes(this.listener.id!)) {
          this.logActivity(`LOGIN_FAILED (Not authorized for this listener) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('User not subscribed to this listener'));
        }

        if (!userIpAllowed(user, ipAddress)) {
          this.logActivity(`LOGIN_FAILED (IP not allowed) [${ipAddress}:${remotePort}]`, username, '/', false);
          guard.recordFailure(ipAddress, 'FTP', username);
          return reject(new Error('Invalid credentials'));
        }

        // Verify password
        if (!user.passwordEnabled || !(await verifyUserPassword(this.db, user, password, true))) {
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
          connection,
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

        connection.on('error', (err: any) => {
          logger.error('FTP connection error:', err);
        });

        // Completed transfers: one UPLOAD / DOWNLOAD entry with the file size
        const logTransfer = (action: 'UPLOAD' | 'DOWNLOAD') => async (err: any, localPath: string) => {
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
      const netServer = (this.server as any).server;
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
  /** Use a renewed certificate for new FTPS connections (no restart). */
  updateCertificate(cert: { key: string; cert: string }): boolean {
    const srv: any = this.server;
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
 * Count bytes flowing through a file stream for the live transfers view without
 * changing how the stream flows: ftp-srv pipes into write streams and attaches
 * its own 'data' handler to read streams, so we wrap write() / push() instead.
 */
function countBytes(stream: any, handle: TransferHandle | undefined, method: 'write' | 'push'): void {
  if (!handle) return;
  const original = stream[method].bind(stream);
  stream[method] = (chunk: any, ...rest: any[]) => {
    if (chunk && typeof chunk.length === 'number') handle.add(chunk.length);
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
function paceStream(stream: any, limiter: RateLimiter | null, kind: 'upload' | 'download'): void {
  if (!limiter) return;
  if (kind === 'upload') {
    const original = stream.write.bind(stream);
    stream.write = (chunk: any, ...rest: any[]) => {
      const ok = original(chunk, ...rest);
      const wait = limiter.delayFor(chunk?.length || 0);
      if (wait <= 0) return ok;
      setTimeout(() => stream.emit('drain'), wait);
      return false;
    };
  } else {
    // count via push(): a 'data' listener here would start the stream flowing early
    let pending = 0;
    const push = stream.push.bind(stream);
    stream.push = (chunk: any, ...rest: any[]) => {
      if (chunk && typeof chunk.length === 'number') pending += chunk.length;
      return push(chunk, ...rest);
    };
    const resume = stream.resume.bind(stream);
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
function enforceQuota(stream: any, user: User, quota: QuotaManager, onExceeded: () => void): void {
  const original = stream.write.bind(stream);
  stream.write = (chunk: any, ...rest: any[]) => {
    const size = chunk && typeof chunk.length === 'number' ? chunk.length : 0;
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
  private virtualPaths: any[];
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
    connection: any,
    options: any,
    db: DatabaseManager,
    user: User,
    listener: Listener,
    permissions: Permission,
    virtualPaths: any[],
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

  // Override _resolvePath to fix double path resolution issue
  _resolvePath(inputPath: string = '.'): { clientPath: string; fsPath: string } {
    // Normalize separators to forward slashes
    const resolvedPath = inputPath.replace(/\\/g, '/');
    
    // Join cwd with new path
    const joinedPath = path.posix.normalize(path.posix.isAbsolute(resolvedPath)
      ? resolvedPath
      : path.posix.join('/', this.cwd, resolvedPath));
    
    // Map through our virtual path system
    let fsPath: string;
    
    // Check if we already have an absolute path within our virtual paths
    if (path.isAbsolute(resolvedPath)) {
      for (const vp of this.virtualPaths) {
        if (resolvedPath.startsWith(vp.localPath) || resolvedPath.replace(/\\/g, '/').startsWith(vp.localPath.replace(/\\/g, '/'))) {
          // Already correctly resolved
          fsPath = this.confine(resolvedPath);
          return {
            clientPath: joinedPath.replace(/\\/g, '/'),
            fsPath: fsPath
          };
        }
      }
    }
    
    // Otherwise map the virtual path to local path (the most specific virtual path wins)
    const best = resolveUserPath(this.virtualPaths, joinedPath);
    if (best && !isCloudPath(best.localPath)) {
      return { clientPath: joinedPath.replace(/\\/g, '/'), fsPath: this.confine(best.localPath) };
    }
    // outside every mapping (or out of one through a symlink): it does not exist for this user
    this.logCallback('PATH_ESCAPE_DENIED', joinedPath, false);
    throw new Error('Permission denied');
  }

  private mapPath(virtualPath: string): string {
    // Normalize path separators
    const normalizedPath = virtualPath.replace(/\\/g, '/');
    
    // If path is already absolute (Windows or Unix), check if it's within our allowed paths
    if (path.isAbsolute(virtualPath)) {
      // Check if the path is already within one of our virtual paths
      for (const vp of this.virtualPaths) {
        const normalizedLocalPath = vp.localPath.replace(/\\/g, '/');
        const normalizedVirtualPath = virtualPath.replace(/\\/g, '/');
        
        if (normalizedVirtualPath.startsWith(normalizedLocalPath) || 
            normalizedVirtualPath.startsWith(normalizedLocalPath.replace(/\//g, '\\'))) {
          // Already an absolute local path - only accept it if it stays inside the root
          return this.confine(virtualPath);
        }
      }
      
      // If root is set and path starts with it, also return as-is
      const rootPath = this.root as string;
      if (rootPath && (virtualPath.startsWith(rootPath) || virtualPath.startsWith(rootPath.replace(/\\/g, '/')))) {
        return this.confine(virtualPath);
      }
    }
    
    // Handle relative/virtual paths: resolve against the cwd and collapse ".."
    // so a client can never climb above the virtual root
    const virtual = path.posix.normalize(
      normalizedPath.startsWith('/') ? normalizedPath : path.posix.join('/', (this as any).cwd || '/', normalizedPath)
    );
    const best = resolveUserPath(this.virtualPaths, virtual);
    if (best && !isCloudPath(best.localPath)) return this.confine(best.localPath);
    // outside every mapping (or out of one through a symlink): it does not exist for this user
    this.logCallback('PATH_ESCAPE_DENIED', virtual, false);
    throw new Error('Permission denied');
  }

  /** Throw unless fsPath lies inside one of the user's local roots. */
  private confine(fsPath: string): string {
    const resolved = path.resolve(fsPath);
    const roots = [...this.virtualPaths.map(vp => vp.localPath), this.root as string].filter(Boolean);
    for (const rootPath of roots) {
      const root = path.resolve(rootPath);
      if (resolved === root || resolved.startsWith(root + path.sep)) {
        // a symlink inside the folder must not lead out of it
        if (escapesRoot(root, resolved)) break;
        return resolved;
      }
    }
    this.logCallback('PATH_ESCAPE_DENIED', fsPath, false);
    throw new Error('Permission denied');
  }

  /*
   * The same three mappings without blocking the event loop (the symlink
   * checks stat every folder of the path). Every command below uses these:
   * the synchronous ones remain for ftp-srv internals that need an answer at
   * once.
   */

  /** _resolvePath, asynchronously. */
  private async resolvePathAsync(inputPath: string = '.'): Promise<{ clientPath: string; fsPath: string }> {
    const resolvedPath = inputPath.replace(/\\/g, '/');
    const joinedPath = path.posix.normalize(path.posix.isAbsolute(resolvedPath)
      ? resolvedPath
      : path.posix.join('/', this.cwd, resolvedPath));
    if (path.isAbsolute(resolvedPath)) {
      for (const vp of this.virtualPaths) {
        if (resolvedPath.startsWith(vp.localPath) || resolvedPath.replace(/\\/g, '/').startsWith(vp.localPath.replace(/\\/g, '/'))) {
          return { clientPath: joinedPath.replace(/\\/g, '/'), fsPath: await this.confineAsync(resolvedPath) };
        }
      }
    }
    // resolveUserPathAsync has already checked the path against its mapping's
    // root, symlinks included: confining it again would only repeat that walk
    const best = await resolveUserPathAsync(this.virtualPaths, joinedPath, this.realRoots);
    if (best && !isCloudPath(best.localPath)) {
      return { clientPath: joinedPath.replace(/\\/g, '/'), fsPath: best.localPath };
    }
    this.logCallback('PATH_ESCAPE_DENIED', joinedPath, false);
    throw new Error('Permission denied');
  }

  /** mapPath, asynchronously. */
  private async mapPathAsync(virtualPath: string): Promise<string> {
    const normalizedPath = virtualPath.replace(/\\/g, '/');
    if (path.isAbsolute(virtualPath)) {
      for (const vp of this.virtualPaths) {
        const normalizedLocalPath = vp.localPath.replace(/\\/g, '/');
        const normalizedVirtualPath = virtualPath.replace(/\\/g, '/');
        if (normalizedVirtualPath.startsWith(normalizedLocalPath) ||
            normalizedVirtualPath.startsWith(normalizedLocalPath.replace(/\//g, '\\'))) {
          return this.confineAsync(virtualPath);
        }
      }
      const rootPath = this.root as string;
      if (rootPath && (virtualPath.startsWith(rootPath) || virtualPath.startsWith(rootPath.replace(/\\/g, '/')))) {
        return this.confineAsync(virtualPath);
      }
    }
    const virtual = path.posix.normalize(
      normalizedPath.startsWith('/') ? normalizedPath : path.posix.join('/', (this as any).cwd || '/', normalizedPath)
    );
    // (already checked against its mapping's root, symlinks included: see resolvePathAsync)
    const best = await resolveUserPathAsync(this.virtualPaths, virtual, this.realRoots);
    if (best && !isCloudPath(best.localPath)) return best.localPath;
    this.logCallback('PATH_ESCAPE_DENIED', virtual, false);
    throw new Error('Permission denied');
  }

  /** confine, asynchronously. */
  private async confineAsync(fsPath: string): Promise<string> {
    const resolved = path.resolve(fsPath);
    const roots = [...this.virtualPaths.map(vp => vp.localPath), this.root as string].filter(Boolean);
    for (const rootPath of roots) {
      const root = path.resolve(rootPath);
      if (resolved === root || resolved.startsWith(root + path.sep)) {
        if (await escapesRootAsync(root, resolved)) break;
        return resolved;
      }
    }
    this.logCallback('PATH_ESCAPE_DENIED', fsPath, false);
    throw new Error('Permission denied');
  }

  /** The absolute virtual path for a client path (which may be relative to the cwd). */
  private toVirtual(clientPath: string = '.'): string {
    const p = (clientPath || '.').replace(/\\/g, '/');
    return path.posix.normalize(p.startsWith('/') ? p : path.posix.join('/', (this as any).cwd || '/', p));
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

  private checkVpPermission(action: keyof Permission, virtualPath: string): boolean {
    // First check listener-level permissions
    if (!this.permissions[action]) return false;

    // Then check virtual path permissions
    const vp = this.findVirtualPath(virtualPath);
    if (!vp) return false;

    // Map Permission keys to VirtualPath permission keys
    const vpPermMap: Record<string, VpPermissionKey> = {
      'canRead': 'canRead',
      'canCreate': 'canWrite',
      'canEdit': 'canWrite',
      'canAppend': 'canAppend',
      'canDelete': 'canDelete',
      'canList': 'canList',
      'canCreateDir': 'canCreateDir',
      'canRename': 'canRename'
    };

    const vpPermKey = vpPermMap[action];
    if (!vpPermKey || !vp.hasOwnProperty(vpPermKey)) return false;

    // the flag, and whether it reaches this deep ("Apply to subdirectories")
    return vpAllows(vp, vpPermKey, this.toVirtual(virtualPath));
  }

  /** A directory entry for a folder that only leads to mappings. */
  private virtualFolderStat(name: string) {
    return cloudStat({ name, isDir: true, size: 0, mtime: new Date() }, name);
  }

  get(fileName: string): Promise<any> {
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
      const stat: any = await fs.promises.stat(realPath);
      stat.name = fileName;
      return stat;
    });
  }

  list(dirPath: string = '.'): Promise<any> {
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
      const entries = await Promise.all(names.map(name => fs.promises.stat(path.join(fsPath, name)).then(
        (stat: any) => { stat.name = name; return stat; },
        () => null // removed meanwhile, or a dangling symlink
      )));
      return entries.filter(Boolean);
    }).catch((err: Error) => {
      this.logCallback('LIST_FAILED', dirPath, false);
      throw err;
    });
  }

  chdir(dirPath: string = '.'): Promise<any> {
    if (this.virtualFolder(dirPath)) {
      (this as any).cwd = this.toVirtual(dirPath);
      return Promise.resolve((this as any).cwd);
    }
    const cloud = this.cloud(dirPath);
    if (!cloud) {
      return this.resolvePathAsync(dirPath).then(async ({ fsPath, clientPath }) => {
        const stat = await fs.promises.stat(fsPath);
        if (!stat.isDirectory()) throw new Error('Not a valid directory');
        (this as any).cwd = clientPath;
        return clientPath;
      });
    }
    return cloud.target.backend.stat(cloud.target.key).then(entry => {
      if (!entry?.isDir) throw new Error('Not a valid directory');
      (this as any).cwd = cloud.virtual;
      return cloud.virtual;
    });
  }

  /**
   * May this upload go ahead? New files need Write; replacing or editing an
   * existing file needs Write too; Append alone allows APPE and resuming at
   * (or past) the current end, never changing bytes already there.
   */
  private uploadAllowed(fileName: string, existingSize: number | null, options?: any): boolean {
    if (existingSize === null) return this.checkVpPermission('canCreate', fileName);
    if (this.checkVpPermission('canEdit', fileName)) return true;
    const appending = !!options?.append || (Number(options?.start) > 0 && Number(options.start) >= existingSize);
    return appending && this.checkVpPermission('canAppend', fileName);
  }

  write(fileName: string, options?: any): Promise<any> {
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

  private writeLocal(fileName: string, realPath: string, existing: fs.Stats | null, options?: any): Promise<any> {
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
    const start = Number(options?.start) > 0 ? Number(options.start) : undefined;
    const flags = options?.append ? 'a' : start !== undefined && existing ? 'r+' : 'w';

    return prepare.then(() => new Promise((resolve, reject) => {
      // an overwrite (not append / resume) frees the old file's space
      if (hasQuota && flags === 'w' && existing) {
        quota.adjust(this.user.username, -existing.size);
      }
      const writeStream = fs.createWriteStream(realPath, { flags, ...(flags === 'r+' ? { start } : {}) });
      // a fresh file (plain STOR) is hashed on the way in; set up first so it
      // sees exactly the chunks that pass the quota check and reach the file
      const hasher = flags === 'w' ? uploadHasher(this.db) : undefined;
      if (hasher) {
        this.hashers.set(realPath, hasher);
        const write = writeStream.write.bind(writeStream) as (chunk: any, ...rest: any[]) => boolean;
        (writeStream as any).write = (chunk: any, ...rest: any[]) => {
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

  read(fileName: string, options?: any): Promise<any> {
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

  delete(fileName: string): Promise<any> {
    if (!this.checkVpPermission('canDelete', fileName)) {
      this.logCallback('DELETE_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }
    const quota = getQuotaManager(this.db);

    const cloud = this.cloud(fileName);
    if (cloud) {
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

  mkdir(dirPath: string): Promise<any> {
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

  rename(fromPath: string, toPath: string): Promise<any> {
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
    const quota = getQuotaManager(this.db);

    const cloudFrom = this.cloud(fromPath);
    const cloudTo = this.cloud(toPath);
    if (cloudFrom || cloudTo) {
      if (!cloudFrom || !cloudTo || cloudFrom.target.connectionId !== cloudTo.target.connectionId) {
        this.logCallback('RENAME_FAILED', label, false);
        return Promise.reject(new Error('Cannot move between different storage locations'));
      }
      const from = cloudFrom.target;
      const to = cloudTo.target;
      return (async () => {
        const existing = from.key === to.key ? null : await to.backend.stat(to.key);
        if (existing) {
          if (existing.isDir || !this.checkVpPermission('canDelete', toPath)) return refuseReplace();
          await to.backend.remove(to.key);
          quota.invalidate(this.user.username);
          this.logCallback('DELETE (replaced by rename)', toPath, true);
        }
        await from.backend.rename(from.key, to.key);
        this.logCallback('RENAME', label, true);
      })().catch((err: Error) => {
        if (err?.message !== 'A file with that name already exists') this.logCallback('RENAME_FAILED', label, false);
        throw err;
      });
    }

    return (async () => {
      const realFromPath = await this.mapPathAsync(fromPath);
      const realToPath = await this.mapPathAsync(toPath);
      const target = await fs.promises.lstat(realToPath).catch((err: any) => {
        if (err?.code === 'ENOENT') return undefined;
        throw err;
      });
      // the same file under another spelling ("a" -> "A" on Windows / macOS) is not a replacement
      const sameFile = !!target && await fs.promises.stat(realFromPath).then(() => true, () => false)
        && await realpathOf(realFromPath) === await realpathOf(realToPath);
      if (target && !sameFile) {
        if (target.isDirectory() || !this.checkVpPermission('canDelete', toPath)) return refuseReplace();
        try {
          const outcome = await deleteFileAsync(this.db, this.user.username, toVirtualPath(this.virtualPaths, realToPath), realToPath);
          quota.invalidate(this.user.username);
          this.logCallback(outcome === 'trashed' ? 'DELETE (replaced by rename, to recycle bin)' : 'DELETE (replaced by rename)', toPath, true);
        } catch (err) {
          this.logCallback('RENAME_FAILED', label, false);
          throw err;
        }
      }
      try {
        await fs.promises.rename(realFromPath, realToPath);
      } catch (err) {
        this.logCallback('RENAME_FAILED', label, false);
        throw err;
      }
      this.logCallback('RENAME', label, true);
      return undefined;
    })();
  }

  /**
   * SITE CHMOD: accepted and ignored, as in SFTP. File modes belong to the
   * server account, not to the user (who could otherwise make files
   * world-writable or executable on the server).
   */
  chmod(fileName: string, _mode: string): Promise<any> {
    if (!this.checkVpPermission('canEdit', fileName)) {
      this.logCallback('CHMOD_DENIED', fileName, false);
      return Promise.reject(new Error('Permission denied'));
    }
    if (this.cloud(fileName)) return Promise.resolve(undefined);
    return this.mapPathAsync(fileName).then(() => undefined); // refuses paths outside the user's folders
  }

  private async writeCloud(fileName: string, cloud: { target: CloudTarget; virtual: string; url: string }, options?: any): Promise<any> {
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
    // an overwrite (not append) frees the old file's space
    if (hasQuota && existing && !options?.append) quota.adjust(this.user.username, -existing.size);
    const keepExisting = !!existing && (options?.append || options?.start > 0);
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

  private async readCloud(fileName: string, cloud: { target: CloudTarget; virtual: string; url: string }, options?: any): Promise<any> {
    const { backend, key } = cloud.target;
    const entry = await backend.stat(key);
    if (!entry) throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
    if (entry.isDir) throw new Error('Cannot read a directory');
    const source = await backend.read(key, options?.start || 0);
    this.logCallback('READ', fileName, true);

    // ftp-srv drives this stream (pause / resume per chunk); the source is piped in
    let bytes = 0;
    const stream: any = new Transform({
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
