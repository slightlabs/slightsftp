/**
 * admin-service.test.ts — the one implementation of every admin action, used by
 * both the desktop app (IPC) and the web GUI (REST). These tests pin down the
 * rules that used to differ between the two front ends.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { Actor, AdminService, AuditEntry } from '../admin-service';
import { ForbiddenError, NotFoundError } from '../service-errors';
import { READ_ONLY_ERROR } from '../gui-roles';
import { getFreePort, makeTempDir, removeDir, FULL_VPATH_PERMS } from './helpers/test-env';

jest.setTimeout(30000);

describe('AdminService', () => {
  let dir: string;
  let root: string;
  let db: DatabaseManager;
  let manager: ServerManager;
  let audit: AuditEntry[];
  let signOuts: string[];
  let changedSettings: string[];
  let revokedTokens: number;
  let service: AdminService;

  const desktop: Actor = { username: 'admin', channel: 'desktop' };
  const web: Actor = { username: 'admin', channel: 'web', sessionId: 'keep-me' };
  const viewer: Actor = { username: 'vera', channel: 'desktop' };
  const lastAudit = () => audit[audit.length - 1];

  beforeAll(async () => {
    dir = makeTempDir('admin-service');
    root = path.join(dir, 'root');
    fs.mkdirSync(root);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    db.createUser({ username: 'admin', password: 'Adm1n-pass!', passwordEnabled: true, guiEnabled: true, guiRole: 'admin' } as any);
    db.createUser({ username: 'vera', password: 'V1ewer-pass!', passwordEnabled: true, guiEnabled: true, guiRole: 'viewer' } as any);
    manager = new ServerManager(db);
    service = new AdminService({
      db,
      serverManager: manager,
      appVersion: '0.0.0-test',
      audit: entry => audit.push(entry),
      endSignIns: (username, keep) => signOuts.push(`all:${username}:${keep ?? ''}`),
      endGuiSessions: (username, keep) => signOuts.push(`gui:${username}:${keep ?? ''}`),
      tokenRevoked: () => { revokedTokens++; },
      settingChanged: key => changedSettings.push(key),
    });
  });

  beforeEach(() => {
    audit = [];
    signOuts = [];
    changedSettings = [];
    revokedTokens = 0;
  });

  afterAll(async () => {
    await manager.stopAllListeners();
    db.close();
    removeDir(dir);
  });

  describe('audit trail', () => {
    test('one action name for both front ends; the web GUI adds its WEB_ prefix', () => {
      service.saveGuardSettings(desktop, { maxFailures: 7 });
      expect(lastAudit()).toMatchObject({ username: 'admin', action: 'SECURITY_SETTINGS_UPDATED', success: true, listenerId: null });
      service.saveGuardSettings(web, { maxFailures: 8 });
      expect(lastAudit()).toMatchObject({ action: 'WEB_SECURITY_SETTINGS_UPDATED' });
    });

    // these were silently unlogged in the desktop app
    test('settings changes, token revocation and recycle-bin purges are logged from the desktop too', () => {
      service.saveLdapSettings(desktop, {});
      expect(lastAudit().action).toBe('LDAP_SETTINGS_UPDATED');
      service.saveAuditSettings(desktop, { checksumUploads: true });
      expect(lastAudit().action).toBe('AUDIT_SETTINGS_UPDATED');
      service.saveTrashSettings(desktop, { retentionDays: 14 });
      expect(lastAudit()).toMatchObject({ action: 'TRASH_SETTINGS_CHANGED', path: 'keep 14 days' });
      service.setSetting(desktop, 'logRetentionDays', '60');
      expect(lastAudit()).toMatchObject({ action: 'SETTING_UPDATED', path: 'logRetentionDays=60' });
      expect(service.emptyTrash(desktop)).toEqual({ success: true, count: 0 });
      expect(lastAudit()).toMatchObject({ action: 'TRASH_EMPTIED', path: '0 item(s)' });

      const token = service.createApiToken(desktop, 'ci', 30);
      expect(lastAudit()).toMatchObject({ action: 'API_TOKEN_CREATED', path: 'ci' });
      service.revokeApiToken(desktop, token.id);
      expect(lastAudit()).toMatchObject({ action: 'API_TOKEN_REVOKED', path: 'ci' });
      expect(revokedTokens).toBe(1);
    });

    test('a failed listener or user change is logged as *_FAILED', async () => {
      await expect(service.createUser(desktop, { username: 'admin', password: 'x' })).rejects.toThrow();
      expect(lastAudit()).toMatchObject({ action: 'USER_CREATE_FAILED', success: false });
    });
  });

  describe('read-only users', () => {
    test('may read, but every change is refused by the service itself', async () => {
      expect(service.listeners()).toEqual(expect.any(Array));
      expect(() => service.setSetting(viewer, 'logRetentionDays', '1')).toThrow(ForbiddenError);
      expect(() => service.unban(viewer, '192.0.2.1')).toThrow(READ_ONLY_ERROR);
      expect(() => service.exportBackup(viewer)).toThrow(ForbiddenError);
      expect(() => service.createListener(viewer, { name: 'x', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 1, enabled: false })).toThrow(ForbiddenError);
      await expect(service.downloadTarget(viewer, 'admin', '/x')).rejects.toThrow(ForbiddenError);
      expect(audit).toEqual([]);
    });

    test('manage their own sign-in: personal API tokens', () => {
      const token = service.createApiToken(viewer, 'mine');
      expect(service.apiTokens(viewer).map(t => t.name)).toEqual(['mine']);
      expect(service.revokeApiToken(viewer, token.id)).toEqual({ success: true });
    });

    test('see automatic actions but cannot change, preview or run them', async () => {
      const rule = service.createAutomation(desktop, { name: 'Tidy', trigger: 'schedule', action: 'delete', folder: '/x', olderThanDays: 5 });
      expect(service.automations()).toMatchObject([{ name: 'Tidy' }]);
      expect(() => service.createAutomation(viewer, {})).toThrow(ForbiddenError);
      expect(() => service.updateAutomation(viewer, rule.id!, { enabled: false })).toThrow(ForbiddenError);
      expect(() => service.deleteAutomation(viewer, rule.id!)).toThrow(ForbiddenError);
      await expect(service.previewAutomation(viewer, rule as any)).rejects.toThrow(READ_ONLY_ERROR);
      await expect(service.runAutomation(viewer, rule.id!)).rejects.toThrow(READ_ONLY_ERROR);
      service.deleteAutomation(desktop, rule.id!);
    });

    test('see webhook URLs and e-mail recipients redacted', () => {
      service.createWebhook(desktop, { name: 'Slack', url: 'https://hooks.slack.com/services/T0/B0/secret', events: ['login_failed'] });
      expect(service.webhooks(desktop)[0].url).toContain('secret');
      expect(service.webhooks(viewer)[0].url).toBe('https://hooks.slack.com/…');
    });
  });

  describe('listeners', () => {
    test('an enabled listener starts when created; disabling a running one stops it', async () => {
      const port = await getFreePort();
      const listener = await service.createListener(desktop, { name: 'Svc SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true, tlsMode: 'none' });
      expect(manager.isListenerRunning(listener.id)).toBe(true);
      expect(audit.map(a => a.action)).toContain('LISTENER_CREATED');

      // the web GUI used to restart it here, which then failed because it is disabled
      await service.updateListener(web, listener.id, { enabled: false });
      expect(manager.isListenerRunning(listener.id)).toBe(false);
      expect(db.getListener(listener.id)!.enabled).toBe(false);

      await service.updateListener(desktop, listener.id, { enabled: true });
      expect(manager.isListenerRunning(listener.id)).toBe(true);

      await service.deleteListener(desktop, listener.id);
      expect(manager.isListenerRunning(listener.id)).toBe(false);
      expect(lastAudit()).toMatchObject({ action: 'LISTENER_DELETED', listenerId: listener.id });
    });

    test('deleting a missing listener is "not found"', async () => {
      await expect(service.deleteListener(desktop, 99999)).rejects.toBeInstanceOf(NotFoundError);
    });

    test('nothing starts while the Windows service runs the listeners', async () => {
      manager.setManagedElsewhere('the service runs them');
      try {
        const port = await getFreePort();
        const listener = await service.createListener(desktop, { name: 'Elsewhere', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
        expect(manager.isListenerRunning(listener.id)).toBe(false);
        await service.deleteListener(desktop, listener.id);
      } finally {
        manager.setManagedElsewhere(null);
      }
    });
  });

  describe('users', () => {
    test('only known fields are stored, and secrets are never returned', async () => {
      const { id, user } = await service.createUser(desktop, {
        username: 'carol', password: 'C4rol-pass!', passwordEnabled: true, quotaMb: '5',
        // not settable by an admin
        totpEnabled: true, totpSecret: 'JBSWY3DPEHPK3PXP',
      } as any);
      expect(id).toEqual(expect.any(Number));
      expect(user).not.toHaveProperty('password');
      const stored = db.getUser('carol')!;
      expect(stored.quotaBytes).toBe(5 * 1024 * 1024);
      expect(stored.totpEnabled).toBeFalsy();
      expect(service.user('carol')).not.toHaveProperty('password');
      expect(lastAudit()).toMatchObject({ action: 'USER_CREATED', path: "Created user 'carol'" });
    });

    test('a new password ends every sign-in except the session making the change', async () => {
      await service.updateUser(web, 'carol', { password: 'N3w-carol-pass!' });
      expect(signOuts).toEqual(['all:carol:keep-me']);
      expect(db.checkPassword('carol', 'N3w-carol-pass!')).toBe(true);
    });

    test('an empty password field leaves the password alone', async () => {
      await service.updateUser(desktop, 'carol', { password: '' });
      expect(db.checkPassword('carol', 'N3w-carol-pass!')).toBe(true);
      expect(signOuts).toEqual([]);
    });

    test('revoking GUI access ends the GUI sessions only', async () => {
      await service.updateUser(desktop, 'carol', { guiEnabled: true });
      await service.updateUser(desktop, 'carol', { guiEnabled: false });
      expect(signOuts).toEqual(['gui:carol:']);
    });

    test('the last administrator cannot be demoted or deleted', async () => {
      await expect(service.updateUser(desktop, 'admin', { guiRole: 'viewer' })).rejects.toThrow(/last administrator/);
      await expect(service.deleteUser(desktop, 'admin')).rejects.toThrow(/last administrator/);
      expect(lastAudit()).toMatchObject({ action: 'USER_DELETE_FAILED', success: false });
    });

    test('folder and subscription changes are audited and checked against the user', () => {
      service.addVirtualPath(desktop, 'carol', { virtualPath: '/', localPath: root, ...FULL_VPATH_PERMS });
      expect(lastAudit()).toMatchObject({ action: 'VIRTUAL_PATH_ADDED', path: 'carol:/' });
      const vp = service.userVirtualPaths('carol')[0];
      // a folder of another user is "not found"
      expect(() => service.deleteVirtualPath(desktop, 'admin', vp.id!)).toThrow(NotFoundError);
      expect(() => service.subscribe(desktop, 'nobody', 1)).toThrow(NotFoundError);
    });

    test('deleting a user ends all their sign-ins', async () => {
      await service.createUser(desktop, { username: 'dave', password: 'D4ve-pass!' });
      await service.deleteUser(desktop, 'dave');
      expect(signOuts).toEqual(['all:dave:']);
      expect(db.getUser('dave')).toBeUndefined();
    });
  });

  describe("users' files", () => {
    beforeAll(() => {
      fs.writeFileSync(path.join(root, 'hello.txt'), 'hi');
      fs.mkdirSync(path.join(root, 'sub'));
      const outside = path.join(dir, 'outside.txt');
      fs.writeFileSync(outside, 'secret');
      try {
        fs.symlinkSync(outside, path.join(root, 'escape.txt'));
        fs.symlinkSync(path.join(dir, 'missing'), path.join(root, 'dangling'));
      } catch { /* no symlinks on this platform */ }
    });

    test('a listing leaves out links that lead out of the folder, and a dangling link does not break it', async () => {
      const { files } = await service.browse('carol', '/');
      expect(files.map(f => f.name).sort()).toEqual(['hello.txt', 'sub']);
      expect(files.find(f => f.name === 'sub')!.type).toBe('directory');
    });

    test('downloads resolve inside the folder only', async () => {
      expect(await service.downloadTarget(desktop, 'carol', '/hello.txt')).toMatchObject({ kind: 'local', name: 'hello.txt' });
      await expect(service.downloadTarget(desktop, 'carol', '/../outside.txt')).rejects.toThrow(/No access/);
      await expect(service.downloadTarget(desktop, 'carol', '/sub')).rejects.toThrow(/is a directory/);
      await expect(service.downloadTarget(desktop, 'carol', '/nope.txt')).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('settings and activity', () => {
    test('a setting change is reported to the front end (the web GUI re-reads trustProxy)', () => {
      service.setSetting(desktop, 'trustProxy', '10.0.0.1');
      expect(changedSettings).toEqual(['trustProxy']);
    });

    test('invalid settings and secret keys are refused', () => {
      expect(() => service.setSetting(desktop, 'logRetentionDays', undefined)).toThrow(/value is required/);
      expect(service.setting('ldapBindPassword')).toBeUndefined();
    });

    test('clearing the log is itself logged', () => {
      expect(service.clearActivities(desktop)).toEqual({ count: expect.any(Number) });
      expect(lastAudit()).toMatchObject({ action: 'ACTIVITY_LOG_CLEARED' });
      expect(lastAudit().path).toMatch(/^all: \d+ entr(y|ies)$/);
    });

    test('disconnecting an unknown session reports it, and the attempt is logged as failed', () => {
      expect(service.disconnectSession(desktop, 'nope')).toBe(false);
      expect(lastAudit()).toMatchObject({ action: 'SESSION_DISCONNECTED', success: false });
    });
  });

  describe('automatic actions', () => {
    const old = { name: 'Old logs', trigger: 'schedule', action: 'delete', folder: '/logs', olderThanDays: 30 };

    test('are created, changed, previewed, run and deleted, each with an audit entry', async () => {
      const rule = service.createAutomation(web, old);
      expect(rule).toMatchObject({ enabled: true, intervalHours: 24, lastRunAt: null });
      expect(Date.parse(rule.nextRunAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
      expect(lastAudit()).toMatchObject({ action: 'WEB_AUTOMATION_CREATED', path: 'Old logs' });
      expect(service.updateAutomation(desktop, rule.id!, { olderThanDays: 10 })).toMatchObject({ olderThanDays: 10, folder: '/logs' });
      expect(await service.previewAutomation(desktop, { trigger: 'schedule', action: 'delete', folder: '/', olderThanDays: 1 })).toMatchObject({ files: 0 });
      expect(await service.runAutomation(desktop, rule.id!)).toEqual({ files: 0, failed: 0, message: 'ok: 0 files deleted' });
      expect(lastAudit()).toMatchObject({ action: 'AUTOMATION_STARTED' });
      expect(service.automations()[0].lastResult).toBe('ok: 0 files deleted');
      service.deleteAutomation(desktop, rule.id!);
      expect(lastAudit()).toMatchObject({ action: 'AUTOMATION_REMOVED' });
      expect(service.automations()).toEqual([]);
      expect(() => service.deleteAutomation(desktop, rule.id!)).toThrow(NotFoundError);
    });

    test('a rule switched on again, or put on a schedule, waits a whole interval first', () => {
      const { id } = service.createAutomation(desktop, old);
      const longAgo = new Date(Date.now() - 90 * 86_400_000);
      db.recordAutomationRun(id!, 'ok', longAgo);
      service.updateAutomation(desktop, id!, { enabled: false });
      expect(service.updateAutomation(desktop, id!, { olderThanDays: 9 }).lastRunAt).toBe(longAgo.toISOString());
      const on = service.updateAutomation(desktop, id!, { enabled: true });
      expect(Date.parse(on.nextRunAt!)).toBeGreaterThan(Date.now() + 23 * 3_600_000);

      service.updateAutomation(desktop, id!, { trigger: 'upload', action: 'copy', targetFolder: '/t' });
      db.recordAutomationRun(id!, 'ok', longAgo);
      const scheduled = service.updateAutomation(desktop, id!, old);
      expect(Date.parse(scheduled.nextRunAt!)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
      service.deleteAutomation(desktop, id!);
    });

    test('a user that does not exist is refused, but a rule for a deleted user can still be switched off', () => {
      expect(() => service.createAutomation(desktop, { ...old, usernameFilter: 'ghost' })).toThrow('There is no user "ghost"');
      const id = db.createAutomation({ ...(old as any), usernameFilter: 'ghost', onConflict: 'rename', intervalHours: 24, enabled: true });
      expect(service.updateAutomation(desktop, id, { enabled: false }).enabled).toBe(false);
      service.deleteAutomation(desktop, id);
    });
  });
});
