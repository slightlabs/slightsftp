import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { DatabaseManager } from './database';
import { ServerManager } from './server-manager';
import { WebServer } from './web-server';
import logger from './logger';
import { resolveUserPath } from './path-utils';
import { requiresPasswordChange, validateNewPassword } from './password';
import { getServerCertificate, hostKeyFingerprint, setCertificateDir } from './tls';
import { describeShare } from './shares';
import { WebhookDispatcher, describeWebhook, validateWebhookInput } from './webhooks';
import * as groups from './groups';
import { AcmeManager, describeAcme, saveAcmeSettings } from './acme';
import { EmailNotifier, publicSmtpSettings, saveSmtpSettings } from './email-notify';
import { callbackUrl, publicOidcSettings, saveOidcSettings } from './oidc';
import { cleanAllowedIps, getLoginGuard, saveGuardSettings } from './login-guard';
import { beginTotpSetup, checkSecondFactor, confirmTotpSetup, disableTotp, publicUser } from './two-factor';
import { cleanAuthorizedKeys } from './authorized-keys';
import { SyslogForwarder, formatSyslog, readSyslogSettings, saveSyslogSettings } from './syslog';
import { checksumsEnabled } from './checksum';
import { getQuotaManager, quotaFromMegabytes } from './quota';
import { limitFromForm } from './bandwidth';
import { purgeExpired, purgeItem, recycleSettings, restoreItem, saveRecycleSettings } from './recycle-bin';
import { createApiToken } from './api-tokens';
import { exportBackup, restoreBackup } from './backup';
import { endSignIns } from './sessions';
import { BackupScheduler, readBackupSchedule, runBackup, saveBackupSchedule } from './backup-schedule';
import { checkForUpdate } from './update-check';
import { isDirectoryUser, verifyUserPassword } from './credentials';
import { publicLdapSettings, readLdapSettings, saveLdapSettings, testLdap } from './ldap-auth';
import { cloudTarget, deleteConnection, listConnectionsForAdmin, saveConnection, testConnectionInput } from './cloud-storage';
import { seedDefaultAdmin } from './default-admin';
import { ServiceState, WindowsService } from './windows-service';
import { assertAdminRemains, guiRoleFrom, isReadOnly, PRE_LOGIN_CHANNELS, READ_ONLY_ERROR, viewerMayInvoke } from './gui-roles';
import { SECRET_SETTINGS, publicSettings, validateSetting } from './settings-policy';

let mainWindow: BrowserWindow | null = null;
let loginWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let db: DatabaseManager;
let serverManager: ServerManager;
let webServer: WebServer | null = null;
let isQuitting = false;
let isLoggingOut = false;
let authenticatedUser: any = null;

/**
 * Every IPC handler goes through here: apart from the sign-in channels, the
 * caller must be signed in, and read-only GUI users may only read (and manage
 * their own sign-in). The pages are sandboxed, so this is the last line of
 * defence if a page were ever compromised.
 */
function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!PRE_LOGIN_CHANNELS.has(channel)) {
      const current = authenticatedUser ? db.getUser(authenticatedUser.username) : undefined;
      if (!current || !current.guiEnabled) throw new Error('Sign in first');
      if (isReadOnly(current) && !viewerMayInvoke(channel)) throw new Error(READ_ONLY_ERROR);
    }
    return fn(event, ...args);
  });
}

const desktopViewer = () => isReadOnly(authenticatedUser ? db.getUser(authenticatedUser.username) : undefined);
let pendingPasswordChangeUser: any = null;
let webhooks: WebhookDispatcher;
let syslog: SyslogForwarder;
let backupScheduler: BackupScheduler | undefined;
let acmeManager: AcmeManager | undefined;
let emailNotifier: EmailNotifier | undefined;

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
  } catch (err: any) {
    return { state: 'unsupported', webPort, url: null, error: err.message };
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
    icon: path.join(__dirname, '../assets/icon.png')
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
    icon: path.join(__dirname, '../assets/icon.png')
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
          label: 'About',
          click: () => {
            const iconPath = path.join(__dirname, '../assets/icon.png');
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
  const iconPath = path.join(__dirname, '../assets/icon.png');
  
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
      enabled: true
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

  // Development convenience: migrate legacy default ports to non-privileged values
  // so local runs don't require sudo/root.
  if (!app.isPackaged) {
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
        logger.info(`Migrated ${listener.name} port from ${listener.port} to ${legacy} for development`);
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
  const server = new WebServer(db, serverManager, port, { tls, webhooks, syslog, acme: acmeManager, email: emailNotifier, host: db.getSetting('webBindAddress') || '' });
  await server.start();
  return server;
}

/** Successful GUI sign-in: swap the login window for the dashboard. */
function completeLogin(user: any): void {
  authenticatedUser = user;
  pendingPasswordChangeUser = null;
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
    try {
      const user = db.getUser(username);
      
      // Return generic error for all failure cases (security best practice)
      if (!user || !user.guiEnabled) {
        return { success: false, error: 'Invalid username or password' };
      }

      if (!(await verifyUserPassword(db, user, password))) {
        return { success: false, error: 'Invalid username or password' };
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

      completeLogin(user);
      return { success: true, user: { username: user.username, id: user.id } };
    } catch (error) {
      logger.error('Authentication error:', error);
      return { success: false, error: 'An error occurred during authentication' };
    }
  });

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

    completeLogin(db.getUser(user.username));
    return { success: true };
  });

  // Share links created in the web file portal
  handle('get-shares', async () => {
    // link tokens grant access to files: never shown to read-only users
    return db.listShares().map(share => desktopViewer() ? { ...describeShare(share), token: undefined } : describeShare(share));
  });

  handle('revoke-share', async (event, id) => {
    const share = db.getShare(id);
    if (!share) throw new Error('Link not found');
    db.revokeShare(id);
    db.logActivity({
      listenerId: null,
      username: authenticatedUser?.username || 'system',
      action: 'SHARE_REVOKED',
      path: `${share.owner}:${share.virtualPath}`,
      success: true
    });
    return { success: true };
  });

  // Brute-force protection
  handle('get-ip-bans', async () => getLoginGuard(db).listBans());

  handle('unban-ip', async (event, ip) => {
    getLoginGuard(db).unban(ip);
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'IP_UNBANNED', path: ip, success: true });
    return { success: true };
  });

  handle('get-security-settings', async () => getLoginGuard(db).settings());

  handle('set-security-settings', async (event, settings) => {
    saveGuardSettings(db, settings || {});
    return getLoginGuard(db).settings();
  });

  // Directory (LDAP / Active Directory) sign-in
  handle('get-ldap-settings', async () => publicLdapSettings(db));
  handle('set-ldap-settings', async (event, settings) => {
    saveLdapSettings(db, settings || {});
    return publicLdapSettings(db);
  });
  handle('test-ldap', async (event, username) => testLdap(readLdapSettings(db), username || undefined));

  // Update notifications (GitHub Releases)
  handle('check-for-update', async () => checkForUpdate(db, app.getVersion()));

  handle('open-external', async (event, url) => {
    // only release pages of this project
    if (typeof url === 'string' && url.startsWith('https://github.com/slightlabs/slightsftp/')) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  // Configuration backup / restore
  handle('export-backup', async (_event: any, passphrase?: string) => {
    // encrypt first: a passphrase that is too short fails before the save dialog
    const bundle = exportBackup(db, app.getVersion(), typeof passphrase === 'string' && passphrase ? passphrase : undefined);
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Save configuration backup',
      defaultPath: `slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`,
      filters: [{ name: 'SLightSFTP backup', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { cancelled: true };
    fs.writeFileSync(result.filePath, JSON.stringify(bundle), { mode: 0o600 });
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'BACKUP_SAVED', path: result.filePath, success: true });
    return { success: true, path: result.filePath, encrypted: !!passphrase };
  });

  handle('import-backup', async (_event: any, passphrase?: string) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Restore configuration backup',
      properties: ['openFile'],
      filters: [{ name: 'SLightSFTP backup', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    let bundle: any;
    try {
      bundle = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
    } catch {
      throw new Error('This is not a SLightSFTP configuration backup');
    }
    await serverManager.stopAllListeners();
    try {
      const summary = await restoreBackup(db, bundle, typeof passphrase === 'string' ? passphrase : undefined);
      getQuotaManager(db).invalidate();
      db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'BACKUP_RESTORED', path: result.filePaths[0], success: true });
      return { success: true, ...summary };
    } finally {
      await serverManager.startAllEnabledListeners();
    }
  });

  // Scheduled backups
  handle('get-backup-schedule', async () => readBackupSchedule(db));
  handle('set-backup-schedule', async (_event: any, input: any) => saveBackupSchedule(db, input || {}));
  handle('run-backup-now', async () => ({ success: true, ...runBackup(db, app.getVersion()), schedule: readBackupSchedule(db) }));

  // Personal access tokens for the REST API (signed-in user)
  handle('get-api-tokens', async () => (authenticatedUser ? db.listApiTokens(authenticatedUser.username) : []));
  handle('create-api-token', async (event, name, expiresInDays) => {
    if (!authenticatedUser) throw new Error('Not signed in');
    const { token, info } = createApiToken(db, authenticatedUser.username, name, expiresInDays);
    db.logActivity({ listenerId: null, username: authenticatedUser.username, action: 'API_TOKEN_CREATED', path: info.name, success: true });
    return { ...info, token };
  });
  handle('revoke-api-token', async (event, id) => {
    const token = authenticatedUser && db.listApiTokens(authenticatedUser.username).find(t => t.id === id);
    if (!token) throw new Error('Token not found');
    db.deleteApiToken(id);
    return { success: true };
  });

  // Recycle bin
  const trashView = (item: any) => { const { trashPath, ...rest } = item; return rest; };
  handle('get-trash', async () => ({ settings: recycleSettings(db), items: db.listTrashItems().map(trashView) }));
  handle('set-trash-settings', async (event, settings) => {
    saveRecycleSettings(db, settings || {});
    return recycleSettings(db);
  });
  handle('restore-trash-item', async (event, id) => {
    const item = db.getTrashItem(id);
    if (!item) throw new Error('Not in the recycle bin');
    restoreItem(db, item);
    getQuotaManager(db).invalidate(item.username);
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'TRASH_RESTORED', path: `${item.username}:${item.virtualPath}`, success: true });
    return { success: true };
  });
  handle('purge-trash-item', async (event, id) => {
    const item = db.getTrashItem(id);
    if (!item) throw new Error('Not in the recycle bin');
    purgeItem(db, item);
    return { success: true };
  });
  handle('empty-trash', async () => {
    const items = db.listTrashItems();
    items.forEach(item => purgeItem(db, item));
    return { success: true, count: items.length };
  });

  // Audit export
  handle('get-audit-settings', async () => ({ syslog: readSyslogSettings(db), checksumUploads: checksumsEnabled(db) }));

  handle('set-audit-settings', async (event, input) => {
    if (input?.syslog) saveSyslogSettings(db, input.syslog);
    if (input?.checksumUploads !== undefined) db.setSetting('checksumUploads', input.checksumUploads ? 'true' : 'false');
    return { syslog: readSyslogSettings(db), checksumUploads: checksumsEnabled(db) };
  });

  handle('test-syslog', async () => {
    try {
      await syslog.send(formatSyslog({ listenerId: null, username: authenticatedUser?.username || 'admin', action: 'SYSLOG_TEST', path: '/', success: true, timestamp: new Date().toISOString() }, readSyslogSettings(db).facility));
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  });

  // Cloud storage connections
  handle('get-storage-connections', async () => listConnectionsForAdmin(db));

  handle('create-storage-connection', async (event, input) => {
    const conn = saveConnection(db, input || {});
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'STORAGE_CREATED', path: conn.name, success: true });
    return conn;
  });

  handle('update-storage-connection', async (event, id, input) => {
    const conn = saveConnection(db, input || {}, Number(id));
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'STORAGE_UPDATED', path: conn.name, success: true });
    return conn;
  });

  handle('delete-storage-connection', async (event, id) => {
    const conn = deleteConnection(db, Number(id));
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'STORAGE_DELETED', path: conn.name, success: true });
    return { success: true };
  });

  handle('test-storage-connection', async (event, input, id) => testConnectionInput(db, input || {}, id));

  // Webhooks
  // ── single sign-on (web GUI and portal; the desktop sign-in keeps passwords) ──
  const oidcRedirect = (settings: any) => (settings.publicUrl ? callbackUrl(settings) : `${webServer?.getUrl() || 'http://localhost:3000'}/auth/oidc/callback`);
  handle('get-oidc-settings', async () => {
    const settings = publicOidcSettings(db);
    return { ...settings, redirectUri: oidcRedirect(settings) };
  });
  handle('set-oidc-settings', async (event, input) => {
    const saved = saveOidcSettings(db, input || {});
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'OIDC_SETTINGS_CHANGED', path: saved.issuer || '-', success: true });
    return { ...saved, redirectUri: oidcRedirect(saved) };
  });

  // ── email notifications ──
  handle('get-email-settings', async () => {
    const settings: any = { ...publicSmtpSettings(db), lastResult: db.getSetting('smtpLastResult') || null };
    if (desktopViewer()) { settings.username = settings.username ? '…' : ''; settings.to = settings.to.map(() => '…'); }
    return settings;
  });
  handle('set-email-settings', async (event, input) => {
    const saved = saveSmtpSettings(db, input || {});
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'EMAIL_SETTINGS_CHANGED', path: saved.host || '-', success: true });
    return saved;
  });
  handle('test-email', async (event, input) => {
    await (emailNotifier ?? new EmailNotifier(db)).test(input || {});
    return { ok: true };
  });

  // ── Let's Encrypt certificates ──
  handle('get-acme', async () => describeAcme(db));
  handle('set-acme', async (event, input) => {
    const settings = saveAcmeSettings(db, input || {});
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'ACME_SETTINGS_CHANGED', path: settings.domains.join(', ') || '-', success: true });
    if (settings.enabled && !serverManager.isManagedElsewhere) void acmeManager?.renewIfDue();
    return describeAcme(db);
  });
  handle('issue-acme-certificate', async () => {
    if (serverManager.isManagedElsewhere) throw new Error('The Windows service manages the certificate: restart it to renew now.');
    if (!acmeManager) throw new Error('Not ready yet');
    await acmeManager.issueNow();
    return describeAcme(db);
  });

  // ── user groups ──
  const logGroup = (action: string, name: string) =>
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action, path: name, success: true });
  handle('get-groups', async () => groups.listGroups(db));
  handle('get-group', async (event, id) => {
    const group = groups.describeGroup(db, Number(id));
    if (!group) throw new Error('Group not found');
    return group;
  });
  handle('get-group-memberships', async () => groups.groupNamesByUser(db));
  handle('create-group', async (event, input) => {
    const group = serverManager.applyAccessChange('all', () => groups.createGroup(db, input));
    logGroup('GROUP_CREATED', group.name);
    return group;
  });
  handle('update-group', async (event, id, input) => {
    const group = serverManager.applyAccessChange('all', () => groups.updateGroup(db, Number(id), input));
    logGroup('GROUP_UPDATED', group.name);
    return group;
  });
  handle('delete-group', async (event, id) => {
    const group = serverManager.applyAccessChange('all', () => groups.deleteGroup(db, Number(id)));
    logGroup('GROUP_DELETED', group.name);
    return { success: true };
  });

  handle('get-webhooks', async () => db.listWebhooks().map(describeWebhook).map(h =>
    desktopViewer() ? { ...h, url: (() => { try { return `${new URL(h.url).origin}/…`; } catch { return '…'; } })() } : h));

  handle('create-webhook', async (event, input) => {
    const clean = validateWebhookInput(input || {});
    const id = db.createWebhook({ format: 'json', enabled: true, ...clean } as any);
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'WEBHOOK_CREATED', path: clean.name!, success: true });
    return describeWebhook(db.getWebhook(id)!);
  });

  handle('update-webhook', async (event, id, input) => {
    if (!db.getWebhook(id)) throw new Error('Webhook not found');
    db.updateWebhook(id, validateWebhookInput(input || {}, true));
    const hook = db.getWebhook(id)!;
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'WEBHOOK_UPDATED', path: hook.name, success: true });
    return describeWebhook(hook);
  });

  handle('delete-webhook', async (event, id) => {
    const hook = db.getWebhook(id);
    if (!hook) throw new Error('Webhook not found');
    db.deleteWebhook(id);
    db.logActivity({ listenerId: null, username: authenticatedUser?.username || 'system', action: 'WEBHOOK_DELETED', path: hook.name, success: true });
    return { success: true };
  });

  handle('test-webhook', async (event, id) => {
    const hook = db.getWebhook(id);
    if (!hook) throw new Error('Webhook not found');
    return webhooks.test(hook, authenticatedUser?.username || 'admin');
  });

  // Server identity that admins can hand to users for verification
  handle('get-server-identity', async () => {
    return { sshHostKeyFingerprint: hostKeyFingerprint() };
  });

  // Two-factor sign-in for the signed-in user
  handle('totp-setup', async () => {
    if (!authenticatedUser) throw new Error('Not signed in');
    return beginTotpSetup(db, authenticatedUser.username);
  });

  handle('totp-enable', async (event, code) => {
    if (!authenticatedUser || !confirmTotpSetup(db, authenticatedUser.username, code)) {
      throw new Error('That code is not valid. Check the time on your phone and try again.');
    }
    db.logActivity({ listenerId: null, username: authenticatedUser.username, action: 'GUI_2FA_ENABLED', path: '/', success: true });
    return { success: true };
  });

  handle('totp-disable', async (event, code) => {
    if (!authenticatedUser || !disableTotp(db, authenticatedUser.username, code)) {
      throw new Error('Invalid two-factor code');
    }
    db.logActivity({ listenerId: null, username: authenticatedUser.username, action: 'GUI_2FA_DISABLED', path: '/', success: true });
    return { success: true };
  });

  // Get authenticated user info
  handle('get-authenticated-user', async () => {
    logger.debug('IPC: get-authenticated-user called');
    const result = authenticatedUser ? { 
      username: authenticatedUser.username, 
      id: authenticatedUser.id,
      totpEnabled: !!db.getUser(authenticatedUser.username)?.totpEnabled,
      guiRole: guiRoleFrom(db.getUser(authenticatedUser.username)?.guiRole)
    } : null;
    logger.debug('Returning:', result);
    return result;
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

  // User operations
  handle('create-user', async (event, user) => {
    const { quotaMb, ...fields } = user || {};
    const userId = db.createUser({
      ...fields,
      guiRole: guiRoleFrom(fields.guiRole),
      allowedIps: cleanAllowedIps(fields.allowedIps),
      publicKey: cleanAuthorizedKeys(fields.publicKey),
      quotaBytes: quotaFromMegabytes(quotaMb),
      uploadLimitKBps: limitFromForm(fields.uploadLimitKBps),
      downloadLimitKBps: limitFromForm(fields.downloadLimitKBps)
    });
    
    // Log user creation
    db.logActivity({
      listenerId: null,
      username: authenticatedUser?.username || 'system',
      action: 'USER_CREATED',
      path: `/users/${user.username}`,
      success: true
    });
    
    return userId;
  });
  
  // Password hashes and TOTP secrets never leave the main process
  const withoutPassword = (user: any) => (user ? publicUser(user) : user);

  handle('get-user', async (event, username) => {
    return withoutPassword(db.getUser(username));
  });
  
  handle('get-all-users', async () => {
    return db.getAllUsers().map(withoutPassword);
  });
  
  handle('update-user', async (event, username, updates, listeners, virtualPaths, permissions) => {
    const user = db.getUser(username);
    if (!user) throw new Error('User not found');
    
    // Update user
    if (updates && updates.allowedIps !== undefined) {
      updates = { ...updates, allowedIps: cleanAllowedIps(updates.allowedIps) };
    }
    if (updates && updates.publicKey !== undefined) {
      updates = { ...updates, publicKey: cleanAuthorizedKeys(updates.publicKey) };
    }
    if (updates) {
      for (const key of ['uploadLimitKBps', 'downloadLimitKBps'] as const) {
        if (updates[key] !== undefined) updates = { ...updates, [key]: limitFromForm(updates[key]) };
      }
    }
    if (updates && updates.quotaMb !== undefined) {
      const { quotaMb, ...rest } = updates;
      updates = { ...rest, quotaBytes: quotaFromMegabytes(quotaMb) };
      getQuotaManager(db).invalidate(username);
    }
    if (updates) {
      // Admins may reset (turn off) two-factor sign-in, never set secrets or turn it on
      const { totpSecret: _s, totpPendingSecret: _p, totpEnabled, ...rest } = updates;
      updates = totpEnabled === false ? { ...rest, totpEnabled: false } : rest;
    }
    if (updates && updates.guiRole !== undefined) updates = { ...updates, guiRole: guiRoleFrom(updates.guiRole) };
    // never demote / lock out the last administrator
    if (updates) assertAdminRemains(db, username, Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined)));
    // SFTP / FTP sessions end when this changes the user's credentials or access
    serverManager.applyAccessChange([username], () => {
      db.updateUser(username, updates);
      // Replace subscriptions / permissions / virtual paths as sent by the Edit User dialog
      if (Array.isArray(listeners) && Array.isArray(virtualPaths)) {
        db.replaceUserAccess(user.id!, listeners, virtualPaths, Array.isArray(permissions) ? permissions : []);
      }
    });
    // a new password signs the user out everywhere (web GUI and file portal), revoked
    // GUI access out of the web GUI; sessions live in the database, so this works
    // whether or not the web server is running
    if (updates?.password) endSignIns(db, username);
    if (updates && (updates.password || updates.guiEnabled === false)) {
      db.deleteSessionsForUser('admin', username);
      webServer?.dropSessions(username);
    }

    // Log user update
    db.logActivity({
      listenerId: null,
      username: authenticatedUser?.username || 'system',
      action: 'USER_UPDATED',
      path: `/users/${username}`,
      success: true
    });
  });
  
  handle('delete-user', async (event, username) => {
    assertAdminRemains(db, username, 'delete');
    serverManager.applyAccessChange([username], () => db.deleteUser(username));
    endSignIns(db, username);
    webServer?.dropSessions(username);
    
    // Log user deletion
    db.logActivity({
      listenerId: null,
      username: authenticatedUser?.username || 'system',
      action: 'USER_DELETED',
      path: `/users/${username}`,
      success: true
    });
  });
  
  handle('get-user-usage', async (event, username) => {
    const user = db.getUser(username);
    if (!user) throw new Error('User not found');
    return getQuotaManager(db).usage(user);
  });

  handle('get-user-listeners', async (event, userId) => {
    return db.getUserListeners(userId);
  });
  
  handle('get-virtual-paths', async (event, userId) => {
    return db.getVirtualPaths(userId);
  });
  
  handle('get-permission', async (event, userId, listenerId) => {
    return db.getPermission(userId, listenerId);
  });
  
  handle('select-directory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0];
  });
  
  // Listener operations
  handle('create-listener', async (event, listener) => {
    const listenerId = db.createListener(listener);
    
    // Log listener creation
    db.logActivity({
      listenerId: listenerId,
      username: authenticatedUser?.username || 'system',
      action: 'LISTENER_CREATED',
      path: `/listeners/${listener.name}`,
      success: true
    });
    
    return listenerId;
  });
  
  handle('get-listener', async (event, id) => {
    return db.getListener(id);
  });
  
  handle('get-all-listeners', async () => {
    return db.getAllListeners();
  });
  
  handle('update-listener', async (event, id, updates) => {
    db.updateListener(id, updates);
    
    const listener = db.getListener(id);

    // Apply the new settings (e.g. port) to a running listener
    if (serverManager.isListenerRunning(id)) {
      if (listener?.enabled) {
        await serverManager.restartListener(id);
      } else {
        await serverManager.stopListener(id);
      }
    }
    
    // Log listener update
    db.logActivity({
      listenerId: id,
      username: authenticatedUser?.username || 'system',
      action: 'LISTENER_UPDATED',
      path: `/listeners/${listener?.name || id}`,
      success: true
    });
  });
  
  handle('delete-listener', async (event, id) => {
    const listener = db.getListener(id);
    
    if (serverManager.isListenerRunning(id)) {
      await serverManager.stopListener(id);
    }
    db.deleteListener(id);
    
    // Log listener deletion
    db.logActivity({
      listenerId: id,
      username: authenticatedUser?.username || 'system',
      action: 'LISTENER_DELETED',
      path: `/listeners/${listener?.name || id}`,
      success: true
    });
  });
  
  // Server management
  handle('start-listener', async (event, id) => {
    await serverManager.startListener(id);
    
    const listener = db.getListener(id);
    
    // Log listener start
    db.logActivity({
      listenerId: id,
      username: authenticatedUser?.username || 'system',
      action: 'LISTENER_STARTED',
      path: `/listeners/${listener?.name || id}`,
      success: true
    });
  });
  
  handle('stop-listener', async (event, id) => {
    await serverManager.stopListener(id);
    
    const listener = db.getListener(id);
    
    // Log listener stop
    db.logActivity({
      listenerId: id,
      username: authenticatedUser?.username || 'system',
      action: 'LISTENER_STOPPED',
      path: `/listeners/${listener?.name || id}`,
      success: true
    });
  });
  
  handle('get-listener-status', async (event, id) => {
    return serverManager.getListenerStatus(id);
  });
  
  handle('get-all-listener-statuses', async () => {
    const statuses = serverManager.getAllListenerStatuses();
    
    // Always add Web GUI Server to the list
    statuses.push({
      listener: {
        id: -1,
        name: 'Web GUI Server',
        protocol: (webServer?.isHttps() ? 'HTTPS' : 'HTTP') as any,
        port: webServer ? webServer.getPort() : parseInt(process.env.WEB_PORT || '3000'),
        bindingIp: '0.0.0.0',
        enabled: true,
        maxConnections: 100
      },
      running: webServer !== null
    });
    
    return statuses;
  });
  
  // Active sessions
  handle('get-active-sessions', async () => {
    return serverManager.getActiveSessions();
  });

  handle('disconnect-session', async (event, sessionId) => {
    const result = serverManager.disconnectSession(sessionId);
    
    // Log session disconnect
    db.logActivity({
      listenerId: null,
      username: authenticatedUser?.username || 'system',
      action: 'SESSION_DISCONNECTED',
      path: `/sessions/${sessionId}`,
      success: result
    });
    
    return result;
  });
  
  // Activity log
  handle('get-recent-activities', async (event, listenerId, limit) => {
    return db.getRecentActivities(listenerId, limit);
  });

  handle('get-activity-count', async () => {
    return db.getActivityCount();
  });

  // Clearing the log is itself logged (who, what, how much), so it leaves a trace
  const logCleared = (what: string, count: number) => db.logActivity({
    listenerId: null, username: authenticatedUser?.username || 'system', action: 'ACTIVITY_LOG_CLEARED', path: `${what}: ${count} entr${count === 1 ? 'y' : 'ies'}`, success: true,
  });

  handle('clear-activities-by-date', async (event, beforeDate) => {
    const count = db.clearActivitiesByDate(beforeDate);
    logCleared(`before ${beforeDate}`, count);
    return { count };
  });

  handle('clear-all-activities', async () => {
    const count = db.clearAllActivities();
    logCleared('all', count);
    return { count };
  });

  handle('cleanup-old-activities', async () => {
    const count = db.cleanupOldActivities();
    logCleared('older than the retention period', count);
    return { count };
  });

  handle('get-old-logs-stats', async (event, retentionDays) => {
    const count = db.getOldLogsStats(retentionDays);
    return { count };
  });

  handle('save-activity-log', async (event, csvContent) => {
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

      fs.writeFileSync(result.filePath, csvContent, 'utf-8');
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // Settings
  handle('get-setting', async (event, key) => {
    return SECRET_SETTINGS.has(key) ? undefined : db.getSetting(key);
  });

  handle('set-setting', async (event, key, value) => {
    const problem = validateSetting(String(key), String(value));
    if (problem) throw new Error(problem);
    db.setSetting(key, String(value));
  });

  handle('get-all-settings', async () => {
    return publicSettings(db.getAllSettings());
  });

  // File browsing
  handle('browse-files', async (event, username, path) => {
    const fs = require('fs');
    const pathModule = require('path');
    
    const user = db.getUser(username);
    if (!user) throw new Error('User not found');
    
    const virtualPaths = db.getEffectiveVirtualPaths(user.id!);
    if (virtualPaths.length === 0) {
      throw new Error('User has no virtual paths configured');
    }
    
    const resolved = resolveUserPath(virtualPaths, path);
    if (!resolved) throw new Error('No access to this path');
    const realPath = resolved.localPath;

    const cloud = cloudTarget(db, realPath);
    if (cloud) {
      const entries = await cloud.backend.list(cloud.key).catch(() => { throw new Error('Path not found'); });
      return { files: entries.map(e => ({ name: e.name, size: e.size, mtime: e.mtime, isDirectory: e.isDir })) };
    }
    
    if (!fs.existsSync(realPath) || !fs.statSync(realPath).isDirectory()) {
      throw new Error('Path not found');
    }
    
    const files = fs.readdirSync(realPath);
    const fileList = files.map((file: string) => {
      const filePath = pathModule.join(realPath, file);
      const stats = fs.statSync(filePath);
      return {
        name: file,
        size: stats.size,
        mtime: stats.mtime,
        isDirectory: stats.isDirectory()
      };
    });
    
    return { files: fileList };
  });

  handle('download-file', async (event, username, filePath) => {
    const fs = require('fs');
    const pathModule = require('path');
    
    const user = db.getUser(username);
    if (!user) throw new Error('User not found');
    
    const virtualPaths = db.getEffectiveVirtualPaths(user.id!);
    if (virtualPaths.length === 0) {
      throw new Error('User has no virtual paths configured');
    }
    
    const resolved = resolveUserPath(virtualPaths, filePath);
    if (!resolved) throw new Error('No access to this path');
    const realPath = resolved.localPath;

    const cloud = cloudTarget(db, realPath);
    if (cloud) {
      const entry = await cloud.backend.stat(cloud.key);
      if (!entry || entry.isDir) throw new Error('File not found');
      const saveTo = await dialog.showSaveDialog({ defaultPath: entry.name, filters: [{ name: 'All Files', extensions: ['*'] }] });
      if (saveTo.canceled || !saveTo.filePath) return { success: false };
      const { pipeline } = require('stream/promises');
      await pipeline(await cloud.backend.read(cloud.key), fs.createWriteStream(saveTo.filePath));
      return { success: true, savedPath: saveTo.filePath };
    }
    
    if (!fs.existsSync(realPath) || fs.statSync(realPath).isDirectory()) {
      throw new Error('File not found');
    }
    
    // Show save dialog
    const result = await dialog.showSaveDialog({
      defaultPath: pathModule.basename(realPath),
      filters: [
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    
    if (!result.canceled && result.filePath) {
      fs.copyFileSync(realPath, result.filePath);
      return { success: true, savedPath: result.filePath };
    }
    
    return { success: false };
  });

  // Windows service: run the server in the background, across sign-outs and reboots
  const logServiceAction = (action: string, detail: string, success = true) => db.logActivity({
    listenerId: null, username: authenticatedUser?.username || 'system', action, path: detail, success,
  });

  handle('get-service-status', async () => serviceStatus());

  handle('install-service', async (event, port?: number) => {
    const webPort = port === undefined || port === null || port === '' as any ? serviceWebPort() : Number(port);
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
    } catch (err: any) {
      // take the listeners back so the server keeps working
      handListenersToService(false);
      await serverManager.startAllEnabledListeners();
      logServiceAction('SERVICE_INSTALL_FAILED', err.message, false);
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
      } catch (err: any) {
        logServiceAction(`${action}_FAILED`, err.message, false);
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
    } catch (err: any) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_START_FAILED',
        path: err.message,
        success: false
      });
      return { success: false, error: err.message };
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
    } catch (err: any) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_STOP_FAILED',
        path: err.message,
        success: false
      });
      return { success: false, error: err.message };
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
    } catch (err: any) {
      db.logActivity({
        listenerId: null,
        username: authenticatedUser?.username || 'system',
        action: 'WEB_SERVER_PORT_CHANGE_FAILED',
        path: err.message,
        success: false
      });
      return { success: false, error: err.message };
    }
  });
}

app.whenReady().then(async () => {
  // Ensure all required directories exist
  ensureDirectories();
  setCertificateDir(getAppDirectories().config);
  
  try {
    await initializeDatabase();
  } catch (err: any) {
    // e.g. a config.db from a newer version, or an unreadable data folder
    logger.error('Cannot open the configuration database:', err);
    dialog.showErrorBox('SLightSFTP cannot start', err?.message || String(err));
    app.exit(1);
    return;
  }
  webhooks = new WebhookDispatcher(db);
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
