/**
 * The SFTP data path runs on libuv's thread pool (fs.read / fs.write / fs.stat
 * callbacks) instead of blocking the event loop. These tests drive a real
 * server with a raw ssh2 client to cover what that change has to get right:
 * pipelined requests, CLOSE arriving while writes are still in flight, paged
 * directory listings, and handles the session never opened.
 */
import { Client, SFTPWrapper } from 'ssh2';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { SFTPServer } from '../sftp-server';
import { DatabaseManager } from '../database';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

describe('SFTP asynchronous file I/O', () => {
  let dir: string;
  let root: string;
  let db: DatabaseManager;
  let server: SFTPServer;
  let port: number;
  let conn: Client;
  let sftp: SFTPWrapper;

  beforeAll(async () => {
    dir = makeTempDir('sftp-async');
    root = path.join(dir, 'root');
    fs.mkdirSync(root);
    db = new DatabaseManager(path.join(dir, 'test.db'));
    await db.init();
    db.createUser({ username: 'alice', password: 'pw-alice', passwordEnabled: true, publicKey: '', guiEnabled: false });
    const user = db.getUser('alice')!;
    port = await getFreePort();
    const listenerId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
    db.addVirtualPath({ userId: user.id!, virtualPath: '/', localPath: root, ...FULL_VPATH_PERMS });
    db.subscribeUserToListener(user.id!, listenerId);
    server = new SFTPServer(db.getListener(listenerId)!, db);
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
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  /** An SFTP handle naming a raw fd number, as a client could forge one. */
  const forged = (fd: number) => { const h = Buffer.alloc(4); h.writeUInt32BE(fd, 0); return h; };

  test('pipelined upload and download keep every byte in place', async () => {
    const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
    const local = path.join(dir, 'up.bin');
    fs.writeFileSync(local, data);

    await call<void>(cb => sftp.fastPut(local, '/up.bin', { concurrency: 32, chunkSize: 32 * 1024 }, cb));
    expect(sha(fs.readFileSync(path.join(root, 'up.bin')))).toBe(sha(data));

    const back = path.join(dir, 'down.bin');
    await call<void>(cb => sftp.fastGet('/up.bin', back, { concurrency: 32, chunkSize: 32 * 1024 }, cb));
    expect(sha(fs.readFileSync(back))).toBe(sha(data));
  });

  test('CLOSE sent right behind unacknowledged writes waits for them', async () => {
    const handle = await call<Buffer>(cb => sftp.open('/burst.bin', 'w', cb));
    const chunk = 16 * 1024;
    const data = crypto.randomBytes(chunk * 40);
    // queue every write and the CLOSE without waiting for a single reply
    const writes = [];
    for (let off = 0; off < data.length; off += chunk) {
      writes.push(call<void>(cb => sftp.write(handle, data, off, chunk, off, cb)));
    }
    const closed = call<void>(cb => sftp.close(handle, cb));
    await Promise.all([...writes, closed]);
    expect(sha(fs.readFileSync(path.join(root, 'burst.bin')))).toBe(sha(data));
  });

  test('a folder larger than one READDIR page lists every entry', async () => {
    const big = path.join(root, 'many');
    fs.mkdirSync(big);
    const names = Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`);
    for (const n of names) fs.writeFileSync(path.join(big, n), n);

    const handle = await call<Buffer>(cb => sftp.opendir('/many', cb));
    const seen: string[] = [];
    let pages = 0;
    for (;;) {
      const list = await call<any[]>(cb => sftp.readdir(handle, cb)).catch(err => {
        if (err?.code === 1) return null; // EOF
        throw err;
      });
      if (!list) break;
      pages++;
      for (const e of list) seen.push(e.filename);
    }
    await call<void>(cb => sftp.close(handle, cb));

    expect(seen.sort()).toEqual(names);
    expect(pages).toBeGreaterThan(1); // sent in pages, not one huge reply
    const entry = (await call<any[]>(cb => sftp.readdir('/many', cb))).find(e => e.filename === 'f007.txt');
    expect(entry.attrs.size).toBe(8);
  });

  test('the server closes the SFTP channel once the client has ended it (sftp -b exits)', async () => {
    const other = new Client();
    const channel = await new Promise<SFTPWrapper>((resolve, reject) => {
      other.on('ready', () => other.sftp((err, s) => err ? reject(err) : resolve(s)));
      other.on('error', reject);
      other.connect({ host: '127.0.0.1', port, username: 'alice', password: 'pw-alice' });
    });
    try {
      const closed = new Promise<boolean>(resolve => {
        channel.once('close', () => resolve(true));
        setTimeout(() => resolve(false), 3000);
      });
      channel.end(); // EOF, as OpenSSH's sftp sends after its last command
      expect(await closed).toBe(true);
    } finally {
      other.end();
    }
  });

  test('a mapped folder deleted mid-session is created again by the next upload', async () => {
    await call<any>(cb => sftp.stat('/', cb)); // the session has used the folder
    fs.rmSync(root, { recursive: true, force: true });
    const handle = await call<Buffer>(cb => sftp.open('/again.txt', 'w', cb));
    await call<void>(cb => sftp.write(handle, Buffer.from('back'), 0, 4, 0, cb));
    await call<void>(cb => sftp.close(handle, cb));
    expect(fs.readFileSync(path.join(root, 'again.txt'), 'utf8')).toBe('back');
  });

  test('READ, FSTAT and CLOSE refuse a handle the session never opened', async () => {
    // a file the server process has open for its own reasons (like its database)
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'top secret');
    const victim = fs.openSync(secret, 'r');
    try {
      await expect(call<number>(cb => sftp.read(forged(victim), Buffer.alloc(64), 0, 64, 0, cb))).rejects.toMatchObject({ code: 4 });
      await expect(call<any>(cb => sftp.fstat(forged(victim), cb))).rejects.toMatchObject({ code: 4 });
      await expect(call<void>(cb => sftp.close(forged(victim), cb))).rejects.toMatchObject({ code: 4 });
      // the server's own fd is untouched
      expect(fs.readFileSync(victim, 'utf8')).toBe('top secret');
    } finally {
      fs.closeSync(victim);
    }
  });
});
