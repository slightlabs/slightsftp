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
import { accountActive, accountProblemMessage, maySignIn, signInRefusal } from './account-status';
import { registerShareRoutes } from './shares';
import { AutomationEngine } from './automations';
import { WebhookDispatcher } from './webhooks';
import { TWO_FACTOR_SETUP_REQUIRED, checkSecondFactor, mustSetUpTwoFactor } from './two-factor';
import { SyslogForwarder } from './syslog';
import { authenticateToken, hashToken } from './api-tokens';
import { SessionStore, endSignIns, newSessionToken } from './sessions';
import { Metrics } from './metrics';
import { tlsServerOptions } from './crypto-policy';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { HSTS_HEADER, cleanBindAddress, cleanTrustProxy, clientAddress, sameOriginOnly, securityHeaders, shouldSendHsts, trustFunction } from './http-security';
import { isReadOnly, READ_ONLY_ERROR, viewerMayCallApi } from './gui-roles';
import { AdminService, AuditEntry } from './admin-service';
import type { ServerActivity } from './types';
import { registerAdminApi } from './admin-api';
import type { WebSession } from './express-types';
import { timingDummyHash, verifyPasswordHashAsync } from './password';
import { WEBDAV_MOUNT, createWebdavHandler } from './webdav';
import { AcmeManager, answerChallenge } from './acme';
import { EmailNotifier } from './email-notify';
import { registerOidcRoutes } from './oidc';
import { errorMessage } from './service-errors';

const APP_VERSION: string = require('../package.json').version;

let webShim: string | undefined;
/** The browser stand-in for the desktop app's IPC bridge (web-shim.js, next to this file). */
function webShimScript(): string {
  webShim ??= fs.readFileSync(path.join(__dirname, 'web-shim.js'), 'utf-8');
  return webShim!;
}

// Get __dirname for CommonJS compatibility
declare const __dirname: string;

// API paths a session may use while a password change is still required
const PASSWORD_CHANGE_ALLOWED = new Set(['/change-password', '/user', '/logout']);
/** ... and while two-factor sign-in has to be set up first. */
const TWO_FACTOR_SETUP_ALLOWED = new Set(['/2fa/setup', '/2fa/enable', '/user', '/logout']);

/** A connection that sends part of a request and then nothing is closed after this long. */
const STALLED_BODY_MS = 2 * 60 * 1000;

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
  /** the app's automatic actions (used for "preview" and "run now") */
  automations?: AutomationEngine;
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
  /** (tests shorten it) */
  stalledBodyMs = STALLED_BODY_MS;
  private stopPortal: () => void = () => undefined;
  private sweepTimer: NodeJS.Timeout;
  private trustProxy: (addr: string, i: number) => boolean = () => false;
  private admin: AdminService;
  /** The session (or "token:<hash>") each live connection was opened with: closed when it ends. */
  private socketSessions = new WeakMap<object, string>();
  private upgradeSessions = new WeakMap<http.IncomingMessage, string>();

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
      automations: options.automations,
      syslog: this.syslog,
      acme: this.acme,
      email: this.email,
    });
    this.app = express();
    this.server = this.tls
      ? https.createServer({ key: this.tls.key, cert: this.tls.cert, ...tlsServerOptions(db) }, this.app)
      : http.createServer(this.app);
    // Node ends a request that takes longer than 5 minutes to arrive: a large upload,
    // or a slow line. Uploads may take as long as they need while bytes keep coming.
    this.server.requestTimeout = 0;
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
        this.upgradeSessions.set(info.req, id);
        done(true);
      },
    });

    this.setupMiddleware();
    this.setupRoutes();
    this.setupWebSocket();

    // Push FTP/SFTP server activity (already persisted by ServerManager) to GUI clients
    if (typeof (serverManager as Partial<ServerManager> | undefined)?.on === 'function') { // test doubles may not emit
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

  private onServerActivity = (activity: ServerActivity): void => {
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
    } catch (err) {
      logger.error(`Ignoring trusted proxy setting: ${errorMessage(err)}`);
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
    this.app.use((req, res, next) => {
      if (!req.complete && (req.headers['content-length'] || req.headers['transfer-encoding'])) {
        req.socket.setTimeout(this.stalledBodyMs);
        // (once answered, the timer is Node's own, for idle keep-alive connections)
        req.once('close', () => { if (!res.writableFinished) req.socket.setTimeout(0); });
      }
      next();
    });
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
    // dist/assets in a build; the top-level assets/ when run from src/ (tests)
    const assetsDir = [path.join(__dirname, 'assets'), path.join(__dirname, '..', 'assets')].find(d => fs.existsSync(d));
    if (assetsDir) this.app.use('/assets', express.static(assetsDir));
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
    if (!user || !user.guiEnabled || !accountActive(user)) {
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
      if (!user || !user.guiEnabled || !maySignIn(user, ip)) {
        guard.recordFailure(ip, 'API token');
        return null;
      }
      // re-checked on every sweep: a revoked or expired token loses its live connection
      return `token:${hashToken(auth.replace(/^Bearer\s+/i, '').trim())}`;
    }
    const id = cookieValue(req.headers.cookie, 'sessionId');
    const session = this.validSession(id, ip);
    return session && !session.mustChangePassword && !this.owesTwoFactorSetup(session) ? id! : null;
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
    this.wss.clients.forEach(client => {
      const id = this.socketSessions.get(client) || '';
      const alive = id.startsWith('token:') ? this.tokenStillValid(id.slice('token:'.length)) : this.sessionStillValid(id);
      if (!alive) client.close(4401, 'Session ended');
    });
  }

  /** A session that still exists, whose user still has GUI access. */
  private sessionStillValid(id: string): boolean {
    const session = id ? this.sessions.get(id) : undefined;
    if (!session) return false;
    const user = this.db.getUser(session.username);
    return !!user?.guiEnabled && accountActive(user);
  }

  /** Signed in with a password only, where the administrator requires two-factor sign-in. */
  private owesTwoFactorSetup(session: WebSession): boolean {
    const user = this.db.getUser(session.username);
    return !!user && !session.viaToken && mustSetUpTwoFactor(this.db, user, session);
  }

  /** An API token (by its hash) that still exists, has not expired, and whose user still has GUI access. */
  private tokenStillValid(tokenHash: string): boolean {
    const row = this.db.findApiToken(tokenHash);
    if (!row || (row.expiresAt && Date.parse(row.expiresAt) <= Date.now())) return false;
    const user = this.db.getUser(row.username);
    return !!user?.guiEnabled && accountActive(user);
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
      if (!user || !user.guiEnabled || !maySignIn(user, ip)) {
        guard.recordFailure(ip, 'API token');
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      if (isReadOnly(user) && !viewerMayCallApi(req.method, req.path)) {
        res.status(403).json({ error: READ_ONLY_ERROR });
        return;
      }
      req.session = { username: user.username, createdAt: Date.now(), viaToken: true };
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
    if (!session.mustChangePassword && !TWO_FACTOR_SETUP_ALLOWED.has(req.path) && this.owesTwoFactorSetup(session)) {
      res.status(403).json({ error: TWO_FACTOR_SETUP_REQUIRED, requireTwoFactorSetup: true });
      return;
    }
    if (isReadOnly(this.db.getUser(session.username)) && !viewerMayCallApi(req.method, req.path)) {
      res.status(403).json({ error: READ_ONLY_ERROR });
      return;
    }
    req.session = session;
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

    // The dashboard's panels (src/gui): plain scripts, served as they are
    this.app.get('/gui/:script', (req: Request, res: Response, next) => {
      const name = String(req.params.script);
      if (!/^[a-z]+\.js$/.test(name)) return next();
      res.type('application/javascript').sendFile(name, { root: path.join(__dirname, 'gui') }, err => { if (err && !res.headersSent) next(); });
    });

    // Serve renderer.js
    this.app.get('/renderer.js', (req: Request, res: Response) => {
      const rendererPath = path.join(__dirname, 'renderer.js');
      let rendererJs = fs.readFileSync(rendererPath, 'utf-8');
      
      // the browser always uses the REST shim (window.ipcRenderer)
      rendererJs = rendererJs.replace(/^const ipcRenderer = .*$/m, 'const ipcRenderer = window.ipcRenderer;');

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
      if (!session || session.mustChangePassword || this.owesTwoFactorSetup(session)) {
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
    this.stopPortal = registerPortalRoutes(this.app, this.db, {
      logActivity: (username, action, filePath, success, extra) => this.logActivity(username, action, filePath, success, undefined, extra),
      secureCookies: () => this.isHttps(),
    });
    // single sign-on (OpenID Connect) for the web GUI and the portal
    const portalSessions = new SessionStore(this.db, 'portal', PORTAL_SESSION_TTL_MS);
    registerOidcRoutes(this.app, this.db, {
      startSession: (target, user, res) => {
        const token = newSessionToken();
        if (target === 'portal') {
          portalSessions.create(token, { username: user.username, createdAt: Date.now(), mustChangePassword: false, sso: true });
          res.cookie(PORTAL_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: this.isHttps(), maxAge: PORTAL_SESSION_TTL_MS, path: '/' });
        } else {
          this.sessions.create(token, { username: user.username, createdAt: Date.now(), mustChangePassword: false, sso: true });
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
      const { username, password } = req.body || {};
      if (typeof username !== 'string' || !username) {
        res.status(400).json({ error: 'Enter your username and password' });
        return;
      }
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
        
        // an unknown account takes the same work as a wrong password, so response times
        // don't reveal which accounts exist
        if (!user) await verifyPasswordHashAsync(timingDummyHash(), String(password || 'x'));
        const passwordOk = !!user && !!password && await verifyUserPassword(this.db, user, password);
        if (guard.isBanned(ip)) { // meanwhile, by a burst of guesses
          res.status(429).json({ error: TOO_MANY_ATTEMPTS });
          return;
        }

        if (!user) {
          this.logActivity(String(username), 'WEB_LOGIN_FAILED', 'User not found', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        // Password first: whether an account exists or has GUI access is only
        // revealed to someone who knows its password
        if (!passwordOk) {
          this.logActivity(username, 'WEB_LOGIN_FAILED', 'Invalid credentials', false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        const problem = accountProblemMessage(user);
        if (problem) {
          this.logActivity(username, 'WEB_LOGIN_FAILED', signInRefusal(user), false);
          guard.recordFailure(ip, 'Web GUI', username);
          res.status(403).json({ error: problem });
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
        res.json({
          success: true,
          username: user.username,
          ...(mustChangePassword ? { requirePasswordChange: true } : {}),
          ...(!mustChangePassword && mustSetUpTwoFactor(this.db, user) ? { requireTwoFactorSetup: true } : {}),
        });
      } catch (error) {
        logger.error('Login error:', error);
        this.logActivity(username || 'unknown', 'WEB_LOGIN_ERROR', errorMessage(error), false);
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
      const session = req.session!;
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
      const passwordOk = session.mustChangePassword || await this.db.checkPasswordAsync(session.username, String(currentPassword || ''));
      if (guard.isBanned(req.ip)) {
        res.status(429).json({ error: TOO_MANY_ATTEMPTS });
        return;
      }
      if (!passwordOk) {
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
      res.json({ success: true, ...(this.owesTwoFactorSetup(session) ? { requireTwoFactorSetup: true } : {}) });
    });

    registerAdminApi(this.app, this.admin, { isHttps: () => this.isHttps(), port: () => this.port });
  }

  private setupWebSocket(): void {
    // The WebSocket server re-emits HTTP server errors (e.g. EADDRINUSE); without a
    // listener that would crash the process instead of rejecting start()
    this.wss.on('error', (error) => logger.error('WebSocket server error:', error));

    // Events are pushed by broadcast(); here we only tag the socket with its
    // session so it is closed when that session ends
    this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      this.socketSessions.set(ws, this.upgradeSessions.get(req) || '');
      logger.info('WebSocket client connected');

      ws.on('close', () => {
        logger.info('WebSocket client disconnected');
      });

      ws.on('error', (error: unknown) => {
        logger.error('WebSocket error:', error);
      });
    });
  }

  /**
   * Make a desktop page work in a browser: put the IPC stand-in (web-shim.js)
   * ahead of the page's own scripts.
   */
  private injectWebAPI(html: string, includeRenderer: boolean): string {
    const script = `\n    <script>\n${webShimScript()}\n    </script>\n    `;
    // replacement functions, so "$" in the script is never read as a replacement pattern
    return includeRenderer
      ? html.replace('<script src="renderer.js"></script>', () => `${script}<script src="/renderer.js"></script>`)
      : html.replace('</head>', () => `${script}</head>`);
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
    this.stopPortal();
    this.metrics.stop();
    if (typeof (this.serverManager as Partial<ServerManager> | undefined)?.off === 'function') {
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
        const force = setTimeout(() => this.server.closeAllConnections(), 3000);
        force.unref();
        this.server.closeIdleConnections();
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
