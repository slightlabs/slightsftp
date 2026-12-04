/**
 * Upload checksums are computed as the bytes arrive (UploadHasher) instead of
 * reading the finished file back, falling back to a read-back whenever the
 * bytes did not arrive in order from the start of an empty file.
 */
import { Client, SFTPWrapper } from 'ssh2';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { UploadHasher, uploadChecksum } from '../checksum';
import { DatabaseManager } from '../database';
import { SFTPServer } from '../sftp-server';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

describe('UploadHasher', () => {
  test('in-order bytes give the file digest', () => {
    const h = new UploadHasher();
    h.update(0, Buffer.from('hello '));
    h.update(6, Buffer.from('world'));
    expect(h.digest(11)).toBe(sha('hello world'));
  });

  test('chunks that arrive early wait for the gap before them', () => {
    const h = new UploadHasher();
    h.update(6, Buffer.from('wor'));
    h.update(9, Buffer.from('ld'));
    h.update(0, Buffer.from('hello '));
    expect(h.digest(11)).toBe(sha('hello world'));
  });

  test('an early chunk that overlaps another, or more than 4 MB held back, gives up', () => {
    const overlap = new UploadHasher();
    overlap.update(4, Buffer.from('xx'));
    overlap.update(4, Buffer.from('yy'));
    overlap.update(0, Buffer.from('abcd'));
    expect(overlap.digest(6)).toBeUndefined();

    const tooMuch = new UploadHasher();
    const mb = Buffer.alloc(1024 * 1024);
    for (let i = 5; i >= 1; i--) tooMuch.update(i * mb.length, mb);
    tooMuch.update(0, mb);
    expect(tooMuch.digest(6 * mb.length)).toBeUndefined();
  });

  test('a gap, a rewrite, a size mismatch or giveUp leave no digest', () => {
    const gap = new UploadHasher();
    gap.update(0, Buffer.from('ab'));
    gap.update(5, Buffer.from('cd'));
    expect(gap.digest(7)).toBeUndefined();

    const rewrite = new UploadHasher();
    rewrite.update(0, Buffer.from('abcd'));
    rewrite.update(2, Buffer.from('XY'));
    expect(rewrite.digest(4)).toBeUndefined();

    const short = new UploadHasher();
    short.append(Buffer.from('abc'));
    expect(short.digest(10)).toBeUndefined();

    const failed = new UploadHasher();
    failed.append(Buffer.from('abc'));
    failed.giveUp();
    expect(failed.digest(3)).toBeUndefined();
  });
});

describe('uploadChecksum', () => {
  let dir: string;
  let db: DatabaseManager;

  beforeAll(async () => {
    dir = makeTempDir('hashing');
    db = new DatabaseManager(path.join(dir, 'test.db'));
    await db.init();
  });

  afterAll(() => {
    db?.close();
    removeDir(dir);
  });

  test('uses the hasher instead of reading the file when it saw every byte', async () => {
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, 'on disk!');
    // same length, different bytes: the result shows which one was hashed
    const h = new UploadHasher();
    h.append(Buffer.from('streamed'));
    expect(await uploadChecksum(db, file, h)).toBe(sha('streamed'));
  });

  test('reads the file when the hasher gave up', async () => {
    const file = path.join(dir, 'g.txt');
    fs.writeFileSync(file, 'on disk!');
    const h = new UploadHasher();
    h.update(4, Buffer.from('late'));
    expect(await uploadChecksum(db, file, h)).toBe(sha('on disk!'));
  });
});

describe('SFTP uploads record the right checksum either way', () => {
  let dir: string;
  let root: string;
  let db: DatabaseManager;
  let server: SFTPServer;
  let conn: Client;
  let sftp: SFTPWrapper;
  const activity: any[] = [];

  beforeAll(async () => {
    dir = makeTempDir('hashing-sftp');
    root = path.join(dir, 'root');
    fs.mkdirSync(root);
    db = new DatabaseManager(path.join(dir, 'test.db'));
    await db.init();
    db.createUser({ username: 'alice', password: 'pw-alice', passwordEnabled: true, publicKey: '', guiEnabled: false });
    const user = db.getUser('alice')!;
    const port = await getFreePort();
    const listenerId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
    db.addVirtualPath({ userId: user.id!, virtualPath: '/', localPath: root, ...FULL_VPATH_PERMS });
    db.subscribeUserToListener(user.id!, listenerId);
    server = new SFTPServer(db.getListener(listenerId)!, db);
    server.on('activity', a => activity.push(a));
    await server.start();
    conn = new Client();
    sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      conn.on('ready', () => conn.sftp((err, s) => err ? reject(err) : resolve(s)));
      conn.on('error', reject);
      conn.connect({ host: '127.0.0.1', port, username: 'alice', password: 'pw-alice' });
    });
  });

  afterAll(async () => {
    conn?.end();
    await server?.stop();
    db?.close();
    removeDir(dir);
  });

  const call = <T>(fn: (cb: (err: any, value?: T) => void) => void) =>
    new Promise<T>((resolve, reject) => fn((err, value) => err ? reject(err) : resolve(value as T)));
  const uploadEntry = (p: string) => waitFor(() => activity.find(a => a.action === 'UPLOAD' && a.path === p));

  test('writes a little out of order (hashed on the way in)', async () => {
    const data = crypto.randomBytes(64 * 1024);
    const handle = await call<Buffer>(cb => sftp.open('/shuffled.bin', 'w', cb));
    for (const off of [16, 0, 48, 32].map(k => k * 1024)) {
      await call<void>(cb => sftp.write(handle, data, off, 16 * 1024, off, cb));
    }
    await call<void>(cb => sftp.close(handle, cb));
    expect((await uploadEntry('/shuffled.bin')).checksum).toBe(sha(data));
  });

  test('5 MB written back to front (too much to hold: the file is read back)', async () => {
    const chunk = 256 * 1024 - 1024;
    const data = crypto.randomBytes(chunk * 20);
    const handle = await call<Buffer>(cb => sftp.open('/reversed.bin', 'w', cb));
    for (let off = data.length - chunk; off >= 0; off -= chunk) {
      await call<void>(cb => sftp.write(handle, data, off, chunk, off, cb));
    }
    await call<void>(cb => sftp.close(handle, cb));
    expect((await uploadEntry('/reversed.bin')).checksum).toBe(sha(data));
  });

  test('appending to an existing file (no hasher, file is read back)', async () => {
    fs.writeFileSync(path.join(root, 'log.txt'), 'line 1\n');
    const handle = await call<Buffer>(cb => sftp.open('/log.txt', 'a', cb));
    await call<void>(cb => sftp.write(handle, Buffer.from('line 2\n'), 0, 7, 7, cb));
    await call<void>(cb => sftp.close(handle, cb));
    expect((await uploadEntry('/log.txt')).checksum).toBe(sha('line 1\nline 2\n'));
  });

  test('an ordinary upload (hashed on the way in)', async () => {
    const data = crypto.randomBytes(300_000);
    const local = path.join(dir, 'up.bin');
    fs.writeFileSync(local, data);
    await call<void>(cb => sftp.fastPut(local, '/up.bin', { concurrency: 16, chunkSize: 32 * 1024 }, cb));
    expect((await uploadEntry('/up.bin')).checksum).toBe(sha(data));
  });
});
