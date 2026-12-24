/**
 * main-process.test.ts — exercises the real Electron main process (main.ts).
 *
 * Only the `electron` module is replaced by a lightweight fake; the database,
 * ServerManager, FTP/SFTP servers and WebServer are all real. Every IPC handler
 * registered by main.ts is invoked exactly the way the renderer would call it.
 */
import * as fs from 'fs';
import { GUI_FILES, channelsUsedBy } from './helpers/gui-sources';
import * as path from 'path';
import * as http from 'http';
import * as net from 'net';
import { getFreePort, makeTempDir, removeDir, waitFor, FULL_VPATH_PERMS } from './helpers/test-env';

const SftpClient = require('ssh2-sftp-client');

jest.setTimeout(30000);

// ─── fake electron ──────────────────────────────────────────────────────────
const handlers = new Map<string, (...args: any[]) => any>();
const appEvents = new Map<string, Array<(...args: any[]) => any>>();
const windows: any[] = [];
const trays: any[] = [];
const menuTemplates: any[] = [];
let installDir = '';

jest.mock('electron', () => {
  const { EventEmitter } = require('events');

  class FakeBrowserWindow extends EventEmitter {
    options: any;
    loadedFile = '';
    visible = true;
    destroyed = false;
    webContents = { send: jest.fn(), setWindowOpenHandler: jest.fn(), on: jest.fn() };
    constructor(options: any) {
      super();
      this.options = options;
      windows.push(this);
    }
    loadFile(file: string) { this.loadedFile = file; return Promise.resolve(); }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit('close', event);
      if (!event.defaultPrevented) {
        this.destroyed = true;
        this.emit('closed');
      }
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
    isDestroyed() { return this.destroyed; }
    static getAllWindows() { return windows.filter(w => !w.destroyed); }
  }

  class FakeTray extends EventEmitter {
    menu: any;
    tooltip = '';
    constructor() { super(); trays.push(this); }
    setToolTip(t: string) { this.tooltip = t; }
    setContextMenu(m: any) { this.menu = m; }
    destroy() {}
  }

  const image = { resize: () => image, toDataURL: () => '' };

  return {
    app: {
      get isPackaged() { return true; },
      getPath: (name: string) => (name === 'exe' ? require('path').join(installDir, 'SLightSFTP') : installDir),
      getVersion: () => require('../../package.json').version,
      whenReady: () => Promise.resolve(),
      on: (event: string, cb: (...args: any[]) => any) => {
        if (!appEvents.has(event)) appEvents.set(event, []);
        appEvents.get(event)!.push(cb);
      },
      quit: jest.fn(),
    },
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    ipcMain: {
      handle: (channel: string, fn: (...args: any[]) => any) => handlers.set(channel, fn),
      on: jest.fn(),
    },
    Menu: {
      buildFromTemplate: (template: any) => { menuTemplates.push(template); return { template }; },
      setApplicationMenu: jest.fn(),
    },
    nativeImage: { createFromPath: () => image, createEmpty: () => image },
    dialog: {
      showOpenDialog: jest.fn(),
      showSaveDialog: jest.fn(),
      showMessageBox: jest.fn().mockResolvedValue({ response: 0 }),
      showErrorBox: jest.fn(),
    },
  };
});

const electron = require('electron');

/** Invoke an IPC handler the way ipcRenderer.invoke would. */
const invoke = (channel: string, ...args: any[]) => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No IPC handler registered for '${channel}'`);
  return fn({ sender: {} }, ...args);
};

/** Windows that still exist (open or hidden) for a given page. */
const ADMIN_PW = 'N3w-Admin-Pass';

const visibleWindows = (file: string) => windows.filter(w => !w.destroyed && w.loadedFile.endsWith(file));

describe('Electron main process (main.ts) with real backend', () => {
  let ftpRoot: string;

  beforeAll(async () => {
    installDir = makeTempDir('main');
    // Keep the default listeners (2222/2121) from binding during the test run
    const { ServerManager } = require('../server-manager');
    jest.spyOn(ServerManager.prototype, 'startAllEnabledListeners').mockResolvedValue(undefined);

    jest.isolateModules(() => { require('../main'); });
    await waitFor(() => handlers.has('authenticate-user') && windows.length > 0);

    ftpRoot = path.join(installDir, 'data', 'ftp-root');
  });

  afterAll(async () => {
    // quitting is held (preventDefault) until servers and database are closed, then app.quit() runs again
    const { app } = require('electron');
    const event = { preventDefault: jest.fn() };
    for (const cb of appEvents.get('before-quit') || []) cb(event);
    expect(event.preventDefault).toHaveBeenCalled();
    await waitFor(() => app.quit.mock.calls.length > 0);
    removeDir(installDir);
  });

  describe('first start', () => {
    test('creates the installation directory layout', () => {
      for (const dir of ['config', 'data', 'logs', path.join('data', 'ftp-root')]) {
        expect(fs.statSync(path.join(installDir, dir)).isDirectory()).toBe(true);
      }
      expect(fs.existsSync(path.join(installDir, 'config', 'config.db'))).toBe(true);
    });

    test('shows only the frameless login window, with the login page loaded', () => {
      const login = visibleWindows('login.html');
      expect(login).toHaveLength(1);
      expect(login[0].options.frame).toBe(false);
      expect(visibleWindows('index.html')).toHaveLength(0);
    });

    test('before sign-in, only the sign-in channels answer', async () => {
      await expect(invoke('get-all-users')).rejects.toThrow('Sign in first');
      await expect(invoke('create-user', { username: 'x', password: 'pw', passwordEnabled: true, guiEnabled: true })).rejects.toThrow('Sign in first');
      await expect(invoke('export-backup')).rejects.toThrow('Sign in first');
      expect(await invoke('get-authenticated-user')).toBeNull();
    });
  });

  describe('IPC contract with the GUI', () => {
    test.each(GUI_FILES)('every channel invoked by %s has a main-process handler', file => {
      const missing = channelsUsedBy(file).filter(c => !handlers.has(c));
      expect(missing).toEqual([]);
    });
  });

  describe('desktop login', () => {
    test('rejects unknown users and wrong passwords with the same generic message', async () => {
      const unknown = await invoke('authenticate-user', 'ghost', 'x');
      const wrong = await invoke('authenticate-user', 'admin', 'wrong');
      expect(unknown).toEqual({ success: false, error: 'Invalid username or password' });
      expect(wrong).toEqual(unknown);
      expect(await invoke('get-authenticated-user')).toBeNull();
    });


    let initialPassword: string;

    test('the generated admin password forces a new password before the dashboard opens', async () => {
      expect(await invoke('set-first-login-password', 'Whatever123')).toEqual({ success: false, error: 'No password change is pending' });

      // the published default password of older versions is not used any more
      expect((await invoke('authenticate-user', 'admin', 'admin123')).success).toBe(false);
      initialPassword = await invoke('get-initial-password');
      expect(initialPassword).toMatch(/^[A-Za-z0-9]{16}$/);
      const result = await invoke('authenticate-user', 'admin', initialPassword);
      expect(result).toEqual({ success: true, requirePasswordChange: true });
      expect(await invoke('get-authenticated-user')).toBeNull();
      expect(visibleWindows('login.html')).toHaveLength(1);
      expect(visibleWindows('index.html')).toHaveLength(0);

      expect(await invoke('set-first-login-password', 'short')).toMatchObject({ success: false, error: expect.stringMatching(/at least 8/) });
      expect(await invoke('set-first-login-password', 'admin123')).toMatchObject({ success: false, error: expect.stringMatching(/other than the default/) });
      expect(visibleWindows('index.html')).toHaveLength(0);
    });

    test('choosing a valid new password signs in and opens the dashboard and tray', async () => {
      expect(await invoke('set-first-login-password', ADMIN_PW)).toEqual({ success: true });
      expect(await invoke('get-authenticated-user')).toMatchObject({ username: 'admin' });
      expect((await invoke('get-user', 'admin')).mustChangePassword).toBe(false);
      expect((await invoke('get-user', 'admin')).password).toBeUndefined();

      // the generated password no longer works, and is no longer shown
      expect((await invoke('authenticate-user', 'admin', initialPassword)).success).toBe(false);
      expect(await invoke('get-initial-password')).toBeNull();

      expect(visibleWindows('login.html')).toHaveLength(0);
      const main = visibleWindows('index.html');
      expect(main).toHaveLength(1);
      // pages run isolated: preload bridge only, no Node.js
      expect(main[0].options.webPreferences).toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true });
      expect(main[0].options.webPreferences.preload).toMatch(/preload\.js$/);
      expect(trays).toHaveLength(1);
      expect(trays[0].tooltip).toBe('SLightSFTP Server');

      const recent = await invoke('get-recent-activities', undefined, 10);
      expect(recent.some((a: any) => a.action === 'GUI_LOGIN' && a.username === 'admin')).toBe(true);
    });

    test('seeds the default admin and non-privileged default listeners', async () => {
      const users = await invoke('get-all-users');
      expect(users.map((u: any) => u.username)).toEqual(['admin']);
      expect(await invoke('get-authenticated-user')).toMatchObject({ guiRole: 'admin' });

      const listeners = await invoke('get-all-listeners');
      expect(listeners.map((l: any) => [l.name, l.protocol, l.port])).toEqual([
        ['Default SFTP', 'SFTP', 2222],
        ['Default FTP', 'FTP', 2121],
      ]);
      // plain FTP stays off until the admin turns it on
      expect(listeners.map((l: any) => l.enabled)).toEqual([true, false]);

      const admin = await invoke('get-user', 'admin');
      expect(await invoke('get-user-listeners', admin.id)).toEqual(listeners.map((l: any) => l.id));
      const vps = await invoke('get-virtual-paths', admin.id);
      expect(vps[0]).toMatchObject({ virtualPath: '/', localPath: ftpRoot });
    });

    test('rejects users without GUI access', async () => {
      await invoke('create-user', { username: 'nogui', password: 'pw-nogui-1', passwordEnabled: true, guiEnabled: false });
      expect((await invoke('authenticate-user', 'nogui', 'pw-nogui-1')).success).toBe(false);
      // the failed attempt did not sign the admin out
      expect(await invoke('get-authenticated-user')).toMatchObject({ username: 'admin' });
      await invoke('delete-user', 'nogui');
    });

    test('the last administrator cannot be deleted, demoted or locked out', async () => {
      await expect(invoke('delete-user', 'admin')).rejects.toThrow(/last administrator/);
      await expect(invoke('update-user', 'admin', { guiRole: 'viewer' })).rejects.toThrow(/last administrator/);
      await expect(invoke('update-user', 'admin', { guiEnabled: false })).rejects.toThrow(/last administrator/);
      expect((await invoke('get-user', 'admin')).guiRole).toBe('admin');
    });

    test('closing the dashboard window minimises to tray instead of quitting', () => {
      const [main] = visibleWindows('index.html');
      main.close();
      expect(main.destroyed).toBe(false);
      expect(main.visible).toBe(false);
      trays[0].emit('click');
      expect(main.visible).toBe(true);
    });

    test('Help → About reports the real application version', async () => {
      const appMenu = menuTemplates.find(t => Array.isArray(t) && t.some((m: any) => m.label === 'Help'));
      const about = appMenu.find((m: any) => m.label === 'Help').submenu.find((i: any) => i.label === 'About');
      about.click();
      const opts = electron.dialog.showMessageBox.mock.calls.at(-1)[1];
      expect(opts.detail).toContain(`Version ${require('../../package.json').version}`);
    });
  });

  describe('user management handlers', () => {
    let listenerIds: number[];

    beforeAll(async () => {
      listenerIds = (await invoke('get-all-listeners')).map((l: any) => l.id);
    });

    test('create-user creates a user that can sign in; the hash is never exposed', async () => {
      const id = await invoke('create-user', { username: 'bob', password: 'bob-pass', passwordEnabled: true, guiEnabled: true });
      expect(typeof id).toBe('number');
      const bob = await invoke('get-user', 'bob');
      expect(bob.password).toBeUndefined(); // hashes never reach the renderer
      expect((await invoke('authenticate-user', 'bob', 'bob-pass')).success).toBe(true);
      // re-login as admin for the rest of the suite
      await invoke('logout');
      await invoke('authenticate-user', 'admin', ADMIN_PW);
    });

    test('update-user replaces subscriptions, permissions and virtual paths', async () => {
      const bob = await invoke('get-user', 'bob');
      await invoke('update-user', 'bob', { passwordEnabled: true, guiEnabled: false }, [listenerIds[0]], [
        { virtualPath: '/', localPath: ftpRoot, ...FULL_VPATH_PERMS },
        { virtualPath: '/docs', localPath: path.join(installDir, 'docs'), canRead: true, canList: true, canWrite: false },
      ], [
        { userId: bob.id, listenerId: listenerIds[0], canRead: true, canList: true, canCreate: true, canEdit: false, canAppend: false, canDelete: false, canCreateDir: false, canRename: false },
      ]);

      expect(await invoke('get-user-listeners', bob.id)).toEqual([listenerIds[0]]);
      const vps = await invoke('get-virtual-paths', bob.id);
      expect(vps.map((v: any) => v.virtualPath)).toEqual(['/', '/docs']);
      expect(vps[1]).toMatchObject({ canWrite: false, canRead: true });
      expect(await invoke('get-permission', bob.id, listenerIds[0])).toMatchObject({ canCreate: true, canEdit: false });
      expect((await invoke('get-user', 'bob')).guiEnabled).toBe(false);

      // a second update removes the subscription and the /docs path again
      await invoke('update-user', 'bob', {}, [], [{ virtualPath: '/', localPath: ftpRoot }], []);
      expect(await invoke('get-user-listeners', bob.id)).toEqual([]);
      expect((await invoke('get-virtual-paths', bob.id)).map((v: any) => v.virtualPath)).toEqual(['/']);
    });

    test('update-user with a new password re-hashes exactly once', async () => {
      await invoke('update-user', 'bob', { password: 'changed', guiEnabled: true }, [], [], []);
      expect((await invoke('authenticate-user', 'bob', 'changed')).success).toBe(true);
      await invoke('logout');
      await invoke('authenticate-user', 'admin', ADMIN_PW);
    });

    test('update-user for an unknown user throws', async () => {
      await expect(invoke('update-user', 'ghost', {}, [], [], [])).rejects.toThrow('User not found');
    });

    test('delete-user removes the user and records who did it', async () => {
      await invoke('delete-user', 'bob');
      expect(await invoke('get-user', 'bob')).toBeUndefined();
      const recent = await invoke('get-recent-activities', undefined, 20);
      expect(recent.find((a: any) => a.action === 'USER_DELETED')).toMatchObject({ username: 'admin', path: "Deleted user 'bob'" });
    });
  });

  describe('listener handlers drive real servers', () => {
    let sftpId: number;
    let port: number;

    beforeAll(async () => {
      port = await getFreePort();
      sftpId = await invoke('create-listener', { name: 'IPC SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
      // an enabled listener starts as soon as it is created (as in the web GUI)
      expect((await invoke('get-listener-status', sftpId)).running).toBe(true);
      await invoke('stop-listener', sftpId);
      const admin = await invoke('get-user', 'admin');
      const subs = await invoke('get-user-listeners', admin.id);
      await invoke('update-user', 'admin', {}, [...subs, sftpId], await invoke('get-virtual-paths', admin.id), []);
    });

    afterAll(async () => {
      if ((await invoke('get-listener-status', sftpId)).running) await invoke('stop-listener', sftpId);
    });

    test('start-listener accepts real SFTP connections; status reflects it', async () => {
      await invoke('start-listener', sftpId);
      expect((await invoke('get-listener-status', sftpId)).running).toBe(true);

      const client = new SftpClient();
      await client.connect({ host: '127.0.0.1', port, username: 'admin', password: ADMIN_PW, readyTimeout: 5000 });
      try {
        const sessions = await waitFor(async () => {
          const s = await invoke('get-active-sessions');
          return s.length ? s : null;
        });
        expect(sessions[0]).toMatchObject({ username: 'admin', protocol: 'SFTP', listenerName: 'IPC SFTP' });

        // the dashboard window is notified of server activity
        const [main] = visibleWindows('index.html');
        await waitFor(() => main.webContents.send.mock.calls.some(([ch]: any[]) => ch === 'activity-update'));

        expect(await invoke('disconnect-session', sessions[0].sessionId)).toBe(true);
      } finally {
        await client.end().catch(() => undefined);
      }
    });

    test('get-all-listener-statuses always includes the Web GUI pseudo-listener', async () => {
      const statuses = await invoke('get-all-listener-statuses');
      expect(statuses.find((s: any) => s.listener.id === sftpId).running).toBe(true);
      expect(statuses.find((s: any) => s.listener.id === -1)).toMatchObject({ running: false, listener: { protocol: 'HTTP' } });
    });

    test('update-listener moves a running listener to its new port', async () => {
      const newPort = await getFreePort();
      await invoke('update-listener', sftpId, { name: 'IPC SFTP', bindingIp: '127.0.0.1', port: newPort, enabled: true });
      expect((await invoke('get-listener', sftpId)).port).toBe(newPort);
      expect((await invoke('get-listener-status', sftpId)).running).toBe(true);

      await expect(new Promise((resolve, reject) => {
        const sock = net.connect(newPort, '127.0.0.1', () => { sock.end(); resolve(true); });
        sock.on('error', reject);
      })).resolves.toBe(true);
      port = newPort;
    });

    test('stop-listener closes the port', async () => {
      await invoke('stop-listener', sftpId);
      expect((await invoke('get-listener-status', sftpId)).running).toBe(false);
      await expect(new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => { sock.end(); resolve(true); });
        sock.on('error', reject);
      })).rejects.toThrow();
    });

    test('starting an unknown listener fails', async () => {
      await expect(invoke('start-listener', 99999)).rejects.toThrow(/not found/);
    });

    test('delete-listener removes it', async () => {
      const id = await invoke('create-listener', { name: 'Temp FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: await getFreePort(), enabled: false });
      await invoke('delete-listener', id);
      expect(await invoke('get-listener', id)).toBeUndefined();
    });
  });

  describe('activity log and settings handlers', () => {
    test('count, settings and old-log stats', async () => {
      expect(await invoke('get-activity-count')).toBeGreaterThan(0);
      await invoke('set-setting', 'logRetentionDays', '7');
      expect(await invoke('get-setting', 'logRetentionDays')).toBe('7');
      expect((await invoke('get-all-settings')).logRetentionDays).toBe('7');
      expect(await invoke('get-old-logs-stats', 7)).toEqual({ count: expect.any(Number) });
      expect(await invoke('cleanup-old-activities')).toEqual({ count: expect.any(Number) });
    });

    test('export-activity-log writes the matching entries to the chosen file, or reports cancellation', async () => {
      const target = path.join(installDir, 'export.csv');
      electron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target });
      expect(await invoke('export-activity-log', { action: 'SETTING_UPDATED' })).toEqual({ success: true });
      const lines = fs.readFileSync(target, 'utf8').trim().split('\n');
      expect(lines[0]).toBe('Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256');
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines.slice(1)) expect(line).toContain('SETTING_UPDATED');
      const found = await invoke('get-recent-activities', undefined, 5, { action: 'exported' });
      expect(found.map((a: any) => [a.action, a.path])).toEqual([['ACTIVITY_LOG_EXPORTED', 'action=SETTING_UPDATED']]);

      electron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: true });
      expect(await invoke('export-activity-log', {})).toEqual({ success: false, cancelled: true });
    });

    test('clear-activities-by-date without a date clears nothing', async () => {
      const before = await invoke('get-activity-count');
      await expect(invoke('clear-activities-by-date', '')).rejects.toThrow(/Choose a date/);
      expect(await invoke('get-activity-count')).toBe(before);
    });

    test('clear-activities-by-date and clear-all-activities report counts', async () => {
      const byDate = await invoke('clear-activities-by-date', new Date(Date.now() + 60_000).toISOString());
      expect(byDate.count).toBeGreaterThan(0);
      await invoke('set-setting', 'setupComplete', 'true'); // no activity
      expect(await invoke('clear-all-activities')).toEqual({ count: expect.any(Number) });
      // only the record of the clearing itself remains
      expect(await invoke('get-activity-count')).toBe(1);
      expect((await invoke('get-recent-activities', undefined, 10))[0].action).toBe('ACTIVITY_LOG_CLEARED');
    });
  });

  describe('file browser handlers', () => {
    beforeAll(() => {
      fs.mkdirSync(path.join(ftpRoot, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(ftpRoot, 'hello.txt'), 'hi');
      fs.writeFileSync(path.join(installDir, 'config', 'outside.txt'), 'nope');
    });

    test('browse-files lists directories and files with metadata', async () => {
      const { files } = await invoke('browse-files', 'admin', '/');
      const byName = Object.fromEntries(files.map((f: any) => [f.name, f]));
      expect(byName['hello.txt']).toMatchObject({ isDirectory: false, size: 2 });
      expect(byName.sub).toMatchObject({ isDirectory: true });
    });

    test('browse-files refuses to leave the virtual root', async () => {
      await expect(invoke('browse-files', 'admin', '/../../config')).rejects.toThrow(/No access/);
      expect(fs.existsSync(path.join(installDir, 'config', 'outside.txt'))).toBe(true);
    });

    test('download-file copies via the save dialog; refuses traversal and directories', async () => {
      const target = path.join(installDir, 'saved.txt');
      electron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target });
      expect(await invoke('download-file', 'admin', '/hello.txt')).toEqual({ success: true, savedPath: target });
      expect(fs.readFileSync(target, 'utf8')).toBe('hi');

      await expect(invoke('download-file', 'admin', '/../../config/outside.txt')).rejects.toThrow(/No access/);
      await expect(invoke('download-file', 'admin', '/sub')).rejects.toThrow(/is a directory/);
    });

    test('select-directory returns the chosen folder or null', async () => {
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/srv/data'] });
      expect(await invoke('select-directory')).toBe('/srv/data');
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
      expect(await invoke('select-directory')).toBeNull();
    });
  });

  describe('two-factor sign-in (desktop)', () => {
    test('set up, sign in with a code, admin reset', async () => {
      const { totp } = require('../totp');
      const realNow = Date.now.bind(Date);
      let offset = 0;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      try {
        expect((await invoke('get-authenticated-user')).totpEnabled).toBe(false);
        const setup = await invoke('totp-setup');
        expect(setup.qrSvg).toContain('<svg');
        await expect(invoke('totp-enable', '000000')).rejects.toThrow(/not valid/);
        await invoke('totp-enable', totp(setup.secret, Date.now()));
        expect((await invoke('get-authenticated-user')).totpEnabled).toBe(true);
        expect((await invoke('get-user', 'admin'))).not.toHaveProperty('totpSecret');

        await invoke('logout');
        expect(await invoke('authenticate-user', 'admin', ADMIN_PW)).toEqual({ success: false, requireTotp: true, error: 'Enter the code from your authenticator app' });
        expect(await invoke('authenticate-user', 'admin', ADMIN_PW, '111111')).toMatchObject({ success: false, requireTotp: true, error: 'Invalid two-factor code' });
        offset += 30_000;
        expect((await invoke('authenticate-user', 'admin', ADMIN_PW, totp(setup.secret, Date.now()))).success).toBe(true);

        // an admin reset (via Edit User) turns it off; secrets are not settable over IPC
        await invoke('update-user', 'admin', { totpEnabled: true, totpSecret: 'AAAA' }, [], await invoke('get-virtual-paths', (await invoke('get-user', 'admin')).id), []);
        expect((await invoke('get-user', 'admin')).totpEnabled).toBe(true);
        await invoke('update-user', 'admin', { totpEnabled: false });
        expect((await invoke('get-authenticated-user')).totpEnabled).toBe(false);
        await invoke('logout');
        expect((await invoke('authenticate-user', 'admin', ADMIN_PW)).success).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('automatic action handlers', () => {
    test('create, list, change, preview, run and delete', async () => {
      await expect(invoke('create-automation', { name: 'x', trigger: 'schedule', action: 'delete' })).rejects.toThrow(/folder/);
      const rule = await invoke('create-automation', { name: 'Tidy', trigger: 'schedule', action: 'delete', folder: '/tidy', olderThanDays: '30', intervalHours: '12' });
      expect(await invoke('get-automations')).toMatchObject([{ id: rule.id, olderThanDays: 30, intervalHours: 12 }]);
      expect(await invoke('update-automation', rule.id, { enabled: false })).toMatchObject({ enabled: false, nextRunAt: null });
      expect(await invoke('preview-automation', { trigger: 'schedule', action: 'delete', folder: '/tidy', olderThanDays: 30 })).toEqual({ files: 0, bytes: 0, list: [] });
      expect(await invoke('run-automation', rule.id)).toMatchObject({ files: 0, failed: 0 });
      expect(await invoke('delete-automation', rule.id)).toEqual({ success: true });
      await expect(invoke('run-automation', rule.id)).rejects.toThrow('Automatic action not found');
    });
  });

  describe('webhook handlers', () => {
    test('create, test, fire on a desktop sign-in, toggle and delete', async () => {
      const received: any[] = [];
      const rx = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => { received.push(JSON.parse(body)); res.end('ok'); });
      });
      const port = await new Promise<number>(r => rx.listen(0, '127.0.0.1', () => r((rx.address() as any).port)));
      try {
        await expect(invoke('create-webhook', { name: 'x', url: 'bad', events: ['login'] })).rejects.toThrow(/URL/);
        const hook = await invoke('create-webhook', { name: 'Logins', url: `http://127.0.0.1:${port}/`, events: ['login'], secret: 'abc' });
        expect(hook).toMatchObject({ name: 'Logins', events: ['login'], hasSecret: true, enabled: true });
        expect(hook).not.toHaveProperty('secret');

        expect(await invoke('test-webhook', hook.id)).toMatchObject({ ok: true, status: 200 });
        expect(received[0]).toMatchObject({ event: 'test' });

        await invoke('logout');
        await invoke('authenticate-user', 'admin', ADMIN_PW);
        await waitFor(() => received.some(r => r.event === 'login' && r.action === 'GUI_LOGIN' && r.username === 'admin'));

        expect((await invoke('update-webhook', hook.id, { enabled: false })).enabled).toBe(false);
        expect((await invoke('get-webhooks'))[0].lastStatus).toBe('OK 200');
        expect(await invoke('delete-webhook', hook.id)).toEqual({ success: true });
        expect(await invoke('get-webhooks')).toEqual([]);
        await expect(invoke('delete-webhook', hook.id)).rejects.toThrow('Webhook not found');
      } finally {
        rx.close();
      }
    });
  });

  describe('share link handlers', () => {
    test('links created in the portal are listed (without secrets) and can be revoked from the desktop', async () => {
      const port = await getFreePort();
      await invoke('start-web-server', port);
      try {
        await invoke('create-user', { username: 'sharer', password: 'Sharer-Pass1', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
        await invoke('update-user', 'sharer', {}, [], [{ virtualPath: '/', localPath: ftpRoot, ...FULL_VPATH_PERMS }], []);
        fs.writeFileSync(path.join(ftpRoot, 'shared.txt'), 'shared');

        const portal = require('supertest').agent(`http://127.0.0.1:${port}`);
        await portal.post('/portal/api/login').send({ username: 'sharer', password: 'Sharer-Pass1' }).expect(200);
        const created = (await portal.post('/portal/api/shares').send({ path: '/shared.txt', type: 'download', password: 'pass1234' }).expect(201)).body;

        const listed = await invoke('get-shares');
        expect(listed).toEqual([expect.objectContaining({ id: created.id, owner: 'sharer', virtualPath: '/shared.txt', status: 'active', hasPassword: true })]);
        expect(listed[0]).not.toHaveProperty('passwordHash');

        expect(await invoke('revoke-share', created.id)).toEqual({ success: true });
        expect((await invoke('get-shares'))[0].status).toBe('revoked');
        await require('supertest')(`http://127.0.0.1:${port}`).get(`/s/${created.token}/info`).expect(404);
        await expect(invoke('revoke-share', 12345)).rejects.toThrow('Link not found');
      } finally {
        await invoke('stop-web-server');
      }
    });
  });

  describe('embedded web GUI server handlers', () => {
    const get = (port: number, p: string) => new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, res => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
    });

    test('start → reachable over HTTP → status → stop', async () => {
      const port = await getFreePort();
      expect(await invoke('start-web-server', port)).toEqual({ success: true, port, https: false, url: `http://localhost:${port}` });
      expect(await get(port, '/login')).toBe(200);
      expect(await invoke('get-web-server-status')).toMatchObject({ running: true, port, https: false });
      expect(await invoke('start-web-server', port)).toMatchObject({ success: false, error: expect.stringMatching(/already running/) });

      expect(await invoke('stop-web-server')).toEqual({ success: true });
      expect(await invoke('get-web-server-status')).toMatchObject({ running: false, port: null });
      expect(await invoke('stop-web-server')).toMatchObject({ success: false });
    });

    test('with the webHttps setting on, the web GUI is served over HTTPS with a generated certificate', async () => {
      const https = require('https');
      const port = await getFreePort();
      await invoke('set-setting', 'webHttps', 'true');
      try {
        expect(await invoke('start-web-server', port)).toEqual({ success: true, port, https: true, url: `https://localhost:${port}` });
        expect(fs.existsSync(path.join(installDir, 'config', 'server.crt'))).toBe(true);
        const status = await new Promise<number>((resolve, reject) => {
          https.get({ host: '127.0.0.1', port, path: '/login', rejectUnauthorized: false, agent: false }, (res: any) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
        });
        expect(status).toBe(200);
        expect(await invoke('get-web-server-status')).toMatchObject({ running: true, https: true });
        const web = (await invoke('get-all-listener-statuses')).find((s: any) => s.listener.id === -1);
        expect(web.listener.protocol).toBe('HTTPS');
      } finally {
        await invoke('stop-web-server');
        await invoke('set-setting', 'webHttps', 'false');
      }
    });

    test('starting on a port that is already in use fails cleanly instead of hanging', async () => {
      const blocker = net.createServer();
      const port = await new Promise<number>(r => blocker.listen(0, () => r((blocker.address() as net.AddressInfo).port)));
      try {
        const result = await invoke('start-web-server', port);
        expect(result).toMatchObject({ success: false, error: expect.stringMatching(/EADDRINUSE/) });
        expect(await invoke('get-web-server-status')).toMatchObject({ running: false, port: null });
      } finally {
        blocker.close();
      }
    });
  });

  describe('logout', () => {
    test('logout closes the dashboard, shows the login window and keeps a single tray icon', async () => {
      await invoke('logout');
      expect(await invoke('get-authenticated-user')).toBeNull();
      expect(visibleWindows('index.html')).toHaveLength(0);
      expect(visibleWindows('login.html')).toHaveLength(1);

      await invoke('authenticate-user', 'admin', ADMIN_PW);
      expect(trays).toHaveLength(1);
      const recent = await invoke('get-recent-activities', undefined, 20);
      expect(recent.some((a: any) => a.action === 'GUI_LOGOUT')).toBe(true);
    });
  });
});
