/**
 * sftp-extensions.test.ts — the OpenSSH extensions the SFTP server offers:
 * announced to clients, and answered with the same checks as other requests.
 * Clients are ssh2's and, where it is installed, OpenSSH's own sftp.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { Client, SFTPWrapper } from 'ssh2';
import { DatabaseManager } from '../database';
import { SFTPServer } from '../sftp-server';
import { SFTP_EXTENSIONS, extensionStrings, volumeFor } from '../sftp-extensions';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

jest.setTimeout(30000);
const PW = 'Ext-Pass-123';

type Extended = SFTPWrapper & {
  _extensions: Record<string, string>;
  ext_openssh_statvfs(p: string, cb: (err: Error | undefined, info: Record<string, number>) => void): void;
  ext_openssh_fstatvfs(h: Buffer, cb: (err: Error | undefined, info: Record<string, number>) => void): void;
};

describe('parsing and figures', () => {
  test('malformed requests are recognised', () => {
    const good = Buffer.from([0, 0, 0, 1, 97, 0, 0, 0, 2, 98, 99]);
    expect(extensionStrings(good, 2)!.map(String)).toEqual(['a', 'bc']);
    expect(extensionStrings(good, 3)).toBeNull();
    expect(extensionStrings(good.subarray(0, 10), 2)).toBeNull();
    expect(extensionStrings(Buffer.from([255, 255, 255, 255, 1]), 1)).toBeNull();
    expect(extensionStrings(undefined, 1)).toBeNull();
  });

  test('space: the disk, or what is left of the quota when that is less', () => {
    const disk = { blockSize: 1000, blocks: 100, free: 40, files: 9, filesFree: 5 };
    expect(volumeFor(disk, null)).toBe(disk);
    expect(volumeFor(disk, { quotaBytes: 20_000, usedBytes: 5_500 })).toMatchObject({ blocks: 20, free: 14 });
    expect(volumeFor(disk, { quotaBytes: 90_000, usedBytes: 0 })).toMatchObject({ blocks: 90, free: 40 });
    expect(volumeFor(disk, { quotaBytes: 1000, usedBytes: 5000 })).toMatchObject({ free: 0 });
    expect(volumeFor(null, null)).toBeNull();
    expect(volumeFor(null, { quotaBytes: 40960, usedBytes: 4096 })).toMatchObject({ blockSize: 4096, blocks: 10, free: 9 });
  });
});

describe('over SFTP', () => {
  let dir: string;
  let root: string;
  let db: DatabaseManager;
  let server: SFTPServer;
  let port: number;
  let conn: Client;
  let sftp: Extended;

  const connect = (username: string) => new Promise<{ conn: Client; sftp: Extended }>((resolve, reject) => {
    const c = new Client();
    c.on('error', reject);
    c.on('ready', () => c.sftp((err, s) => (err ? reject(err) : resolve({ conn: c, sftp: s as Extended }))));
    c.connect({ host: '127.0.0.1', port, username, password: PW });
  });
  const call = <T = void>(run: (cb: (err?: Error | null, value?: T) => void) => void) =>
    new Promise<T>((resolve, reject) => run((err, value) => (err ? reject(err) : resolve(value as T))));
  const statvfs = (s: Extended, p: string) => call<Record<string, number>>(cb => s.ext_openssh_statvfs(p, cb));
  const user = (name: string, extra: object = {}, perms: object = {}, virtualPath = '/') => {
    const id = db.createUser({ username: name, password: PW, passwordEnabled: true, guiEnabled: false, ...extra });
    const home = path.join(dir, name);
    fs.mkdirSync(home);
    db.addVirtualPath({ userId: id, virtualPath, localPath: home, ...FULL_VPATH_PERMS, ...perms });
    db.subscribeUserToListener(id, db.getAllListeners()[0].id!);
    return home;
  };

  beforeAll(async () => {
    dir = makeTempDir('ext');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    port = await getFreePort();
    const id = db.createListener({ name: 'S', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
    root = user('ann');
    server = new SFTPServer(db.getListener(id)!, db);
    await server.start();
    ({ conn, sftp } = await connect('ann'));
  });
  afterAll(async () => {
    conn?.end();
    await server?.stop();
    db.close();
    removeDir(dir);
  });

  // fails when an ssh2 update changes what announceExtensions relies on
  test('are announced to the client, with their versions', () => {
    expect(sftp._extensions).toEqual(Object.fromEntries(SFTP_EXTENSIONS));
  });

  test('posix-rename replaces a file in one step, as RENAME does', async () => {
    fs.writeFileSync(path.join(root, 'new.tmp'), 'new');
    fs.writeFileSync(path.join(root, 'doc.txt'), 'old');
    await call(cb => sftp.ext_openssh_rename('/new.tmp', '/doc.txt', cb));
    expect(fs.readFileSync(path.join(root, 'doc.txt'), 'utf8')).toBe('new');
    expect(fs.existsSync(path.join(root, 'new.tmp'))).toBe(false);
    await expect(call(cb => sftp.ext_openssh_rename('/nope', '/x', cb))).rejects.toThrow(/No such file/);
  });

  test('posix-rename keeps to the permissions: no Delete, no replacing; no way out of the folder', async () => {
    const home = user('bob', {}, { canDelete: false });
    fs.writeFileSync(path.join(home, 'a'), 'a');
    fs.writeFileSync(path.join(home, 'b'), 'b');
    const bob = await connect('bob');
    try {
      await expect(call(cb => bob.sftp.ext_openssh_rename('/a', '/b', cb))).rejects.toThrow(/already exists|denied/i);
      expect(fs.readFileSync(path.join(home, 'b'), 'utf8')).toBe('b');
      await call(cb => bob.sftp.ext_openssh_rename('/a', '/../../c', cb)); // ".." ends at the user's own root
      expect(fs.existsSync(path.join(home, 'c'))).toBe(true);
    } finally { bob.conn.end(); }
  });

  test('fsync answers for a file being written, and refuses a handle that is not open', async () => {
    const handle = await call<Buffer>(cb => sftp.open('/sync.bin', 'w', cb));
    await call(cb => sftp.write(handle, Buffer.from('safe'), 0, 4, 0, cb));
    await call(cb => sftp.ext_openssh_fsync(handle, cb));
    expect(fs.readFileSync(path.join(root, 'sync.bin'), 'utf8')).toBe('safe');
    const info = await call<Record<string, number>>(cb => sftp.ext_openssh_fstatvfs(handle, cb));
    expect(info.f_bsize).toBeGreaterThan(0);
    await call(cb => sftp.close(handle, cb));
    await expect(call(cb => sftp.ext_openssh_fsync(handle, cb))).rejects.toThrow(/Invalid handle/);
    await expect(call(cb => sftp.ext_openssh_fsync(Buffer.from('longer handle'), cb))).rejects.toThrow(/Invalid handle/);
  });

  test('statvfs tells the size and free space of the disk', async () => {
    const real = fs.statfsSync(root);
    const info = await statvfs(sftp, '/');
    expect(info).toMatchObject({ f_bsize: real.bsize, f_blocks: real.blocks, f_namemax: 255 });
    expect(Math.abs(info.f_bavail - real.bavail) * real.bsize).toBeLessThan(2 ** 30); // others write too
    await expect(statvfs(sftp, '/missing')).rejects.toThrow(/No such file/);
    // the session goes on as before
    expect((await call<unknown[]>(cb => sftp.readdir('/', cb))).length).toBeGreaterThan(0);
  });

  test('statvfs within a quota, and on a folder that only leads to others', async () => {
    const home = user('cat', { quotaBytes: 40_960_000 }, {}, '/deep/files');
    fs.writeFileSync(path.join(home, 'x'), Buffer.alloc(4_096_000));
    const cat = await connect('cat');
    try {
      for (const p of ['/', '/deep/files']) {
        const info = await statvfs(cat.sftp, p);
        expect(info.f_blocks * info.f_frsize).toBeLessThanOrEqual(40_960_000 + info.f_bsize);
        expect(info.f_bavail * info.f_bsize).toBeLessThanOrEqual(36_864_000);
        expect(info.f_bavail).toBeGreaterThan(0);
      }
    } finally { cat.conn.end(); }
  });

  test('statvfs needs List or Read permission', async () => {
    user('dan', {}, { canList: false, canRead: false });
    const dan = await connect('dan');
    try {
      await expect(statvfs(dan.sftp, '/')).rejects.toThrow(/denied/i);
    } finally { dan.conn.end(); }
  });

  test('many at once, next to a transfer, all get their own answer', async () => {
    fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(8 * 1024 * 1024, 7));
    const local = path.join(dir, 'big.copy');
    const [, ...infos] = await Promise.all([
      call(cb => sftp.fastGet('/big.bin', local, cb)),
      ...Array.from({ length: 50 }, () => statvfs(sftp, '/')),
    ]);
    expect(infos.every(i => (i as Record<string, number>).f_namemax === 255)).toBe(true);
    expect(fs.readFileSync(local).equals(fs.readFileSync(path.join(root, 'big.bin')))).toBe(true);
  });

  test('others are answered "not supported"', async () => {
    (sftp as unknown as { _extensions: Record<string, string> })._extensions['hardlink@openssh.com'] = '1';
    await expect(call(cb => sftp.ext_openssh_hardlink('/doc.txt', '/l', cb))).rejects.toThrow(/unsupported/i);
  });

  const openssh = !spawnSync('sftp', ['-?']).error && !spawnSync('ssh-keygen', ['-?']).error;
  (openssh ? test : test.skip)('OpenSSH\'s sftp uses them (rename over a file, df, put -f)', async () => {
    const key = path.join(dir, 'id');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    db.updateUser('ann', { publicKey: fs.readFileSync(`${key}.pub`, 'utf8') });
    fs.writeFileSync(path.join(dir, 'up.txt'), 'from openssh');
    fs.writeFileSync(path.join(root, 'taken.txt'), 'old');
    const batch = path.join(dir, 'batch');
    fs.writeFileSync(batch, [`put -f ${path.join(dir, 'up.txt')} /part.txt`, 'rename /part.txt /taken.txt', 'df -h /'].join('\n'));
    const { spawn } = await import('child_process');
    const child = spawn('sftp', ['-v', '-b', batch, '-P', String(port), '-i', key, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'IdentitiesOnly=yes', 'ann@127.0.0.1']);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const code = await new Promise(resolve => child.on('close', resolve));
    expect({ code, out: code === 0 ? '' : out }).toEqual({ code: 0, out: '' });
    expect(out).toMatch(/%Capacity/);
    expect(fs.readFileSync(path.join(root, 'taken.txt'), 'utf8')).toBe('from openssh');
  });
});
