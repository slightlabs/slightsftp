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
import logger, { requestContext } from './logger';
import { requiresPasswordChange, validateNewPassword } from './password';
import { PORTAL_COOKIE, PORTAL_SESSION_TTL_MS, registerPortalRoutes } from './portal';
import { getLoginGuard, TOO_MANY_ATTEMPTS, userIpAllowed } from './login-guard';
import { registerShareRoutes, shareUrl } from './shares';
import { WebhookDispatcher } from './webhooks';
import { checkSecondFactor } from './two-factor';
import { SyslogForwarder } from './syslog';
import { authenticateToken, hashToken } from './api-tokens';
import { BackupPassphraseError } from './backup';
import { SessionStore, endSignIns, newSessionToken } from './sessions';
import { Metrics } from './metrics';
import { tlsServerOptions } from './crypto-policy';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { sendCloudFile } from './cloud-storage';
import { HSTS_HEADER, cleanBindAddress, cleanTrustProxy, clientAddress, sameOriginOnly, securityHeaders, shouldSendHsts, trustFunction } from './http-security';
import { isReadOnly, READ_ONLY_ERROR, viewerMayCallApi } from './gui-roles';
import { Actor, AdminService, AuditEntry } from './admin-service';
import { BadRequestError, NotFoundError, ServiceError } from './service-errors';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import { WEBDAV_MOUNT, createWebdavHandler } from './webdav';
import { AcmeManager, answerChallenge } from './acme';
import { EmailNotifier } from './email-notify';
import { callbackUrl, registerOidcRoutes } from './oidc';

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
  private admin: AdminService;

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
    this.admin = new AdminService({
      db,
      serverManager,
      appVersion: APP_VERSION,
      audit: entry => this.recordActivity(entry),
      endSignIns: (username, keep) => this.endSignIns(username, keep),
      endGuiSessions: (username, keep) => this.dropSessions(username, keep),
      tokenRevoked: () => this.closeEndedConnections(),
      settingChanged: key => { if (key === 'trustProxy') this.applyTrustProxy(); },
      webhooks: this.webhooks,
      syslog: this.syslog,
      acme: this.acme,
      email: this.email,
    });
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
    this.closeEndedConnections();
  }

  /**
   * End all of a user's sign-ins, admin GUI and file portal (password reset or
   * changed, account deleted), optionally keeping one admin GUI session.
   */
  endSignIns(username: string, exceptSessionId?: string): void {
    endSignIns(this.db, username, { admin: exceptSessionId });
    this.closeEndedConnections();
  }

  private sweepSessions(): void {
    this.sessions.sweep();
    this.closeEndedConnections();
  }

  /** Close live connections whose session (or API token) has ended. */
  closeEndedConnections(): void {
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

  private logActivity(username: string, action: string, path: string, success: boolean, listenerId?: number, extra: { bytes?: number; checksum?: string } = {}): void {
    this.recordActivity({
      listenerId: listenerId || null, // not tied to a listener (0 would violate the foreign key)
      username,
      action,
      path,
      success,
      bytes: extra.bytes,
      checksum: extra.checksum,
      timestamp: new Date().toISOString()
    });
  }

  /** Store an activity and push it to the live dashboards. */
  private recordActivity(activity: AuditEntry): void {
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

    // Everything below is a thin wrapper over the admin service (admin-service.ts),
    // which the desktop app uses too: the rules and the audit trail live there.
    const api = this.app;
    const run = this.run.bind(this);
    const id = (req: Request, name = 'id') => parseInt(req.params[name]);

    // Brute-force protection
    api.get('/api/security/bans', run(() => this.admin.listBans()));
    api.delete('/api/security/bans/:ip', run((req, actor) => this.admin.unban(actor, req.params.ip)));
    api.get('/api/security/settings', run(() => this.admin.guardSettings()));
    api.put('/api/security/settings', run((req, actor) => this.admin.saveGuardSettings(actor, req.body)));

    // Directory (LDAP / Active Directory) sign-in
    api.get('/api/ldap', run(() => this.admin.ldapSettings()));
    api.put('/api/ldap', run((req, actor) => this.admin.saveLdapSettings(actor, req.body)));
    api.post('/api/ldap/test', run((req, actor) => this.admin.testLdap(actor, req.body?.username || undefined)));

    // Cloud storage connections (S3 / Azure Blob) for cloud virtual paths
    api.get('/api/storage', run(() => this.admin.storageConnections()));
    api.post('/api/storage', run((req, actor) => this.admin.createStorage(actor, req.body), 201));
    api.put('/api/storage/:id', run((req, actor) => this.admin.updateStorage(actor, id(req), req.body)));
    api.delete('/api/storage/:id', run((req, actor) => this.admin.deleteStorage(actor, id(req))));
    api.post('/api/storage/test', run((req, actor) => {
      const { id: connectionId, ...input } = req.body || {};
      return this.admin.testStorage(actor, input, connectionId);
    }));

    // Update notifications
    api.get('/api/update', run(req => this.admin.checkForUpdate(req.query.force === '1')));

    // Configuration backup (GET plain; POST with an optional passphrase, kept out of URLs)
    const sendBackup = (req: Request, res: Response, actor: Actor, passphrase?: string) => {
      const bundle = this.admin.exportBackup(actor, passphrase);
      this.admin.audit(actor, 'BACKUP_DOWNLOADED', passphrase ? 'configuration backup (encrypted)' : 'configuration backup');
      res.attachment(`slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`);
      res.json(bundle);
    };
    api.get('/api/backup', run((req, actor, res) => sendBackup(req, res, actor)));
    api.post('/api/backup', run((req, actor, res) => sendBackup(req, res, actor, typeof req.body?.passphrase === 'string' ? req.body.passphrase : '')));
    api.post('/api/backup/restore', run(async (req, actor) => {
      // body: the bundle itself, or { bundle, passphrase } for an encrypted one
      const wrapped = req.body && typeof req.body.bundle === 'object' && req.body.bundle !== null;
      try {
        return await this.admin.restoreBackup(actor, wrapped ? req.body.bundle : req.body, wrapped ? req.body.passphrase : undefined);
      } catch (error: any) {
        if (error instanceof BackupPassphraseError) throw new ServiceError(error.message, 400, { passphraseRequired: true });
        throw error;
      }
    }));

    // Scheduled backups to a folder on the server
    api.get('/api/backup/schedule', run(() => this.admin.backupSchedule()));
    api.put('/api/backup/schedule', run((req, actor) => this.admin.saveBackupSchedule(actor, req.body)));
    api.post('/api/backup/schedule/run', run((req, actor) => {
      try {
        return this.admin.runBackupNow(actor);
      } catch (error: any) {
        if (error instanceof ServiceError) throw error;
        throw new ServiceError(`Backup failed: ${error.message}`, 500);
      }
    }));

    // Recycle bin
    api.get('/api/trash', run(() => this.admin.trash()));
    api.put('/api/trash/settings', run((req, actor) => this.admin.saveTrashSettings(actor, req.body)));
    api.post('/api/trash/:id/restore', run((req, actor) => this.admin.restoreTrashItem(actor, id(req))));
    api.delete('/api/trash/:id', run((req, actor) => this.admin.purgeTrashItem(actor, id(req))));
    api.delete('/api/trash', run((req, actor) => this.admin.emptyTrash(actor)));

    // Audit export (syslog forwarding, upload checksums)
    api.get('/api/audit/settings', run(() => this.admin.auditSettings()));
    api.put('/api/audit/settings', run((req, actor) => this.admin.saveAuditSettings(actor, req.body)));
    api.post('/api/audit/test-syslog', run((req, actor) => this.admin.testSyslog(actor)));

    // ── single sign-on (OpenID Connect) ──
    api.get('/api/oidc', run(req => {
      const settings = this.admin.oidcSettings();
      return { ...settings, redirectUri: callbackUrl(settings, req) };
    }));
    api.put('/api/oidc', run((req, actor) => {
      const saved = this.admin.saveOidcSettings(actor, req.body);
      return { ...saved, redirectUri: callbackUrl(saved, req) };
    }));

    // ── email notifications ──
    api.get('/api/email', run((req, actor) => this.admin.emailSettings(actor)));
    api.put('/api/email', run((req, actor) => this.admin.saveEmailSettings(actor, req.body)));
    api.post('/api/email/test', run((req, actor) => this.admin.testEmail(actor, req.body)));

    // ── Let's Encrypt certificates ──
    api.get('/api/acme', run(() => this.admin.acme()));
    api.put('/api/acme', run((req, actor) => this.admin.saveAcme(actor, req.body)));
    api.post('/api/acme/issue', run((req, actor) => this.admin.issueAcmeCertificate(actor)));

    // ── user groups ──
    api.get('/api/groups', run(() => this.admin.groups()));
    api.get('/api/groups/memberships', run(() => this.admin.groupMemberships()));
    api.get('/api/groups/:id', run(req => this.admin.group(id(req))));
    api.post('/api/groups', run((req, actor) => this.admin.createGroup(actor, req.body), 201));
    api.put('/api/groups/:id', run((req, actor) => this.admin.updateGroup(actor, id(req), req.body)));
    api.delete('/api/groups/:id', run((req, actor) => this.admin.deleteGroup(actor, id(req))));

    // ── webhooks (read-only users see only each URL's host) ──
    api.get('/api/webhooks', run((req, actor) => this.admin.webhooks(actor)));
    api.post('/api/webhooks', run((req, actor) => this.admin.createWebhook(actor, req.body), 201));
    api.put('/api/webhooks/:id', run((req, actor) => this.admin.updateWebhook(actor, id(req), req.body)));
    api.delete('/api/webhooks/:id', run((req, actor) => this.admin.deleteWebhook(actor, id(req))));
    api.post('/api/webhooks/:id/test', run((req, actor) => this.admin.testWebhook(actor, id(req))));

    // Share links (admins see and can revoke everyone's)
    api.get('/api/shares', run((req, actor) => this.admin.shares(actor, token => shareUrl(req, token))));
    api.delete('/api/shares/:id', run((req, actor) => this.admin.revokeShare(actor, id(req))));

    api.get('/api/server-identity', run(() => this.admin.serverIdentity()));

    // Personal access tokens (for the signed-in user)
    api.get('/api/tokens', run((req, actor) => this.admin.apiTokens(actor)));
    api.post('/api/tokens', run((req, actor) => this.admin.createApiToken(actor, req.body?.name, req.body?.expiresInDays), 201));
    api.delete('/api/tokens/:id', run((req, actor) => this.admin.revokeApiToken(actor, id(req))));

    // Two-factor sign-in for the signed-in admin
    api.post('/api/2fa/setup', run((req, actor) => this.admin.beginTotpSetup(actor)));
    api.post('/api/2fa/enable', run((req, actor) => {
      if (!this.admin.enableTotp(actor, req.body?.code)) throw new BadRequestError('That code is not valid. Check the time on your phone and try again.');
      return { success: true };
    }));
    api.post('/api/2fa/disable', run((req, actor) => {
      if (!this.admin.disableTotp(actor, req.body?.code)) throw new BadRequestError('Invalid two-factor code');
      return { success: true };
    }));

    // The signed-in user
    api.get('/api/user', run((req, actor) => {
      const { username, totpEnabled, guiRole } = this.admin.currentUser(actor);
      return { username, totpEnabled, guiRole };
    }));

    // Listeners
    api.get('/api/listeners', run(() => this.admin.listeners()));
    api.post('/api/listeners', run((req, actor) => this.admin.createListener(actor, req.body)));
    api.put('/api/listeners/:id', run(async (req, actor) => { await this.admin.updateListener(actor, id(req), req.body); return { success: true }; }));
    api.delete('/api/listeners/:id', run(async (req, actor) => { await this.admin.deleteListener(actor, id(req)); return { success: true }; }));
    api.post('/api/listeners/:id/start', run(async (req, actor) => { await this.admin.startListener(actor, id(req)); return { success: true }; }));
    api.post('/api/listeners/:id/stop', run(async (req, actor) => { await this.admin.stopListener(actor, id(req)); return { success: true }; }));
    api.post('/api/listeners/:id/restart', run(async (req, actor) => { await this.admin.restartListener(actor, id(req)); return { success: true }; }));

    // Listener statuses, with this web GUI as a special listener
    api.get('/api/listener-statuses', run(() => [
      ...this.admin.listenerStatuses(),
      {
        listener: { id: -1, name: 'Web GUI Server', protocol: this.isHttps() ? 'HTTPS' : 'HTTP', port: this.port, bindingIp: '0.0.0.0', enabled: true, maxConnections: 100 },
        running: true,
      },
    ]));
    api.get('/api/listeners/:id', run(req => this.admin.listener(id(req))));

    // Users
    api.get('/api/users', run(() => this.admin.users()));
    api.get('/api/users/:username', run(req => this.admin.user(req.params.username)));
    api.get('/api/users/:username/usage', run(req => this.admin.userUsage(req.params.username)));
    api.post('/api/users', run(async (req, actor) => {
      const { id: userId, user } = await this.admin.createUser(actor, req.body);
      return { ...user, id: userId };
    }));
    api.put('/api/users/:username', run(async (req, actor) => {
      const { listeners, virtualPaths, permissions, ...input } = req.body || {};
      await this.admin.updateUser(actor, req.params.username, input, { listeners, virtualPaths, permissions });
      return { success: true };
    }));
    api.delete('/api/users/:username', run(async (req, actor) => { await this.admin.deleteUser(actor, req.params.username); return { success: true }; }));

    // Subscriptions and virtual paths
    api.get('/api/users/:username/subscriptions', run(req => this.admin.subscriptions(req.params.username)));
    api.post('/api/users/:username/subscriptions', run((req, actor) => this.admin.subscribe(actor, req.params.username, req.body?.listenerId)));
    api.delete('/api/users/:username/subscriptions/:listenerId', run((req, actor) => this.admin.unsubscribe(actor, req.params.username, id(req, 'listenerId'))));
    api.get('/api/users/:username/virtual-paths', run(req => this.admin.userVirtualPaths(req.params.username)));
    api.post('/api/users/:username/virtual-paths', run((req, actor) => this.admin.addVirtualPath(actor, req.params.username, req.body)));
    api.delete('/api/users/:username/virtual-paths/:id', run((req, actor) => this.admin.deleteVirtualPath(actor, req.params.username, id(req))));

    // Lookups by user id (used by the GUI "Edit User" dialog)
    api.get('/api/users/id/:userId/listeners', run(req => this.admin.userListeners(id(req, 'userId'))));
    api.get('/api/users/id/:userId/virtual-paths', run(req => this.admin.virtualPaths(id(req, 'userId'))));
    api.get('/api/users/id/:userId/permissions/:listenerId', run(req => this.admin.permission(id(req, 'userId'), id(req, 'listenerId'))));

    // Activity log (clearing it is itself logged)
    api.get('/api/activity', run(req => {
      const requested = parseInt(String(req.query.limit ?? '100'), 10);
      return this.admin.recentActivities(undefined, Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 100);
    }));
    api.delete('/api/activity', run((req, actor) => ({ success: true, ...this.admin.clearActivities(actor, req.body?.beforeDate || undefined) })));
    api.get('/api/activity/count', run(() => ({ count: this.admin.activityCount() })));
    api.get('/api/activity/old-stats', run(req => ({ count: this.admin.oldActivityCount(req.query.retentionDays ? parseInt(String(req.query.retentionDays)) : undefined) })));
    api.post('/api/activity/cleanup', run((req, actor) => ({ success: true, ...this.admin.cleanupOldActivities(actor) })));

    // Settings (secrets such as the LDAP bind password are never returned)
    api.get('/api/settings', run(() => this.admin.settings()));
    api.get('/api/settings/:key', run(req => ({ key: req.params.key, value: this.admin.setting(req.params.key) ?? null })));
    api.put('/api/settings/:key', run((req, actor) => this.admin.setSetting(actor, req.params.key, req.body?.value)));

    // Active SFTP / FTP sessions
    api.get('/api/sessions', run(() => this.admin.activeSessions()));
    api.delete('/api/sessions/:sessionId', run((req, actor) => {
      if (!this.admin.disconnectSession(actor, req.params.sessionId)) throw new NotFoundError('Session not found');
      return { success: true };
    }));

    // Users' files
    api.get('/api/files/browse', run(req => this.admin.browse(req.query.username as string, (req.query.path as string) || '/'), 200, 500));
    api.get('/api/files/download', run(async (req, actor, res) => {
      const username = req.query.username as string;
      const filePath = req.query.path as string;
      const target = await this.admin.downloadTarget(actor, username, filePath);
      this.admin.audit(actor, 'FILE_DOWNLOAD', `${username}:${filePath}`);
      if (target.kind === 'cloud') await sendCloudFile(res, target.backend, target.key, target.entry, null);
      else await new Promise<void>((resolve, reject) => res.download(target.localPath, target.name, err => (err ? reject(err) : resolve())));
    }, 200, 500));
  }

  /** The signed-in user making this (authenticated) request. */
  private actor(req: Request): Actor {
    const session = (req as any).session as WebSession;
    return { username: session.username, channel: 'web', sessionId: session.viaToken ? undefined : req.cookies?.sessionId };
  }

  /**
   * An API route over the admin service: the handler's result is sent as JSON
   * (unless it answered itself), a ServiceError with its status, anything else
   * with `errorStatus`.
   */
  private run(handler: (req: Request, actor: Actor, res: Response) => unknown, status = 200, errorStatus = 400) {
    return async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await handler(req, this.actor(req), res);
        if (!res.headersSent) res.status(status).json(result);
      } catch (error: any) {
        if (errorStatus >= 500 && !(error instanceof ServiceError)) logger.error(`${req.method} ${req.path} failed:`, error);
        if (res.headersSent) return;
        const code = error instanceof ServiceError ? error.status : errorStatus;
        res.status(code).json({ error: error?.message || String(error), ...(error instanceof ServiceError ? error.extra : {}) });
      }
    };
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
