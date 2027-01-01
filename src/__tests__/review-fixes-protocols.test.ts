/**
 * review-fixes-protocols.test.ts — SFTP and FTP regression tests for the
 * findings of the December 2026 full code review (v1.18.0), with real servers
 * and clients: opening with TRUNC, folder operations, renames that fail,
 * resizing, invalid offsets, idle and silent clients, sign-in log entries,
 * and cloud folders (an in-memory S3 server).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { Readable } from 'stream';
import * as ftp from 'basic-ftp';
import { Client, SFTPWrapper, utils } from 'ssh2';
import { DatabaseManager } from '../database';
import { SFTPServer } from '../sftp-server';
import { FTPServer } from '../ftp-server';
import { createGroup } from '../groups';
import { cloudPath } from '../cloud-storage';
import { getQuotaManager } from '../quota';
import { FakeS3, fakeS3Config, startFakeS3 } from './helpers/fake-s3';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

jest.setTimeout(30000);

const PASS = 'Test-Pass-1';
const READ_ONLY = { ...FULL_VPATH_PERMS, canWrite: false, canAppend: false, canDelete: false, canRename: false, canCreateDir: false };

let dir: string;
let db: DatabaseManager;
let s3: FakeS3;
let bucket: number;
let sftpServer: SFTPServer;
let ftpServer: FTPServer;
let sftpPort: number;
let ftpPort: number;
const actions: Array<{ username: string; action: string }> = [];
const clients: Array<{ end(): void }> = [];

const at = (...p: string[]) => path.join(dir, ...p);
const write = (file: string, data: string | Buffer = 'x') => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), data); };
const put = (key: string, body = 'x') => s3.objects.set(key, { body: Buffer.from(body), mtime: new Date(), etag: '"x"' } as any);

/** A user with these folders: [virtual path, local folder, permissions]. */
function user(username: string, folders: Array<[string, string, object?]>, extra: object = {}): void {
  const id = db.createUser({ username, password: PASS, passwordEnabled: true, guiEnabled: false, ...extra });
  for (const [virtualPath, localPath, perms] of folders) {
    if (!localPath.startsWith('cloud://')) fs.mkdirSync(localPath, { recursive: true });
    db.addVirtualPath({ userId: id, virtualPath, localPath, ...FULL_VPATH_PERMS, ...perms });
  }
  for (const l of db.getAllListeners()) db.subscribeUserToListener(id, l.id!);
}

function connect(username: string, port = sftpPort, auth: object = { password: PASS }): Promise<{ conn: Client; sftp: SFTPWrapper }> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    clients.push(conn);
    conn.on('ready', () => conn.sftp((err, sftp) => err ? reject(err) : resolve({ conn, sftp })));
    conn.on('error', reject);
    conn.connect({ host: '127.0.0.1', port, username, readyTimeout: 5000, ...auth });
  });
}

/** Call an SFTP method: its result, or the error's message. Fails when the server never answers. */
function ask(sftp: SFTPWrapper, method: string, ...args: unknown[]): Promise<any> {
  return Promise.race([
    new Promise(resolve => (sftp as any)[method](...args, (err: any, value: any) => resolve(err ? `error: ${err.message}` : value ?? 'ok'))),
    new Promise(resolve => setTimeout(resolve, 5000, 'NO ANSWER').unref()),
  ]);
}

async function ftpConnect(username: string): Promise<ftp.Client> {
  const c = new ftp.Client(8000);
  clients.push({ end: () => c.close() });
  await c.access({ host: '127.0.0.1', port: ftpPort, user: username, password: PASS });
  return c;
}

beforeAll(async () => {
  dir = makeTempDir('review-proto');
  db = new DatabaseManager(at('config.db'));
  await db.init();
  db.setSetting('recycleBinDir', at('bin'));
  s3 = await startFakeS3({});
  bucket = db.createStorageConnection({ name: 'S3', type: 's3', config: fakeS3Config(s3) });
  [sftpPort, ftpPort] = [await getFreePort(), await getFreePort()];
  const sftpId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true });
  const ftpId = db.createListener({ name: 'FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true });
  sftpServer = new SFTPServer(db.getListener(sftpId)!, db);
  ftpServer = new FTPServer(db.getListener(ftpId)!, db);
  for (const s of [sftpServer, ftpServer]) s.on('activity', (a: any) => actions.push(a));
  await Promise.all([sftpServer.start(), ftpServer.start()]);
});

afterEach(() => { clients.splice(0).forEach(c => c.end()); });

afterAll(async () => {
  await Promise.all([sftpServer.stop(), ftpServer.stop()]);
  await s3.close();
  db.close();
  removeDir(dir);
});

describe('SFTP OPEN with TRUNC', () => {
  test.each([['READ|TRUNC', 0x11], ['TRUNC alone', 0x10], ['TRUNC|EXCL', 0x30]])('a read-only user cannot empty a file with %s', async (name, flags) => {
    const u = `ro${flags}`;
    write(`${u}/a.txt`, 'keep this');
    user(u, [['/', at(u), READ_ONLY]]);
    const { sftp } = await connect(u);
    expect(await ask(sftp, 'open', '/a.txt', flags)).toMatch(/Permission denied/);
    expect(fs.readFileSync(at(u, 'a.txt'), 'utf8')).toBe('keep this');
  });

  test('append permission is not enough; with write permission it works', async () => {
    write('trunc/a.txt', 'keep this');
    user('appender', [['/', at('trunc'), { canWrite: false }]]);
    user('writer', [['/', at('trunc')]]);
    const a = await connect('appender');
    expect(await ask(a.sftp, 'open', '/a.txt', 0x10)).toMatch(/Permission denied/);
    expect(fs.readFileSync(at('trunc/a.txt'), 'utf8')).toBe('keep this');
    const w = await connect('writer');
    const handle = await ask(w.sftp, 'open', '/a.txt', 0x10);
    expect(Buffer.isBuffer(handle)).toBe(true);
    expect(await ask(w.sftp, 'close', handle)).toBe('ok');
    expect(fs.statSync(at('trunc/a.txt')).size).toBe(0);
  });
});

describe('folders', () => {
  test('SFTP REMOVE refuses a folder, whatever is in it', async () => {
    write('rm/sub/deep/f', 'x');
    fs.mkdirSync(at('rm/empty'));
    user('rm', [['/', at('rm'), { applyToSubdirs: false }]]);
    const { sftp } = await connect('rm');
    expect(await ask(sftp, 'unlink', '/sub')).toMatch(/folder/);
    expect(await ask(sftp, 'unlink', '/empty')).toMatch(/folder/);
    expect(fs.existsSync(at('rm/sub/deep/f'))).toBe(true);
    expect(await ask(sftp, 'rmdir', '/empty')).toBe('ok');
    expect(db.listTrashItems('rm')).toEqual([]);
  });

  test('a shared folder, and a folder that holds one, cannot be renamed or removed', async () => {
    write('roots/nested/ro/f', 'x');
    user('roots', [['/', at('roots')], ['/nested/ro', at('roots/nested/ro'), READ_ONLY], ['/data', at('roots-data')], ['/other', at('roots-other')]]);
    const { sftp } = await connect('roots');
    expect(await ask(sftp, 'rename', '/data', '/other/moved')).toMatch(/shared folder/);
    expect(await ask(sftp, 'rmdir', '/data')).toMatch(/shared folder/);
    expect(await ask(sftp, 'rename', '/nested', '/gone')).toMatch(/shared folder/);
    const c = await ftpConnect('roots');
    await expect(c.rename('/data', '/other/moved')).rejects.toThrow(/shared folder/);
    await expect(c.send('RMD /data')).rejects.toThrow(/shared folder/);
    await expect(c.rename('/nested', '/gone')).rejects.toThrow(/shared folder/);
    for (const d of ['roots-data', 'roots/nested/ro/f']) expect(fs.existsSync(at(d))).toBe(true);
    // ordinary folders still can
    fs.mkdirSync(at('roots/plain'));
    expect(await ask(sftp, 'rename', '/plain', '/plain2')).toBe('ok');
    await c.rename('/plain2', '/plain3');
    await c.send('RMD /plain3');
    expect(fs.existsSync(at('roots/plain3'))).toBe(false);
  });
});

describe('a rename onto an existing file', () => {
  beforeAll(() => user('ren', [['/', at('ren')], ['/cloud', cloudPath(bucket, 'ren')]]));

  test.each(['true', 'false'])('that fails leaves the target alone (recycle bin: %s)', async bin => {
    db.setSetting('recycleBinEnabled', bin);
    write('ren/target.txt', 'precious');
    const { sftp } = await connect('ren');
    expect(await ask(sftp, 'rename', '/nope.txt', '/target.txt')).toMatch(/No such file/);
    const c = await ftpConnect('ren');
    await expect(c.rename('/nope.txt', '/target.txt')).rejects.toThrow();
    expect(fs.readdirSync(at('ren'))).toEqual(['target.txt']);
    expect(fs.readFileSync(at('ren/target.txt'), 'utf8')).toBe('precious');
    expect(db.listTrashItems('ren')).toEqual([]);

    put('ren/target.txt', 'precious');
    expect(await ask(sftp, 'rename', '/cloud/nope.txt', '/cloud/target.txt')).toMatch(/No such file/);
    await expect(c.rename('/cloud/nope.txt', '/cloud/target.txt')).rejects.toThrow();
    expect(s3.objects.get('ren/target.txt')!.body.toString()).toBe('precious');
  });

  test('that works replaces it; the old file goes to the recycle bin under its own name', async () => {
    db.setSetting('recycleBinEnabled', 'true');
    write('ren/target.txt', 'old');
    write('ren/new.txt', 'new');
    const { sftp } = await connect('ren');
    expect(await ask(sftp, 'rename', '/new.txt', '/target.txt')).toBe('ok');
    expect(fs.readdirSync(at('ren'))).toEqual(['target.txt']);
    expect(fs.readFileSync(at('ren/target.txt'), 'utf8')).toBe('new');
    const [item] = db.listTrashItems('ren');
    expect(item).toMatchObject({ virtualPath: '/target.txt', originalPath: at('ren/target.txt'), size: 3 });
    expect(path.basename(item.trashPath)).toBe('target.txt');

    put('ren/a.txt', 'new');
    put('ren/b.txt', 'old');
    expect(await ask(sftp, 'rename', '/cloud/a.txt', '/cloud/b.txt')).toBe('ok');
    expect([...s3.objects.keys()].filter(k => k.startsWith('ren/')).sort()).toEqual(['ren/b.txt', 'ren/target.txt']);
    expect(s3.objects.get('ren/b.txt')!.body.toString()).toBe('new');
  });
});

describe('SFTP file size (SETSTAT / FSETSTAT)', () => {
  test('cuts and extends a file, by path and by handle', async () => {
    write('size/a.txt', '0123456789');
    user('size', [['/', at('size')]]);
    const { sftp } = await connect('size');
    expect(await ask(sftp, 'setstat', '/a.txt', { size: 3 })).toBe('ok');
    expect(fs.readFileSync(at('size/a.txt'), 'utf8')).toBe('012');
    const h = await ask(sftp, 'open', '/a.txt', 'r+');
    expect(await ask(sftp, 'fsetstat', h, { size: 5 })).toBe('ok');
    expect(await ask(sftp, 'write', h, Buffer.from('Z'), 0, 1, 5)).toBe(1);
    expect(await ask(sftp, 'fsetstat', h, { size: 1 })).toBe('ok');
    expect(await ask(sftp, 'close', h)).toBe('ok');
    expect(fs.readFileSync(at('size/a.txt'), 'utf8')).toBe('0');
    expect(await ask(sftp, 'setstat', '/', { size: 3 })).toMatch(/^error/);
    expect(await ask(sftp, 'setstat', '/none', { size: 3 })).toMatch(/No such file/);
  });

  test('needs write permission and respects the quota', async () => {
    write('size2/a.txt', '0123456789');
    user('size-append', [['/', at('size2'), { canWrite: false }]]);
    user('size-quota', [['/', at('size2')]], { quotaBytes: 100 });
    const a = await connect('size-append');
    expect(await ask(a.sftp, 'setstat', '/a.txt', { size: 0 })).toMatch(/Permission denied/);
    const h = await ask(a.sftp, 'open', '/a.txt', 'a');
    expect(await ask(a.sftp, 'fsetstat', h, { size: 0 })).toMatch(/Permission denied/);
    const q = await connect('size-quota');
    expect(await ask(q.sftp, 'setstat', '/a.txt', { size: 1000 })).toMatch(/quota/i);
    const qh = await ask(q.sftp, 'open', '/a.txt', 'r+');
    expect(await ask(q.sftp, 'fsetstat', qh, { size: 1000 })).toMatch(/quota/i);
    expect(fs.readFileSync(at('size2/a.txt'), 'utf8')).toBe('0123456789');
    expect(await ask(q.sftp, 'fsetstat', qh, { size: 50 })).toBe('ok');
    expect((await getQuotaManager(db).usage(db.getUser('size-quota')!)).usedBytes).toBe(50);
  });

  test('a cloud object: while it is being written, otherwise refused instead of ignored', async () => {
    user('size-cloud', [['/', cloudPath(bucket, 'size')]]);
    put('size/old.txt', '0123456789');
    const { sftp } = await connect('size-cloud');
    expect(await ask(sftp, 'setstat', '/old.txt', { size: 10 })).toBe('ok');
    expect(await ask(sftp, 'setstat', '/old.txt', { size: 3 })).toMatch(/cannot be resized/);
    const h = await ask(sftp, 'open', '/new.txt', 'w');
    await ask(sftp, 'write', h, Buffer.from('0123456789'), 0, 10, 0);
    expect(await ask(sftp, 'setstat', '/new.txt', { size: 4 })).toBe('ok');
    expect(await ask(sftp, 'close', h)).toBe('ok');
    expect(s3.objects.get('size/new.txt')!.body.toString()).toBe('0123');
  });
});

test('SFTP: an offset no file can have is refused, and CLOSE still answers', async () => {
  write('off/a.txt', 'abc');
  user('off', [['/', at('off')]]);
  const { sftp } = await connect('off');
  const h = await ask(sftp, 'open', '/a.txt', 'r+');
  expect(await ask(sftp, 'read', h, Buffer.alloc(4), 0, 4, 2 ** 60)).toMatch(/Invalid offset/);
  expect(await ask(sftp, 'write', h, Buffer.from('zz'), 0, 2, 2 ** 60)).toMatch(/Invalid offset/);
  expect(await ask(sftp, 'close', h)).toBe('ok');
  expect(fs.readFileSync(at('off/a.txt'), 'utf8')).toBe('abc');
});

describe('idle and silent clients', () => {
  test('SFTP: any request keeps the connection; silence ends it', async () => {
    const port = await getFreePort();
    const id = db.createListener({ name: 'Idle', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
    user('idle', [['/', at('idle')]]);
    const server = new SFTPServer(db.getListener(id)!, db, 800);
    await server.start();
    try {
      const { conn, sftp } = await connect('idle', port);
      let closed = false;
      conn.on('close', () => { closed = true; });
      for (let i = 0; i < 10; i++) {
        expect(await ask(sftp, 'mkdir', `/d${i}`)).toBe('ok');
        await new Promise(r => setTimeout(r, 200));
      }
      expect(closed).toBe(false);
      await waitFor(() => closed, 4000);
    } finally { await server.stop(); }
  });

  test('FTP: a client that never signs in, or then says nothing, is disconnected; a transfer is not idle', async () => {
    const port = await getFreePort();
    const id = db.createListener({ name: 'Idle FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port, enabled: true });
    process.env.SLIGHTSFTP_PRE_AUTH_TIMEOUT_MS = '600';
    user('idle-ftp', [['/', at('idle-ftp')]]);
    const server = new FTPServer(db.getListener(id)!, db, 1200);
    await server.start();
    try {
      const silent = net.connect(port, '127.0.0.1');
      const half = net.connect(port, '127.0.0.1');
      half.write('USER idle-ftp\r\n');
      const gone = [silent, half].map(s => new Promise<void>(r => { s.resume(); s.on('error', () => undefined); s.on('close', () => r()); }));
      const c = new ftp.Client(8000);
      clients.push({ end: () => c.close() });
      await c.access({ host: '127.0.0.1', port, user: 'idle-ftp', password: PASS });
      await Promise.all(gone);
      // longer than the idle limit, in one command
      await c.uploadFrom(Readable.from((async function* () { for (let i = 0; i < 8; i++) { yield Buffer.from('x'); await new Promise(r => setTimeout(r, 250)); } })()), '/slow.txt');
      expect(fs.statSync(at('idle-ftp/slow.txt')).size).toBe(8);
      await c.send('NOOP');
      await waitFor(() => server.getActiveSessions().length === 0, 5000);
    } finally {
      delete process.env.SLIGHTSFTP_PRE_AUTH_TIMEOUT_MS;
      await server.stop();
    }
  });
});

describe('SFTP sign-in log entries', () => {
  const entries = (username: string) => actions.filter(a => a.username === username && /^LOGIN/.test(a.action)).map(a => a.action.replace(/ ?\[.*$/, ''));
  // about 1 in 256 Ed25519 keys made by ssh2 1.17 cannot be read: the client would fail before it reaches the server
  const keys = () => {
    for (;;) {
      const pair = utils.generateKeyPairSync('ed25519');
      if (!(utils.parseKey(pair.private) instanceof Error) && !(utils.parseKey(pair.public) instanceof Error)) return pair;
    }
  };

  test('a successful sign-in logs no failure: not for "none", nor for keys offered before', async () => {
    user('log-ok', [['/', at('log')]]);
    await connect('log-ok');
    const { conn } = await connect('log-ok', sftpPort, { password: PASS, privateKey: keys().private, authHandler: ['none', 'publickey', 'password'] });
    conn.end();
    await waitFor(() => actions.filter(a => a.username === 'log-ok' && a.action === 'LOGOUT').length >= 1);
    expect(entries('log-ok')).toEqual(['LOGIN (password)', 'LOGIN (password)']);
  });

  test('one failure is logged for a wrong password, an unknown user, and keys that do not fit', async () => {
    user('log-bad', [['/', at('log')]]);
    await expect(connect('log-bad', sftpPort, { password: 'wrong' })).rejects.toThrow();
    await waitFor(() => entries('log-bad').length);
    await expect(connect('log-nobody', sftpPort, { password: 'wrong' })).rejects.toThrow();
    await waitFor(() => entries('log-nobody').length);
    user('log-key', [['/', at('log')]], { publicKey: keys().public });
    await expect(connect('log-key', sftpPort, { privateKey: keys().private })).rejects.toThrow();
    await waitFor(() => entries('log-key').length);
    expect(entries('log-bad')).toEqual(['LOGIN_FAILED (Invalid password)']);
    expect(entries('log-nobody')).toEqual(['LOGIN_FAILED (User not found)']);
    expect(entries('log-key')).toEqual(['LOGIN_FAILED (Invalid public key or auth method)']);
  });
});

describe('cloud folders', () => {
  test('a listing of thousands of objects is sent in pages', async () => {
    const pad = crypto.randomBytes(40).toString('hex');
    for (let i = 0; i < 2500; i++) put(`big/${pad}-${String(i).padStart(5, '0')}.txt`);
    user('big', [['/', cloudPath(bucket, 'big')]]);
    const { sftp } = await connect('big');
    const handle = await ask(sftp, 'opendir', '/');
    const first = await ask(sftp, 'readdir', handle);
    expect(first.length).toBeLessThanOrEqual(128);
    expect((await ask(sftp, 'readdir', '/')).length).toBe(2500);
  });

  test('a group folder behaves like the user\'s own: there while empty, and not removable', async () => {
    user('member', [['/home', at('member')]]);
    createGroup(db, { name: 'Cloud team', members: ['member'], folders: [{ virtualPath: '/team', localPath: cloudPath(bucket, 'team'), ...FULL_VPATH_PERMS }] });
    const { sftp } = await connect('member');
    expect((await ask(sftp, 'stat', '/team')).isDirectory()).toBe(true);
    expect(await ask(sftp, 'readdir', '/team')).toEqual([]);
    expect(await ask(sftp, 'rmdir', '/team')).toMatch(/shared folder/);
    expect(await ask(sftp, 'writeFile', '/team/first.txt', 'hi')).toBe('ok');
    expect(s3.objects.get('team/first.txt')!.body.toString()).toBe('hi');
  });

  test('FTP: resuming an upload keeps counting the bytes that stay', async () => {
    user('resume', [['/', cloudPath(bucket, 'resume')]], { quotaBytes: 10_000 });
    put('resume/r.bin', 'a'.repeat(1000));
    const c = await ftpConnect('resume');
    const quota = getQuotaManager(db);
    expect((await quota.usage(db.getUser('resume')!)).usedBytes).toBe(1000);
    await c.send('TYPE I');
    const port = /\|\|\|(\d+)\|/.exec((await c.send('EPSV')).message)![1];
    await c.send('REST 1000');
    const data = net.connect(Number(port), '127.0.0.1');
    await new Promise<void>(r => data.once('connect', () => r()));
    const stored = c.send('STOR /r.bin', true);
    data.end(Buffer.alloc(500, 'b'));
    await stored;
    await waitFor(() => s3.objects.get('resume/r.bin')!.body.length === 1500);
    expect((await quota.usage(db.getUser('resume')!)).usedBytes).toBe(1500);
  });
});
