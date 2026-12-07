jest.mock('../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  requestContext: new (require('async_hooks').AsyncLocalStorage)(),
}));

// Provide a real-ish FileSystem base so CustomFileSystem can extend it properly
jest.mock('ftp-srv', () => {
  class FileSystem {
    cwd: string = '/';
    root: string = '/tmp';
    constructor(_conn: any, options: any = {}) {
      this.cwd = options.cwd || '/';
      this.root = options.root || '/tmp';
    }
    get(_p: string) { return Promise.resolve({ size: 0, mtime: new Date(), isDirectory: () => false, isFile: () => true }); }
    list(_p: string) { return Promise.resolve([]); }
  }
  const FtpSrvMock = jest.fn().mockImplementation(() => {
    const { EventEmitter } = require('events');
    const em = new EventEmitter();
    em.listen = jest.fn().mockResolvedValue(undefined);
    em.close = jest.fn().mockResolvedValue(undefined);
    return em;
  });
  return { default: FtpSrvMock, FileSystem };
});

// deletes go through the recycle bin; its behaviour is covered in recycle-bin.test.ts
jest.mock('../recycle-bin', () => ({ deleteFileAsync: jest.fn(async () => 'deleted') }));

jest.mock('fs', () => {
  const real = jest.requireActual('fs');
  return {
    ...real,
    stat: jest.fn(),
    rmdir: jest.fn(),
    unlink: jest.fn(),
    mkdir: jest.fn(),
    rename: jest.fn(),
    chmod: jest.fn(),
    createWriteStream: jest.fn(),
    createReadStream: jest.fn(),
    promises: {
      ...real.promises,
      stat: jest.fn(),
      readdir: jest.fn(async () => []),
      rmdir: jest.fn(),
      rename: jest.fn(),
      // nothing exists at a rename's target unless a test says so
      lstat: jest.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
    },
  };
});

import { CustomFileSystem } from '../ftp-server';
import type { FtpConnection } from 'ftp-srv';
import * as fs from 'fs';
import { DatabaseManager } from '../database';
import { Listener, User, Permission, VirtualPath } from '../types';

const PERM_FULL: Permission = {
  userId: 1, listenerId: 1, canRead: true, canCreate: true, canEdit: true,
  canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true
};

const PERM_NONE: Permission = {
  userId: 1, listenerId: 1, canRead: false, canCreate: false, canEdit: false,
  canAppend: false, canDelete: false, canList: false, canCreateDir: false, canRename: false
};

const VP_ROOT: VirtualPath = {
  id: 1, userId: 1, virtualPath: '/', localPath: '/srv/ftp',
  canRead: true, canWrite: true, canAppend: true, canDelete: true,
  canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true
};

const VP_READONLY: VirtualPath = {
  id: 2, userId: 1, virtualPath: '/readonly', localPath: '/srv/readonly',
  canRead: true, canWrite: false, canAppend: false, canDelete: false,
  canList: true, canCreateDir: false, canRename: false, applyToSubdirs: true
};

const LISTENER: Listener = { id: 1, name: 'FTP', protocol: 'FTP', bindingIp: '0.0.0.0', port: 21, enabled: true };
const USER: User = { id: 1, username: 'alice', password: 'hash', passwordEnabled: true, publicKey: '', guiEnabled: false, createdAt: '' };

function makeMockDb() {
  return { getVirtualPaths: jest.fn().mockReturnValue([VP_ROOT]) } as any;
}

function makeFs(virtualPaths = [VP_ROOT], perm = PERM_FULL) {
  const conn = { ip: '127.0.0.1', on: jest.fn(), close: jest.fn() };
  const opts = { root: '/srv/ftp', cwd: '/' };
  const logCb = jest.fn();
  return { cfs: new CustomFileSystem(conn as unknown as FtpConnection, opts, makeMockDb(), USER, LISTENER, perm, virtualPaths, logCb), logCb };
}

describe('CustomFileSystem', () => {
  beforeEach(() => jest.clearAllMocks());

  // ── path mapping ──────────────────────────────────────────────────────────
  describe('_resolvePath()', () => {
    test('maps virtual path to local path', () => {
      const { cfs } = makeFs();
      const r = cfs._resolvePath('/uploads');
      expect(r.clientPath).toBe('/uploads');
      expect(r.fsPath).toContain('/srv/ftp');
    });

    test('a client path that looks like a server path is still a client path', () => {
      const { cfs } = makeFs();
      const r = cfs._resolvePath('/srv/ftp/file.txt');
      expect(r.clientPath).toBe('/srv/ftp/file.txt');
      expect(r.fsPath).toBe(require('path').resolve('/srv/ftp/srv/ftp/file.txt'));
    });

    test('the server path of a read-only folder never borrows another mapping\'s permissions', async () => {
      // "/" grants everything, "/readonly" (on /srv/readonly) grants no deletes:
      // "DELE /srv/readonly/x" must not delete /srv/readonly/x under "/"'s rights
      const { cfs } = makeFs([VP_ROOT, VP_READONLY]);
      const { deleteFileAsync } = require('../recycle-bin');
      (fs.promises.stat as jest.Mock).mockResolvedValue({ isDirectory: () => false, size: 1 });
      await cfs.delete('/srv/readonly/x').catch(() => undefined);
      await cfs.rename('/srv/readonly/x', '/y').catch(() => undefined);
      await cfs.write('/srv/readonly/new.txt').catch(() => undefined);
      const touched = [
        ...(deleteFileAsync as jest.Mock).mock.calls.map(c => c[3]),
        ...(fs.promises.rename as jest.Mock).mock.calls.map(c => c[0]),
        ...(fs.createWriteStream as jest.Mock).mock.calls.map(c => c[0]),
      ];
      expect(touched.some((p: string) => require('path').resolve(p).startsWith(require('path').resolve('/srv/readonly')))).toBe(false);
      // the real path of the read-only folder is still read-only
      await expect(cfs.delete('/readonly/x')).rejects.toThrow('Permission denied');
    });

    test('uses first virtual path as default', () => {
      const { cfs } = makeFs([VP_ROOT]);
      const r = cfs._resolvePath('/unknown/path');
      expect(r.fsPath).toContain('/srv/ftp');
    });
  });

  // ── permission checks ─────────────────────────────────────────────────────
  describe('Permission enforcement', () => {
    test('get() denies when canList is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.get('/file.txt')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('GET_DENIED', '/file.txt', false);
    });

    test('get() allows and maps path when canList is true', async () => {
      const { cfs } = makeFs([VP_ROOT], PERM_FULL);
      (fs as any).promises.stat.mockResolvedValue({ isDirectory: () => false, isFile: () => true, size: 10, mtime: new Date() });
      await cfs.get('/file.txt');
    });

    test('list() denies when canList is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.list('/')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('LIST_DENIED', '/', false);
    });

    test('list() allows when canList is true', async () => {
      const { cfs } = makeFs();
      await cfs.list('/');
    });

    test('write() denies when canCreate and canEdit both false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.write('/newfile.txt')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('WRITE_DENIED', '/newfile.txt', false);
    });

    test('write() allows when canCreate is true', async () => {
      const { cfs, logCb } = makeFs();
      const mockStream = { on: jest.fn().mockReturnThis(), write: jest.fn() };
      (fs.createWriteStream as jest.Mock).mockReturnValue(mockStream);
      const result = await cfs.write('/file.txt');
      expect(result).toHaveProperty('stream');
      expect(logCb).toHaveBeenCalledWith('WRITE', '/file.txt', true);
    });

    test('read() denies when canList is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.read('/file.txt')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('READ_DENIED', '/file.txt', false);
    });

    test('read() allows when canList is true', async () => {
      const { cfs, logCb } = makeFs();
      const mockStream = { on: jest.fn().mockReturnThis() };
      (fs.createReadStream as jest.Mock).mockReturnValue(mockStream);
      const result = await cfs.read('/file.txt');
      expect(result).toHaveProperty('stream');
      expect(logCb).toHaveBeenCalledWith('READ', '/file.txt', true);
    });

    test('delete() denies when canDelete is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.delete('/file.txt')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('DELETE_DENIED', '/file.txt', false);
    });

    test('mkdir() denies when canCreateDir is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.mkdir('/newdir')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('MKDIR_DENIED', '/newdir', false);
    });

    test('rename() denies when canRename is false', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.rename('/a', '/b')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('RENAME_DENIED', '/a -> /b', false);
    });

    test('virtual-path level read-only blocks write even with full listener permissions', async () => {
      const { cfs, logCb } = makeFs([VP_READONLY], PERM_FULL);
      await expect(cfs.write('/readonly/file.txt')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('WRITE_DENIED', '/readonly/file.txt', false);
    });
  });

  // ── file operation paths ──────────────────────────────────────────────────
  describe('File operations', () => {
    test('delete() unlinks a file', async () => {
      const { cfs, logCb } = makeFs();
      (fs.promises.stat as jest.Mock).mockResolvedValue({ isDirectory: () => false });
      await cfs.delete('/file.txt');
      expect(logCb).toHaveBeenCalledWith('DELETE', '/file.txt', true);
      expect(require('../recycle-bin').deleteFileAsync).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), expect.stringContaining('file.txt'));
    });

    test('delete() rmdirs a directory', async () => {
      const { cfs } = makeFs();
      (fs.promises.stat as jest.Mock).mockResolvedValue({ isDirectory: () => true });
      (fs.promises.rmdir as jest.Mock).mockResolvedValue(undefined);
      await cfs.delete('/emptydir');
      expect(fs.promises.rmdir).toHaveBeenCalledWith(expect.stringContaining('emptydir'));
    });

    test('delete() propagates stat error', async () => {
      const { cfs, logCb } = makeFs();
      (fs.promises.stat as jest.Mock).mockRejectedValue(new Error('ENOENT'));
      await expect(cfs.delete('/missing.txt')).rejects.toThrow('ENOENT');
      expect(logCb).toHaveBeenCalledWith('DELETE_FAILED', '/missing.txt', false);
    });

    test('mkdir() creates directory', async () => {
      const { cfs, logCb } = makeFs();
      (fs.mkdir as unknown as jest.Mock).mockImplementation((_p: any, _o: any, cb: any) => cb(null));
      await cfs.mkdir('/newdir');
      expect(logCb).toHaveBeenCalledWith('MKDIR', '/newdir', true);
    });

    test('mkdir() propagates error', async () => {
      const { cfs, logCb } = makeFs();
      (fs.mkdir as unknown as jest.Mock).mockImplementation((_p: any, _o: any, cb: any) => cb(new Error('EEXIST')));
      await expect(cfs.mkdir('/exists')).rejects.toThrow('EEXIST');
      expect(logCb).toHaveBeenCalledWith('MKDIR_FAILED', '/exists', false);
    });

    test('rename() renames file', async () => {
      const { cfs, logCb } = makeFs();
      (fs.promises.rename as jest.Mock).mockResolvedValue(undefined);
      await cfs.rename('/old.txt', '/new.txt');
      expect(logCb).toHaveBeenCalledWith('RENAME', '/old.txt -> /new.txt', true);
    });

    test('rename() propagates error', async () => {
      const { cfs, logCb } = makeFs();
      (fs.promises.rename as jest.Mock).mockRejectedValue(new Error('ENOENT'));
      await expect(cfs.rename('/missing.txt', '/new.txt')).rejects.toThrow('ENOENT');
      expect(logCb).toHaveBeenCalledWith('RENAME_FAILED', '/missing.txt -> /new.txt', false);
    });

    test('chmod() is accepted but never changes the file mode', async () => {
      const { cfs } = makeFs();
      await expect(cfs.chmod('/file.txt', '777')).resolves.toBeUndefined();
      expect(fs.chmod).not.toHaveBeenCalled();
    });

    test('chmod() is refused without edit permission', async () => {
      const { cfs, logCb } = makeFs([VP_ROOT], PERM_NONE);
      await expect(cfs.chmod('/file.txt', '777')).rejects.toThrow('Permission denied');
      expect(logCb).toHaveBeenCalledWith('CHMOD_DENIED', '/file.txt', false);
    });
  });
});
