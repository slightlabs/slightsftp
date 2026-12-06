import express, { Request, Response, NextFunction } from 'express';
import * as http from 'http';
import * as https from 'https';
import * as WebSocket from 'ws';
import * as path from 'path';
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
import { DatabaseManager } from './database';
import { ServerManager } from './server-manager';
import { User, Listener, Webhook } from './types';
import logger, { requestContext } from './logger';
import { resolveUserPathAsync, statListedEntry } from './path-utils';
import { requiresPasswordChange, validateNewPassword } from './password';
import { hostKeyFingerprint } from './tls';
import { PORTAL_COOKIE, PORTAL_SESSION_TTL_MS, registerPortalRoutes } from './portal';
import { cleanAllowedIps, getLoginGuard, saveGuardSettings, TOO_MANY_ATTEMPTS, userIpAllowed } from './login-guard';
import { describeShare, registerShareRoutes, shareUrl } from './shares';
import { WebhookDispatcher, describeWebhook, validateWebhookInput } from './webhooks';
import { TotpAlreadyEnabledError, beginTotpSetup, checkSecondFactor, confirmTotpSetup, disableTotp, publicUser } from './two-factor';
import { cleanAuthorizedKeys } from './authorized-keys';
import { SyslogForwarder, formatSyslog, readSyslogSettings, saveSyslogSettings } from './syslog';
import { checksumsEnabled } from './checksum';
import { getQuotaManager, quotaFromMegabytes } from './quota';
import { limitFromForm } from './bandwidth';
import { purgeItem, recycleSettings, restoreItem, saveRecycleSettings } from './recycle-bin';
import { authenticateToken, createApiToken, hashToken } from './api-tokens';
import { BackupPassphraseError, createBackup, exportBackup, restoreBackup } from './backup';
import { SessionStore, endSignIns, newSessionToken } from './sessions';
import { Metrics } from './metrics';
import { tlsServerOptions } from './crypto-policy';
import { readBackupSchedule, runBackup, saveBackupSchedule } from './backup-schedule';
import { checkForUpdate } from './update-check';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { publicLdapSettings, readLdapSettings, saveLdapSettings, testLdap } from './ldap-auth';
import { cloudTarget, deleteConnection, listConnectionsForAdmin, saveConnection, sendCloudFile, testConnectionInput } from './cloud-storage';
import { publicSettings, SECRET_SETTINGS, validateSetting } from './settings-policy';
import { HSTS_HEADER, cleanBindAddress, cleanTrustProxy, clientAddress, sameOriginOnly, securityHeaders, shouldSendHsts, trustFunction } from './http-security';
import { assertAdminRemains, guiRoleFrom, isReadOnly, READ_ONLY_ERROR, viewerMayCallApi } from './gui-roles';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import * as groups from './groups';
import { WEBDAV_MOUNT, createWebdavHandler } from './webdav';
import { AcmeManager, answerChallenge, describeAcme, saveAcmeSettings } from './acme';
import { EmailNotifier, publicSmtpSettings, saveSmtpSettings } from './email-notify';
import { callbackUrl, publicOidcSettings, registerOidcRoutes, saveOidcSettings } from './oidc';

const APP_VERSION: string = require('../package.json').version;

// Get __dirname for CommonJS compatibility
declare const __dirname: string;

/** A cookie session (see sessions.ts), or a request authenticated with an API token. */
interface WebSession {
  username: string;
  createdAt: number;
  /** set until the user replaces the default / admin-reset password */
  mustChangePassword?: boolean;
  viaToken?: boolean;
}


// API paths a session may use while a password change is still required
const PASSWORD_CHANGE_ALLOWED = new Set(['/change-password', '/user', '/logout']);

/** Admin sessions end this long after sign-in (matches the cookie lifetime). */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_SWEEP_MS = 10 * 60 * 1000;


/**
 * Give every request an id (the proxy's X-Request-Id when it sent a sane one),
 * return it in X-Request-Id, attach it to everything logged while handling the
 * request, and write an access-log line when the response is sent: at the
 * "http" level (LOG_LEVEL=http to see them), or "error" for server errors.
 */
function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.get('x-request-id');
  const requestId = incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    // the path without its query string: tokens and passwords never reach the log
    const meta = { requestId, method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode, ms: Math.round(ms * 10) / 10, ip: req.ip };
    logger.log(res.statusCode >= 500 ? 'error' : 'http', 'HTTP request', meta);
  });
  requestContext.run({ requestId }, () => next());
}

/** "https://hooks.slack.com/services/T0/B0/xyz" → "https://hooks.slack.com/…" */
function redactUrl(url: unknown): string {
  try {
    return `${new URL(String(url)).origin}/…`;
  } catch {
    return '…';
  }
}

/** Read one cookie from a raw Cookie header (WebSocket upgrades skip cookie-parser). */
function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

export interface WebServerOptions {
  /** serve the GUI over HTTPS with this key / certificate (PEM) */
  tls?: { key: string; cert: string };
  /** the app's webhook dispatcher (used for "send test event") */
  webhooks?: WebhookDispatcher;
  /** the app's syslog forwarder (used for "send test message") */
  syslog?: SyslogForwarder;
  /** Let's Encrypt certificates (used for "get certificate now") */
  acme?: AcmeManager;
  /** the app's email notifier (used for "send test email") */
  email?: EmailNotifier;
  /** listen on this address only (e.g. 127.0.0.1 behind a reverse proxy); default: every address */
  host?: string;
}

export class WebServer {
  private app: express.Application;
  private server: http.Server | https.Server;
  private wss: WebSocket.Server;
  private db: DatabaseManager;
  private serverManager: ServerManager;
  private sessions: SessionStore;
  readonly metrics: Metrics;
  private port: number;
  private tls?: { key: string; cert: string };
  private host?: string;
  /** HSTS only with a trusted (not self-signed) certificate, see http-security.ts */
  private hsts = false;
  private webhooks?: WebhookDispatcher;
  private syslog?: SyslogForwarder;
  private acme?: AcmeManager;
  private email?: EmailNotifier;
  private sweepTimer: NodeJS.Timeout;
  private trustProxy: (addr: string, i: number) => boolean = () => false;

  constructor(db: DatabaseManager, serverManager: ServerManager, port: number = 3000, options: WebServerOptions = {}) {
    this.db = db;
    this.sessions = new SessionStore(db, 'admin', SESSION_TTL_MS);
    this.metrics = new Metrics(db, serverManager, APP_VERSION);
    this.serverManager = serverManager;
    this.port = port;
    this.tls = options.tls;
    this.host = options.host ? cleanBindAddress(options.host) : undefined;
    this.hsts = shouldSendHsts(this.tls);
    this.webhooks = options.webhooks;
    this.syslog = options.syslog;
    this.acme = options.acme;
    this.email = options.email;
    this.app = express();
    this.server = this.tls
      ? https.createServer({ key: this.tls.key, cert: this.tls.cert, ...tlsServerOptions(db) }, this.app)
      : http.createServer(this.app);
    // Live events (activity, listener status) are for signed-in admins only
    this.wss = new WebSocket.Server({
      server: this.server,
      verifyClient: (info, done) => {
        let id: string | null = null;
        try {
          id = this.socketAuth(info.req);
        } catch (err) {
          // fail closed: an error must not leave the upgrade hanging or let it through
          logger.error('WebSocket authentication failed:', err);
        }
        if (id === null) {
          done(false, 401, 'Unauthorized');
          return;
        }
        (info.req as any).slightSessionId = id;
        done(true);
      },
    });

    this.setupMiddleware();
    this.setupRoutes();
    this.setupWebSocket();

    // Push FTP/SFTP server activity (already persisted by ServerManager) to GUI clients
    if (typeof (serverManager as any)?.on === 'function') {
      serverManager.on('activity', this.onServerActivity);
      serverManager.on('listener-started', this.onListenerStarted);
      serverManager.on('listener-stopped', this.onListenerStopped);
    }

    // Forget expired sessions and close live connections that lost theirs
    this.sweepTimer = setInterval(() => this.sweepSessions(), SESSION_SWEEP_MS);
    this.sweepTimer.unref();
  }

  private onListenerStarted = (listenerId: number): void => {
    this.broadcast({ type: 'listener-started', data: listenerId });
  };

  private onListenerStopped = (listenerId: number): void => {
    this.broadcast({ type: 'listener-stopped', data: listenerId });
  };

  private onServerActivity = (activity: any): void => {
    this.broadcast({ type: 'activity', data: { ...activity, timestamp: activity.timestamp || new Date().toISOString() } });
  };

  private broadcast(message: unknown): void {
    const payload = JSON.stringify(message);
    this.wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    });
  }

  /**
   * Reverse proxies whose X-Forwarded-For is believed: the trustProxy setting,
   * else the TRUST_PROXY environment variable. Without one, every client seems
   * to come from the proxy (and loopback is never banned).
   */
  applyTrustProxy(): void {
    let configured = this.db.getSetting?.('trustProxy') ?? process.env.TRUST_PROXY ?? '';
    try {
      configured = cleanTrustProxy(configured);
    } catch (err: any) {
      logger.error(`Ignoring trusted proxy setting: ${err.message}`);
      configured = '';
    }
    this.trustProxy = trustFunction(configured);
    this.app.set('trust proxy', this.trustProxy);
    if (configured) logger.info(`Trusting X-Forwarded-For from: ${configured}`);
  }

  private setupMiddleware(): void {
    this.applyTrustProxy();
    this.app.disable('x-powered-by');
    // Let's Encrypt HTTP-01 validation (acme.ts): public, before everything else
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || !answerChallenge(req.path, res)) next();
    });
    this.app.use(requestLogging);
    this.app.use(securityHeaders);
    this.app.use((_req: Request, res: Response, next: NextFunction) => {
      if (this.hsts) res.setHeader('Strict-Transport-Security', HSTS_HEADER);
      next();
    });
    // no cross-site form posts or fetches against cookie sessions (admin, portal, share links)
    this.app.use(sameOriginOnly);
    // WebDAV reads request bodies itself (file contents), so it comes before the body parsers
    this.app.use(WEBDAV_MOUNT, createWebdavHandler(this.db, {
      logActivity: (username, action, filePath, success, extra) => this.logActivity(username, action, filePath, success, undefined, extra),
    }));
    // backups can be large; everything else keeps the default 100 kB limit
    this.app.use('/api/backup/restore', express.json({ limit: '200mb' }));
    this.app.use(express.json());
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(cookieParser());

    // Serve static files from src directory (HTML, CSS, JS)
    this.app.use('/assets', express.static(path.join(__dirname, '../assets')));
  }

  private generateSessionId(): string {
    return newSessionToken();
  }

  private authenticateSession(req: Request): WebSession | null {
    return this.validSession(req.cookies?.sessionId, req.ip);
  }

  /**
   * The session for this id, if it is still valid: not expired, and its user
   * still exists, still has GUI access and may sign in from this address.
   * Invalid sessions are forgotten.
   */
  private validSession(sessionId: string | undefined, ip: string | undefined): WebSession | null {
    if (!sessionId) return null;
    const session = this.sessions.get(sessionId); // undefined once expired
    if (!session) return null;
    const user = this.db.getUser(session.username);
    if (!user || !user.guiEnabled) {
      this.sessions.delete(sessionId);
      return null;
    }
    if (!userIpAllowed(user, ip)) return null;
    return session;
  }

  /**
   * Who may open the live-events WebSocket: a signed-in session (cookie) that
   * does not still owe a password change, or a valid API token. Returns the
   * session id ("token:<hash>" for a token), or null to refuse.
   */
  private socketAuth(req: http.IncomingMessage): string | null {
    const ip = clientAddress(req, this.trustProxy);
    const auth = req.headers.authorization;
    if (auth && /^Bearer\s+/i.test(auth)) {
      const guard = getLoginGuard(this.db);
      if (guard.isBanned(ip)) return null;
      const username = authenticateToken(this.db, auth.replace(/^Bearer\s+/i, '').trim());
      const user = username ? this.db.getUser(username) : undefined;
      if (!user || !user.guiEnabled || !userIpAllowed(user, ip)) {
        guard.recordFailure(ip, 'API token');
        return null;
      }
      // re-checked on every sweep: a revoked or expired token loses its live connection
      return `token:${hashToken(auth.replace(/^Bearer\s+/i, '').trim())}`;
    }
    const id = cookieValue(req.headers.cookie, 'sessionId');
    const session = this.validSession(id, ip);
    return session && !session.mustChangePassword ? id! : null;
  }

  /**
   * Sign a user out of the web GUI everywhere (password reset, access revoked,
   * account deleted), optionally keeping one session (the one making the change).
   */
  dropSessions(username: string, exceptSessionId?: string): void {
    this.sessions.deleteForUser(username, exceptSessionId);
    this.closeOrphanedSockets();
  }

  /**
   * End all of a user's sign-ins, admin GUI and file portal (password reset or
   * changed, account deleted), optionally keeping one admin GUI session.
   */
  endSignIns(username: string, exceptSessionId?: string): void {
    endSignIns(this.db, username, { admin: exceptSessionId });
    this.closeOrphanedSockets();
  }

  private sweepSessions(): void {
    this.sessions.sweep();
    this.closeOrphanedSockets();
  }

  /** Close live connections whose session (or API token) has ended. */
  private closeOrphanedSockets(): void {
    this.wss.clients.forEach((client: any) => {
      const id: string = client.slightSessionId || '';
      const alive = id.startsWith('token:') ? this.tokenStillValid(id.slice('token:'.length)) : !!id && this.sessions.has(id);
      if (!alive) client.close(4401, 'Session ended');
    });
  }

  /** An API token (by its hash) that still exists, has not expired, and whose user still has GUI access. */
  private tokenStillValid(tokenHash: string): boolean {
    const row = this.db.findApiToken(tokenHash);
    if (!row || (row.expiresAt && Date.parse(row.expiresAt) <= Date.now())) return false;
    return !!this.db.getUser(row.username)?.guiEnabled;
  }

  private requireAuth(req: Request, res: Response, next: NextFunction): void {
    // Personal access tokens for scripts: "Authorization: Bearer sst_..."
    const auth = req.headers.authorization;
    if (auth && /^Bearer\s+/i.test(auth)) {
      const guard = getLoginGuard(this.db);
      const ip = req.ip;
      if (guard.isBanned(ip)) {
        res.status(429).json({ error: TOO_MANY_ATTEMPTS });
        return;
      }
      const username = authenticateToken(this.db, auth.replace(/^Bearer\s+/i, '').trim());
      const user = username ? this.db.getUser(username) : undefined;
      if (!user || !user.guiEnabled || !userIpAllowed(user, ip)) {
        guard.recordFailure(ip, 'API token');
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      if (isReadOnly(user) && !viewerMayCallApi(req.method, req.path)) {
        res.status(403).json({ error: READ_ONLY_ERROR });
        return;
      }
      (req as any).session = { username: user.username, createdAt: Date.now(), viaToken: true };
      next();
      return;
    }

    const session = this.authenticateSession(req);
    if (!session) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (session.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.has(req.path)) {
      res.status(403).json({ error: 'Password change required', requirePasswordChange: true });
      return;
    }
    if (isReadOnly(this.db.getUser(session.username)) && !viewerMayCallApi(req.method, req.path)) {
      res.status(403).json({ error: READ_ONLY_ERROR });
      return;
    }
    (req as any).session = session;
    next();
  }

  /**
   * Run a change to users' sign-in or access; the SFTP / FTP sessions of users
   * it changes are disconnected (ServerManager.applyAccessChange).
   */
  private accessChange<T>(usernames: string[] | 'all', change: () => T): T {
    const manager: any = this.serverManager;
    return typeof manager?.applyAccessChange === 'function' ? manager.applyAccessChange(usernames, change) : change();
  }

  /** Is this (already authenticated) request from a read-only user? */
  private viewerRequest(req: Request): boolean {
    const session = (req as any).session as WebSession | undefined;
    return !!session && isReadOnly(this.db.getUser(session.username));
  }

  private logActivity(username: string, action: string, path: string, success: boolean, listenerId?: number, extra: { bytes?: number; checksum?: string } = {}): void {
    const activity = {
      listenerId: listenerId || null, // not tied to a listener (0 would violate the foreign key)
      username,
      action,
      path,
      success,
      bytes: extra.bytes,
      checksum: extra.checksum,
      timestamp: new Date().toISOString()
    };
    this.db.logActivity(activity);
    this.broadcast({ type: 'activity', data: activity });
  }

  private setupRoutes(): void {
    // Health checks for load balancers, Docker and Kubernetes: no sign-in, no details
    // beyond counts. /healthz: the process and database answer. /readyz: also every
    // enabled listener is accepting connections.
    this.app.get('/healthz', (req: Request, res: Response) => {
      const report = this.metrics.health();
      res.status(report.checks.database ? 200 : 503).json({ status: report.checks.database ? 'ok' : 'unavailable' });
    });
    this.app.get('/readyz', (req: Request, res: Response) => {
      const report = this.metrics.health();
      res.status(report.status === 'ok' ? 200 : 503).json(report);
    });

    // Prometheus metrics: scrape with an API token (bearer_token / authorization in
    // prometheus.yml); any GUI user's token works, including read-only users
    this.app.get('/metrics', (req, res, next) => this.requireAuth(req, res, next), async (req: Request, res: Response) => {
      res.set('Content-Type', this.metrics.registry.contentType);
      res.send(await this.metrics.registry.metrics());
    });

    // Serve renderer.js
    this.app.get('/renderer.js', (req: Request, res: Response) => {
      const rendererPath = path.join(__dirname, 'renderer.js');
      let rendererJs = fs.readFileSync(rendererPath, 'utf-8');
      
      // Remove require('electron') statements for browser compatibility
      rendererJs = rendererJs.replace(/const\s*{\s*ipcRenderer\s*}\s*=\s*require\('electron'\);?\s*/g, '');
      // the browser always uses the REST shim (window.ipcRenderer)
      rendererJs = rendererJs.replace(/const ipcRenderer = \(window\.api && window\.api\.desktop\) \? window\.api : \(window\.ipcRenderer \|\| require\('electron'\)\.ipcRenderer\);/, 'const ipcRenderer = window.ipcRenderer;');
      rendererJs = rendererJs.replace(/const\s+\w+\s*=\s*require\('electron'\);?\s*/g, '');
      
      res.type('application/javascript');
      res.send(rendererJs);
    });

    // Login page
    this.app.get('/login', (req: Request, res: Response) => {
      let loginHtml = fs.readFileSync(path.join(__dirname, 'login.html'), 'utf-8');
      
      // Remove the require('electron') line and replace ipcRenderer usage
      loginHtml = loginHtml.replace(/const ipcRenderer = \(window\.api && window\.api\.desktop\) \? window\.api : \(window\.ipcRenderer \|\| require\('electron'\)\.ipcRenderer\);/, 'const ipcRenderer = window.ipcRenderer;');
      loginHtml = loginHtml.replace(/const\s*{\s*ipcRenderer\s*}\s*=\s*require\('electron'\);?\s*/g, '');
      
      // Replace window.close() calls
      loginHtml = loginHtml.replace(/window\.close\(\);?/g, 'window.location.href = \'/\';');
      
      res.send(this.injectWebAPI(loginHtml, false));
    });

    // Main GUI page
    this.app.get('/', (req: Request, res: Response) => {
      const session = this.authenticateSession(req);
      if (!session || session.mustChangePassword) {
        res.redirect('/login');
        return;
      }
      
      const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
      res.send(this.injectWebAPI(indexHtml, true));
    });

    // End-user file portal (separate sessions; never reaches the admin API)
    this.app.get('/files', (req: Request, res: Response) => {
      res.sendFile(path.join(__dirname, 'portal.html'));
    });
    registerPortalRoutes(this.app, this.db, {
      logActivity: (username, action, filePath, success, extra) => this.logActivity(username, action, filePath, success, undefined, extra),
      secureCookies: () => this.isHttps(),
    });
    // single sign-on (OpenID Connect) for the web GUI and the portal
    const portalSessions = new SessionStore(this.db, 'portal', PORTAL_SESSION_TTL_MS);
    registerOidcRoutes(this.app, this.db, {
      startSession: (target, user, res) => {
        const token = newSessionToken();
        if (target === 'portal') {
          portalSessions.create(token, { username: user.username, createdAt: Date.now(), mustChangePassword: false });
          res.cookie(PORTAL_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: this.isHttps(), maxAge: PORTAL_SESSION_TTL_MS, path: '/' });
        } else {
          this.sessions.create(token, { username: user.username, createdAt: Date.now(), mustChangePassword: false });
          res.cookie('sessionId', token, { httpOnly: true, secure: this.isHttps(), sameSite: 'lax', maxAge: SESSION_TTL_MS });
        }
      },
      logActivity: (username, action, detail, success) => this.logActivity(username, action, detail, success),
      secureCookies: () => this.isHttps(),
    });
    registerShareRoutes(this.app, this.db, {
      logActivity: (username, action, filePath, success, extra) => this.logActivity(username, action, filePath, success, undefined, extra),
      secureCookies: () => this.isHttps(),
    });

    // Authentication endpoints
    this.app.post('/api/login', async (req: Request, res: Response) => {
      const { username, password } = req.body;
      const guard = getLoginGuard(this.db);
      const ip = req.ip;
      if (guard.isBanned(ip)) {
        res.status(429).json({ error: TOO_MANY_ATTEMPTS });
        return;
      }
      
      logger.info('Login attempt:', { username, hasPassword: !!password });
      
      try {
        const user = this.db.getUser(username);
        logger.info('User found:', { username, exists: !!user, guiEnabled: user?.guiEnabled });
        
        if (!user) {
          // same work as a wrong password, so response times don't reveal which accounts exist
          await verifyPasswordHashAsync(timingDummyHash(), String(password || 'x'));
          this.logActivity(String(username), 'WEB_LOGIN_FAILED', 'User not found', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        // Password first: whether an account exists or has GUI access is only
        // revealed to someone who knows its password
        if (!password || !(await verifyUserPassword(this.db, user, password))) {
          this.logActivity(username, 'WEB_LOGIN_FAILED', 'Invalid credentials', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        if (!userIpAllowed(user, ip)) {
          this.logActivity(username, 'WEB_LOGIN_FAILED', 'IP not allowed', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        // Check if user has GUI access
        if (!user.guiEnabled) {
          this.logActivity(username, 'WEB_LOGIN_FAILED', 'GUI access not enabled', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(403).json({ error: 'GUI access not enabled for this user' });
          return;
        }

        // Second factor (TOTP) when the user has turned it on
        const second = checkSecondFactor(this.db, user, req.body.totp);
        if (second !== 'ok') {
          if (second === 'invalid') {
            this.logActivity(username, 'WEB_LOGIN_FAILED', 'Invalid two-factor code', false);
            guard.recordFailure(ip, 'Web GUI', username);
          }
          res.status(401).json({ error: second === 'required' ? 'Enter the code from your authenticator app' : 'Invalid two-factor code', requireTotp: true });
          return;
        }

        guard.recordSuccess(ip);

        // Create session
        const sessionId = this.generateSessionId();
        // directory users change their password in the directory, not here
        const mustChangePassword = !isDirectoryUser(user) && requiresPasswordChange(user, password);
        this.sessions.create(sessionId, {
          username: user.username,
          createdAt: Date.now(),
          mustChangePassword
        });

        res.cookie('sessionId', sessionId, {
          httpOnly: true,
          secure: this.isHttps(),
          sameSite: 'lax',
          maxAge: SESSION_TTL_MS
        });

        this.logActivity(username, 'WEB_LOGIN_SUCCESS', 'User logged in via web interface', true);
        logger.info('Login successful for user:', username);
        res.json(mustChangePassword
          ? { success: true, username: user.username, requirePasswordChange: true }
          : { success: true, username: user.username });
      } catch (error: any) {
        logger.error('Login error:', error);
        this.logActivity(username || 'unknown', 'WEB_LOGIN_ERROR', error.message, false);
        res.status(500).json({ error: 'Internal server error' });
      }
    });

    this.app.post('/api/logout', (req: Request, res: Response) => {
      const sessionId = req.cookies.sessionId;
      const session = this.authenticateSession(req);
      if (sessionId) {
        if (session) {
          this.logActivity(session.username, 'WEB_LOGOUT', 'User logged out from web interface', true);
        }
        this.sessions.delete(sessionId);
      }
      res.clearCookie('sessionId');
      res.json({ success: true });
    });

    // API endpoints (all require authentication)
    this.app.use('/api', (req: Request, res: Response, next: NextFunction) => this.requireAuth(req, res, next));

    // Change the signed-in user's password. While a change is forced the current
    // password was just verified at login; otherwise it must be supplied.
    this.app.post('/api/change-password', async (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const { newPassword, currentPassword } = req.body || {};

      if (isDirectoryUser(this.db.getUser(session.username))) {
        res.status(400).json({ error: 'Your password is managed by your organisation\'s directory' });
        return;
      }
      // guessing the current password with a stolen session counts like a failed sign-in
      const guard = getLoginGuard(this.db);
      if (guard.isBanned(req.ip)) {
        res.status(429).json({ error: TOO_MANY_ATTEMPTS });
        return;
      }
      if (!session.mustChangePassword && !(await this.db.checkPasswordAsync(session.username, String(currentPassword || '')))) {
        guard.recordFailure(req.ip, 'password change', session.username);
        res.status(401).json({ error: 'Current password is incorrect' });
        return;
      }
      const problem = validateNewPassword(newPassword);
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
      if (await this.db.checkPasswordAsync(session.username, newPassword)) {
        res.status(400).json({ error: 'The new password must be different from the current one' });
        return;
      }

      this.db.updateUser(session.username, { password: newPassword, mustChangePassword: false });
      session.mustChangePassword = false;
      // other sign-ins of this account end with the old password (all of them for a
      // change made with an API token, which has no session of its own to keep)
      if (!session.viaToken) {
        this.sessions.passwordChanged(req.cookies?.sessionId);
        this.endSignIns(session.username, req.cookies?.sessionId);
      } else {
        this.endSignIns(session.username);
      }
      this.logActivity(session.username, 'WEB_PASSWORD_CHANGED', 'Password changed via web interface', true);
      res.json({ success: true });
    });

    // Brute-force protection
    this.app.get('/api/security/bans', (req: Request, res: Response) => {
      res.json(getLoginGuard(this.db).listBans());
    });

    this.app.delete('/api/security/bans/:ip', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      getLoginGuard(this.db).unban(req.params.ip);
      this.logActivity(session.username, 'WEB_IP_UNBANNED', req.params.ip, true);
      res.json({ success: true });
    });

    this.app.get('/api/security/settings', (req: Request, res: Response) => {
      res.json(getLoginGuard(this.db).settings());
    });

    this.app.put('/api/security/settings', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        saveGuardSettings(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_SECURITY_SETTINGS_UPDATED', 'brute-force protection', true);
        res.json(getLoginGuard(this.db).settings());
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    // Directory (LDAP / Active Directory) sign-in
    this.app.get('/api/ldap', (req: Request, res: Response) => {
      res.json(publicLdapSettings(this.db));
    });

    this.app.put('/api/ldap', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        saveLdapSettings(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_LDAP_SETTINGS_UPDATED', 'directory sign-in', true);
        res.json(publicLdapSettings(this.db));
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/ldap/test', async (req: Request, res: Response) => {
      res.json(await testLdap(readLdapSettings(this.db), req.body?.username || undefined));
    });

    // Cloud storage connections (S3 / Azure Blob) for cloud virtual paths
    this.app.get('/api/storage', (req: Request, res: Response) => {
      res.json(listConnectionsForAdmin(this.db));
    });

    this.app.post('/api/storage', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const conn = saveConnection(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_STORAGE_CREATED', conn.name, true);
        res.status(201).json(conn);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.put('/api/storage/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const conn = saveConnection(this.db, req.body || {}, parseInt(req.params.id));
        this.logActivity(session.username, 'WEB_STORAGE_UPDATED', conn.name, true);
        res.json(conn);
      } catch (error: any) {
        res.status(error.message === 'Connection not found' ? 404 : 400).json({ error: error.message });
      }
    });

    this.app.delete('/api/storage/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const conn = deleteConnection(this.db, parseInt(req.params.id));
        this.logActivity(session.username, 'WEB_STORAGE_DELETED', conn.name, true);
        res.json({ success: true });
      } catch (error: any) {
        res.status(error.message === 'Connection not found' ? 404 : 409).json({ error: error.message });
      }
    });

    this.app.post('/api/storage/test', async (req: Request, res: Response) => {
      const { id, ...input } = req.body || {};
      res.json(await testConnectionInput(this.db, input, id));
    });

    // Update notifications
    this.app.get('/api/update', async (req: Request, res: Response) => {
      res.json(await checkForUpdate(this.db, APP_VERSION, { force: req.query.force === '1' }));
    });

    // Configuration backup / restore
    this.app.get('/api/backup', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const bundle = createBackup(this.db, APP_VERSION);
      this.logActivity(session.username, 'WEB_BACKUP_DOWNLOADED', 'configuration backup', true);
      res.attachment(`slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`);
      res.json(bundle);
    });

    // Scheduled backups to a folder on the server
    this.app.get('/api/backup/schedule', (req: Request, res: Response) => {
      res.json(readBackupSchedule(this.db));
    });
    this.app.put('/api/backup/schedule', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const schedule = saveBackupSchedule(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_BACKUP_SCHEDULE_CHANGED', schedule.enabled ? `every ${schedule.intervalHours} h, keep ${schedule.keep}` : 'off', true);
        res.json(schedule);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });
    this.app.post('/api/backup/schedule/run', (req: Request, res: Response) => {
      try {
        const result = runBackup(this.db, APP_VERSION);
        res.json({ success: true, ...result, schedule: readBackupSchedule(this.db) });
      } catch (error: any) {
        res.status(500).json({ error: `Backup failed: ${error.message}` });
      }
    });

    // the same, encrypted with a passphrase (POST so the passphrase is not in a URL)
    this.app.post('/api/backup', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : '';
        const bundle = exportBackup(this.db, APP_VERSION, passphrase || undefined);
        this.logActivity(session.username, 'WEB_BACKUP_DOWNLOADED', passphrase ? 'configuration backup (encrypted)' : 'configuration backup', true);
        res.attachment(`slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`);
        res.json(bundle);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/backup/restore', async (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        await this.serverManager.stopAllListeners();
        // body: the bundle itself, or { bundle, passphrase } for an encrypted one
        const wrapped = req.body && typeof req.body.bundle === 'object' && req.body.bundle !== null;
        const summary = await restoreBackup(this.db, wrapped ? req.body.bundle : req.body, wrapped ? req.body.passphrase : undefined);
        getQuotaManager(this.db).invalidate();
        await this.serverManager.startAllEnabledListeners();
        this.logActivity(session.username, 'WEB_BACKUP_RESTORED', `${summary.users} users, ${summary.listeners} listeners`, true);
        res.json({ success: true, ...summary });
      } catch (error: any) {
        await this.serverManager.startAllEnabledListeners().catch(() => undefined);
        res.status(400).json({ error: error.message, ...(error instanceof BackupPassphraseError ? { passphraseRequired: true } : {}) });
      }
    });

    // Recycle bin
    const trashView = (item: any) => { const { trashPath, ...rest } = item; return rest; };
    this.app.get('/api/trash', (req: Request, res: Response) => {
      res.json({ settings: recycleSettings(this.db), items: this.db.listTrashItems().map(trashView) });
    });

    this.app.put('/api/trash/settings', (req: Request, res: Response) => {
      try {
        saveRecycleSettings(this.db, req.body || {});
        res.json(recycleSettings(this.db));
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/trash/:id/restore', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const item = this.db.getTrashItem(parseInt(req.params.id));
      if (!item) {
        res.status(404).json({ error: 'Not in the recycle bin' });
        return;
      }
      try {
        restoreItem(this.db, item);
        getQuotaManager(this.db).invalidate(item.username);
        this.logActivity(session.username, 'WEB_TRASH_RESTORED', `${item.username}:${item.virtualPath}`, true);
        res.json({ success: true });
      } catch (error: any) {
        res.status(410).json({ error: error.message });
      }
    });

    this.app.delete('/api/trash/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const item = this.db.getTrashItem(parseInt(req.params.id));
      if (!item) {
        res.status(404).json({ error: 'Not in the recycle bin' });
        return;
      }
      purgeItem(this.db, item);
      this.logActivity(session.username, 'WEB_TRASH_PURGED', `${item.username}:${item.virtualPath}`, true);
      res.json({ success: true });
    });

    this.app.delete('/api/trash', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const items = this.db.listTrashItems();
      items.forEach(item => purgeItem(this.db, item));
      this.logActivity(session.username, 'WEB_TRASH_EMPTIED', `${items.length} item(s)`, true);
      res.json({ success: true, count: items.length });
    });

    // Audit export (syslog forwarding, upload checksums)
    this.app.get('/api/audit/settings', (req: Request, res: Response) => {
      res.json({ syslog: readSyslogSettings(this.db), checksumUploads: checksumsEnabled(this.db) });
    });

    this.app.put('/api/audit/settings', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        if (req.body?.syslog) saveSyslogSettings(this.db, req.body.syslog);
        if (req.body?.checksumUploads !== undefined) this.db.setSetting('checksumUploads', req.body.checksumUploads ? 'true' : 'false');
        this.logActivity(session.username, 'WEB_AUDIT_SETTINGS_UPDATED', 'audit export', true);
        res.json({ syslog: readSyslogSettings(this.db), checksumUploads: checksumsEnabled(this.db) });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/audit/test-syslog', async (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const forwarder = this.syslog ?? new SyslogForwarder(this.db);
      try {
        await forwarder.send(formatSyslog({ listenerId: null, username: session.username, action: 'SYSLOG_TEST', path: '/', success: true, timestamp: new Date().toISOString() }, readSyslogSettings(this.db).facility));
        res.json({ ok: true });
      } catch (error: any) {
        res.json({ ok: false, error: error.message });
      } finally {
        if (!this.syslog) forwarder.stop();
      }
    });

    // Webhooks
    // ── single sign-on (OpenID Connect) ──
    this.app.get('/api/oidc', (req: Request, res: Response) => {
      const settings = publicOidcSettings(this.db);
      res.json({ ...settings, redirectUri: callbackUrl(settings, req) });
    });

    this.app.put('/api/oidc', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const saved = saveOidcSettings(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_OIDC_SETTINGS_CHANGED', saved.issuer || '-', true);
        res.json({ ...saved, redirectUri: callbackUrl(saved, req) });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    // ── email notifications ──
    this.app.get('/api/email', (req: Request, res: Response) => {
      const settings: any = { ...publicSmtpSettings(this.db), lastResult: this.db.getSetting('smtpLastResult') || null };
      // recipients and the SMTP account are not for read-only viewers
      if (this.viewerRequest(req)) { settings.username = settings.username ? '…' : ''; settings.to = settings.to.map(() => '…'); }
      res.json(settings);
    });

    this.app.put('/api/email', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const saved = saveSmtpSettings(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_EMAIL_SETTINGS_CHANGED', saved.host || '-', true);
        res.json(saved);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/email/test', async (req: Request, res: Response) => {
      const notifier = this.email ?? new EmailNotifier(this.db);
      try {
        await notifier.test(req.body || {});
        res.json({ ok: true });
      } catch (error: any) {
        res.status(502).json({ ok: false, error: error.message });
      } finally {
        if (!this.email) await notifier.stop();
      }
    });

    // ── Let's Encrypt certificates ──
    this.app.get('/api/acme', (_req: Request, res: Response) => {
      res.json(describeAcme(this.db));
    });

    this.app.put('/api/acme', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const settings = saveAcmeSettings(this.db, req.body || {});
        this.logActivity(session.username, 'WEB_ACME_SETTINGS_CHANGED', settings.domains.join(', ') || '-', true);
        if (settings.enabled) void this.acme?.renewIfDue();
        res.json(describeAcme(this.db));
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/acme/issue', async (req: Request, res: Response) => {
      if (!this.acme) { res.status(503).json({ error: 'Certificates are managed by the process running the listeners' }); return; }
      try {
        await this.acme.issueNow();
        res.json(describeAcme(this.db));
      } catch (error: any) {
        res.status(502).json({ error: error.message, ...describeAcme(this.db) });
      }
    });

    // ── user groups ──
    this.app.get('/api/groups', (_req: Request, res: Response) => {
      res.json(groups.listGroups(this.db));
    });

    this.app.get('/api/groups/memberships', (_req: Request, res: Response) => {
      res.json(groups.groupNamesByUser(this.db));
    });

    this.app.get('/api/groups/:id', (req: Request, res: Response) => {
      const group = groups.describeGroup(this.db, parseInt(req.params.id));
      if (!group) { res.status(404).json({ error: 'Group not found' }); return; }
      res.json(group);
    });

    this.app.post('/api/groups', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const group = this.accessChange('all', () => groups.createGroup(this.db, req.body || {}));
        this.logActivity(session.username, 'WEB_GROUP_CREATED', group.name, true);
        res.status(201).json(group);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.put('/api/groups/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const id = parseInt(req.params.id);
      if (!this.db.getGroup(id)) { res.status(404).json({ error: 'Group not found' }); return; }
      try {
        const group = this.accessChange('all', () => groups.updateGroup(this.db, id, req.body || {}));
        this.logActivity(session.username, 'WEB_GROUP_UPDATED', group.name, true);
        res.json(group);
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/groups/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const id = parseInt(req.params.id);
      if (!this.db.getGroup(id)) { res.status(404).json({ error: 'Group not found' }); return; }
      const group = this.accessChange('all', () => groups.deleteGroup(this.db, id));
      this.logActivity(session.username, 'WEB_GROUP_DELETED', group.name, true);
      res.json({ success: true });
    });

    this.app.get('/api/webhooks', (req: Request, res: Response) => {
      const hooks = this.db.listWebhooks().map(describeWebhook);
      // a webhook URL is itself a credential (Slack / Teams): read-only users see only its host
      res.json(this.viewerRequest(req) ? hooks.map(h => ({ ...h, url: redactUrl(h.url) })) : hooks);
    });

    this.app.post('/api/webhooks', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const input = validateWebhookInput(req.body || {});
        const id = this.db.createWebhook({ format: 'json', enabled: true, ...input } as Webhook);
        this.logActivity(session.username, 'WEB_WEBHOOK_CREATED', input.name!, true);
        res.status(201).json(describeWebhook(this.db.getWebhook(id)!));
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.put('/api/webhooks/:id', (req: Request, res: Response) => {
      const id = parseInt(req.params.id);
      if (!this.db.getWebhook(id)) {
        res.status(404).json({ error: 'Webhook not found' });
        return;
      }
      try {
        this.db.updateWebhook(id, validateWebhookInput(req.body || {}, true));
        const hook = this.db.getWebhook(id)!;
        this.logActivity((req as any).session.username, 'WEB_WEBHOOK_UPDATED', hook.name, true);
        res.json(describeWebhook(hook));
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/webhooks/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const hook = this.db.getWebhook(parseInt(req.params.id));
      if (!hook) {
        res.status(404).json({ error: 'Webhook not found' });
        return;
      }
      this.db.deleteWebhook(hook.id!);
      this.logActivity(session.username, 'WEB_WEBHOOK_DELETED', hook.name, true);
      res.json({ success: true });
    });

    this.app.post('/api/webhooks/:id/test', async (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const hook = this.db.getWebhook(parseInt(req.params.id));
      if (!hook) {
        res.status(404).json({ error: 'Webhook not found' });
        return;
      }
      const dispatcher = this.webhooks ?? new WebhookDispatcher(this.db);
      try {
        res.json(await dispatcher.test(hook, session.username));
      } finally {
        if (!this.webhooks) dispatcher.stop();
      }
    });

    // Share links (admins see and can revoke everyone's)
    this.app.get('/api/shares', (req: Request, res: Response) => {
      const viewer = this.viewerRequest(req);
      // the link token grants access to the files: never shown to read-only users
      res.json(this.db.listShares().map(sh => viewer
        ? { ...describeShare({ ...sh, token: '' }), token: undefined, url: undefined }
        : describeShare(sh, shareUrl(req, sh.token))));
    });

    this.app.delete('/api/shares/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const share = this.db.getShare(parseInt(req.params.id));
      if (!share) {
        res.status(404).json({ error: 'Link not found' });
        return;
      }
      this.db.revokeShare(share.id!);
      this.logActivity(session.username, 'WEB_SHARE_REVOKED', `${share.owner}:${share.virtualPath}`, true);
      res.json({ success: true });
    });

    this.app.get('/api/server-identity', (req: Request, res: Response) => {
      res.json({ sshHostKeyFingerprint: hostKeyFingerprint() });
    });

    // Personal access tokens (for the signed-in user)
    this.app.get('/api/tokens', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      res.json(this.db.listApiTokens(session.username));
    });

    this.app.post('/api/tokens', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        const { token, info } = createApiToken(this.db, session.username, req.body?.name, req.body?.expiresInDays);
        this.logActivity(session.username, 'WEB_API_TOKEN_CREATED', info.name, true);
        res.status(201).json({ ...info, token });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/tokens/:id', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const token = this.db.listApiTokens(session.username).find(t => t.id === parseInt(req.params.id));
      if (!token) {
        res.status(404).json({ error: 'Token not found' });
        return;
      }
      this.db.deleteApiToken(token.id);
      this.closeOrphanedSockets(); // a live connection opened with it ends now
      this.logActivity(session.username, 'WEB_API_TOKEN_REVOKED', token.name, true);
      res.json({ success: true });
    });

    // Two-factor sign-in for the signed-in admin
    this.app.post('/api/2fa/setup', async (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      try {
        res.json(await beginTotpSetup(this.db, session.username));
      } catch (error: any) {
        if (!(error instanceof TotpAlreadyEnabledError)) throw error;
        res.status(409).json({ error: error.message });
      }
    });

    this.app.post('/api/2fa/enable', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      let confirmed: boolean;
      try {
        confirmed = confirmTotpSetup(this.db, session.username, req.body?.code);
      } catch (error: any) {
        if (!(error instanceof TotpAlreadyEnabledError)) throw error;
        res.status(409).json({ error: error.message });
        return;
      }
      if (!confirmed) {
        res.status(400).json({ error: 'That code is not valid. Check the time on your phone and try again.' });
        return;
      }
      this.logActivity(session.username, 'WEB_2FA_ENABLED', 'Two-factor sign-in enabled', true);
      res.json({ success: true });
    });

    this.app.post('/api/2fa/disable', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      if (!disableTotp(this.db, session.username, req.body?.code)) {
        res.status(400).json({ error: 'Invalid two-factor code' });
        return;
      }
      this.logActivity(session.username, 'WEB_2FA_DISABLED', 'Two-factor sign-in disabled', true);
      res.json({ success: true });
    });

    // Get authenticated user
    this.app.get('/api/user', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const user = this.db.getUser(session.username);
      res.json({ username: user?.username, totpEnabled: !!user?.totpEnabled, guiRole: guiRoleFrom(user?.guiRole) });
    });

    // Listeners
    this.app.get('/api/listeners', (req: Request, res: Response) => {
      const listeners = this.db.getAllListeners();
      res.json(listeners);
    });

    this.app.post('/api/listeners', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const { name, protocol, bindingIp, port, enabled, tlsMode } = req.body;
        const listener: Listener = {
          name,
          protocol,
          bindingIp,
          port,
          enabled,
          tlsMode
        };
        const id = this.db.createListener(listener);
        
        this.logActivity(session.username, 'WEB_LISTENER_CREATED', `Created ${protocol} listener '${name}' on ${bindingIp}:${port}`, true, id);
        
        if (enabled) {
          await this.serverManager.startListener(id);
        }
        
        res.json({ ...listener, id });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_CREATE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.put('/api/listeners/:id', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const id = parseInt(req.params.id);
        const { name, bindingIp, port, enabled, tlsMode } = req.body;
        
        const listener = this.db.getListener(id);
        if (!listener) {
          res.status(404).json({ error: 'Listener not found' });
          return;
        }

        this.db.updateListener(id, { name, bindingIp, port, enabled, tlsMode });
        this.logActivity(session.username, 'WEB_LISTENER_UPDATED', `Updated listener '${listener.name}'`, true, id);
        
        // Restart listener if running
        if (this.serverManager.isListenerRunning(id)) {
          await this.serverManager.restartListener(id);
        } else if (enabled) {
          await this.serverManager.startListener(id);
        }
        
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_UPDATE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/listeners/:id', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const id = parseInt(req.params.id);
        const listener = this.db.getListener(id);
        
        if (this.serverManager.isListenerRunning(id)) {
          await this.serverManager.stopListener(id);
        }
        
        this.db.deleteListener(id);
        this.logActivity(session.username, 'WEB_LISTENER_DELETED', `Deleted listener '${listener?.name}'`, true, id);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_DELETE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/listeners/:id/start', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const id = parseInt(req.params.id);
        const listener = this.db.getListener(id);
        await this.serverManager.startListener(id);
        this.logActivity(session.username, 'WEB_LISTENER_STARTED', `Started listener '${listener?.name}'`, true, id);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_START_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/listeners/:id/stop', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const id = parseInt(req.params.id);
        const listener = this.db.getListener(id);
        await this.serverManager.stopListener(id);
        this.logActivity(session.username, 'WEB_LISTENER_STOPPED', `Stopped listener '${listener?.name}'`, true, id);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_STOP_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.post('/api/listeners/:id/restart', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const id = parseInt(req.params.id);
        const listener = this.db.getListener(id);
        await this.serverManager.restartListener(id);
        this.logActivity(session.username, 'WEB_LISTENER_RESTARTED', `Restarted listener '${listener?.name}'`, true, id);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_LISTENER_RESTART_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    // Get listener statuses
    this.app.get('/api/listener-statuses', (req: Request, res: Response) => {
      const listeners = this.db.getAllListeners();
      const statuses = listeners.map(listener => ({
        listener: listener,
        running: this.serverManager.isListenerRunning(listener.id!)
      }));
      
      // Add Web GUI Server as a special listener
      statuses.push({
        listener: {
          id: -1,
          name: 'Web GUI Server',
          protocol: this.isHttps() ? 'HTTPS' : 'HTTP',
          port: this.port,
          bindingIp: '0.0.0.0',
          enabled: true,
          maxConnections: 100
        },
        running: true
      });
      
      res.json(statuses);
    });

    // Get specific listener
    this.app.get('/api/listeners/:id', (req: Request, res: Response) => {
      const id = parseInt(req.params.id);
      const listener = this.db.getListener(id);
      if (!listener) {
        res.status(404).json({ error: 'Listener not found' });
        return;
      }
      res.json(listener);
    });

    // Users
    this.app.get('/api/users', (req: Request, res: Response) => {
      res.json(this.db.getAllUsers().map(u => publicUser(u)));
    });

    this.app.get('/api/users/:username', (req: Request, res: Response) => {
      const username = req.params.username;
      const user = this.db.getUser(username);
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.json(publicUser(user));
    });

    this.app.get('/api/users/:username/usage', async (req: Request, res: Response) => {
      const user = this.db.getUser(req.params.username);
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.json(await getQuotaManager(this.db).usage(user));
    });

    this.app.get('/api/users/id/:userId/listeners', (req: Request, res: Response) => {
      const userId = parseInt(req.params.userId);
      const listenerIds = this.db.getUserListeners(userId);
      res.json(listenerIds);
    });

    this.app.post('/api/users', (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const { username, password, passwordEnabled, publicKey, guiEnabled, mustChangePassword, portalEnabled, allowedIps, quotaMb, uploadLimitKBps, downloadLimitKBps, authSource } = req.body;

        // DatabaseManager.createUser hashes the password itself
        const user: User = {
          username,
          password: password || '',
          passwordEnabled,
          publicKey: cleanAuthorizedKeys(publicKey),
          guiEnabled,
          mustChangePassword: !!mustChangePassword,
          portalEnabled: !!portalEnabled,
          allowedIps: cleanAllowedIps(allowedIps),
          quotaBytes: quotaFromMegabytes(quotaMb),
          uploadLimitKBps: limitFromForm(uploadLimitKBps),
          downloadLimitKBps: limitFromForm(downloadLimitKBps),
          authSource: authSource === 'ldap' ? 'ldap' : 'local',
          guiRole: guiRoleFrom(req.body.guiRole)
        };
        
        const id = this.db.createUser(user);
        this.logActivity(session.username, 'WEB_USER_CREATED', `Created user '${username}'`, true);
        
        const { password: _omit, ...safeUser } = user;
        res.json({ ...safeUser, id });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_USER_CREATE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.put('/api/users/:username', (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const username = req.params.username;
        const { password, passwordEnabled, publicKey, guiEnabled, mustChangePassword, portalEnabled, allowedIps, listeners, virtualPaths, permissions } = req.body;

        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }
        
        const updates: any = { passwordEnabled, publicKey, guiEnabled, mustChangePassword, portalEnabled };
        if (allowedIps !== undefined) updates.allowedIps = cleanAllowedIps(allowedIps);
        if (publicKey !== undefined) updates.publicKey = cleanAuthorizedKeys(publicKey);
        if (req.body.authSource !== undefined) updates.authSource = req.body.authSource === 'ldap' ? 'ldap' : 'local';
        if (req.body.guiRole !== undefined) updates.guiRole = guiRoleFrom(req.body.guiRole);
        if (req.body.uploadLimitKBps !== undefined) updates.uploadLimitKBps = limitFromForm(req.body.uploadLimitKBps);
        if (req.body.downloadLimitKBps !== undefined) updates.downloadLimitKBps = limitFromForm(req.body.downloadLimitKBps);
        if (req.body.quotaMb !== undefined) {
          updates.quotaBytes = quotaFromMegabytes(req.body.quotaMb);
          getQuotaManager(this.db).invalidate(username);
        }
        // Admins can reset (turn off) a user's two-factor sign-in, never turn it on for them
        if (req.body.totpEnabled === false) updates.totpEnabled = false;
        if (password) {
          // DatabaseManager.updateUser hashes the password itself
          updates.password = password;
        }
        
        // never demote / lock out the last administrator
        assertAdminRemains(this.db, username, Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined)));
        // SFTP / FTP sessions end when this changes the user's credentials or access
        this.accessChange([username], () => {
          this.db.updateUser(username, updates);
          // Optional: full access replacement, as sent by the GUI "Edit User" dialog
          if (Array.isArray(listeners) && Array.isArray(virtualPaths)) {
            this.db.replaceUserAccess(user.id!, listeners, virtualPaths, Array.isArray(permissions) ? permissions : []);
          }
        });
        // a reset password signs the user out everywhere (GUI and file portal), revoked GUI
        // access out of the GUI (never the admin's own session)
        if (password) this.endSignIns(username, req.cookies?.sessionId);
        else if (guiEnabled === false) this.dropSessions(username, req.cookies?.sessionId);


        this.logActivity(session.username, 'WEB_USER_UPDATED', `Updated user '${username}'`, true);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_USER_UPDATE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/users/:username', (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const username = req.params.username;
        assertAdminRemains(this.db, username, 'delete');
        this.accessChange([username], () => this.db.deleteUser(username));
        this.endSignIns(username);
        this.logActivity(session.username, 'WEB_USER_DELETED', `Deleted user '${username}'`, true);
        res.json({ success: true });
      } catch (error: any) {
        const session = (req as any).session as WebSession;
        this.logActivity(session.username, 'WEB_USER_DELETE_FAILED', error.message, false);
        res.status(400).json({ error: error.message });
      }
    });

    // User subscriptions
    this.app.get('/api/users/:username/subscriptions', (req: Request, res: Response) => {
      const username = req.params.username;
      const user = this.db.getUser(username);
      if (!user || !user.id) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      const listenerIds = this.db.getUserListeners(user.id);
      res.json(listenerIds);
    });

    this.app.post('/api/users/:username/subscriptions', (req: Request, res: Response) => {
      try {
        const username = req.params.username;
        const { listenerId } = req.body;
        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }
        this.accessChange([username], () => this.db.subscribeUserToListener(user.id!, listenerId));
        res.json({ success: true });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/users/:username/subscriptions/:listenerId', (req: Request, res: Response) => {
      try {
        const username = req.params.username;
        const listenerId = parseInt(req.params.listenerId);
        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }
        this.accessChange([username], () => this.db.unsubscribeUserFromListener(user.id!, listenerId));
        res.json({ success: true });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    // Virtual paths
    this.app.get('/api/users/:username/virtual-paths', (req: Request, res: Response) => {
      const username = req.params.username;
      const user = this.db.getUser(username);
      if (!user || !user.id) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      const virtualPaths = this.db.getVirtualPaths(user.id);
      res.json(virtualPaths);
    });

    this.app.post('/api/users/:username/virtual-paths', (req: Request, res: Response) => {
      try {
        const username = req.params.username;
        const virtualPath = req.body;
        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }
        virtualPath.userId = user.id;
        this.accessChange([username], () => this.db.addVirtualPath(virtualPath));
        res.json({ success: true });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.delete('/api/users/:username/virtual-paths/:id', (req: Request, res: Response) => {
      try {
        const id = parseInt(req.params.id);
        const owner = this.db.getUser(req.params.username);
        // only a folder of the user named in the URL
        if (!owner || !this.db.getVirtualPaths(owner.id!).some(vp => vp.id === id)) {
          res.status(404).json({ error: 'Virtual path not found' });
          return;
        }
        this.accessChange([owner.username], () => this.db.deleteVirtualPath(id));
        res.json({ success: true });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    // Activity logs
    this.app.get('/api/activity', (req: Request, res: Response) => {
      const requested = parseInt(String(req.query.limit ?? '100'), 10);
      const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 100;
      const activities = this.db.getRecentActivities(undefined, limit);
      res.json(activities);
    });

    this.app.delete('/api/activity', (req: Request, res: Response) => {
      try {
        const { beforeDate } = req.body || {};
        const count = beforeDate
          ? this.db.clearActivitiesByDate(beforeDate)
          : this.db.clearAllActivities();
        // clearing the log is itself logged, so it leaves a trace
        this.logActivity((req as any).session.username, 'WEB_ACTIVITY_LOG_CLEARED', `${beforeDate ? `before ${beforeDate}` : 'all'}: ${count} entr${count === 1 ? 'y' : 'ies'}`, true);
        res.json({ success: true, count });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    this.app.get('/api/activity/count', (req: Request, res: Response) => {
      res.json({ count: this.db.getActivityCount() });
    });

    this.app.get('/api/activity/old-stats', (req: Request, res: Response) => {
      const settings = this.db.getAllSettings();
      const retentionDays = parseInt((req.query.retentionDays as string) || settings.logRetentionDays || '30');
      res.json({ count: this.db.getOldLogsStats(retentionDays) });
    });

    this.app.post('/api/activity/cleanup', (req: Request, res: Response) => {
      const count = this.db.cleanupOldActivities();
      this.logActivity((req as any).session.username, 'WEB_ACTIVITY_LOG_CLEARED', `older than the retention period: ${count} entr${count === 1 ? 'y' : 'ies'}`, true);
      res.json({ success: true, count });
    });

    // Settings
    // Secrets (e.g. the LDAP bind password) are never returned here
    this.app.get('/api/settings', (req: Request, res: Response) => {
      res.json(publicSettings(this.db.getAllSettings()));
    });

    this.app.get('/api/settings/:key', (req: Request, res: Response) => {
      const key = req.params.key;
      res.json({ key, value: SECRET_SETTINGS.has(key) ? null : this.db.getSetting(key) ?? null });
    });

    this.app.put('/api/settings/:key', (req: Request, res: Response) => {
      const session = (req as any).session as WebSession;
      const value = req.body?.value;
      if (value === undefined || value === null) {
        res.status(400).json({ error: 'value is required' });
        return;
      }
      // only plain GUI settings; security settings have their own validated endpoints
      const problem = validateSetting(req.params.key, String(value));
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
      this.db.setSetting(req.params.key, String(value));
      if (req.params.key === 'trustProxy') this.applyTrustProxy();
      this.logActivity(session.username, 'WEB_SETTING_UPDATED', `${req.params.key}=${value}`, true);
      res.json({ success: true });
    });

    // Lookups by user id (used by the GUI "Edit User" dialog)
    this.app.get('/api/users/id/:userId/virtual-paths', (req: Request, res: Response) => {
      res.json(this.db.getVirtualPaths(parseInt(req.params.userId)));
    });

    this.app.get('/api/users/id/:userId/permissions/:listenerId', (req: Request, res: Response) => {
      const permission = this.db.getPermission(parseInt(req.params.userId), parseInt(req.params.listenerId));
      res.json(permission ?? null);
    });

    // Active sessions
    this.app.get('/api/sessions', (req: Request, res: Response) => {
      const sessions = this.serverManager.getActiveSessions();
      res.json(sessions);
    });

    this.app.delete('/api/sessions/:sessionId', async (req: Request, res: Response) => {
      try {
        const sessionId = req.params.sessionId;
        const success = this.serverManager.disconnectSession(sessionId);
        if (!success) {
          res.status(404).json({ error: 'Session not found' });
          return;
        }
        res.json({ success: true });
      } catch (error: any) {
        res.status(400).json({ error: error.message });
      }
    });

    // File browsing
    this.app.get('/api/files/browse', async (req: Request, res: Response) => {
      try {
        const username = req.query.username as string;
        const virtualPath = req.query.path as string || '/';
        
        if (!username) {
          res.status(400).json({ error: 'Username is required' });
          return;
        }

        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }

        const resolved = await resolveUserPathAsync(this.db.getEffectiveVirtualPaths(user.id), virtualPath);
        if (!resolved) {
          logger.warn(`File browse denied for ${username}: ${virtualPath}`);
          res.status(403).json({ error: 'No access to this path' });
          return;
        }
        const localPath = resolved.localPath;

        const cloud = cloudTarget(this.db, localPath);
        if (cloud) {
          const entries = await cloud.backend.list(cloud.key).catch((err: any) => {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
            throw err;
          });
          if (!entries) {
            res.status(404).json({ error: 'Path not found' });
            return;
          }
          res.json({ files: entries.map(e => ({ name: e.name, type: e.isDir ? 'directory' : 'file', size: e.size, modified: e.mtime })), currentPath: virtualPath });
          return;
        }

        // Check if path exists and list files (without blocking the event loop)
        const stat = await fs.promises.stat(localPath).catch(() => null);
        if (!stat) {
          res.status(404).json({ error: 'Path not found' });
          return;
        }
        if (!stat.isDirectory()) {
          res.status(400).json({ error: 'Path is not a directory' });
          return;
        }

        // vanished entries and links that lead out of the mapped folder are left out
        const root = path.resolve(resolved.virtualPath.localPath);
        const files = [];
        for (const name of await fs.promises.readdir(localPath)) {
          const fileStat = await statListedEntry(root, path.join(localPath, name));
          if (fileStat) files.push({ name, type: fileStat.isDirectory() ? 'directory' : 'file', size: fileStat.size, modified: fileStat.mtime });
        }

        res.json({ files, currentPath: virtualPath });
      } catch (error: any) {
        logger.error('File browse error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    this.app.get('/api/files/download', async (req: Request, res: Response) => {
      try {
        const session = (req as any).session as WebSession;
        const username = req.query.username as string;
        const filePath = req.query.path as string;
        if (!username || !filePath) {
          res.status(400).json({ error: 'username and path are required' });
          return;
        }

        const user = this.db.getUser(username);
        if (!user || !user.id) {
          res.status(404).json({ error: 'User not found' });
          return;
        }

        const resolved = await resolveUserPathAsync(this.db.getEffectiveVirtualPaths(user.id), filePath);
        if (!resolved) {
          res.status(403).json({ error: 'No access to this path' });
          return;
        }
        const cloud = cloudTarget(this.db, resolved.localPath);
        if (cloud) {
          const entry = await cloud.backend.stat(cloud.key);
          if (!entry || entry.isDir) {
            res.status(entry ? 400 : 404).json({ error: entry ? 'Path is a directory' : 'File not found' });
            return;
          }
          this.logActivity(session.username, 'WEB_FILE_DOWNLOAD', `${username}:${filePath}`, true);
          await sendCloudFile(res, cloud.backend, cloud.key, entry, null);
          return;
        }
        const fileStat = await fs.promises.stat(resolved.localPath).catch(() => null);
        if (!fileStat) {
          res.status(404).json({ error: 'File not found' });
          return;
        }
        if (fileStat.isDirectory()) {
          res.status(400).json({ error: 'Path is a directory' });
          return;
        }

        this.logActivity(session.username, 'WEB_FILE_DOWNLOAD', `${username}:${filePath}`, true);
        res.download(resolved.localPath, path.basename(resolved.localPath));
      } catch (error: any) {
        logger.error('File download error:', error);
        res.status(500).json({ error: error.message });
      }
    });
  }

  private setupWebSocket(): void {
    // The WebSocket server re-emits HTTP server errors (e.g. EADDRINUSE); without a
    // listener that would crash the process instead of rejecting start()
    this.wss.on('error', (error) => logger.error('WebSocket server error:', error));

    // Events are pushed by broadcast(); here we only tag the socket with its
    // session so it is closed when that session ends
    this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      (ws as any).slightSessionId = (req as any).slightSessionId || '';
      logger.info('WebSocket client connected');

      ws.on('close', () => {
        logger.info('WebSocket client disconnected');
      });

      ws.on('error', (error: any) => {
        logger.error('WebSocket error:', error);
      });
    });
  }

  private injectWebAPI(html: string, includeRenderer: boolean): string {
    // Inject web API compatibility layer
    const webAPIScript = `
    <script>
      // When the sign-in ends (logout, expiry, password changed elsewhere, user
      // deleted), go back to the login page instead of failing every refresh.
      (function () {
        const nativeFetch = window.fetch.bind(window);
        let leaving = false;
        window.fetch = async (input, init) => {
          const response = await nativeFetch(input, init);
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (response.status === 401 && location.pathname !== '/login' && /^(\\/|https?:\\/\\/[^/]+\\/)api\\//.test(url) && !/\\/api\\/(login|logout)\\b/.test(url)) {
            if (!leaving) {
              leaving = true;
              location.href = '/login';
            }
            return new Promise(() => {}); // the page is going away; callers never see an error
          }
          return response;
        };
      })();

      // Web API compatibility layer for Electron IPC
      async function api(method, url, body) {
        const response = await fetch(url, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          credentials: 'same-origin'
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error((data && data.error) || \`Request failed: \${method} \${url}\`);
        return data;
      }

      window.ipcRenderer = {
        async invoke(channel, ...args) {
          // Map Electron IPC channels to web API endpoints
          const channelMap = {
            'authenticate-user': async (username, password, totp) => {
              const response = await fetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password, totp }),
                credentials: 'same-origin'
              });
              if (!response.ok) {
                const error = await response.json();
                return { success: false, error: error.error || 'Login failed', requireTotp: !!error.requireTotp };
              }
              const result = await response.json();
              // Don't redirect here - return success and let the login page handle it
              return { success: true, ...result };
            },
            'login': async (data) => {
              const response = await fetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Login failed');
              }
              return response.json();
            },
            'logout': async () => {
              const response = await fetch('/api/logout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
              });
              if (!response.ok) throw new Error('Logout failed');
              const result = await response.json();
              // Electron closes the window on logout; in a browser go back to the login page
              window.location.href = '/login';
              return result;
            },
            'set-first-login-password': async (newPassword) => {
              const response = await fetch('/api/change-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ newPassword }),
                credentials: 'same-origin'
              });
              const result = await response.json().catch(() => ({}));
              return response.ok ? { success: true } : { success: false, error: result.error || 'Password change failed' };
            },
            'get-authenticated-user': async () => {
              const response = await fetch('/api/user');
              if (!response.ok) throw new Error('Failed to get user');
              return response.json();
            },
            'get-listeners': async () => {
              const response = await fetch('/api/listeners');
              if (!response.ok) throw new Error('Failed to get listeners');
              return response.json();
            },
            'create-listener': async (data) => {
              const response = await fetch('/api/listeners', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to create listener');
              }
              return response.json();
            },
            'update-listener': async (idOrData, updates) => {
              // Electron signature is (id, updates); also accept a single object with an id
              const id = typeof idOrData === 'object' ? idOrData.id : idOrData;
              const body = typeof idOrData === 'object' ? idOrData : updates;
              const response = await fetch(\`/api/listeners/\${id}\`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to update listener');
              }
              return response.json();
            },
            'delete-listener': async (id) => {
              const response = await fetch(\`/api/listeners/\${id}\`, {
                method: 'DELETE'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to delete listener');
              }
              return response.json();
            },
            'start-listener': async (id) => {
              const response = await fetch(\`/api/listeners/\${id}/start\`, {
                method: 'POST'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to start listener');
              }
              return response.json();
            },
            'stop-listener': async (id) => {
              const response = await fetch(\`/api/listeners/\${id}/stop\`, {
                method: 'POST'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to stop listener');
              }
              return response.json();
            },
            'restart-listener': async (id) => {
              const response = await fetch(\`/api/listeners/\${id}/restart\`, {
                method: 'POST'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to restart listener');
              }
              return response.json();
            },
            'get-users': async () => {
              const response = await fetch('/api/users');
              if (!response.ok) throw new Error('Failed to get users');
              return response.json();
            },
            'create-user': async (data) => {
              const response = await fetch('/api/users', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to create user');
              }
              return response.json();
            },
            'update-user': async (usernameOrData, updates, listeners, virtualPaths, permissions) => {
              // Electron signature is (username, updates, listeners, virtualPaths, permissions)
              const isObject = typeof usernameOrData === 'object';
              const username = isObject ? usernameOrData.username : usernameOrData;
              const body = isObject ? usernameOrData : { ...updates, listeners, virtualPaths, permissions };
              const response = await fetch(\`/api/users/\${encodeURIComponent(username)}\`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to update user');
              }
              return response.json();
            },
            'delete-user': async (username) => {
              const response = await fetch(\`/api/users/\${username}\`, {
                method: 'DELETE'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to delete user');
              }
              return response.json();
            },
            'get-user-subscriptions': async (username) => {
              const response = await fetch(\`/api/users/\${username}/subscriptions\`);
              if (!response.ok) throw new Error('Failed to get subscriptions');
              return response.json();
            },
            'subscribe-user': async (data) => {
              const response = await fetch(\`/api/users/\${data.username}/subscriptions\`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ listenerId: data.listenerId })
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to subscribe user');
              }
              return response.json();
            },
            'unsubscribe-user': async (data) => {
              const response = await fetch(\`/api/users/\${data.username}/subscriptions/\${data.listenerId}\`, {
                method: 'DELETE'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to unsubscribe user');
              }
              return response.json();
            },
            'get-user-virtual-paths': async (username) => {
              const response = await fetch(\`/api/users/\${username}/virtual-paths\`);
              if (!response.ok) throw new Error('Failed to get virtual paths');
              return response.json();
            },
            'add-virtual-path': async (data) => {
              const response = await fetch(\`/api/users/\${data.username}/virtual-paths\`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data.virtualPath)
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to add virtual path');
              }
              return response.json();
            },
            'remove-virtual-path': async (data) => {
              const response = await fetch(\`/api/users/\${data.username}/virtual-paths/\${data.index}\`, {
                method: 'DELETE'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to remove virtual path');
              }
              return response.json();
            },
            'get-activities': async (limit) => {
              const url = limit ? \`/api/activity?limit=\${limit}\` : '/api/activity';
              const response = await fetch(url);
              if (!response.ok) throw new Error('Failed to get activities');
              return response.json();
            },
            'clear-activities': async (beforeDate) => {
              const response = await fetch('/api/activity', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ beforeDate })
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to clear activities');
              }
              return response.json();
            },
            'get-active-sessions': async () => {
              const response = await fetch('/api/sessions');
              if (!response.ok) throw new Error('Failed to get sessions');
              return response.json();
            },
            'disconnect-session': async (sessionId) => {
              const response = await fetch(\`/api/sessions/\${sessionId}\`, {
                method: 'DELETE'
              });
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to disconnect session');
              }
              return response.json();
            },
            'get-all-listener-statuses': async () => {
              const response = await fetch('/api/listener-statuses');
              if (!response.ok) throw new Error('Failed to get listener statuses');
              return response.json();
            },
            'get-recent-activities': async (listenerId, limit) => {
              const params = new URLSearchParams();
              if (limit) params.append('limit', limit.toString());
              const url = '/api/activity' + (params.toString() ? '?' + params.toString() : '');
              const response = await fetch(url);
              if (!response.ok) throw new Error('Failed to get activities');
              return response.json();
            },
            'get-all-users': async () => {
              const response = await fetch('/api/users');
              if (!response.ok) throw new Error('Failed to get users');
              return response.json();
            },
            'get-all-listeners': async () => {
              const response = await fetch('/api/listeners');
              if (!response.ok) throw new Error('Failed to get listeners');
              return response.json();
            },
            'get-listener': async (id) => {
              const response = await fetch(\`/api/listeners/\${id}\`);
              if (!response.ok) throw new Error('Failed to get listener');
              return response.json();
            },
            'get-user-usage': (username) => api('GET', \`/api/users/\${encodeURIComponent(username)}/usage\`),
            'get-user': async (username) => {
              const response = await fetch(\`/api/users/\${username}\`);
              if (!response.ok) throw new Error('Failed to get user');
              return response.json();
            },
            'get-user-listeners': async (userId) => {
              const response = await fetch(\`/api/users/id/\${userId}/listeners\`);
              if (!response.ok) throw new Error('Failed to get user listeners');
              return response.json();
            },
            'get-web-server-status': async () => {
              // In web mode, the server is always running
              return { running: true, port: window.location.port || 3000, https: window.location.protocol === 'https:' };
            },
            'start-web-server': async () => {
              // Already running in web mode
              return { success: true, message: 'Already running' };
            },
            'stop-web-server': async () => {
              // Can't stop from web interface
              return { success: false, error: 'Cannot stop web server from web interface' };
            },
            // The Windows service is managed from the desktop app only (this page may be served by it)
            'get-service-status': async () => ({ state: 'unsupported', webPort: Number(window.location.port) || 3000, url: null }),
            'install-service': async () => { throw new Error('Manage the Windows service from the desktop app'); },
            'uninstall-service': async () => { throw new Error('Manage the Windows service from the desktop app'); },
            'start-service': async () => { throw new Error('Manage the Windows service from the desktop app'); },
            'stop-service': async () => { throw new Error('Manage the Windows service from the desktop app'); },
            'restart-service': async () => { throw new Error('Manage the Windows service from the desktop app'); },
            'browse-files': async (username, path) => {
              const response = await fetch(\`/api/files/browse?username=\${encodeURIComponent(username)}&path=\${encodeURIComponent(path)}\`);
              if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to browse files');
              }
              return response.json();
            },
            'download-file': async (username, filePath) => {
              const url = \`/api/files/download?username=\${encodeURIComponent(username)}&path=\${encodeURIComponent(filePath)}\`;
              const response = await fetch(url, { method: 'HEAD' });
              if (!response.ok) throw new Error('Failed to download file');
              const link = document.createElement('a');
              link.href = url;
              link.download = filePath.split('/').pop();
              document.body.appendChild(link);
              link.click();
              link.remove();
              return { success: true, savedPath: 'your browser downloads folder' };
            },
            'get-server-identity': () => api('GET', '/api/server-identity'),
            'get-shares': () => api('GET', '/api/shares'),
            'get-ip-bans': () => api('GET', '/api/security/bans'),
            'unban-ip': (ip) => api('DELETE', \`/api/security/bans/\${encodeURIComponent(ip)}\`),
            'get-security-settings': () => api('GET', '/api/security/settings'),
            'set-security-settings': (settings) => api('PUT', '/api/security/settings', settings),
            'totp-setup': () => api('POST', '/api/2fa/setup'),
            'totp-enable': (code) => api('POST', '/api/2fa/enable', { code }),
            'totp-disable': (code) => api('POST', '/api/2fa/disable', { code }),
            'get-audit-settings': () => api('GET', '/api/audit/settings'),
            'set-audit-settings': (settings) => api('PUT', '/api/audit/settings', settings),
            'test-syslog': () => api('POST', '/api/audit/test-syslog'),
            'get-trash': () => api('GET', '/api/trash'),
            'set-trash-settings': (settings) => api('PUT', '/api/trash/settings', settings),
            'restore-trash-item': (id) => api('POST', \`/api/trash/\${id}/restore\`),
            'purge-trash-item': (id) => api('DELETE', \`/api/trash/\${id}\`),
            'empty-trash': () => api('DELETE', '/api/trash'),
            'get-api-tokens': () => api('GET', '/api/tokens'),
            'create-api-token': (name, expiresInDays) => api('POST', '/api/tokens', { name, expiresInDays }),
            'revoke-api-token': (id) => api('DELETE', \`/api/tokens/\${id}\`),
            'export-backup': async (passphrase) => {
              const bundle = await api('POST', '/api/backup', { passphrase: passphrase || '' });
              const link = document.createElement('a');
              link.href = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
              link.download = \`slightsftp-backup-\${String(bundle.createdAt || '').slice(0, 10)}.json\`;
              document.body.appendChild(link);
              link.click();
              link.remove();
              setTimeout(() => URL.revokeObjectURL(link.href), 10000);
              return { success: true, encrypted: !!passphrase };
            },
            'import-backup': (passphrase) => new Promise((resolve, reject) => {
              const input = document.createElement('input');
              input.type = 'file';
              input.accept = '.json,application/json';
              input.onchange = async () => {
                const file = input.files && input.files[0];
                if (!file) return resolve({ cancelled: true });
                try {
                  resolve(await api('POST', '/api/backup/restore', { bundle: JSON.parse(await file.text()), passphrase: passphrase || '' }));
                } catch (err) { reject(err); }
              };
              input.click();
            }),
            'get-backup-schedule': () => api('GET', '/api/backup/schedule'),
            'set-backup-schedule': (schedule) => api('PUT', '/api/backup/schedule', schedule),
            'run-backup-now': () => api('POST', '/api/backup/schedule/run'),
            'get-ldap-settings': () => api('GET', '/api/ldap'),
            'set-ldap-settings': (settings) => api('PUT', '/api/ldap', settings),
            'test-ldap': (username) => api('POST', '/api/ldap/test', { username }),
            'check-for-update': () => api('GET', '/api/update'),
            'open-external': async (url) => { window.open(url, '_blank', 'noopener'); return true; },
            'get-storage-connections': () => api('GET', '/api/storage'),
            'create-storage-connection': (input) => api('POST', '/api/storage', input),
            'update-storage-connection': (id, input) => api('PUT', \`/api/storage/\${id}\`, input),
            'delete-storage-connection': (id) => api('DELETE', \`/api/storage/\${id}\`),
            'test-storage-connection': (input, id) => api('POST', '/api/storage/test', { ...input, id }),
            'get-oidc-settings': () => api('GET', '/api/oidc'),
            'set-oidc-settings': (settings) => api('PUT', '/api/oidc', settings),
            'get-email-settings': () => api('GET', '/api/email'),
            'set-email-settings': (settings) => api('PUT', '/api/email', settings),
            'test-email': (settings) => api('POST', '/api/email/test', settings),
            'get-acme': () => api('GET', '/api/acme'),
            'set-acme': (settings) => api('PUT', '/api/acme', settings),
            'issue-acme-certificate': () => api('POST', '/api/acme/issue'),
            'get-groups': () => api('GET', '/api/groups'),
            'get-group': (id) => api('GET', \`/api/groups/\${id}\`),
            'get-group-memberships': () => api('GET', '/api/groups/memberships'),
            'create-group': (group) => api('POST', '/api/groups', group),
            'update-group': (id, group) => api('PUT', \`/api/groups/\${id}\`, group),
            'delete-group': (id) => api('DELETE', \`/api/groups/\${id}\`),
            'get-webhooks': () => api('GET', '/api/webhooks'),
            'create-webhook': (hook) => api('POST', '/api/webhooks', hook),
            'update-webhook': (id, hook) => api('PUT', \`/api/webhooks/\${id}\`, hook),
            'delete-webhook': (id) => api('DELETE', \`/api/webhooks/\${id}\`),
            'test-webhook': (id) => api('POST', \`/api/webhooks/\${id}/test\`),
            'revoke-share': (id) => api('DELETE', \`/api/shares/\${id}\`),
            'get-virtual-paths': (userId) => api('GET', \`/api/users/id/\${userId}/virtual-paths\`),
            'get-permission': (userId, listenerId) => api('GET', \`/api/users/id/\${userId}/permissions/\${listenerId}\`),
            'get-listener-status': async (id) => {
              const statuses = await api('GET', '/api/listener-statuses');
              const status = statuses.find(s => s.listener.id === id);
              return { running: !!(status && status.running), listener: status && status.listener };
            },
            'get-activity-count': async () => (await api('GET', '/api/activity/count')).count,
            'clear-all-activities': () => api('DELETE', '/api/activity', {}),
            'clear-activities-by-date': (beforeDate) => api('DELETE', '/api/activity', { beforeDate }),
            'get-old-logs-stats': (retentionDays) => api('GET', \`/api/activity/old-stats?retentionDays=\${encodeURIComponent(retentionDays)}\`),
            'cleanup-old-activities': () => api('POST', '/api/activity/cleanup'),
            'get-all-settings': () => api('GET', '/api/settings'),
            'get-setting': async (key) => (await api('GET', \`/api/settings/\${encodeURIComponent(key)}\`)).value,
            'set-setting': (key, value) => api('PUT', \`/api/settings/\${encodeURIComponent(key)}\`, { value }),
            'save-activity-log': async (csvContent) => {
              const blob = new Blob([csvContent], { type: 'text/csv' });
              const link = document.createElement('a');
              link.href = URL.createObjectURL(blob);
              link.download = \`activity-log-\${new Date().toISOString().split('T')[0]}.csv\`;
              document.body.appendChild(link);
              link.click();
              link.remove();
              setTimeout(() => URL.revokeObjectURL(link.href), 1000);
              return { success: true };
            },
            'select-directory': async () => {
              // No native folder picker in a browser: ask for a server-side path instead
              const value = window.prompt('Enter the server-side folder path:');
              return value ? value.trim() : null;
            }
          };
          
          if (channelMap[channel]) {
            return channelMap[channel](...args);
          }
          
          throw new Error(\`Unknown IPC channel: \${channel}\`);
        },
        
        on(channel, callback) {
          // WebSocket connection for real-time events
          if (!window.wsConnection) {
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            window.wsConnection = new WebSocket(protocol + '//' + window.location.host);
            
            window.wsConnection.onmessage = (event) => {
              const message = JSON.parse(event.data);
              if (window.wsHandlers && window.wsHandlers[message.type]) {
                window.wsHandlers[message.type].forEach(handler => handler(null, message.data));
              }
            };
            
            window.wsConnection.onerror = (error) => {
              console.warn('WebSocket error:', error);
            };
            
            window.wsConnection.onclose = () => {
              console.debug('WebSocket connection closed');
              // Attempt to reconnect after 5 seconds
              setTimeout(() => {
                window.wsConnection = null;
                if (window.wsHandlers) {
                  // Re-register handlers
                  Object.keys(window.wsHandlers).forEach(ch => {
                    window.ipcRenderer.on(ch, window.wsHandlers[ch][0]);
                  });
                }
              }, 5000);
            };
          }
          
          if (!window.wsHandlers) {
            window.wsHandlers = {};
          }
          if (!window.wsHandlers[channel]) {
            window.wsHandlers[channel] = [];
          }
          window.wsHandlers[channel].push(callback);
        }
      };
      
      // Mock dialog for web - browser dialogs don't need electron
      if (typeof window.electron === 'undefined') {
        window.electron = {
          dialog: {
            showOpenDialog: async (options) => {
              alert('File browser not available in web version. Please type the path manually.');
              return { canceled: true, filePaths: [] };
            }
          }
        };
      }
    </script>
    `;

    // Replace renderer.js script tag if needed
    if (includeRenderer) {
      html = html.replace('<script src="renderer.js"></script>', 
        webAPIScript + '<script src="/renderer.js"></script>');
    } else {
      html = html.replace('</head>', webAPIScript + '</head>');
    }

    return html;
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        logger.error(`Web GUI server failed to start on port ${this.port}:`, err);
        reject(err);
      };
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', onError);
        logger.info(`🌐 Web GUI server started on ${this.getUrl()}`);
        resolve();
      });
    });
  }

  getPort(): number {
    return this.port;
  }

  /** Use a renewed certificate for new connections (HTTPS only; no restart). */
  updateCertificate(tls: { key: string; cert: string }): boolean {
    if (!this.tls || !(this.server instanceof https.Server)) return false;
    this.tls = tls;
    this.server.setSecureContext({ key: tls.key, cert: tls.cert, ...tlsServerOptions(this.db) });
    this.hsts = shouldSendHsts(tls); // e.g. Let's Encrypt replacing the self-signed certificate
    return true;
  }

  isHttps(): boolean {
    return !!this.tls;
  }

  getUrl(host?: string): string {
    const name = host || (this.host && !['0.0.0.0', '::'].includes(this.host) ? this.host : 'localhost');
    return `${this.isHttps() ? 'https' : 'http'}://${name.includes(':') ? `[${name}]` : name}:${this.port}`;
  }

  /** whether responses carry HSTS (HTTPS with a trusted certificate) */
  sendsHsts(): boolean {
    return this.hsts;
  }

  getApp(): express.Application {
    return this.app;
  }

  async stop(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.metrics.stop();
    if (typeof (this.serverManager as any)?.off === 'function') {
      this.serverManager.off('activity', this.onServerActivity);
      this.serverManager.off('listener-started', this.onListenerStarted);
      this.serverManager.off('listener-stopped', this.onListenerStopped);
    }
    for (const client of this.wss.clients) {
      client.terminate();
    }
    return new Promise((resolve, reject) => {
      this.wss.close(() => {
        // idle keep-alive connections would hold close() open; busy ones get 3 s
        const force = setTimeout(() => (this.server as any).closeAllConnections?.(), 3000);
        force.unref();
        (this.server as any).closeIdleConnections?.();
        this.server.close((err?: Error) => {
          clearTimeout(force);
          if (err) {
            reject(err);
          } else {
            logger.info('Web GUI server stopped');
            resolve();
          }
        });
      });
    });
  }
}
