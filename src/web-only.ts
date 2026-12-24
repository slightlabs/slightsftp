import { DatabaseManager } from './database';
import { ServerManager } from './server-manager';
import { WebServer } from './web-server';
import logger from './logger';
import { getServerCertificate } from './tls';
import { WebhookDispatcher } from './webhooks';
import { AutomationEngine } from './automations';
import { SyslogForwarder } from './syslog';
import { purgeExpired } from './recycle-bin';
import { initialPasswordFile, readInitialPassword, seedDefaultAdmin } from './default-admin';
import { createShutdown, installProcessHandlers, shutdownGraceMs } from './lifecycle';
import { BackupScheduler } from './backup-schedule';
import { CONTROL_PIPE_ENV, listenForStop, requestStop } from './control-pipe';
import { AcmeManager } from './acme';
import { EmailNotifier } from './email-notify';
import { errorMessage } from './service-errors';

// `web-only.js --version`: print the package version and exit before starting anything.
if (process.argv.includes('--version')) {
  console.log(require('../package.json').version);
  process.exit(0);
} else if (process.argv.includes('--stop')) {
  const pipe = process.env[CONTROL_PIPE_ENV];
  if (!pipe) {
    console.error(`--stop needs ${CONTROL_PIPE_ENV}`);
    process.exit(2);
  }
  requestStop(pipe).then(ok => {
    console.log(ok ? 'Stop requested' : 'No server answered on the control pipe');
    process.exit(ok ? 0 : 1);
  });
} else {
  startServer();
}

function startServer(): void {
  // Initialize database and server manager
  const db = new DatabaseManager();  // Use default config.db
  const serverManager = new ServerManager(db);

  // Web server port (can be configured)
  const WEB_PORT = process.env.WEB_PORT ? parseInt(process.env.WEB_PORT) : 3000;

  console.log('🚀 Starting SLightSFTP Server with Web GUI...\n');

  // Initialize database asynchronously
  (async () => {
    try {
      await db.init();
      logger.info('📊 Database initialized');
    
      // Fresh install only: create the default admin (a password change is forced on first sign-in)
      if (seedDefaultAdmin(db) !== null) {
        logger.info('👤 Created the admin user');
      }
      // console only: the password must not end up in the log files or syslog
      const initialPassword = readInitialPassword(db);
      if (initialPassword) {
        console.log(`\n🔑 First sign-in:  username: admin   password: ${initialPassword}\n   (also in ${initialPasswordFile(db)} until you choose a new password)\n`);
      }

      // Keep the activity log within its retention period (also daily while running)
      const cleanupActivities = () => {
        try {
          const removed = db.cleanupOldActivities();
          if (removed) logger.info(`🧹 Removed ${removed} activity log entr${removed === 1 ? 'y' : 'ies'} past the retention period`);
        } catch (err) {
          logger.error('Activity log cleanup failed:', errorMessage(err));
        }
      };
      cleanupActivities();
      setInterval(cleanupActivities, 86_400_000).unref();

      // before the listeners, so a listener that cannot start is reported too
      const webhooks = new WebhookDispatcher(db);
      const automations = new AutomationEngine(db);
      const syslog = new SyslogForwarder(db);
      const email = new EmailNotifier(db);

      // Get all listeners and start them
      const listeners = db.getAllListeners();
      logger.info(`📡 Found ${listeners.length} listener(s) configured`);
  
      if (listeners.length === 0) {
        logger.warn('⚠️  No listeners configured in database');
        logger.info('💡 Sign in to the web GUI: the setup wizard creates one');
      }
  
      // Start all enabled listeners
      await serverManager.startAllEnabledListeners();
    
      // Start web GUI server (HTTPS when WEB_HTTPS=true or the webHttps setting is on)
      let tls: { key: string; cert: string } | undefined;
      if (process.env.WEB_HTTPS === 'true' || (process.env.WEB_HTTPS !== 'false' && db.getSetting('webHttps') === 'true')) {
        // the certificate lives in the data folder (SLIGHTSFTP_CERT_DIR, else the working
        // directory) next to the SFTP host key, as the listeners above already use
        tls = await getServerCertificate({ certPath: db.getSetting('tlsCertPath'), keyPath: db.getSetting('tlsKeyPath') });
      }
      purgeExpired(db);
      setInterval(() => { try { purgeExpired(db); } catch { /* logged on next run */ } }, 3_600_000).unref();
      // Let's Encrypt: renewed certificates go to the web server and FTPS listeners without a restart
      let webServerRef: WebServer | null = null;
      const acme = new AcmeManager(db, {
        onIssued: cert => { webServerRef?.updateCertificate(cert); serverManager.updateCertificate(cert); },
        log: (action, detail, success) => db.logActivity({ listenerId: null, username: 'system', action, path: detail, success }),
      });
      // WEB_HOST (or the webBindAddress setting): listen on one address only, e.g. 127.0.0.1
      // behind a reverse proxy. Not inside Docker: the container needs every address.
      const host = process.env.WEB_HOST ?? db.getSetting('webBindAddress') ?? '';
      const webServer = new WebServer(db, serverManager, WEB_PORT, { tls, webhooks, automations, syslog, acme, email, host });
      webServerRef = webServer;
      acme.start();
      const backups = new BackupScheduler(db, require('../package.json').version);
      backups.start();
      automations.start();
      await webServer.start();
    
      logger.info('🎯 Server is ready!');
      logger.info(`🌐 Access the Web GUI at: ${webServer.getUrl()}`);
      logger.info('⏹️  Press Ctrl+C to stop the server');
    
      // Graceful shutdown (docker stop, systemd, Ctrl+C): stop taking new work,
      // let transfers in progress finish within the grace period, then close
      const timeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise(resolve => setTimeout(resolve, ms).unref())]);
      const shutdown = createShutdown([
        ['backup schedule', () => backups.stop()],
        ['certificates', () => acme.stop()],
        ['web GUI', () => webServer.stop()],
        ['listeners', grace => serverManager.stopAllListeners(grace)],
        // act on the last uploads (bounded: a large copy may take long)
        ['automatic actions', () => timeout(automations.stop(), 5000)],
        // deliver the events of the last transfers (bounded: an endpoint may be down)
        ['webhooks', () => timeout(webhooks.idle(), 2000).then(() => webhooks.stop())],
        ['syslog', () => timeout(syslog.idle(), 1000).then(() => syslog.stop())],
        ['email', () => timeout(email.stop(), 5000)],
        ['database', () => db.close()],
      ], { graceMs: shutdownGraceMs(), log: logger });
      installProcessHandlers(shutdown, logger);

      // Windows service: its stop command asks over a local pipe (see control-pipe.ts)
      const controlPipe = process.env[CONTROL_PIPE_ENV];
      if (controlPipe) {
        const pipeServer = await listenForStop(controlPipe, () => {
          pipeServer.close();
          shutdown('service stop');
        });
        pipeServer.unref();
        logger.info('Listening for stop requests on the control pipe');
      }

    } catch (error) {
      logger.error('❌ Failed to initialize:', errorMessage(error));
      process.exit(1);
    }
  })();
}
