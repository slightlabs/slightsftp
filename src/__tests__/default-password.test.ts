/**
 * The published default password of versions before 1.15.2 (admin / admin123)
 * signs nobody in over SFTP or FTP: those clients cannot change it, so a server
 * still carrying it would be open to anyone. The web and desktop sign-in still
 * accept it, and force a new password.
 */
import { Client as FtpClient } from 'basic-ftp';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { verifyUserPassword } from '../credentials';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

const SftpClient = require('ssh2-sftp-client');
jest.setTimeout(30000);

describe('the published default password over SFTP and FTP', () => {
  let db: DatabaseManager;
  let servers: ServerManager;
  let dir: string;
  let sftpPort: number;
  let ftpPort: number;

  beforeAll(async () => {
    dir = makeTempDir('defaultpw');
    db = new DatabaseManager(':memory:');
    await db.init();
    [sftpPort, ftpPort] = [await getFreePort(), await getFreePort()];
    const perms = { canRead: true, canCreate: true, canEdit: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true };
    const ids = [
      db.createListener({ name: 's', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true }),
      db.createListener({ name: 'f', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true }),
    ];
    for (const [username, password] of [['admin', 'admin123'], ['alice', 'Al1ce-pass']]) {
      const userId = db.createUser({ username, password, passwordEnabled: true, guiEnabled: true, mustChangePassword: true });
      for (const listenerId of ids) {
        db.subscribeUserToListener(userId, listenerId);
        db.setPermission({ userId, listenerId, ...perms });
      }
      db.addVirtualPath({ userId, virtualPath: '/', localPath: dir, ...FULL_VPATH_PERMS });
    }
    servers = new ServerManager(db);
    await servers.startAllEnabledListeners();
  });

  afterAll(async () => {
    for (const l of db.getAllListeners()) await servers.stopListener(l.id!);
    db.close();
    removeDir(dir);
  });

  const sftpList = async (username: string, password: string) => {
    const c = new SftpClient();
    try {
      await c.connect({ host: '127.0.0.1', port: sftpPort, username, password, retries: 0 });
      return await c.list('/');
    } finally { await c.end().catch(() => undefined); }
  };
  const ftpList = async (username: string, password: string) => {
    const c = new FtpClient();
    try {
      await c.access({ host: '127.0.0.1', port: ftpPort, user: username, password });
      return await c.list('/');
    } finally { c.close(); }
  };

  test('SFTP refuses it', async () => {
    await expect(sftpList('admin', 'admin123')).rejects.toThrow(/authentication/i);
  });

  test('FTP refuses it', async () => {
    await expect(ftpList('admin', 'admin123')).rejects.toThrow();
  });

  test('other passwords work, also for a user flagged to change theirs in the GUI', async () => {
    expect(await sftpList('alice', 'Al1ce-pass')).toEqual([]);
    expect(await ftpList('alice', 'Al1ce-pass')).toEqual([]);
  });

  test('the GUI sign-in still recognises it (it then forces a new password)', async () => {
    const admin = db.getUser('admin')!;
    expect(await verifyUserPassword(db, admin, 'admin123')).toBe(true);
    expect(await verifyUserPassword(db, admin, 'admin123', true)).toBe(false);
  });

  test('works again once changed', async () => {
    db.updateUser('admin', { password: 'N3w-admin-pass', mustChangePassword: false });
    expect(await sftpList('admin', 'N3w-admin-pass')).toEqual([]);
  });
});
