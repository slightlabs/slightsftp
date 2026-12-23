/**
 * vendor/ftp-srv is our copy of the unmaintained ftp-srv 4.6.3, with fixes the
 * original never got (see vendor/ftp-srv/README.md). These tests cover what
 * the copy changes; the FTP server's own tests cover the rest.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as ftp from 'basic-ftp';
import { DatabaseManager } from '../database';
import { FTPServer } from '../ftp-server';
import { getFreePort, makeTempDir, removeDir, FULL_VPATH_PERMS } from './helpers/test-env';

jest.setTimeout(30000);

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGQUIT'] as const;
const signalListeners = () => SIGNALS.map(s => process.listenerCount(s));

const listen = (port: number) => new Promise<net.Server>((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(port, '127.0.0.1', () => resolve(s));
});
const close = (s: net.Server) => new Promise<void>(resolve => { s.close(() => resolve()); });

/** `count` neighbouring free ports, all taken. */
async function takeRange(count: number): Promise<{ first: number; servers: net.Server[] }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const first = 20000 + Math.floor(Math.random() * 10000);
    const servers: net.Server[] = [];
    try {
      for (let i = 0; i < count; i++) servers.push(await listen(first + i));
      return { first, servers };
    } catch { await Promise.all(servers.map(close)); }
  }
  throw new Error('no free port range');
}

describe('vendored ftp-srv', () => {
  let dir: string;
  let db: DatabaseManager;
  let server: FTPServer | null = null;
  let port: number;
  const env = { min: process.env.FTP_PASV_MIN, max: process.env.FTP_PASV_MAX };

  const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };

  const start = async (min?: number, max?: number) => {
    if (min) process.env.FTP_PASV_MIN = String(min);
    if (max) process.env.FTP_PASV_MAX = String(max);
    port = await getFreePort();
    const listenerId = db.createListener({ name: `ftp-${port}`, protocol: 'FTP', bindingIp: '127.0.0.1', port, enabled: true } as any);
    db.subscribeUserToListener(db.getUser('fay')!.id!, listenerId);
    server = new FTPServer(db.getAllListeners().find(l => l.id === listenerId)!, db);
    await server.start();
  };
  const client = async () => {
    const c = new ftp.Client(5000);
    await c.access({ host: '127.0.0.1', port, user: 'fay', password: 'Fay-Pass-1234' });
    return c;
  };

  beforeAll(async () => {
    dir = makeTempDir('vendored-ftp');
    fs.mkdirSync(path.join(dir, 'files'));
    fs.writeFileSync(path.join(dir, 'files', 'hello.txt'), 'hello');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    const id = db.createUser({ username: 'fay', password: 'Fay-Pass-1234', passwordEnabled: true, guiEnabled: false });
    db.addVirtualPath({ userId: id, virtualPath: '/', localPath: path.join(dir, 'files'), ...FULL_VPATH_PERMS });
  });
  afterEach(async () => {
    await server?.stop();
    server = null;
    restore('FTP_PASV_MIN', env.min);
    restore('FTP_PASV_MAX', env.max);
  });
  afterAll(() => { db.close(); removeDir(dir); });

  test('is our copy', () => {
    expect(require('ftp-srv/package.json').version).toMatch(/-slightsftp\./);
  });

  test('a passive port is found behind more than five busy ones', async () => {
    const { first, servers } = await takeRange(10);
    await close(servers.pop()!); // only the last of the ten is free
    try {
      await start(first, first + 9);
      const c = await client();
      expect((await c.list('/')).map(f => f.name)).toEqual(['hello.txt']);
      expect((await c.list('/')).map(f => f.name)).toEqual(['hello.txt']); // and again, after the range wraps around
      c.close();
    } finally { await Promise.all(servers.map(close)); }
  });

  test('a range with every port busy is answered with 425 at once, and works again when one is free', async () => {
    const { first, servers } = await takeRange(3);
    try {
      await start(first, first + 2);
      const c = await client();
      await expect(c.send('PASV')).rejects.toMatchObject({ code: 425 });
      await expect(c.send('EPSV')).rejects.toMatchObject({ code: 425 });
      await close(servers.pop()!);
      expect((await c.send('EPSV')).message).toContain(`|||${first + 2}|`);
      c.close();
    } finally { await Promise.all(servers.map(close)); }
  });

  test('clients asking at the same moment each get a port of their own', async () => {
    await start();
    const clients = await Promise.all(Array.from({ length: 12 }, client));
    const replies = await Promise.all(clients.map(c => c.send('EPSV')));
    const ports = replies.map(r => /\|\|\|(\d+)\|/.exec(r.message)![1]);
    expect(new Set(ports).size).toBe(12);
    clients.forEach(c => c.close());
  });

  test('leaves the process signals to the application', async () => {
    const before = signalListeners();
    await start();
    expect(signalListeners()).toEqual(before);
  });
});
