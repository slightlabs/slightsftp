import { EventEmitter } from 'events';
import { LiveTransfer } from './transfers';
import { DatabaseManager } from './database';
import { SFTPServer } from './sftp-server';
import { FTPServer } from './ftp-server';
import { Listener, ServerActivity } from './types';
import logger from './logger';
import { errorMessage } from './service-errors';

export interface ActiveSession {
  sessionId: string;
  listenerId: number;
  listenerName: string;
  protocol: string;
  username: string;
  ipAddress: string;
  connectedAt: Date;
  /** live transfer statistics (bytes moved, transfers in progress) */
  uploadedBytes?: number;
  downloadedBytes?: number;
  transfers?: LiveTransfer[];
}

export class ServerManager extends EventEmitter {
  private db: DatabaseManager;
  private servers: Map<number, SFTPServer | FTPServer> = new Map();
  /** Why this process must not run listeners (another process runs them), or null. */
  private managedElsewhere: string | null = null;

  constructor(db: DatabaseManager) {
    super();
    this.db = db;
  }

  /**
   * Hand the listeners to another process (the Windows service) or take them back.
   * While handed over, starting a listener here fails with `reason`, and
   * startAllEnabledListeners does nothing.
   */
  setManagedElsewhere(reason: string | null): void {
    this.managedElsewhere = reason;
  }

  /** A renewed TLS certificate: running FTPS listeners use it for new connections. */
  updateCertificate(cert: { key: string; cert: string }): number {
    let updated = 0;
    for (const server of this.servers.values()) {
      if (server instanceof FTPServer && server.updateCertificate(cert)) updated++;
    }
    return updated;
  }

  get isManagedElsewhere(): boolean {
    return this.managedElsewhere !== null;
  }

  async startListener(listenerId: number): Promise<void> {
    if (this.managedElsewhere) throw new Error(this.managedElsewhere);
    const listener = this.db.getListener(listenerId);
    if (!listener) {
      throw new Error(`Listener ${listenerId} not found`);
    }

    if (!listener.enabled) {
      throw new Error(`Listener ${listenerId} is disabled`);
    }

    if (this.servers.has(listenerId)) {
      throw new Error(`Listener ${listenerId} is already running`);
    }

    let server: SFTPServer | FTPServer;

    if (listener.protocol === 'SFTP') {
      server = new SFTPServer(listener, this.db);
    } else if (listener.protocol === 'FTP') {
      server = new FTPServer(listener, this.db);
    } else {
      throw new Error(`Unknown protocol: ${listener.protocol}`);
    }

    // Forward activity events
    server.on('activity', (activity: ServerActivity) => {
      this.db.logActivity(activity);
      this.emit('activity', activity);
    });

    server.on('started', () => {
      this.db.logActivity({
        listenerId: listenerId,
        username: 'system',
        action: 'SERVER_STARTED',
        path: `${listener.protocol} server on ${listener.bindingIp}:${listener.port}`,
        success: true
      });
      this.emit('listener-started', listenerId);
    });

    server.on('stopped', () => {
      this.db.logActivity({
        listenerId: listenerId,
        username: 'system',
        action: 'SERVER_STOPPED',
        path: `${listener.protocol} server`,
        success: true
      });
      this.servers.delete(listenerId);
      this.emit('listener-stopped', listenerId);
    });

    server.on('error', (err) => {
      this.emit('listener-error', listenerId, err);
    });

    await server.start();
    this.servers.set(listenerId, server);
  }

  /** Stop a listener; graceMs lets transfers in progress finish first. */
  async stopListener(listenerId: number, graceMs = 0): Promise<void> {
    const server = this.servers.get(listenerId);
    if (!server) {
      throw new Error(`Listener ${listenerId} is not running`);
    }

    await server.stop(graceMs);
    this.servers.delete(listenerId);
  }

  async restartListener(listenerId: number): Promise<void> {
    if (this.servers.has(listenerId)) {
      await this.stopListener(listenerId);
    }
    await this.startListener(listenerId);
  }

  isListenerRunning(listenerId: number): boolean {
    return this.servers.has(listenerId);
  }

  getRunningListeners(): number[] {
    return Array.from(this.servers.keys());
  }

  async startAllEnabledListeners(): Promise<void> {
    if (this.managedElsewhere) {
      logger.info(`Not starting listeners: ${this.managedElsewhere}`);
      return;
    }
    const listeners = this.db.getAllListeners();
    const enabledListeners = listeners.filter(l => l.enabled);

    for (const listener of enabledListeners) {
      try {
        await this.startListener(listener.id!);
        logger.info(`Started listener: ${listener.name}`);
      } catch (err) {
        logger.error(`Failed to start listener ${listener.name}:`, err);
        // in the activity log too: alerts (email, webhooks) and the dashboard see it
        try {
          this.db.logActivity({ listenerId: listener.id!, username: 'system', action: 'LISTENER_START_FAILED', path: `${listener.name}: ${errorMessage(err)}`, success: false });
        } catch { /* the database may be what failed */ }
      }
    }
  }

  /** Stop every listener at once; graceMs lets transfers in progress finish first. */
  async stopAllListeners(graceMs = 0): Promise<void> {
    const listenerIds = Array.from(this.servers.keys());
    await Promise.all(listenerIds.map(async listenerId => {
      try {
        await this.stopListener(listenerId, graceMs);
        logger.info(`Stopped listener: ${listenerId}`);
      } catch (err) {
        logger.error(`Failed to stop listener ${listenerId}:`, err);
      }
    }));
  }

  getListenerStatus(listenerId: number): { running: boolean; listener?: Listener } {
    const listener = this.db.getListener(listenerId);
    return {
      running: this.servers.has(listenerId),
      listener
    };
  }

  getAllListenerStatuses(): Array<{ listener: Listener; running: boolean }> {
    const listeners = this.db.getAllListeners();
    return listeners.map(listener => ({
      listener,
      running: this.servers.has(listener.id!)
    }));
  }

  getActiveSessions(): ActiveSession[] {
    const sessions: ActiveSession[] = [];
    
    for (const [listenerId, server] of this.servers.entries()) {
      const listener = this.db.getListener(listenerId);
      if (!listener) continue;
      
      const serverSessions = server.getActiveSessions();
      sessions.push(...serverSessions.map(s => ({
        ...s,
        listenerId,
        listenerName: listener.name,
        protocol: listener.protocol
      })));
    }
    
    return sessions;
  }

  /**
   * Disconnect a user's SFTP / FTP sessions (e.g. their account was deleted or
   * their access changed). Returns how many were ended.
   */
  disconnectUser(username: string, reason = 'access changed'): number {
    let ended = 0;
    for (const server of this.servers.values()) {
      for (const session of server.getActiveSessions()) {
        if (session.username === username && server.disconnectSession(session.sessionId)) ended++;
      }
    }
    if (ended) {
      this.db.logActivity({ listenerId: null, username, action: `SESSIONS_ENDED (${reason})`, path: `${ended} SFTP/FTP session(s)`, success: true });
    }
    return ended;
  }

  /**
   * Run a change to users' sign-in or access, then disconnect the SFTP / FTP
   * sessions of every user it actually changed for. Sessions keep what they
   * were given at sign-in (folders, permissions), so without this a deleted
   * user, a reset password or revoked access would only take effect at their
   * next connection. A save that changes nothing disconnects nobody.
   */
  applyAccessChange<T>(usernames: string[] | 'all', change: () => T): T {
    const names = () => (usernames === 'all' ? this.db.getAllUsers().map(u => u.username) : usernames);
    const before = new Map(names().map(n => [n, protocolAccessFingerprint(this.db, n)]));
    const result = change();
    for (const name of new Set([...before.keys(), ...names()])) {
      if (before.get(name) !== protocolAccessFingerprint(this.db, name)) this.disconnectUser(name);
    }
    return result;
  }

  disconnectSession(sessionId: string): boolean {
    for (const server of this.servers.values()) {
      if (server.disconnectSession(sessionId)) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Everything an SFTP / FTP session took from the configuration at sign-in:
 * credentials, allowed addresses, listeners, folders and permissions. null for
 * a user that does not exist.
 */
export function protocolAccessFingerprint(db: DatabaseManager, username: string): string | null {
  const user = db.getUser(username);
  if (!user || !user.id) return null;
  const listeners = [...db.getEffectiveUserListeners(user.id)].sort((a, b) => a - b);
  return JSON.stringify({
    password: user.password ?? null,
    passwordEnabled: !!user.passwordEnabled,
    publicKey: user.publicKey ?? null,
    allowedIps: user.allowedIps ?? null,
    authSource: user.authSource ?? 'local',
    listeners,
    folders: db.getEffectiveVirtualPaths(user.id).map(({ id: _id, ...vp }) => vp),
    permissions: listeners.map(id => db.getEffectivePermission(user.id!, id) ?? null),
  });
}
