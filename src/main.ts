import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { DatabaseManager } from './database';
import { ServerManager, shouldMigrateLegacyPorts } from './server-manager';
import { WebServer } from './web-server';
import logger from './logger';
import { requiresPasswordChange, validateNewPassword } from './password';
import { getServerCertificate, setCertificateDir } from './tls';
import { AutomationEngine } from './automations';
import { WebhookDispatcher } from './webhooks';
import { AcmeManager } from './acme';
import { EmailNotifier } from './email-notify';
import { OidcSettings, callbackUrl } from './oidc';
import { checkSecondFactor, mustSetUpTwoFactor } from './two-factor';
import { accountActive, accountProblemMessage, signInRefusal } from './account-status';
import { SyslogForwarder } from './syslog';
import { purgeExpired } from './recycle-bin';
import { endSignIns } from './sessions';
import { BackupScheduler } from './backup-schedule';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { readInitialPassword, seedDefaultAdmin } from './default-admin';
import { ServiceState, WindowsService } from './windows-service';
import { isReadOnly, PRE_LOGIN_CHANNELS, READ_ONLY_ERROR, viewerMayInvoke } from './gui-roles';
import { AdminService, Actor } from './admin-service';
import type { Listener, User } from './types';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { errorMessage } from './service-errors';

let mainWindow: BrowserWindow | null = null;
let loginWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let db: DatabaseManager;
let serverManager: ServerManager;
let webServer: WebServer | null = null;
let isQuitting = false;
let isLoggingOut = false;
let authenticatedUser: User | null = null;

/**
 * Every IPC handler goes through here: apart from the sign-in channels, the
 * caller must be signed in, and read-only GUI users may only read (and manage
 * their own sign-in). The pages are sandboxed, so this is the last line of
 * defence if a page were ever compromised.
 *
 * The arguments are unchecked input from the page, like a web request's body:
 * the admin service validates them, so they stay loosely typed here.
 */
function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!PRE_LOGIN_CHANNELS.has(channel)) {
      const current = authenticatedUser ? db.getUser(authenticatedUser.username) : undefined;
      if (!current || !current.guiEnabled || !accountActive(current)) throw new Error('Sign in first');
      if (isReadOnly(current) && !viewerMayInvoke(channel)) throw new Error(READ_ONLY_ERROR);
    }
    return fn(event, ...args);
  });
}

let pendingPasswordChangeUser: User | null = null;
/** signed in, but has to set up two-factor sign-in before the dashboard opens */
let pendingTwoFactorUser: User | null = null;
let webhooks: WebhookDispatcher;
let automations: AutomationEngine | undefined;
let syslog: SyslogForwarder;
let backupScheduler: BackupScheduler | undefined;
let acmeManager: AcmeManager | undefined;
let emailNotifier: EmailNotifier | undefined;
let admin: AdminService;

/** The admin service behind the IPC handlers, wired to this app's web GUI (when running). */
function createAdminService(): AdminService {
  return new AdminService({
    db,
    serverManager,
    appVersion: app.getVersion(),
    audit: entry => db.logActivity(entry),
    // sessions live in the database, so this works whether or not the web GUI runs;
    // a running one also closes the user's live connections
    endSignIns: username => (webServer ? webServer.endSignIns(username) : endSignIns(db, username)),
    endGuiSessions: username => (webServer ? webServer.dropSessions(username) : db.deleteSessionsForUser('admin', username)),
    tokenRevoked: () => webServer?.closeEndedConnections(),
    settingChanged: key => { if (key === 'trustProxy') webServer?.applyTrustProxy(); },
    webhooks,
    automations,
    syslog,
    acme: acmeManager,
    email: emailNotifier,
  });
}

// Get application directories
function getAppDirectories() {
  const isPackaged = app.isPackaged;
  
  if (isPackaged) {
    // Windows (per-machine MSI, runs elevated): next to the program, where
    // existing installs keep their data. Elsewhere the program folder is
    // read-only (AppImage mount, /opt for .deb, the macOS .app bundle), so use
    // the per-user application data folder.
    const base = process.platform === 'win32'
      ? path.dirname(app.getPath('exe'))
      : app.getPath('userData');
    
    return {
      config: path.join(base, 'config'),
      data: path.join(base, 'data'),
      logs: path.join(base, 'logs'),
      ftpRoot: path.join(base, 'data', 'ftp-root')
    };
  } else {
    // Development: Use current working directory
    return {
      config: process.cwd(),
      data: process.cwd(),
      logs: process.cwd(),
      ftpRoot: path.join(process.cwd(), 'ftp-root')
    };
  }
}

// ── Windows service ───────────────────────────────────────────────────────
// When the service is installed it runs the listeners and the web GUI (also
// while nobody is signed in to Windows); this app then only manages the
// configuration they share and leaves the ports to the service.
const SERVICE_OWNS_LISTENERS = 'The listeners run in the SLightSFTP Windows service. Restart the service (Listeners → Windows service) to apply listener changes.';
let windowsService: WindowsService | undefined;

function getWindowsService(): WindowsService {
  if (!windowsService) {
    windowsService = new WindowsService({
      // shipped by the Windows installer (tools/fetch-winsw.js); absent elsewhere, so unsupported
      wrapperSource: path.join(process.resourcesPath || '', 'resources', 'winsw', 'WinSW.exe'),
      serviceDir: path.join(getAppDirectories().config, 'service'),
    });
  }
  return windowsService;
}

function serviceWebPort(): number {
  const port = parseInt(db.getSetting('serviceWebPort') || '3000', 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000;
}

async function serviceStatus(): Promise<{ state: ServiceState; webPort: number; url: string | null; error?: string }> {
  const webPort = serviceWebPort();
  try {
    const state = await getWindowsService().status();
    const scheme = db.getSetting('webHttps') === 'true' ? 'https' : 'http';
    return { state, webPort, url: state === 'running' ? `${scheme}://localhost:${webPort}` : null };
  } catch (err) {
    return { state: 'unsupported', webPort, url: null, error: errorMessage(err) };
  }
}

/**
 * The service is installed: it owns the listeners and the scheduled backups, so
 * this app must not run them too (port clashes, every backup taken twice).
 */
function handListenersToService(installed: boolean): void {
  serverManager.setManagedElsewhere(installed ? SERVICE_OWNS_LISTENERS : null);
  if (installed) { backupScheduler?.stop(); acmeManager?.stop(); }
  else { backupScheduler?.start(); acmeManager?.start(); }
}

// Ensure directories exist
function ensureDirectories() {
  const dirs = getAppDirectories();
  
  for (const [key, dir] of Object.entries(dirs)) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      logger.info(`Created directory: ${dir}`);
    }
  }
}

/**
 * The app's windows only ever show its own local pages: no new windows and
 * no navigation away (external links go through the open-external IPC).
 */
function lockNavigation(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
}

function createLoginWindow(): void {
  loginWindow = new BrowserWindow({
    width: 450,
    height: 630, // room for the two-factor code field
    resizable: false,
    frame: false,
    webPreferences: {
      // the pages get only the allow-listed IPC bridge, never Node.js
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    },
    icon: path.join(__dirname, 'assets/icon.png')
  });

  lockNavigation(loginWindow);
  loginWindow.loadFile(path.join(__dirname, 'login.html'));

  loginWindow.on('close', (event) => {
    // Don't close the window if we're not quitting, just hide it
    if (!isQuitting) {
      event.preventDefault();
      loginWindow?.hide();
    }
  });

  loginWindow.on('closed', () => {
    loginWindow = null;
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      // the pages get only the allow-listed IPC bridge, never Node.js
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    },
    icon: path.join(__dirname, 'assets/icon.png')
  });

  // Create application menu
  const menu = Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        {
          label: 'Minimize to Tray',
          click: () => {
            mainWindow?.hide();
          }
        },
        {
          type: 'separator'
        },
        {
          label: 'Quit',
          accelerator: 'Ctrl+Q',
          click: async () => {
            isQuitting = true;
            app.quit();
          }
        }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Report a Bug, Request a Feature or Ask a Question',
          click: () => {
            shell.openExternal('https://github.com/slightlabs/slightsftp/issues/new/choose')
              .catch(err => logger.error('Could not open the browser:', err));
          }
        },
        { type: 'separator' },
        {
          label: 'About',
          click: () => {
            const iconPath = path.join(__dirname, 'assets/icon.png');
            let icon: Electron.NativeImage | undefined;
            
            if (fs.existsSync(iconPath)) {
              icon = nativeImage.createFromPath(iconPath);
              // Resize icon to 128x128 for larger display
              icon = icon.resize({ width: 128, height: 128 });
            }
            
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: 'About SLightSFTP',
              message: 'SLightSFTP Server Manager',
              detail: `Version ${app.getVersion()}\nMulti-user FTP/SFTP server with GUI management`,
              icon: icon
            });
          }
        }
      ]
    }
  ]);
  Menu.setApplicationMenu(menu);

  lockNavigation(mainWindow);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', async (event) => {
    // If logging out, allow the window to close without hiding
    if (isLoggingOut) {
      return;
    }
    
    if (!isQuitting) {
      event.preventDefault();
      // Always minimize to tray
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray(): void {
  // Load application icon for tray
  let icon: Electron.NativeImage;
  const iconPath = path.join(__dirname, 'assets/icon.png');
  
  if (fs.existsSync(iconPath)) {
    icon = nativeImage.createFromPath(iconPath);
    // Resize for tray (16x16 or 32x32 depending on DPI)
    icon = icon.resize({ width: 16, height: 16 });
  } else {
    // Fallback to empty icon if file doesn't exist
    console.warn('Tray icon not found at:', iconPath);
    icon = nativeImage.createEmpty();
  }
  
  tray = new Tray(icon);
  
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Login',
      click: () => {
        if (loginWindow) {
          loginWindow.show();
        } else {
          createLoginWindow();
        }
      }
    },
    {
      label: 'Show Dashboard',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
        }
      },
      enabled: false // Will be enabled after login
    },
    {
      type: 'separator'
    },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setToolTip('SLightSFTP Server');
  tray.setContextMenu(contextMenu);
  
  tray.on('click', () => {
    if (authenticatedUser && mainWindow) {
      mainWindow.show();
    } else if (loginWindow) {
      loginWindow.show();
    }
  });
}

function updateTrayMenu(): void {
  if (!tray) return;
  
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Login',
      click: () => {
        if (loginWindow) {
          loginWindow.show();
        } else {
          createLoginWindow();
        }
      },
      visible: !authenticatedUser
    },
    {
      label: 'Show Dashboard',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
        }
      },
      enabled: !!authenticatedUser
    },
    {
      type: 'separator'
    },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  
  tray.setContextMenu(contextMenu);
}

async function initializeDatabase(): Promise<void> {
  const dirs = getAppDirectories();
  const dbPath = path.join(dirs.config, 'config.db');
  
  db = new DatabaseManager(dbPath);
  await db.init();
  
  // Fresh install only: default admin plus default listeners. Never recreated
  // later, so deleting or renaming `admin` is permanent.
  const userId = seedDefaultAdmin(db);
  if (userId !== null) {
    logger.info('Created default admin user');

    // Create default SFTP listener
    const sftpListenerId = db.createListener({
      name: 'Default SFTP',
      protocol: 'SFTP',
      bindingIp: '0.0.0.0',
      port: 2222,
      enabled: true
    });
    
    // Create default FTP listener
    const ftpListenerId = db.createListener({
      name: 'Default FTP',
      protocol: 'FTP',
      bindingIp: '0.0.0.0',
      port: 2121,
      enabled: false // plain FTP sends passwords unencrypted: the admin turns it on
    });
    
    // Subscribe admin to both listeners
    db.subscribeUserToListener(userId, sftpListenerId);
    db.subscribeUserToListener(userId, ftpListenerId);
    
    // Set full permissions
    db.setPermission({
      userId,
      listenerId: sftpListenerId,
      canRead: true,
      canCreate: true,
      canEdit: true,
      canAppend: true,
      canDelete: true,
      canList: true,
      canCreateDir: true,
      canRename: true
    });
    
    db.setPermission({
      userId,
      listenerId: ftpListenerId,
      canRead: true,
      canCreate: true,
      canEdit: true,
      canAppend: true,
      canDelete: true,
      canList: true,
      canCreateDir: true,
      canRename: true
    });
    
    // Add a default virtual path with full permissions
    const dirs = getAppDirectories();
    db.addVirtualPath({
      userId,
      virtualPath: '/',
      localPath: dirs.ftpRoot,
      canRead: true,
      canWrite: true,
      canAppend: true,
      canDelete: true,
      canList: true,
      canCreateDir: true,
      canRename: true
    });

    logger.info('Default configuration created');
  }

  // Older versions created the default listeners on ports 22 and 21. Move them to
  // 2222 / 2121 where they could never start: in development, and on Linux unless
  // running as root (only root may use ports below 1024 there).
  if (shouldMigrateLegacyPorts(app.isPackaged, process.platform, process.getuid?.())) {
    for (const listener of db.getAllListeners()) {
      if (!listener.id) continue;

      const legacy =
        (listener.name === 'Default SFTP' && listener.protocol === 'SFTP' && listener.port === 22) ? 2222 :
        (listener.name === 'Default FTP' && listener.protocol === 'FTP' && listener.port === 21) ? 2121 :
        null;

      if (legacy) {
        db.updateListener(listener.id, {
          name: listener.name,
          bindingIp: listener.bindingIp,
          port: legacy,
          enabled: listener.enabled
        });
        logger.info(`Migrated ${listener.name} port from ${listener.port} to ${legacy}`);
      }
    }
  }
}

function setupServerManager(): void {
  serverManager = new ServerManager(db);
  
  serverManager.on('activity', (activity) => {
    // Forward activity to renderer
    if (mainWindow) {
      mainWindow.webContents.send('activity-update', activity);
    }
  });
  
  serverManager.on('listener-started', (listenerId) => {
    logger.info(`Listener ${listenerId} started`);
  });
  
  serverManager.on('listener-stopped', (listenerId) => {
    logger.info(`Listener ${listenerId} stopped`);
  });
  
  serverManager.on('listener-error', (listenerId, error) => {
    console.error(`Listener ${listenerId} error:`, error);
  });
  
  // Start all enabled listeners, unless the Windows service runs them
  serviceStatus().then(({ state }) => {
    if (state === 'running' || state === 'stopped') {
      handListenersToService(true);
      logger.info(`The SLightSFTP Windows service is installed (${state}): it runs the listeners`);
    }
  }).finally(() => serverManager.startAllEnabledListeners());
}

/**
 * Start the web GUI server; HTTPS when the `webHttps` setting is on (using the
 * certificate from the tlsCertPath/tlsKeyPath settings, or a generated one).
 */
async function createWebServer(port: number): Promise<WebServer> {
  let tls: { key: string; cert: string } | undefined;
  if (db.getSetting('webHttps') === 'true') {
    tls = await getServerCertificate({
      certPath: db.getSetting('tlsCertPath'),
      keyPath: db.getSetting('tlsKeyPath')
    });
  }
  const server = new WebServer(db, serverManager, port, { tls, webhooks, automations, syslog, acme: acmeManager, email: emailNotifier, host: db.getSetting('webBindAddress') || '' });
  await server.start();
  return server;
}

/** Successful GUI sign-in: swap the login window for the dashboard. */
function completeLogin(user: User): void {
  authenticatedUser = user;
  pendingPasswordChangeUser = null;
  pendingTwoFactorUser = null;
  logger.info('Authentication successful! User:', { username: user.username });

  db.logActivity({
    listenerId: null,
    username: user.username,
    action: 'GUI_LOGIN',
    path: '/',
    success: true
  });

  // destroy() rather than close(): the login window's close handler only hides it,
  // which would leak a hidden window
  if (loginWindow) {
    loginWindow.destroy();
    loginWindow = null;
  }

  // Never stack a second dashboard on top of an existing one
  if (mainWindow) {
    mainWindow.destroy();
    mainWindow = null;
  }

  logger.info('Creating main window...');
  createWindow();
  if (!tray) {
    createTray();
  }
  updateTrayMenu();
}

function setupIpcHandlers(): void {
  // Authentication handler
  handle('authenticate-user', async (event, username, password, totpCode) => {
    pendingTwoFactorUser = null;
    try {
      const user = db.getUser(username);
      
      // Return generic error for all failure cases (security best practice)
      if (!user || !user.guiEnabled) {
        return { success: false, error: 'Invalid username or password' };
      }

      if (!(await verifyUserPassword(db, user, password))) {
        return { success: false, error: 'Invalid username or password' };
      }

      const problem = accountProblemMessage(user);
      if (problem) {
        db.logActivity({ listenerId: null, username: user.username, action: 'GUI_LOGIN_FAILED', path: signInRefusal(user), success: false });
        return { success: false, error: problem };
      }

      // Second factor (TOTP) when the user has turned it on
      const second = checkSecondFactor(db, user, totpCode);
      if (second !== 'ok') {
        if (second === 'invalid') {
          db.logActivity({ listenerId: null, username: user.username, action: 'GUI_LOGIN_FAILED', path: 'Invalid two-factor code', success: false });
        }
        return {
          success: false,
          requireTotp: true,
          error: second === 'required' ? 'Enter the code from your authenticator app' : 'Invalid two-factor code'
        };
      }

      // First login with the default password, or the account was flagged by an admin
      if (!isDirectoryUser(user) && requiresPasswordChange(user, password)) {
        pendingPasswordChangeUser = user;
        db.logActivity({
          listenerId: null,
          username: user.username,
          action: 'GUI_PASSWORD_CHANGE_REQUIRED',
          path: '/',
          success: true
        });
        return { success: true, requirePasswordChange: true };
      }

      if (mustSetUpTwoFactor(db, user)) {
        pendingTwoFactorUser = user;
        return { success: true, requireTwoFactorSetup: true };
      }

      completeLogin(user);
      return { success: true, user: { username: user.username, id: user.id } };
    } catch (error) {
      logger.error('Authentication error:', error);
      return { success: false, error: 'An error occurred during authentication' };
    }
  });

  // The generated password of a fresh install, shown in this computer's sign-in window
  // until the admin has chosen their own
  handle('get-initial-password', async () => (authenticatedUser ? null : readInitialPassword(db)));

  // Forced password change after authenticate-user returned requirePasswordChange
  handle('set-first-login-password', async (event, newPassword) => {
    const user = pendingPasswordChangeUser;
    if (!user) {
      return { success: false, error: 'No password change is pending' };
    }

    const problem = validateNewPassword(newPassword);
    if (problem) {
      return { success: false, error: problem };
    }
    if (db.checkPassword(user.username, newPassword)) {
      return { success: false, error: 'The new password must be different from the current one' };
    }

    db.updateUser(user.username, { password: newPassword, mustChangePassword: false });
    db.logActivity({
      listenerId: null,
      username: user.username,
      action: 'GUI_PASSWORD_CHANGED',
      path: '/',
      success: true
    });

    const current = db.getUser(user.username);
    if (!current) {
      // deleted meanwhile
      pendingPasswordChangeUser = null;
      return { success: false, error: 'Invalid username or password' };
    }
    if (mustSetUpTwoFactor(db, current)) {
      pendingPasswordChangeUser = null;
      pendingTwoFactorUser = current;
      return { success: true, requireTwoFactorSetup: true };
    }
    completeLogin(current);
    return { success: true };
  });

  // The sign-in window has shown the recovery codes of a two-factor setup that was required
  handle('finish-login', async () => {
    const current = pendingTwoFactorUser ? db.getUser(pendingTwoFactorUser.username) : undefined;
    if (!current || !current.guiEnabled || !accountActive(current) || mustSetUpTwoFactor(db, current)) {
      return { success: false, error: 'Sign in first' };
    }
    completeLogin(current);
    return { success: true };
  });

  // Everything below is a thin wrapper over the admin service (admin-service.ts),
  // which the web GUI uses too: the rules and the audit trail live there.
  const actor = (): Actor => ({ username: authenticatedUser?.username || 'system', channel: 'desktop' });

  // Share links created in the web file portal (link tokens are never shown to read-only users)
  handle('get-shares', async () => admin.shares(actor()));
  handle('revoke-share', async (event, id) => admin.revokeShare(actor(), Number(id)));

  // Brute-force protection
  handle('get-ip-bans', async () => admin.listBans());
  handle('unban-ip', async (event, ip) => admin.unban(actor(), String(ip)));
  handle('get-security-settings', async () => admin.guardSettings());
  handle('set-security-settings', async (event, settings) => admin.saveGuardSettings(actor(), settings));

  // Directory (LDAP / Active Directory) sign-in
  handle('get-ldap-settings', async () => admin.ldapSettings());
  handle('set-ldap-settings', async (event, settings) => admin.saveLdapSettings(actor(), settings));
  handle('test-ldap', async (event, username) => admin.testLdap(actor(), username || undefined));

  // Version and deployment (prefills the GitHub forms in Help & feedback)
  handle('get-app-info', async () => admin.appInfo());

  // Update notifications (GitHub Releases)
  handle('check-for-update', async () => admin.checkForUpdate());

  handle('open-external', async (event, url) => {
    // only this project's GitHub pages (releases, issue forms) and website
    if (typeof url === 'string' && ['https://github.com/slightlabs/slightsftp/', 'https://slightsftp.download/'].some(p => url.startsWith(p))) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  // Configuration backup / restore
  handle('export-backup', async (_event, passphrase?: string) => {
    // encrypt first: a passphrase that is too short fails before the save dialog
    const bundle = admin.exportBackup(actor(), passphrase);
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Save configuration backup',
      defaultPath: `slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`,
      filters: [{ name: 'SLightSFTP backup', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { cancelled: true };
    fs.writeFileSync(result.filePath, JSON.stringify(bundle), { mode: 0o600 });
    admin.audit(actor(), 'BACKUP_SAVED', result.filePath);
    return { success: true, path: result.filePath, encrypted: !!passphrase };
  });

  handle('import-backup', async (_event, passphrase?: string) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Restore configuration backup',
      properties: ['openFile'],
      filters: [{ name: 'SLightSFTP backup', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    let bundle: unknown;
    try {
      bundle = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
    } catch {
      throw new Error('This is not a SLightSFTP configuration backup');
    }
    return admin.restoreBackup(actor(), bundle, passphrase, result.filePaths[0]);
  });

  // Scheduled backups
  handle('get-backup-schedule', async () => admin.backupSchedule());
  handle('set-backup-schedule', async (_event, input) => admin.saveBackupSchedule(actor(), input));
  handle('run-backup-now', async () => admin.runBackupNow(actor()));

  // Personal access tokens for the REST API (signed-in user)
  handle('get-api-tokens', async () => (authenticatedUser ? admin.apiTokens(actor()) : []));
  handle('create-api-token', async (event, name, expiresInDays) => {
    if (!authenticatedUser) throw new Error('Not signed in');
    return admin.createApiToken(actor(), name, expiresInDays);
  });
  handle('revoke-api-token', async (event, id) => {
    if (!authenticatedUser) throw new Error('Token not found');
    return admin.revokeApiToken(actor(), Number(id));
  });

  // Recycle bin
  handle('get-trash', async () => admin.trash());
  handle('set-trash-settings', async (event, settings) => admin.saveTrashSettings(actor(), settings));
  handle('restore-trash-item', async (event, id) => admin.restoreTrashItem(actor(), Number(id)));
  handle('purge-trash-item', async (event, id) => admin.purgeTrashItem(actor(), Number(id)));
  handle('empty-trash', async () => admin.emptyTrash(actor()));

  // Audit export
  handle('get-audit-settings', async () => admin.auditSettings());
  handle('set-audit-settings', async (event, input) => admin.saveAuditSettings(actor(), input));
  handle('test-syslog', async () => admin.testSyslog(actor()));

  // Cloud storage connections
  handle('get-storage-connections', async () => admin.storageConnections());
  handle('create-storage-connection', async (event, input) => admin.createStorage(actor(), input));
  handle('update-storage-connection', async (event, id, input) => admin.updateStorage(actor(), Number(id), input));
  handle('delete-storage-connection', async (event, id) => admin.deleteStorage(actor(), Number(id)));
  handle('test-storage-connection', async (event, input, id) => admin.testStorage(actor(), input, id));

  // ── single sign-on (web GUI and portal; the desktop sign-in keeps passwords) ──
  const oidcRedirect = (settings: OidcSettings) => (settings.publicUrl ? callbackUrl(settings) : `${webServer?.getUrl() || 'http://localhost:3000'}/auth/oidc/callback`);
  handle('get-oidc-settings', async () => {
    const settings = admin.oidcSettings();
    return { ...settings, redirectUri: oidcRedirect(settings) };
  });
  handle('set-oidc-settings', async (event, input) => {
    const saved = admin.saveOidcSettings(actor(), input);
    return { ...saved, redirectUri: oidcRedirect(saved) };
  });

  // ── email notifications ──
  handle('get-email-settings', async () => admin.emailSettings(actor()));
  handle('set-email-settings', async (event, input) => admin.saveEmailSettings(actor(), input));
  handle('test-email', async (event, input) => admin.testEmail(actor(), input));

  // ── Let's Encrypt certificates ──
  handle('get-acme', async () => admin.acme());
  handle('set-acme', async (event, input) => admin.saveAcme(actor(), input));
  handle('issue-acme-certificate', async () => admin.issueAcmeCertificate(actor()));

  // ── user groups ──
  handle('get-groups', async () => admin.groups());
  handle('get-group', async (event, id) => admin.group(Number(id)));
  handle('get-group-memberships', async () => admin.groupMemberships());
  handle('create-group', async (event, input) => admin.createGroup(actor(), input));
  handle('update-group', async (event, id, input) => admin.updateGroup(actor(), Number(id), input));
  handle('delete-group', async (event, id) => admin.deleteGroup(actor(), Number(id)));

  // ── automatic actions ──
  handle('get-automations', async () => admin.automations());
  handle('create-automation', async (event, input) => admin.createAutomation(actor(), input));
  handle('update-automation', async (event, id, input) => admin.updateAutomation(actor(), Number(id), input));
  handle('delete-automation', async (event, id) => admin.deleteAutomation(actor(), Number(id)));
  handle('preview-automation', async (event, input) => admin.previewAutomation(actor(), input));
  handle('run-automation', async (event, id) => admin.runAutomation(actor(), Number(id)));

  // ── webhooks (read-only users see only each URL's host) ──
  handle('get-webhooks', async () => admin.webhooks(actor()));
  handle('create-webhook', async (event, input) => admin.createWebhook(actor(), input));
  handle('update-webhook', async (event, id, input) => admin.updateWebhook(actor(), Number(id), input));
  handle('delete-webhook', async (event, id) => admin.deleteWebhook(actor(), Number(id)));
  handle('test-webhook', async (event, id) => admin.testWebhook(actor(), Number(id)));

  // Server identity that admins can hand to users for verification
  handle('get-server-identity', async () => admin.serverIdentity());

  // Two-factor sign-in for the signed-in user
  // (or for one who has to set it up before the dashboard opens)
  const totpActor = (): Actor | null => {
    const user = authenticatedUser ?? pendingTwoFactorUser;
    return user ? { username: user.username, channel: 'desktop' } : null;
  };
  handle('totp-setup', async () => {
    const who = totpActor();
    if (!who) throw new Error('Not signed in');
    return admin.beginTotpSetup(who);
  });

  handle('totp-enable', async (event, code) => {
    const who = totpActor();
    const recoveryCodes = who && admin.enableTotp(who, code);
    if (!recoveryCodes) {
      throw new Error('That code is not valid. Check the time on your phone and try again.');
    }
    return { success: true, recoveryCodes };
  });

  handle('totp-disable', async (event, code) => {
    if (!authenticatedUser || !admin.disableTotp(actor(), code)) {
      throw new Error('Invalid two-factor code');
    }
    return { success: true };
  });

  handle('totp-recovery-codes', async (event, code) => {
    const recoveryCodes = authenticatedUser && admin.renewRecoveryCodes(actor(), code);
    if (!recoveryCodes) throw new Error('Invalid two-factor code');
    return { recoveryCodes };
  });

  // Get authenticated user info
  handle('get-authenticated-user', async () => {
    if (!authenticatedUser) return null;
    const current = admin.currentUser(actor());
    return { ...current, username: authenticatedUser.username, id: authenticatedUser.id };
  });

  // Logout handler
  handle('logout', async () => {
    const logoutUsername = authenticatedUser?.username || 'unknown';
    
    // Log logout activity
    db.logActivity({
      listenerId: null,
      username: logoutUsername,
      action: 'GUI_LOGOUT',
      path: '/',
      success: true
    });
    
    authenticatedUser = null;
    pendingPasswordChangeUser = null;
    pendingTwoFactorUser = null;
    isLoggingOut = true;
    
    // Update tray menu to disable dashboard option
    updateTrayMenu();
    
    // Close main window
    if (mainWindow) {
      mainWindow.close();
      mainWindow = null;
    }
    
    // Reset logout flag
    isLoggingOut = false;
    
    // Show login window again
    createLoginWindow();
    
    return { success: true };
  });

  // Users (password hashes and TOTP secrets never leave the main process)
  handle('create-user', async (event, user) => (await admin.createUser(actor(), user)).id);
  handle('get-user', async (event, username) => (db.getUser(username) ? admin.user(username) : undefined));
  handle('get-all-users', async () => admin.users());
  handle('update-user', async (event, username, updates, listeners, virtualPaths, permissions) => {
    await admin.updateUser(actor(), username, updates || {}, { listeners, virtualPaths, permissions });
  });
  handle('delete-user', async (event, username) => { await admin.deleteUser(actor(), username); });
  handle('get-user-usage', async (event, username) => admin.userUsage(username));
  handle('get-user-listeners', async (event, userId) => admin.userListeners(userId));
  handle('get-virtual-paths', async (event, userId) => admin.virtualPaths(userId));
  handle('get-permission', async (event, userId, listenerId) => admin.permission(userId, listenerId));

  handle('select-directory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0];
  });
  
  // Listeners
  handle('create-listener', async (event, listener) => (await admin.createListener(actor(), listener)).id);
  handle('get-listener', async (event, id) => db.getListener(id));
  handle('get-all-listeners', async () => admin.listeners());
  handle('update-listener', async (event, id, updates) => { await admin.updateListener(actor(), Number(id), updates); });
  handle('delete-listener', async (event, id) => { await admin.deleteListener(actor(), Number(id)); });
  handle('start-listener', async (event, id) => { await admin.startListener(actor(), Number(id)); });
  handle('stop-listener', async (event, id) => { await admin.stopListener(actor(), Number(id)); });
  handle('get-listener-status', async (event, id) => serverManager.getListenerStatus(id));

  handle('get-all-listener-statuses', async () => {
    const statuses: { listener: Listener; running: boolean }[] = admin.listenerStatuses();
    
    // Always add Web GUI Server to the list
    statuses.push({
      listener: {
        id: -1,
        name: 'Web GUI Server',
        protocol: webServer?.isHttps() ? 'HTTPS' : 'HTTP',
        port: webServer ? webServer.getPort() : parseInt(process.env.WEB_PORT || '3000'),
        bindingIp: '0.0.0.0',
        enabled: true,
        maxConnections: 100
      },
      running: webServer !== null
    });
    
    return statuses;
  });
  
  // Active SFTP / FTP sessions
  handle('get-active-sessions', async () => admin.activeSessions());
  handle('disconnect-session', async (event, sessionId) => admin.disconnectSession(actor(), String(sessionId)));

  // Activity log (clearing it is itself logged)
  handle('get-recent-activities', async (event, listenerId, limit, filter) => filter ? admin.findActivities(filter, Math.min(Number(limit) || 100, 10_000)) : admin.recentActivities(listenerId, limit));
  handle('get-activity-count', async () => admin.activityCount());
  handle('clear-activities-by-date', async (event, beforeDate) => {
    if (!beforeDate) throw new Error('Choose a date');
    return admin.clearActivities(actor(), String(beforeDate));
  });
  handle('clear-all-activities', async () => admin.clearActivities(actor()));
  handle('cleanup-old-activities', async () => admin.cleanupOldActivities(actor()));
  handle('get-old-logs-stats', async (event, retentionDays) => ({ count: admin.oldActivityCount(parseInt(retentionDays, 10)) }));

  handle('export-activity-log', async (event, filter) => {
    try {
      const result = await dialog.showSaveDialog(mainWindow!, {
        title: 'Save Activity Log',
        defaultPath: `activity-log-${new Date().toISOString().split('T')[0]}.csv`,
        filters: [
          { name: 'CSV Files', extensions: ['csv'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      });

      if (result.canceled || !result.filePath) {
        return { success: false, cancelled: true };
      }

      await pipeline(Readable.from(admin.exportActivities(actor(), filter)), fs.createWriteStream(result.filePath));
      return { success: true };
    } catch (err) {
      return { success: false, error: errorMessage(err) };
    }
  });

  // Settings (secrets are never returned)
  handle('get-setting', async (event, key) => admin.setting(key));
  handle('set-setting', async (event, key, value) => { admin.setSetting(actor(), String(key), value); });
  handle('get-all-settings', async () => admin.settings());

  // Users' files
  handle('browse-files', async (event, username, virtualPath) => {
    const { files } = await admin.browse(username, virtualPath);
    return { files: files.map(f => ({ name: f.name, size: f.size, mtime: f.modified, isDirectory: f.type === 'directory' })) };
  });

  handle('download-file', async (event, username, filePath) => {
    const target = await admin.downloadTarget(actor(), username, filePath);
    const saveTo = await dialog.showSaveDialog({ defaultPath: target.name, filters: [{ name: 'All Files', extensions: ['*'] }] });
    if (saveTo.canceled || !saveTo.filePath) return { success: false };
    if (target.kind === 'cloud') {
      await pipeline(await target.backend.read(target.key), fs.createWriteStream(saveTo.filePath));
    } else {
      await fs.promises.copyFile(target.localPath, saveTo.filePath);
    }
    admin.audit(actor(), 'FILE_DOWNLOAD', `${username}:${filePath}`);
    return { success: true, savedPath: saveTo.filePath };
  });

  // Windows service: run the server in the background, across sign-outs and reboots
  const logServiceAction = (action: string, detail: string, success = true) => db.logActivity({
    listenerId: null, username: authenticatedUser?.username || 'system', action, path: detail, success,
  });

  handle('get-service-status', async () => serviceStatus());

  handle('install-service', async (event, port?: number) => {
    const webPort = port === undefined || port === null || String(port) === '' ? serviceWebPort() : Number(port);
    if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) throw new Error('Enter a port between 1 and 65535');
    // hand the ports over: the service starts the same listeners and its own web GUI
    if (webServer) { await webServer.stop(); webServer = null; }
    await serverManager.stopAllListeners(3000);
    handListenersToService(true);
    try {
      const dirs = getAppDirectories();
      await getWindowsService().install({
        executable: process.execPath,
        script: path.join(app.getAppPath(), 'dist', 'web-only.js'),
        configDir: dirs.config,
        logDir: dirs.logs,
        webPort,
        runAsNode: true,
      });
      db.setSetting('serviceWebPort', String(webPort));
      logServiceAction('SERVICE_INSTALLED', `Windows service installed, web GUI on port ${webPort}`);
    } catch (err) {
      // take the listeners back so the server keeps working
      handListenersToService(false);
      await serverManager.startAllEnabledListeners();
      logServiceAction('SERVICE_INSTALL_FAILED', errorMessage(err), false);
      throw err;
    }
    return serviceStatus();
  });

  handle('uninstall-service', async () => {
    await getWindowsService().uninstall();
    logServiceAction('SERVICE_UNINSTALLED', 'Windows service removed; the desktop app runs the listeners again');
    handListenersToService(false);
    await serverManager.startAllEnabledListeners();
    return serviceStatus();
  });

  for (const [channel, action, run] of [
    ['start-service', 'SERVICE_STARTED', () => getWindowsService().start()],
    ['stop-service', 'SERVICE_STOPPED', () => getWindowsService().stop()],
    ['restart-service', 'SERVICE_RESTARTED', () => getWindowsService().restart()],
  ] as const) {
    handle(channel, async () => {
      try {
        await run();
        logServiceAction(action, 'Windows service');
      } catch (err) {
        logServiceAction(`${action}_FAILED`, errorMessage(err), false);
        throw err;
      }
      return serviceStatus();
    });
  }

  // Web Server control
  handle('start-web-server', async (event, port?: number) => {
    if (serverManager.isManagedElsewhere) {
      return { success: false, error: 'The web GUI runs in the SLightSFTP Windows service (Listeners → Windows service).' };
    }
    try {
      if (webServer) {
        return { success: false, error: 'Web server is already running' };
      }
      
      const webPort = port || parseInt(process.env.WEB_PORT || '3000');
      webServer = await createWebServer(webPort);
      
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_STARTED',
        path: `Web GUI server started on port ${webPort}`,
        success: true
      });
      
      return { success: true, port: webPort, https: webServer.isHttps(), url: webServer.getUrl() };
    } catch (err) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_START_FAILED',
        path: errorMessage(err),
        success: false
      });
      return { success: false, error: errorMessage(err) };
    }
  });

  handle('stop-web-server', async () => {
    try {
      if (!webServer) {
        return { success: false, error: 'Web server is not running' };
      }
      
      await webServer.stop();
      webServer = null;
      
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_STOPPED',
        path: 'Web GUI server stopped',
        success: true
      });
      
      return { success: true };
    } catch (err) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_STOP_FAILED',
        path: errorMessage(err),
        success: false
      });
      return { success: false, error: errorMessage(err) };
    }
  });

  handle('get-web-server-status', async () => {
    return { 
      running: webServer !== null,
      port: webServer ? webServer.getPort() : null,
      https: webServer ? webServer.isHttps() : db.getSetting('webHttps') === 'true',
      url: webServer ? webServer.getUrl() : null
    };
  });

  handle('update-web-server-port', async (event, newPort: number) => {
    try {
      // Stop existing web server if running
      if (webServer) {
        await webServer.stop();
        webServer = null;
      }
      
      // Start web server on new port
      webServer = await createWebServer(newPort);
      
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_PORT_CHANGED',
        path: `Web server port changed to ${newPort}`,
        success: true
      });
      
      return { success: true, port: newPort };
    } catch (err) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_PORT_CHANGE_FAILED',
        path: errorMessage(err),
        success: false
      });
      return { success: false, error: errorMessage(err) };
    }
  });
}

app.whenReady().then(async () => {
  // Ensure all required directories exist
  ensureDirectories();
  setCertificateDir(getAppDirectories().config);
  
  try {
    await initializeDatabase();
  } catch (err) {
    // e.g. a config.db from a newer version, or an unreadable data folder
    logger.error('Cannot open the configuration database:', err);
    dialog.showErrorBox('SLightSFTP cannot start', errorMessage(err));
    app.exit(1);
    return;
  }
  webhooks = new WebhookDispatcher(db);
  automations = new AutomationEngine(db);
  automations.start();
  backupScheduler = new BackupScheduler(db, app.getVersion());
  backupScheduler.start();
  acmeManager = new AcmeManager(db, {
    onIssued: cert => { webServer?.updateCertificate(cert); serverManager?.updateCertificate(cert); },
    log: (action, detail, success) => db.logActivity({ listenerId: null, username: 'system', action, path: detail, success }),
  });
  acmeManager.start();
  // Purge recycle-bin items past their retention period now and every hour
  purgeExpired(db);
  setInterval(() => { try { purgeExpired(db); } catch (err) { logger.error('Recycle bin cleanup failed:', err); } }, 3_600_000).unref();
  syslog = new SyslogForwarder(db);
  emailNotifier = new EmailNotifier(db);
  
  // Keep the activity log within its retention period: now and daily (the desktop
  // app often runs for weeks in the tray)
  const cleanupActivities = () => {
    try {
      const deletedCount = db.cleanupOldActivities();
      if (deletedCount > 0) logger.info(`Cleaned up ${deletedCount} old activity log entries`);
    } catch (err) {
      logger.error('Activity log cleanup failed:', err);
    }
  };
  cleanupActivities();
  setInterval(cleanupActivities, 86_400_000).unref();
  
  setupServerManager();
  admin = createAdminService();
  setupIpcHandlers();
  
  // Show login window instead of main window
  createLoginWindow();
  
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // On Windows/Linux, quit when all windows are closed
  // On macOS, apps typically stay open even when windows are closed
  if (process.platform !== 'darwin') {
    if (!isQuitting) {
      // If the window was minimized to tray, don't quit
      return;
    }
    app.quit();
  }
});

// Electron does not wait for async 'before-quit' handlers: hold the quit,
// stop the servers (letting transfers finish briefly), close the database,
// then quit for real
let cleanedUp = false;
let cleaning = false;
app.on('before-quit', (event) => {
  isQuitting = true;
  if (cleanedUp) return;
  event.preventDefault();
  if (cleaning) return; // a second quit request while cleaning up
  cleaning = true;
  logger.info('Application quitting - shutting down servers...');

  const finish = () => {
    cleanedUp = true;
    app.quit();
  };
  const hard = setTimeout(() => {
    logger.error('Shutdown took too long; quitting anyway');
    finish();
  }, 10_000);

  (async () => {
    try {
      if (webServer) {
        await webServer.stop();
        logger.info('Web server stopped');
      }
    } catch (err) {
      logger.error('Error stopping web server:', err);
    }
    backupScheduler?.stop();
    acmeManager?.stop();
    try {
      await serverManager.stopAllListeners(3000);
      logger.info('All servers stopped');
    } catch (err) {
      logger.error('Error stopping servers:', err);
    }
    // act on the last uploads (bounded: a large copy may take long)
    await Promise.race([automations?.stop(), new Promise(r => setTimeout(r, 3000))]).catch(() => undefined);
    // send the last collected notifications (bounded: the mail server may be down)
    await Promise.race([emailNotifier?.stop(), new Promise(r => setTimeout(r, 3000))]).catch(() => undefined);
    try {
      db?.close();
      logger.info('Database closed');
    } catch (err) {
      logger.error('Error closing database:', err);
    }
    clearTimeout(hard);
    finish();
  })();
});

// Last-resort logging: in the desktop app a stray error must not take the
// servers down (Electron reports uncaught exceptions in a dialog otherwise)
process.on('unhandledRejection', (reason) => logger.error('Unhandled promise rejection:', reason));
process.on('uncaughtException', (err) => logger.error('Uncaught exception:', err));
