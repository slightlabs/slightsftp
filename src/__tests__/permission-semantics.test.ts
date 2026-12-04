/**
 * permission-semantics.test.ts — what each virtual-path permission means, the
 * same way over SFTP and FTP, against real servers and real files:
 *
 *   - "Apply to subdirectories" off: permissions cover the mapped folder and
 *     the entries directly in it, nothing deeper
 *   - Write creates, overwrites and edits; Append only adds to the end of an
 *     existing file (resume), never creates a file or changes existing bytes
 *   - Rename never silently destroys a file: replacing one needs Delete, and
 *     the replaced file goes to the recycle bin
 *   - paths outside every mapping do not exist (no fallback to the first
 *     mapping); folders that only lead to mappings are listed read-only
 *   - FTP: APPE / REST keep the existing content; a delete is logged once,
 *     after it happened; SITE CHMOD never changes modes
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { Client as FtpClient } from 'basic-ftp';
import { DatabaseManager } from '../database';
import { FTPServer } from '../ftp-server';
import { SFTPServer } from '../sftp-server';
import { classifyActivity } from '../webhooks';
import { matchVirtualPath, permissionReaches, virtualFolderChildren, vpAllows } from '../path-utils';
import { VirtualPath } from '../types';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';
const SftpClient = require('ssh2-sftp-client');

jest.setTimeout(60000);

const vp = (virtualPath: string, extra: Partial<VirtualPath> = {}): VirtualPath =>
  ({ userId: 1, virtualPath, localPath: '/srv/x', ...FULL_VPATH_PERMS, ...extra } as VirtualPath);

describe('path-utils: matching, virtual folders and reach', () => {
  test('matchVirtualPath picks the most specific mapping and never falls back', () => {
    const vps = [vp('/docs'), vp('/docs/private'), vp('/photos/2024')];
    expect(matchVirtualPath(vps, '/docs/a.txt')!.virtualPath).toBe('/docs');
    expect(matchVirtualPath(vps, '/docs/private/b')!.virtualPath).toBe('/docs/private');
    expect(matchVirtualPath(vps, '/docsx')).toBeNull();
    expect(matchVirtualPath(vps, '/')).toBeNull();
    expect(matchVirtualPath(vps, '/elsewhere/file')).toBeNull();
    expect(matchVirtualPath([vp('/')], '/anything/at/all')!.virtualPath).toBe('/');
  });

  test('virtualFolderChildren lists the folders that lead to mappings', () => {
    const vps = [vp('/docs'), vp('/photos/2024'), vp('/photos/2025/')];
    expect(virtualFolderChildren(vps, '/')).toEqual(['docs', 'photos']);
    expect(virtualFolderChildren(vps, '/photos')).toEqual(['2024', '2025']);
    expect(virtualFolderChildren(vps, '/photos/')).toEqual(['2024', '2025']);
    expect(virtualFolderChildren(vps, '/docs')).toBeNull();       // a real mapping
    expect(virtualFolderChildren(vps, '/nowhere')).toBeNull();    // leads nowhere
    expect(virtualFolderChildren([vp('/')], '/')).toBeNull();      // "/" itself is mapped
  });

  test('permissionReaches: with "apply to subdirectories" off only the mapped folder is covered', () => {
    const flat = vp('/data', { applyToSubdirs: false });
    expect(permissionReaches(flat, 'canList', '/data')).toBe(true);
    expect(permissionReaches(flat, 'canList', '/data/sub')).toBe(false);
    expect(permissionReaches(flat, 'canRead', '/data/a.txt')).toBe(true);
    expect(permissionReaches(flat, 'canRead', '/data/sub/a.txt')).toBe(false);
    expect(permissionReaches(flat, 'canCreateDir', '/data/new')).toBe(true);
    expect(permissionReaches(flat, 'canCreateDir', '/data/sub/new')).toBe(false);
    expect(permissionReaches(flat, 'canDelete', '/data/sub')).toBe(true); // the entry is directly inside
    const deep = vp('/data');
    expect(permissionReaches(deep, 'canRead', '/data/a/b/c/d.txt')).toBe(true);
    expect(permissionReaches(vp('/', { applyToSubdirs: false }), 'canRead', '/top.txt')).toBe(true);
    expect(permissionReaches(vp('/', { applyToSubdirs: false }), 'canRead', '/sub/deep.txt')).toBe(false);
  });

  test('vpAllows combines the flag and its reach; absent flags count as granted', () => {
    expect(vpAllows(vp('/d', { canDelete: false }), 'canDelete', '/d/x')).toBe(false);
    expect(vpAllows(vp('/d', { applyToSubdirs: false }), 'canRead', '/d/s/x')).toBe(false);
    expect(vpAllows({ virtualPath: '/d' } as VirtualPath, 'canRead', '/d/x')).toBe(true);
    expect(vpAllows(null, 'canRead', '/d/x')).toBe(false);
  });
});

describe('SFTP and FTP enforce the same permission semantics', () => {
  let dir: string;
  let prevCertDir: string | undefined;
  let db: DatabaseManager;
  let sftp: SFTPServer;
  let ftp: FTPServer;
  let sftpPort: number;
  let ftpPort: number;
  const events: any[] = [];
  const roots: Record<string, string> = {};

  /** a user with one mapping (or several) and a fresh folder */
  const makeUser = (username: string, mappings: Array<[string, Partial<VirtualPath>]>) => {
    const id = db.createUser({ username, password: 'Test-Pass-1', passwordEnabled: true, publicKey: '', guiEnabled: false });
    for (const [virtualPath, perms] of mappings) {
      const local = path.join(dir, username, virtualPath.replace(/\//g, '_') || 'root');
      fs.mkdirSync(local, { recursive: true });
      roots[`${username}:${virtualPath}`] = local;
      db.addVirtualPath({ userId: id, virtualPath, localPath: local, ...FULL_VPATH_PERMS, ...perms } as VirtualPath);
    }
    for (const listener of db.getAllListeners()) db.subscribeUserToListener(id, listener.id!);
  };

  const sftpAs = async (username: string) => {
    const c = new SftpClient();
    await c.connect({ host: '127.0.0.1', port: sftpPort, username, password: 'Test-Pass-1' });
    return c;
  };
  const ftpAs = async (username: string) => {
    const c = new FtpClient();
    await c.access({ host: '127.0.0.1', port: ftpPort, user: username, password: 'Test-Pass-1' });
    return c;
  };
  const upload = (c: FtpClient, text: string, to: string) => c.uploadFrom(Readable.from([Buffer.from(text)]), to);
  const settle = () => new Promise(r => setTimeout(r, 300));

  beforeAll(async () => {
    dir = makeTempDir('permission-semantics');
    prevCertDir = process.env.SLIGHTSFTP_CERT_DIR;
    process.env.SLIGHTSFTP_CERT_DIR = dir;
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    db.setSetting('recycleBinDir', path.join(dir, 'trash'));
    sftpPort = await getFreePort();
    ftpPort = await getFreePort();
    db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true });
    db.createListener({ name: 'FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true });

    makeUser('flat', [['/', { applyToSubdirs: false }]]);
    makeUser('appender', [['/', { canWrite: false, canAppend: true, canDelete: false, canRename: false, canCreateDir: false }]]);
    makeUser('renamer', [['/', { canDelete: false }]]);
    makeUser('editor', [['/', {}]]);
    makeUser('multi', [['/docs', {}], ['/photos/2024', { canWrite: false }]]);

    const listeners = db.getAllListeners();
    sftp = new SFTPServer(listeners.find(l => l.protocol === 'SFTP')!, db);
    ftp = new FTPServer(listeners.find(l => l.protocol === 'FTP')!, db);
    for (const server of [sftp, ftp]) server.on('activity', (a: any) => { db.logActivity(a); events.push(a); });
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

  describe('"Apply to subdirectories" off', () => {
    beforeAll(() => {
      const root = roots['flat:/'];
      fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(root, 'top.txt'), 'top');
      fs.writeFileSync(path.join(root, 'sub', 'inner.txt'), 'inner');
    });

    test('SFTP: the mapped folder works, its subfolders do not', async () => {
      const c = await sftpAs('flat');
      try {
        expect((await c.list('/')).map((f: any) => f.name).sort()).toEqual(['sub', 'top.txt']);
        expect((await c.get('/top.txt')).toString()).toBe('top');
        await expect(c.list('/sub')).rejects.toThrow(/denied/i);
        await expect(c.get('/sub/inner.txt')).rejects.toThrow(/denied/i);
        await expect(c.put(Buffer.from('x'), '/sub/new.txt')).rejects.toThrow(/denied/i);
        await expect(c.mkdir('/sub/deeper')).rejects.toThrow(/denied/i);
        await c.put(Buffer.from('ok'), '/new-top.txt');
        expect(fs.readFileSync(path.join(roots['flat:/'], 'new-top.txt'), 'utf8')).toBe('ok');
      } finally {
        await c.end();
      }
    });

    test('FTP: the mapped folder works, its subfolders do not', async () => {
      const c = await ftpAs('flat');
      try {
        expect((await c.list('/')).map(f => f.name).sort()).toEqual(expect.arrayContaining(['sub', 'top.txt']));
        await expect(c.list('/sub')).rejects.toThrow();
        await expect(upload(c, 'x', '/sub/new.txt')).rejects.toThrow();
        expect(fs.existsSync(path.join(roots['flat:/'], 'sub', 'new.txt'))).toBe(false);
      } finally {
        c.close();
      }
    });
  });

  describe('Append without Write', () => {
    beforeEach(() => fs.writeFileSync(path.join(roots['appender:/'], 'log.txt'), 'start;'));

    test('SFTP: appending to an existing file works; creating or overwriting does not', async () => {
      const c = await sftpAs('appender');
      try {
        await c.append(Buffer.from('more;'), '/log.txt');
        expect(fs.readFileSync(path.join(roots['appender:/'], 'log.txt'), 'utf8')).toBe('start;more;');
        await expect(c.append(Buffer.from('x'), '/brand-new.txt')).rejects.toThrow(/denied/i);
        expect(fs.existsSync(path.join(roots['appender:/'], 'brand-new.txt'))).toBe(false);
        await expect(c.put(Buffer.from('replaced'), '/log.txt')).rejects.toThrow(/denied/i);
        expect(fs.readFileSync(path.join(roots['appender:/'], 'log.txt'), 'utf8')).toBe('start;more;');
      } finally {
        await c.end();
      }
    });

    test('SFTP: an append-only handle cannot write over existing bytes', async () => {
      const c = await sftpAs('appender');
      try {
        const sftpWire = (c as any).sftp;
        const handle: Buffer = await new Promise((resolve, reject) =>
          sftpWire.open('/log.txt', 'r+', (err: any, h: Buffer) => (err ? reject(err) : resolve(h))));
        const writeAt = (offset: number, text: string) => new Promise<void>((resolve, reject) =>
          sftpWire.write(handle, Buffer.from(text), 0, text.length, offset, (err: any) => (err ? reject(err) : resolve())));
        await expect(writeAt(0, 'XX')).rejects.toThrow(/append/i);
        await writeAt(6, 'end');
        await new Promise(r => sftpWire.close(handle, r));
        expect(fs.readFileSync(path.join(roots['appender:/'], 'log.txt'), 'utf8')).toBe('start;end');
      } finally {
        await c.end();
      }
    });

    test('FTP: APPE adds to the end; STOR of an existing file or a new file is refused', async () => {
      const c = await ftpAs('appender');
      try {
        await c.appendFrom(Readable.from([Buffer.from('ftp;')]), '/log.txt');
        expect(fs.readFileSync(path.join(roots['appender:/'], 'log.txt'), 'utf8')).toBe('start;ftp;');
        await expect(upload(c, 'replaced', '/log.txt')).rejects.toThrow();
        await expect(upload(c, 'new', '/brand-new.txt')).rejects.toThrow();
        expect(fs.readFileSync(path.join(roots['appender:/'], 'log.txt'), 'utf8')).toBe('start;ftp;');
        expect(fs.existsSync(path.join(roots['appender:/'], 'brand-new.txt'))).toBe(false);
      } finally {
        c.close();
      }
    });
  });

  describe('resuming and appending keep existing content', () => {
    test('SFTP: opening for writing without TRUNC does not wipe the file (resume)', async () => {
      const file = path.join(roots['editor:/'], 'resume.bin');
      fs.writeFileSync(file, 'first-half|');
      const c = await sftpAs('editor');
      try {
        const sftpWire = (c as any).sftp;
        const handle: Buffer = await new Promise((resolve, reject) =>
          sftpWire.open('/resume.bin', 'r+', (err: any, h: Buffer) => (err ? reject(err) : resolve(h))));
        await new Promise<void>((resolve, reject) =>
          sftpWire.write(handle, Buffer.from('second-half'), 0, 11, 11, (err: any) => (err ? reject(err) : resolve())));
        await new Promise(r => sftpWire.close(handle, r));
      } finally {
        await c.end();
      }
      expect(fs.readFileSync(file, 'utf8')).toBe('first-half|second-half');
    });

    test('FTP: APPE keeps the existing content', async () => {
      const file = path.join(roots['editor:/'], 'appe.txt');
      fs.writeFileSync(file, 'one;');
      const c = await ftpAs('editor');
      try {
        await c.appendFrom(Readable.from([Buffer.from('two;')]), '/appe.txt');
      } finally {
        c.close();
      }
      expect(fs.readFileSync(file, 'utf8')).toBe('one;two;');
    });
  });

  describe('rename onto an existing file', () => {
    beforeEach(() => {
      for (const user of ['renamer', 'editor']) {
        fs.writeFileSync(path.join(roots[`${user}:/`], 'important.txt'), 'IMPORTANT');
        fs.writeFileSync(path.join(roots[`${user}:/`], 'junk.txt'), 'junk');
      }
    });

    test('SFTP: refused without Delete, and the existing file is untouched', async () => {
      const c = await sftpAs('renamer');
      try {
        await expect(c.rename('/junk.txt', '/important.txt')).rejects.toThrow(/exists|denied/i);
      } finally {
        await c.end();
      }
      expect(fs.readFileSync(path.join(roots['renamer:/'], 'important.txt'), 'utf8')).toBe('IMPORTANT');
      expect(fs.existsSync(path.join(roots['renamer:/'], 'junk.txt'))).toBe(true);
    });

    test('FTP: refused without Delete, and the existing file is untouched', async () => {
      const c = await ftpAs('renamer');
      try {
        await expect(c.rename('/junk.txt', '/important.txt')).rejects.toThrow();
      } finally {
        c.close();
      }
      expect(fs.readFileSync(path.join(roots['renamer:/'], 'important.txt'), 'utf8')).toBe('IMPORTANT');
    });

    test('with Delete: the file is replaced and the old one goes to the recycle bin (SFTP)', async () => {
      const before = db.listTrashItems('editor').length;
      const c = await sftpAs('editor');
      try {
        await c.rename('/junk.txt', '/important.txt');
      } finally {
        await c.end();
      }
      expect(fs.readFileSync(path.join(roots['editor:/'], 'important.txt'), 'utf8')).toBe('junk');
      const trash = db.listTrashItems('editor');
      expect(trash.length).toBe(before + 1);
      expect(fs.readFileSync(trash[0].trashPath, 'utf8')).toBe('IMPORTANT');
    });

    test('with Delete: the file is replaced and the old one goes to the recycle bin (FTP)', async () => {
      const before = db.listTrashItems('editor').length;
      const c = await ftpAs('editor');
      try {
        await c.rename('/junk.txt', '/important.txt');
      } finally {
        c.close();
      }
      expect(fs.readFileSync(path.join(roots['editor:/'], 'important.txt'), 'utf8')).toBe('junk');
      expect(db.listTrashItems('editor').length).toBe(before + 1);
    });

    test('a plain rename to a new name still works', async () => {
      const c = await sftpAs('renamer');
      try {
        await c.rename('/junk.txt', '/renamed.txt');
      } finally {
        await c.end();
      }
      expect(fs.readFileSync(path.join(roots['renamer:/'], 'renamed.txt'), 'utf8')).toBe('junk');
    });
  });

  describe('folders that only lead to mappings; nothing outside them', () => {
    beforeAll(() => {
      fs.writeFileSync(path.join(roots['multi:/docs'], 'a.txt'), 'doc');
      fs.writeFileSync(path.join(roots['multi:/photos/2024'], 'p.jpg'), 'jpg');
    });

    test('SFTP lists "/" and "/photos" as read-only folders and refuses unmapped paths', async () => {
      const c = await sftpAs('multi');
      try {
        expect((await c.list('/')).map((f: any) => f.name).sort()).toEqual(['docs', 'photos']);
        expect((await c.list('/photos')).map((f: any) => f.name)).toEqual(['2024']);
        expect((await c.list('/photos/2024')).map((f: any) => f.name)).toEqual(['p.jpg']);
        expect((await c.stat('/photos')).isDirectory).toBe(true);
        await expect(c.put(Buffer.from('x'), '/stray.txt')).rejects.toThrow(/denied/i);
        await expect(c.mkdir('/newtop')).rejects.toThrow(/denied/i);
        await expect(c.get('/nowhere/file.txt')).rejects.toThrow();
      } finally {
        await c.end();
      }
      // nothing was written into the first mapping's folder (the old fallback)
      expect(fs.readdirSync(roots['multi:/docs'])).toEqual(['a.txt']);
    });

    test('FTP lists "/" and "/photos" and refuses unmapped paths', async () => {
      const c = await ftpAs('multi');
      try {
        expect((await c.list('/')).map(f => f.name).sort()).toEqual(['docs', 'photos']);
        expect((await c.list('/photos')).map(f => f.name)).toEqual(['2024']);
        await c.cd('/photos');
        expect(await c.pwd()).toBe('/photos');
        await expect(upload(c, 'x', '/stray.txt')).rejects.toThrow();
        await c.cd('/docs');
        expect((await c.list()).map(f => f.name)).toEqual(['a.txt']);
      } finally {
        c.close();
      }
      expect(fs.readdirSync(roots['multi:/docs'])).toEqual(['a.txt']);
    });
  });

  describe('FTP audit events', () => {
    test('a delete is logged once, after it happened; a failed delete is not a "delete" event', async () => {
      const root = roots['editor:/'];
      fs.writeFileSync(path.join(root, 'gone.txt'), 'x');
      const c = await ftpAs('editor');
      try {
        events.length = 0;
        await c.remove('/gone.txt');
        await settle();
        expect(events.filter(e => e.username === 'editor').map(classifyActivity).filter(e => e === 'delete')).toHaveLength(1);

        events.length = 0;
        await expect(c.remove('/never-there.txt')).rejects.toThrow();
        await settle();
        const kinds = events.filter(e => e.username === 'editor').map(classifyActivity);
        expect(kinds).not.toContain('delete');
        expect(events.some(e => e.action === 'DELETE_FAILED')).toBe(true);
      } finally {
        c.close();
      }
    });

    test('SITE CHMOD is accepted but never changes the mode', async () => {
      const file = path.join(roots['editor:/'], 'mode.txt');
      fs.writeFileSync(file, 'x');
      fs.chmodSync(file, 0o640);
      const c = await ftpAs('editor');
      try {
        await c.send('SITE CHMOD 777 mode.txt');
      } finally {
        c.close();
      }
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    });
  });
});
