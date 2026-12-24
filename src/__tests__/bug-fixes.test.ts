/**
 * bug-fixes.test.ts — regression tests for the 6 bugs fixed in
 * sftp-server.ts and ftp-server.ts (CustomFileSystem).
 */

jest.mock('../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  requestContext: new (require('async_hooks').AsyncLocalStorage)(),
}));

jest.mock('ssh2', () => {
  const actual = jest.requireActual('ssh2');
  return { ...actual, Server: jest.fn() };
});

jest.spyOn(
  require('../sftp-server').SFTPServer.prototype as any,
  'generateHostKeys'
).mockImplementation(() => {});

jest.mock('ftp-srv', () => {
  class FileSystem {
    cwd: string; root: string;
    constructor(_conn: any, opts: any = {}) { this.cwd = opts.cwd || '/'; this.root = opts.root || '/tmp'; }
    get(_p: string) { return Promise.resolve({ size: 0, mtime: new Date(), isDirectory: () => false, isFile: () => true }); }
    list(_p: string) { return Promise.resolve([]); }
  }
  const FtpSrvMock = jest.fn().mockImplementation(() => {
    const em = new (require('events').EventEmitter)();
    em.listen = jest.fn().mockResolvedValue(undefined);
    em.close = jest.fn().mockResolvedValue(undefined);
    return em;
  });
  return { default: FtpSrvMock, FileSystem };
});

const DEFAULT_STAT = {
  mode: 33188, uid: 0, gid: 0, size: 0,
  isDirectory: () => false, atimeMs: 0, mtimeMs: 0, mtime: new Date()
};

jest.mock('fs', () => {
  const real = jest.requireActual('fs');
  const file = () => ({ mode: 33188, uid: 0, gid: 0, size: 0, isDirectory: () => false, isSymbolicLink: () => false, atimeMs: 0, mtimeMs: 0, mtime: new Date() });
  return {
    ...real,
    // the SFTP data path is asynchronous: callback-style ops answer from the fake filesystem
    stat: jest.fn((_p: string, cb: any) => cb(null, file())),
    lstat: jest.fn((_p: string, cb: any) => cb(null, file())),
    fstat: jest.fn((_fd: number, cb: any) => cb(null, file())),
    readdir: jest.fn((_p: string, cb: any) => cb(null, [])),
    open: jest.fn((_p: string, _f: number, _m: number, cb: any) => cb(null, 3)),
    close: jest.fn((_fd: number, cb?: any) => cb?.(null)),
    read: jest.fn((_fd: number, _b: Buffer, _o: number, _l: number, _pos: number, cb: any) => cb(null, 0)),
    write: jest.fn((_fd: number, _b: Buffer, _o: number, l: number, _pos: number, cb: any) => cb(null, l)),
    futimes: jest.fn((_fd: number, _a: number, _m: number, cb: any) => cb(null)),
    // mocked sync ops needed by SFTP handlers
    rmdir: jest.fn(), unlink: jest.fn(), mkdir: jest.fn(),
    rename: jest.fn(), chmod: jest.fn(),
    createWriteStream: jest.fn(), createReadStream: jest.fn(),
    readdirSync: jest.fn().mockReturnValue([]),
    existsSync: jest.fn().mockReturnValue(true),
    statSync: jest.fn().mockReturnValue({ mode: 33188, uid: 0, gid: 0, size: 0, isDirectory: () => false, atimeMs: 0, mtimeMs: 0, mtime: new Date() }),
    lstatSync: jest.fn().mockReturnValue({ mode: 33188, uid: 0, gid: 0, size: 0, isDirectory: () => false, atimeMs: 0, mtimeMs: 0, mtime: new Date() }),
    // the fake filesystem has no symlinks: every path is its own real path
    realpathSync: Object.assign(jest.fn((p: string) => p), { native: jest.fn((p: string) => p) }),
    writeSync: jest.fn().mockReturnValue(0),
    readSync: jest.fn().mockReturnValue(0),
    openSync: jest.fn().mockReturnValue(3),
    closeSync: jest.fn(),
    mkdirSync: jest.fn(),
    unlinkSync: jest.fn(),
    rmdirSync: jest.fn(),
    renameSync: jest.fn(),
    constants: real.constants,
    promises: {
      ...real.promises,
      stat: jest.fn(async () => file()),
      lstat: jest.fn(async () => file()),
      readdir: jest.fn(async () => []),
      // no symlinks in the fake filesystem (as realpathSync above)
      realpath: jest.fn(async (p: string) => p),
    },
  };
});

import { SFTPServer } from '../sftp-server';
import { CustomFileSystem } from '../ftp-server';
import { DatabaseManager } from '../database';
import { Listener, User, Permission, VirtualPath } from '../types';
import * as ssh2 from 'ssh2';
import * as fs from 'fs';
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import type { FtpConnection } from 'ftp-srv';

// ─── shared fixtures ───────────────────────────────────────────────────────

/** Let the SFTP handlers' async fs work (promises, callbacks, the real realpath calls of path checks) finish. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 2)); };
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

const TEST_LISTENER: Listener = {
  id: 1, name: 'Test', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 22222, enabled: true
};

const FULL_PERM: Permission = {
  userId: 1, listenerId: 1, canRead: true, canCreate: true, canEdit: true,
  canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true
};

const FULL_VP: VirtualPath = {
  id: 1, userId: 1, virtualPath: '/', localPath: '/tmp',
  canRead: true, canWrite: true, canAppend: true, canDelete: true,
  canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true
};

const TEST_USER: User = {
  id: 1, username: 'alice',
  password: crypto.createHash('sha256').update('pass').digest('hex'),
  passwordEnabled: true, publicKey: '', guiEnabled: false, createdAt: ''
};

function makeSFTPMocks() {
  const mockSSHSrv = new EventEmitter() as any;
  mockSSHSrv.listen = jest.fn((_p: any, _h: any, cb?: any) => { cb?.(); return mockSSHSrv; });
  mockSSHSrv.close = jest.fn((cb?: any) => { cb?.(); });
  (ssh2.Server as unknown as jest.Mock).mockImplementation((_opts: any, handler: any) => {
    mockSSHSrv._clientHandler = handler;
    return mockSSHSrv;
  });
  const mockDb = {
    getUser: jest.fn().mockReturnValue(TEST_USER),
    getSetting: jest.fn(), // brute-force guard reads its settings (defaults apply)
    getVirtualPaths: jest.fn().mockReturnValue([FULL_VP]),
    getPermission: jest.fn().mockReturnValue({ ...FULL_PERM }),
    getUserListeners: jest.fn().mockReturnValue([1]),
    verifyPassword: jest.fn().mockReturnValue(true),
    logActivity: jest.fn(),
    // no groups here: effective access is the user's own (follows the mocks above)
    getEffectiveVirtualPaths: jest.fn((id: number) => mockDb.getVirtualPaths(id)),
    getEffectivePermission: jest.fn((u: number, l: number) => mockDb.getPermission(u, l)),
    getEffectiveUserListeners: jest.fn((id: number) => mockDb.getUserListeners(id)),
  } as any as jest.Mocked<DatabaseManager>;
  return { mockSSHSrv, mockDb };
}

/** Simulate: connect → password auth → ready → session → sftp */
function simulateFullSession(sshHandler: (client: any) => void, _db: jest.Mocked<DatabaseManager>) {
  const client = new EventEmitter() as any;
  client.end = jest.fn();
  (client as any)._sock = { remoteAddress: '127.0.0.1', remotePort: 54321 };

  const sftp = new EventEmitter() as any;
  const replies = { handle: jest.fn(), status: jest.fn(), data: jest.fn(), name: jest.fn(), attrs: jest.fn() };
  Object.assign(sftp, replies);

  const session = new EventEmitter() as any;
  const sftpAccept = jest.fn().mockReturnValue(sftp);
  const sessionAccept = jest.fn().mockReturnValue(session);

  sshHandler(client);

  client.emit('authentication', {
    method: 'password', username: 'alice', password: 'pass',
    accept: jest.fn(), reject: jest.fn()
  });

  client.emit('ready');
  client.emit('session', sessionAccept);
  session.emit('sftp', sftpAccept);
  // the server wraps these (dropLateReplies, see sftp-gone-client.test.ts); the tests read the calls from the mocks
  Object.assign(sftp, replies);

  return { client, sftp };
}

// ══════════════════════════════════════════════════════════════════════════
// Fix 1: dirHandles isolated per connection
// ══════════════════════════════════════════════════════════════════════════
describe('Fix 1: dirHandles are isolated per connection', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb);
    await server.start();
  });

  afterEach(async () => { await server.stop(); });

  test('disconnecting client A does not clear client B directory handles', async () => {
    const handler = mockSSHSrv._clientHandler;
    const { client: clientA, sftp: sftpA } = simulateFullSession(handler, mockDb);
    const { client: clientB, sftp: sftpB } = simulateFullSession(handler, mockDb);

    // Client B opens a directory
    (fs.promises.readdir as unknown as jest.Mock).mockResolvedValue(['file.txt']);
    sftpB.emit('OPENDIR', 42, '/');
    await flush();

    const handleB: Buffer | undefined = (sftpB.handle as jest.Mock).mock.calls[0]?.[1];
    expect(handleB).toBeDefined();

    // Client A disconnects — before the fix this cleared ALL dirHandles
    clientA.emit('end');

    // Client B should still be able to READDIR using its handle
    if (handleB) {
      sftpB.emit('READDIR', 99, handleB);
      await flush();
      expect(sftpB.name).toHaveBeenCalledWith(99, [expect.objectContaining({ filename: 'file.txt' })]);
      // FAILURE code is 4; EOF is 1; OK is 0 — not seeing code 4 means success
      const failureCalls = (sftpB.status as jest.Mock).mock.calls
        .filter(([_id, code]: any[]) => code === 4);
      expect(failureCalls).toHaveLength(0);
    }
  });

  test('two simultaneous OPENDIR sessions get independent handles', async () => {
    const handler = mockSSHSrv._clientHandler;
    const { sftp: sftpA } = simulateFullSession(handler, mockDb);
    const { sftp: sftpB } = simulateFullSession(handler, mockDb);

    (fs.promises.readdir as unknown as jest.Mock).mockResolvedValue([]);
    sftpA.emit('OPENDIR', 1, '/');
    sftpB.emit('OPENDIR', 2, '/');
    await flush();

    // Both should have received handles
    expect((sftpA.handle as jest.Mock).mock.calls[0]?.[1]).toBeDefined();
    expect((sftpB.handle as jest.Mock).mock.calls[0]?.[1]).toBeDefined();
    // Handles should be different buffers
    const hA = (sftpA.handle as jest.Mock).mock.calls[0][1].toString();
    const hB = (sftpB.handle as jest.Mock).mock.calls[0][1].toString();
    expect(hA).not.toBe(hB);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Fix 2: WRITE permission checks canCreate
// ══════════════════════════════════════════════════════════════════════════
describe('Fix 2: WRITE handler honours the write access granted at OPEN (canCreate/canEdit/canAppend)', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb);
    await server.start();
  });

  afterEach(async () => { await server.stop(); });

  // SFTP open flags: WRITE=0x02, APPEND=0x04, CREAT=0x08
  async function emitWrite(sftp: any, openFlags = 0x02 | 0x08) {
    // WRITE is only accepted on a handle that OPEN granted write access to
    sftp.emit('OPEN', 0, '/file.txt', openFlags, {});
    await flush();
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(3, 0); // fd 3 (fs.open returns 3)
    sftp.emit('WRITE', 1, handle, 0, Buffer.from('data'));
    await flush();
  }

  // whether /file.txt exists, as OPEN sees it
  const fileExists = (exists: boolean) => (fs.promises.stat as jest.Mock).mockImplementation(async (p: string) => {
    if (!exists && String(p).endsWith('file.txt')) throw enoent();
    return { mode: 33188, size: 0, isDirectory: () => false };
  });

  const writeStatuses = (sftp: any) =>
    (sftp.status as jest.Mock).mock.calls.filter(([reqId]: any[]) => reqId === 1).map(([, code]: any[]) => code);

  test('WRITE allowed when canCreate=true, canEdit=false, canAppend=false for a new file', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: true, canEdit: false, canAppend: false });
    fileExists(false);
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    await emitWrite(sftp);
    expect(writeStatuses(sftp)).toEqual([0]);
    expect(fs.write).toHaveBeenCalled();
  });

  test('OPEN for writing denied when only canCreate is granted and the file already exists', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: true, canEdit: false, canAppend: false });
    fileExists(true);
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    await emitWrite(sftp, 0x02 | 0x08 | 0x10); // WRITE | CREAT | TRUNC: an overwrite
    const openStatuses = (sftp.status as jest.Mock).mock.calls.filter(([reqId]: any[]) => reqId === 0).map(([, code]: any[]) => code);
    expect(openStatuses).toEqual([3]);
    expect(fs.open).not.toHaveBeenCalled();
  });

  test('WRITE allowed when canEdit=true, canCreate=false', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: false, canEdit: true, canAppend: false });
    fileExists(true);
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    await emitWrite(sftp);
    expect(writeStatuses(sftp)).toEqual([0]);
  });

  test('WRITE allowed when canAppend=true, canCreate=false, canEdit=false', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: false, canEdit: false, canAppend: true });
    fileExists(true);
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    await emitWrite(sftp, 0x02 | 0x04); // WRITE | APPEND
    expect(writeStatuses(sftp)).toEqual([0]);
  });

  test('WRITE denied when canCreate=false, canEdit=false, canAppend=false', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: false, canEdit: false, canAppend: false });
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    await emitWrite(sftp);
    expect(writeStatuses(sftp)).toEqual([3]);
    expect(fs.write).not.toHaveBeenCalled();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Fix 3: resetIdleTimeout in REMOVE / RMDIR / MKDIR / RENAME / REALPATH
// ══════════════════════════════════════════════════════════════════════════
describe('Fix 3: file mutation handlers reset the idle timer', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb, 1000); // 1 s idle timeout
    await server.start();   // async setup with REAL timers
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });   // switch to fake timers AFTER async setup
  });

  afterEach(async () => {
    jest.useRealTimers();
    await server.stop();
  });

  async function sessionAndAdvance(emit: (sftp: any) => void) {
    const { client, sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    // 'ready' sets a 1 s timer; now invoke the handler to reset it
    emit(sftp);
    // wait for the answer, however long the file system takes (setImmediate is real here)
    const answered = () => [sftp.status, sftp.name].some(fn => (fn as jest.Mock).mock.calls.length > 0);
    while (!answered()) await new Promise(r => setImmediate(r));
    // 500 ms after the reset → not yet disconnected
    await jest.advanceTimersByTimeAsync(500);
    const notCalled = !(client.end as jest.Mock).mock.calls.length;
    // 600 ms more (1100 ms total since reset) → should disconnect
    await jest.advanceTimersByTimeAsync(600);
    const called = !!(client.end as jest.Mock).mock.calls.length;
    return { notCalled, called };
  }

  test('REMOVE resets idle timeout', async () => {
    const { notCalled, called } = await sessionAndAdvance(sftp =>
      sftp.emit('REMOVE', 1, '/file.txt'));
    expect(notCalled).toBe(true);
    expect(called).toBe(true);
  });

  test('RMDIR resets idle timeout', async () => {
    const { notCalled, called } = await sessionAndAdvance(sftp =>
      sftp.emit('RMDIR', 1, '/dir'));
    expect(notCalled).toBe(true);
    expect(called).toBe(true);
  });

  test('MKDIR resets idle timeout', async () => {
    const { notCalled, called } = await sessionAndAdvance(sftp =>
      sftp.emit('MKDIR', 1, '/newdir', {}));
    expect(notCalled).toBe(true);
    expect(called).toBe(true);
  });

  test('RENAME resets idle timeout', async () => {
    const { notCalled, called } = await sessionAndAdvance(sftp =>
      sftp.emit('RENAME', 1, '/old.txt', '/new.txt'));
    expect(notCalled).toBe(true);
    expect(called).toBe(true);
  });

  test('REALPATH resets idle timeout', async () => {
    const { notCalled, called } = await sessionAndAdvance(sftp =>
      sftp.emit('REALPATH', 1, '/'));
    expect(notCalled).toBe(true);
    expect(called).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Fix 4: STAT / LSTAT emit success:false on error
// ══════════════════════════════════════════════════════════════════════════
describe('Fix 4: STAT and LSTAT log success:false on failure', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    // stat / lstat fail for paths containing "missing"
    const fakeStat = async (p: string) => {
      if (String(p).includes('missing')) throw enoent();
      return { mode: 33188, uid: 0, gid: 0, size: 0, isDirectory: () => false, atimeMs: 0, mtimeMs: 0, mtime: new Date() };
    };
    (fs.promises.stat as jest.Mock).mockImplementation(fakeStat);
    (fs.promises.lstat as jest.Mock).mockImplementation(fakeStat);
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb);
    await server.start();
  });

  afterEach(async () => { await server.stop(); });

  test('STAT emits activity success:false when file not found', async () => {
    const actHandler = jest.fn();
    server.on('activity', actHandler);

    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('STAT', 1, '/missing.txt');
    await flush();

    const failed = actHandler.mock.calls.find(([a]: any[]) => a.action === 'STAT_FAILED');
    expect(failed).toBeDefined();
    expect(failed[0].success).toBe(false);
  });

  test('LSTAT emits activity success:false when file not found', async () => {
    const actHandler = jest.fn();
    server.on('activity', actHandler);

    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('LSTAT', 1, '/missing.txt');
    await flush();

    const failed = actHandler.mock.calls.find(([a]: any[]) => a.action === 'LSTAT_FAILED');
    expect(failed).toBeDefined();
    expect(failed[0].success).toBe(false);
  });

  test('STAT emits activity success:true on success', async () => {
    const actHandler = jest.fn();
    server.on('activity', actHandler);
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('STAT', 1, '/exists.txt');
    await flush();
    const success = actHandler.mock.calls.find(([a]: any[]) => a.action === 'STAT');
    expect(success).toBeDefined();
    expect(success[0].success).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Fixes 5 & 6: FTP CustomFileSystem canRead vs canList
// ══════════════════════════════════════════════════════════════════════════
describe('Fixes 5 & 6: FTP read() and get() use canRead, list() uses canList', () => {
  const FTP_LISTENER: Listener = { id: 1, name: 'FTP', protocol: 'FTP', bindingIp: '0.0.0.0', port: 21, enabled: true };
  const FTP_USER: User = { id: 1, username: 'u', password: 'h', passwordEnabled: true, publicKey: '', guiEnabled: false, createdAt: '' };

  function makeFs(perm: Permission, vps: VirtualPath[]) {
    const conn = { ip: '127.0.0.1', on: jest.fn(), close: jest.fn() };
    const logCb = jest.fn();
    return {
      cfs: new CustomFileSystem(conn as unknown as FtpConnection, { root: '/tmp', cwd: '/' },
        { getVirtualPaths: jest.fn().mockReturnValue(vps) } as any,
        FTP_USER, FTP_LISTENER, perm, vps, logCb),
      logCb
    };
  }

  beforeEach(() => jest.clearAllMocks());

  // read() —— formerly checked canList (wrong), now checks canRead (fix)
  test('read() allowed when canRead=true, canList=false', async () => {
    const perm = { ...FULL_PERM, canRead: true, canList: false };
    const vp = { ...FULL_VP, canRead: true, canList: false };
    const { cfs, logCb } = makeFs(perm, [vp]);
    (fs.createReadStream as jest.Mock).mockReturnValue({ on: jest.fn().mockReturnThis() });
    await expect(cfs.read('/file.txt')).resolves.toHaveProperty('stream');
    expect(logCb).toHaveBeenCalledWith('READ', '/file.txt', true);
  });

  test('read() denied when canRead=false even if canList=true', async () => {
    const perm = { ...FULL_PERM, canRead: false, canList: true };
    const vp = { ...FULL_VP, canRead: false, canList: true };
    const { cfs, logCb } = makeFs(perm, [vp]);
    await expect(cfs.read('/file.txt')).rejects.toThrow('Permission denied');
    expect(logCb).toHaveBeenCalledWith('READ_DENIED', '/file.txt', false);
  });

  // get() —— formerly checked canList (wrong), now checks canRead (fix)
  test('get() allowed when canRead=true, canList=false', async () => {
    const perm = { ...FULL_PERM, canRead: true, canList: false };
    const vp = { ...FULL_VP, canRead: true, canList: false };
    const { cfs, logCb } = makeFs(perm, [vp]);
    await expect(cfs.get('/file.txt')).resolves.toBeDefined();
    expect(logCb).toHaveBeenCalledWith('GET', '/file.txt', true);
  });

  // LIST calls get() on the folder first: a user who may list (but not download)
  // must still be able to see a folder's details and its entries
  test('get() allowed when canRead=false but the folder may be listed', async () => {
    const perm = { ...FULL_PERM, canRead: false, canList: true };
    const vp = { ...FULL_VP, canRead: false, canList: true };
    const { cfs, logCb } = makeFs(perm, [vp]);
    await cfs.get('/file.txt').catch(() => undefined);
    expect(logCb).not.toHaveBeenCalledWith('GET_DENIED', '/file.txt', false);
  });

  test('get() denied when neither canRead nor canList is granted', async () => {
    const perm = { ...FULL_PERM, canRead: false, canList: false };
    const vp = { ...FULL_VP, canRead: false, canList: false };
    const { cfs, logCb } = makeFs(perm, [vp]);
    await expect(cfs.get('/file.txt')).rejects.toThrow('Permission denied');
    expect(logCb).toHaveBeenCalledWith('GET_DENIED', '/file.txt', false);
  });

  // list() —— unchanged, still correctly checks canList
  test('list() allowed when canList=true, canRead=false', async () => {
    const perm = { ...FULL_PERM, canRead: false, canList: true };
    const vp = { ...FULL_VP, canRead: false, canList: true };
    const { cfs, logCb } = makeFs(perm, [vp]);
    await expect(cfs.list('/')).resolves.toBeDefined();
    expect(logCb).toHaveBeenCalledWith('LIST', '/', true);
  });

  test('list() denied when canList=false even if canRead=true', async () => {
    const perm = { ...FULL_PERM, canRead: true, canList: false };
    const vp = { ...FULL_VP, canRead: true, canList: false };
    const { cfs } = makeFs(perm, [vp]);
    await expect(cfs.list('/')).rejects.toThrow('Permission denied');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// READ length: the client picks it (up to 4 GB); the server caps it
// ══════════════════════════════════════════════════════════════════════════
describe('READ never allocates more than one reply can carry', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb);
    await server.start();
  });

  afterEach(async () => { await server.stop(); });

  test('a 4 GB READ request reads at most 255 KB', async () => {
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('OPEN', 0, '/file.txt', 0x01, {}); // READ
    await flush();
    const handle = (sftp.handle as jest.Mock).mock.calls[0][1];
    sftp.emit('READ', 1, handle, 0, 0xFFFFFFFF);
    await flush();
    const [, buffer, , length] = (fs.read as unknown as jest.Mock).mock.calls[0];
    expect(length).toBe(256 * 1024 - 1024);
    expect(buffer.length).toBe(256 * 1024 - 1024);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Request ordering (SFTP spec, "Request Synchronization and Reordering"):
// overlapping READ / WRITE on a file and requests that change paths take
// effect in the order received; everything else may run side by side
// ══════════════════════════════════════════════════════════════════════════
describe('requests take effect in the order the SFTP spec requires', () => {
  let server: SFTPServer;
  let mockDb: jest.Mocked<DatabaseManager>;
  let mockSSHSrv: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    (fs.promises.stat as jest.Mock).mockImplementation(async () => ({ mode: 33188, uid: 0, gid: 0, size: 0, isDirectory: () => false, atimeMs: 0, mtimeMs: 0 }));
    const m = makeSFTPMocks();
    mockDb = m.mockDb; mockSSHSrv = m.mockSSHSrv;
    server = new SFTPServer(TEST_LISTENER, mockDb);
    await server.start();
  });

  // (not jest.restoreAllMocks: it would also reset the fake filesystem the
  // whole file shares, and the next server could no longer load its host key)
  afterEach(async () => { await server.stop(); });

  test('a WRITE overlapping one still in flight waits for it; a disjoint one does not', async () => {
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('OPEN', 0, '/file.txt', 0x02 | 0x08, {}); // WRITE | CREAT
    await flush();
    const handle = (sftp.handle as jest.Mock).mock.calls[0][1];
    // hold every fs.write until the test releases it
    const held: Array<() => void> = [];
    (fs.write as unknown as jest.Mock).mockImplementation((_fd: number, _b: Buffer, _o: number, l: number, _pos: number, cb: any) => {
      held.push(() => cb(null, l));
    });
    sftp.emit('WRITE', 1, handle, 0, Buffer.from('aaaa'));
    sftp.emit('WRITE', 2, handle, 2, Buffer.from('bbbb'));  // overlaps 1
    sftp.emit('WRITE', 3, handle, 100, Buffer.from('cccc')); // disjoint
    await flush();
    const positions = () => (fs.write as unknown as jest.Mock).mock.calls.map(c => c[4]);
    expect(positions()).toEqual([0, 100]);
    held.shift()!(); // WRITE 1 done
    await flush();
    expect(positions()).toEqual([0, 100, 2]);
  });

  test('a READ overlapping a WRITE in flight waits for it; READs overlap freely', async () => {
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('OPEN', 0, '/file.txt', 0x01 | 0x02, {}); // READ | WRITE
    await flush();
    const handle = (sftp.handle as jest.Mock).mock.calls[0][1];
    const held: Array<() => void> = [];
    (fs.write as unknown as jest.Mock).mockImplementation((_fd: number, _b: Buffer, _o: number, l: number, _pos: number, cb: any) => {
      held.push(() => cb(null, l));
    });
    sftp.emit('READ', 1, handle, 500, 10);
    sftp.emit('WRITE', 2, handle, 0, Buffer.from('new data'));
    sftp.emit('READ', 3, handle, 0, 8);   // must see the write
    sftp.emit('READ', 4, handle, 500, 10); // overlaps only READ 1
    await flush();
    expect((fs.read as unknown as jest.Mock).mock.calls.map(c => c[4])).toEqual([500, 500]);
    held.shift()!();
    await flush();
    expect((fs.read as unknown as jest.Mock).mock.calls.map(c => c[4])).toEqual([500, 500, 0]);
  });

  test('a file opened with APPEND gets its WRITEs one at a time, in the order received', async () => {
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('OPEN', 0, '/file.txt', 0x02 | 0x04 | 0x08, {}); // WRITE | APPEND | CREAT
    await flush();
    const handle = (sftp.handle as jest.Mock).mock.calls[0][1];
    const held: Array<() => void> = [];
    (fs.write as unknown as jest.Mock).mockImplementation((_fd: number, _b: Buffer, _o: number, l: number, _pos: number, cb: any) => {
      held.push(() => cb(null, l));
    });
    // disjoint offsets, but O_APPEND puts every write at the end of the file
    sftp.emit('WRITE', 1, handle, 0, Buffer.from('first'));
    sftp.emit('WRITE', 2, handle, 5, Buffer.from('second'));
    await flush();
    expect((fs.write as unknown as jest.Mock).mock.calls.map(c => c[1].toString())).toEqual(['first']);
    held.shift()!();
    await flush();
    expect((fs.write as unknown as jest.Mock).mock.calls.map(c => c[1].toString())).toEqual(['first', 'second']);
  });

  test('a failed WRITE does not move the end of the file (an append-only retry is allowed)', async () => {
    mockDb.getPermission.mockReturnValue({ ...FULL_PERM, canCreate: false, canEdit: false, canAppend: true });
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    sftp.emit('OPEN', 0, '/file.txt', 0x02 | 0x04, {}); // WRITE | APPEND on an existing file
    await flush();
    const handle = (sftp.handle as jest.Mock).mock.calls[0][1];
    (fs.write as unknown as jest.Mock)
      .mockImplementationOnce((_fd: number, _b: Buffer, _o: number, _l: number, _pos: number, cb: any) => cb(Object.assign(new Error('EIO'), { code: 'EIO' })))
      .mockImplementation((_fd: number, _b: Buffer, _o: number, l: number, _pos: number, cb: any) => cb(null, l));
    sftp.emit('WRITE', 1, handle, 0, Buffer.from('data'));
    await flush();
    sftp.emit('WRITE', 2, handle, 0, Buffer.from('data')); // the client retries
    await flush();
    const statusOf = (id: number) => (sftp.status as jest.Mock).mock.calls.find(([r]: any[]) => r === id)?.[1];
    expect(statusOf(1)).toBe(4); // FAILURE
    expect(statusOf(2)).toBe(0); // OK, not "You may only append"
  });

  test('a client that leaves during OPENDIR leaves no directory handle behind', async () => {
    const { sftp, client } = simulateFullSession(mockSSHSrv._clientHandler, mockDb) as any;
    let release!: (files: string[]) => void;
    (fs.promises.readdir as unknown as jest.Mock).mockImplementation(() => new Promise(r => { release = r; }));
    sftp.emit('OPENDIR', 1, '/');
    await flush();
    sftp.emit('close');
    client.emit('end');
    release(['a.txt', 'b.txt']);
    await flush();
    const handles: Map<string, any> = (server as any).dirHandles ?? new Map();
    expect([...handles.values()].filter(h => h.client === client)).toHaveLength(0);
    expect(sftp.handle).not.toHaveBeenCalled();
  });

  test('a STAT sent after a MKDIR runs after it; STATs run side by side', async () => {
    const { sftp } = simulateFullSession(mockSSHSrv._clientHandler, mockDb);
    let releaseMkdir!: () => void;
    const mkdir = jest.spyOn(fs.promises, 'mkdir').mockImplementation(() => new Promise<any>(r => { releaseMkdir = () => r(undefined); }));
    const statted = () => (fs.promises.stat as jest.Mock).mock.calls.map(c => String(c[0])).filter(p => p !== '/tmp');
    sftp.emit('STAT', 1, '/a.txt');
    sftp.emit('STAT', 2, '/b.txt');
    sftp.emit('MKDIR', 3, '/newdir', {});
    sftp.emit('STAT', 4, '/newdir');
    await flush();
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect(statted()).toEqual(['/tmp/a.txt', '/tmp/b.txt']);
    releaseMkdir();
    await flush();
    expect(statted()).toEqual(['/tmp/a.txt', '/tmp/b.txt', '/tmp/newdir']);
    expect((sftp.status as jest.Mock).mock.calls.find(([id]: any[]) => id === 3)?.[1]).toBe(0);
    mkdir.mockRestore();
  });
});
