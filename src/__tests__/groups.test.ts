/**
 * User groups: storage, the admin functions shared by the REST API and the
 * desktop app (groups.ts), effective access (own settings merged with the
 * groups'), the schema migration, and real SFTP / FTP sign-ins that get their
 * access only from a group.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { Client as FtpClient } from 'basic-ftp';
import { DatabaseManager, SCHEMA_VERSION } from '../database';
import { SqliteDatabase } from '../sqlite';
import { FTPServer } from '../ftp-server';
import { SFTPServer } from '../sftp-server';
import * as groups from '../groups';
import { connectionUsage } from '../cloud-storage';
import { VirtualPath } from '../types';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';
const SftpClient = require('ssh2-sftp-client');

jest.setTimeout(60000);

const newUser = (db: DatabaseManager, username: string) =>
  db.createUser({ username, password: 'Test-Pass-1', passwordEnabled: true, publicKey: '', guiEnabled: false });

describe('groups in the database', () => {
  let db: DatabaseManager;
  let listenerA: number;
  let listenerB: number;
  beforeEach(async () => {
    db = new DatabaseManager(':memory:');
    await db.init();
    listenerA = db.createListener({ name: 'A', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 30001, enabled: false });
    listenerB = db.createListener({ name: 'B', protocol: 'FTP', bindingIp: '127.0.0.1', port: 30002, enabled: false });
  });
  afterEach(() => db.close());

  test('names are required, trimmed, unique regardless of case', () => {
    const id = db.createGroup({ name: '  Accounting ', description: ' Finance team ' });
    expect(db.getGroup(id)).toMatchObject({ name: 'Accounting', description: 'Finance team', memberCount: 0 });
    expect(() => db.createGroup({ name: 'accounting' })).toThrow('already exists');
    expect(() => db.createGroup({ name: '   ' })).toThrow('Group name is required');
    expect(() => db.createGroup({ name: 'x'.repeat(65) })).toThrow('too long');
    const other = db.createGroup({ name: 'Sales' });
    expect(() => db.updateGroup(other, { name: 'ACCOUNTING' })).toThrow('already exists');
    db.updateGroup(id, { name: 'accounting' }); // renaming itself (case change) is fine
    expect(db.getGroupByName('ACCOUNTING')!.id).toBe(id);
    expect(db.getAllGroups().map(g => g.name)).toEqual(['accounting', 'Sales']);
  });

  test('members, from either side', () => {
    const alice = newUser(db, 'alice');
    const bob = newUser(db, 'bob');
    const g1 = db.createGroup({ name: 'G1' });
    const g2 = db.createGroup({ name: 'G2' });
    db.setGroupMembers(g1, [alice, bob, bob, 9999]); // duplicates and unknown ids are ignored
    expect(db.getGroupMembers(g1)).toEqual([alice, bob]);
    db.setUserGroups(alice, [g2, g1]);
    expect(db.getUserGroups(alice).map(g => g.name)).toEqual(['G1', 'G2']);
    db.setUserGroups(alice, [g2]);
    expect(db.getGroupMembers(g1)).toEqual([bob]);
    expect(db.getGroup(g2)!.memberCount).toBe(1);
  });

  test('effective listeners and permissions: a right granted by the user or any group counts', () => {
    const alice = newUser(db, 'alice');
    const readers = db.createGroup({ name: 'Readers' });
    const deleters = db.createGroup({ name: 'Deleters' });
    db.setGroupMembers(readers, [alice]);
    db.setGroupMembers(deleters, [alice]);
    expect(db.getEffectiveUserListeners(alice)).toEqual([]);
    expect(db.getEffectivePermission(alice, listenerA)).toBeUndefined();

    const none = { canRead: false, canCreate: false, canEdit: false, canAppend: false, canDelete: false, canList: false, canCreateDir: false, canRename: false };
    db.subscribeGroupToListener(readers, listenerA);
    db.setGroupPermission({ groupId: readers, listenerId: listenerA, ...none, canRead: true, canList: true });
    db.setGroupPermission({ groupId: deleters, listenerId: listenerA, ...none, canDelete: true });
    expect(db.getEffectiveUserListeners(alice)).toEqual([listenerA]);
    // Deleters is not subscribed to A, so its permission row does not count
    expect(db.getEffectivePermission(alice, listenerA)).toMatchObject({ ...none, canRead: true, canList: true });
    db.subscribeGroupToListener(deleters, listenerA);
    expect(db.getEffectivePermission(alice, listenerA)).toMatchObject({ ...none, canRead: true, canList: true, canDelete: true });

    db.subscribeUserToListener(alice, listenerB);
    db.setPermission({ userId: alice, listenerId: listenerA, ...none, canRename: true });
    expect(db.getEffectiveUserListeners(alice)).toEqual([listenerA, listenerB]);
    expect(db.getEffectivePermission(alice, listenerA)).toMatchObject({ canRead: true, canDelete: true, canRename: true, canCreate: false });

    db.unsubscribeGroupFromListener(readers, listenerA);
    expect(db.getGroupPermission(readers, listenerA)).toBeUndefined();
    expect(db.getEffectivePermission(alice, listenerA)).toMatchObject({ canRead: false, canDelete: true, canRename: true });
  });

  test('effective folders: own first, then the groups\'; the user\'s own mapping wins a clash', () => {
    const alice = newUser(db, 'alice');
    const g = db.createGroup({ name: 'Team' });
    db.setGroupMembers(g, [alice]);
    db.addVirtualPath({ userId: alice, virtualPath: '/home', localPath: '/srv/alice', ...FULL_VPATH_PERMS } as VirtualPath);
    db.addGroupVirtualPath({ groupId: g, virtualPath: '/shared', localPath: '/srv/team', canDelete: false });
    db.addGroupVirtualPath({ groupId: g, virtualPath: '/home/', localPath: '/srv/team-home' });
    const eff = db.getEffectiveVirtualPaths(alice);
    expect(eff.map(v => [v.virtualPath, v.localPath, v.groupName])).toEqual([
      ['/home', '/srv/alice', undefined],
      ['/shared', '/srv/team', 'Team'],
    ]);
    // group folders take the same defaults as a user's
    expect(eff[1]).toMatchObject({ userId: alice, canRead: true, canWrite: true, canList: true, canDelete: false, canRename: false, applyToSubdirs: true });
    // and are not listed among the user's own (the edit form, quota)
    expect(db.getVirtualPaths(alice)).toHaveLength(1);
  });

  test('deleting a user, a listener or a group removes what refers to it', () => {
    const alice = newUser(db, 'alice');
    const g = db.createGroup({ name: 'Team' });
    db.setGroupMembers(g, [alice]);
    db.subscribeGroupToListener(g, listenerA);
    db.setGroupPermission({ groupId: g, listenerId: listenerA, canRead: true, canCreate: true, canEdit: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true });
    db.addGroupVirtualPath({ groupId: g, virtualPath: '/x', localPath: '/srv/x' });

    db.deleteListener(listenerA);
    expect(db.getGroupListeners(g)).toEqual([]);
    expect(db.getGroupPermission(g, listenerA)).toBeUndefined();
    db.deleteUser('alice');
    expect(db.getGroupMembers(g)).toEqual([]);
    db.deleteGroup(g);
    expect(db.getGroup(g)).toBeUndefined();
    expect(db.getAllGroupVirtualPaths()).toEqual([]);
  });

  test('a failure inside a group save rolls the whole save back (nested transactions join the outer one)', () => {
    const alice = newUser(db, 'alice');
    expect(() => db.transactionally(() => {
      const id = db.createGroup({ name: 'Doomed' });
      db.setGroupMembers(id, [alice]); // its own transaction joins this one
      throw new Error('boom');
    })).toThrow('boom');
    expect(db.getGroupByName('Doomed')).toBeUndefined();
    expect(db.getUserGroups(alice)).toEqual([]);
  });

  test('a cloud connection used by a group folder is reported as in use', () => {
    const g = db.createGroup({ name: 'Team' });
    const conn = db.createStorageConnection({ name: 'bucket', type: 's3', config: { bucket: 'b', region: 'us-east-1' } } as any);
    db.addGroupVirtualPath({ groupId: g, virtualPath: '/cloud', localPath: `cloud://${conn}/` });
    expect(connectionUsage(db, conn)).toEqual(['group Team → /cloud']);
  });
});

describe('groups.ts (REST API and desktop app)', () => {
  let db: DatabaseManager;
  let listener: number;
  beforeEach(async () => {
    db = new DatabaseManager(':memory:');
    await db.init();
    listener = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 30003, enabled: false });
    newUser(db, 'alice');
    newUser(db, 'bob');
  });
  afterEach(() => db.close());

  test('create, describe, update and delete a whole group in one call each', () => {
    const created = groups.createGroup(db, {
      name: 'Scanners',
      description: 'Office scanners',
      members: ['alice'],
      listeners: [{ listenerId: listener, permissions: { canDelete: false, canRename: false } }],
      folders: [{ virtualPath: '/scans', localPath: '/srv/scans', canDelete: false }],
    });
    expect(created).toMatchObject({
      name: 'Scanners', description: 'Office scanners', members: ['alice'], memberCount: 1,
      listeners: [{ listenerId: listener, permissions: { canRead: true, canCreate: true, canDelete: false, canRename: false } }],
      folders: [{ virtualPath: '/scans', localPath: '/srv/scans', canRead: true, canWrite: true, canDelete: false }],
    });
    const folderId = created.folders[0].id;

    const updated = groups.updateGroup(db, created.id!, {
      members: ['bob', 'alice'],
      folders: [
        { id: folderId, virtualPath: '/scans', localPath: '/srv/scans2', canDelete: true },
        { virtualPath: '/archive', localPath: '/srv/archive', canWrite: false },
      ],
    });
    expect(updated.members).toEqual(['alice', 'bob']);
    expect(updated.listeners).toHaveLength(1); // not given: unchanged
    expect(updated.folders.map(f => [f.id === folderId, f.virtualPath, f.localPath])).toEqual([[true, '/scans', '/srv/scans2'], [false, '/archive', '/srv/archive']]);
    expect(groups.groupNamesByUser(db)).toMatchObject({ alice: ['Scanners'], bob: ['Scanners'] });

    const cleared = groups.updateGroup(db, created.id!, { listeners: [], folders: [] });
    expect(cleared.listeners).toEqual([]);
    expect(cleared.folders).toEqual([]);
    expect(groups.listGroups(db).map(g => g.name)).toEqual(['Scanners']);
    expect(groups.deleteGroup(db, created.id!).name).toBe('Scanners');
    expect(groups.describeGroup(db, created.id!)).toBeUndefined();
    expect(() => groups.deleteGroup(db, created.id!)).toThrow('Group not found');
  });

  test('bad input is refused before anything is written', () => {
    const bad: Array<[unknown, string]> = [
      [null, 'Invalid group'],
      [{}, 'Group name is required'],
      [{ name: 'G', members: ['nobody'] }, 'Unknown user: nobody'],
      [{ name: 'G', members: 'alice' }, 'Members must be a list'],
      [{ name: 'G', listeners: [{ listenerId: 999 }] }, 'Unknown listener: 999'],
      [{ name: 'G', listeners: [{ listenerId: listener, permissions: { canFly: true } }] }, 'Invalid permission: canFly'],
      [{ name: 'G', folders: [{ virtualPath: 'scans', localPath: '/srv' }] }, 'must start with /'],
      [{ name: 'G', folders: [{ virtualPath: '/scans', localPath: ' ' }] }, 'local path is required'],
      [{ name: 'G', folders: [{ virtualPath: '/a', localPath: '/x' }, { virtualPath: '/a/', localPath: '/y' }] }, 'listed twice'],
      [{ name: 'G', folders: [{ virtualPath: '/a///', localPath: '/x' }, { virtualPath: '/a', localPath: '/y' }] }, 'listed twice'],
      [{ name: 'G', folders: [{ virtualPath: '///', localPath: '/x' }, { virtualPath: '/', localPath: '/y' }] }, 'listed twice'],
      [{ name: 'G', description: 'x'.repeat(501) }, 'Description is too long'],
    ];
    for (const [input, message] of bad) expect(() => groups.createGroup(db, input)).toThrow(message);
    expect(db.getAllGroups()).toEqual([]);
    expect(() => groups.updateGroup(db, 12345, { name: 'X' })).toThrow('Group not found');
  });
});

describe('schema migration to groups', () => {
  test('a database from the previous version gains the group tables and keeps its users', async () => {
    const dir = makeTempDir('groups-migration');
    try {
      const file = path.join(dir, 'config.db');
      const db = new DatabaseManager(file);
      await db.init();
      newUser(db, 'olduser');
      db.close();
      const raw = new SqliteDatabase(file);
      for (const t of ['group_virtual_paths', 'group_permissions', 'group_listeners', 'group_members', 'user_groups']) raw.run(`DROP TABLE ${t}`);
      raw.run('PRAGMA user_version = 2');
      raw.close();

      const upgraded = new DatabaseManager(file);
      await upgraded.init();
      expect(upgraded.getUser('olduser')).toBeDefined();
      const g = upgraded.createGroup({ name: 'After upgrade' });
      upgraded.setGroupMembers(g, [upgraded.getUser('olduser')!.id!]);
      expect(upgraded.getUserGroups(upgraded.getUser('olduser')!.id!).map(x => x.name)).toEqual(['After upgrade']);
      upgraded.close();
      const check = new SqliteDatabase(file);
      expect(Number(check.exec('PRAGMA user_version')[0].values[0][0])).toBe(SCHEMA_VERSION);
      check.close();
    } finally {
      removeDir(dir);
    }
  });
});

describe('SFTP and FTP sign-ins with access only from a group', () => {
  let dir: string;
  let prevCertDir: string | undefined;
  let db: DatabaseManager;
  let sftp: SFTPServer;
  let ftp: FTPServer;
  let sftpPort: number;
  let ftpPort: number;
  let groupId: number;
  let teamDir: string;
  let ownDir: string;

  const sftpAs = async (username: string) => {
    const c = new SftpClient();
    await c.connect({ host: '127.0.0.1', port: sftpPort, username, password: 'Test-Pass-1', readyTimeout: 10000 });
    return c;
  };
  const ftpAs = async (username: string) => {
    const c = new FtpClient();
    await c.access({ host: '127.0.0.1', port: ftpPort, user: username, password: 'Test-Pass-1' });
    return c;
  };

  beforeAll(async () => {
    dir = makeTempDir('groups-live');
    prevCertDir = process.env.SLIGHTSFTP_CERT_DIR;
    process.env.SLIGHTSFTP_CERT_DIR = dir;
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    sftpPort = await getFreePort();
    ftpPort = await getFreePort();
    const sftpId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true });
    const ftpId = db.createListener({ name: 'FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true });
    teamDir = path.join(dir, 'team');
    ownDir = path.join(dir, 'carol-own');
    fs.mkdirSync(teamDir, { recursive: true });
    fs.mkdirSync(ownDir, { recursive: true });
    fs.writeFileSync(path.join(teamDir, 'handbook.txt'), 'team handbook');
    fs.writeFileSync(path.join(ownDir, 'mine.txt'), 'carol only');

    newUser(db, 'alice');   // access only through the group
    const carol = newUser(db, 'carol'); // own /shared overrides the group's
    db.addVirtualPath({ userId: carol, virtualPath: '/shared', localPath: ownDir, ...FULL_VPATH_PERMS } as VirtualPath);
    newUser(db, 'outsider'); // no access at all

    groupId = groups.createGroup(db, {
      name: 'Team',
      members: ['alice', 'carol'],
      listeners: [{ listenerId: sftpId }, { listenerId: ftpId }],
      folders: [{ virtualPath: '/shared', localPath: teamDir, canWrite: false, canAppend: false }],
    }).id!;

    const listeners = db.getAllListeners();
    sftp = new SFTPServer(listeners.find(l => l.protocol === 'SFTP')!, db);
    ftp = new FTPServer(listeners.find(l => l.protocol === 'FTP')!, db);
    for (const s of [sftp, ftp]) s.on('activity', (a: any) => db.logActivity(a));
    await sftp.start();
    await ftp.start();
  });

  afterAll(async () => {
    await sftp.stop();
    await ftp.stop();
    db.close();
    if (prevCertDir === undefined) delete process.env.SLIGHTSFTP_CERT_DIR;
    else process.env.SLIGHTSFTP_CERT_DIR = prevCertDir;
    removeDir(dir);
  });

  test('SFTP: a member reads the group folder; its read-only setting is enforced', async () => {
    const c = await sftpAs('alice');
    try {
      expect((await c.get('/shared/handbook.txt')).toString()).toBe('team handbook');
      await expect(c.put(Buffer.from('nope'), '/shared/new.txt')).rejects.toThrow();
    } finally {
      await c.end();
    }
    expect(fs.existsSync(path.join(teamDir, 'new.txt'))).toBe(false);
  });

  test('FTP: the same through the group\'s FTP listener', async () => {
    const c = await ftpAs('alice');
    try {
      const names = (await c.list('/shared')).map(e => e.name);
      expect(names).toContain('handbook.txt');
      await expect(c.uploadFrom(Readable.from([Buffer.from('x')]), '/shared/ftp.txt')).rejects.toThrow();
    } finally {
      c.close();
    }
  });

  test('a user\'s own folder with the same path overrides the group\'s', async () => {
    const c = await sftpAs('carol');
    try {
      const names = (await c.list('/shared')).map((e: any) => e.name);
      expect(names).toEqual(['mine.txt']);
      await c.put(Buffer.from('carol can write here'), '/shared/written.txt');
    } finally {
      await c.end();
    }
    expect(fs.readFileSync(path.join(ownDir, 'written.txt'), 'utf8')).toBe('carol can write here');
  });

  test('non-members are refused; removing a member takes effect at the next sign-in', async () => {
    await expect(sftpAs('outsider')).rejects.toThrow();
    groups.updateGroup(db, groupId, { members: ['carol'] });
    await expect(sftpAs('alice')).rejects.toThrow();
    groups.updateGroup(db, groupId, { members: ['alice', 'carol'] });
    const c = await sftpAs('alice');
    await c.end();
  });
});
