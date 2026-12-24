/**
 * Replies that become ready after the client has gone. ssh2 1.x ignores them;
 * ssh2 2.x throws "Not connected", which from a timer is an uncaught exception
 * and shuts the server down. The server must not send them at all, so these
 * tests count every reply that reaches ssh2 on a closed channel.
 */
import { Client, SFTPWrapper } from 'ssh2';
import * as fs from 'fs';
import * as path from 'path';
import { SFTPServer } from '../sftp-server';
import { DatabaseManager } from '../database';
import { dropLateReplies } from '../sftp-extensions';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

const { SFTP } = require('ssh2/lib/protocol/SFTP.js');
const REPLIES = ['status', 'handle', 'data', 'name', 'attrs'] as const;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('SFTP replies for a client that has gone', () => {
  let dir: string;
  let db: DatabaseManager;
  let server: SFTPServer;
  let port: number;
  const late: string[] = [];
  let answered = 0;
  const originals = new Map<string, any>();

  beforeAll(async () => {
    for (const name of REPLIES) {
      const original = SFTP.prototype[name];
      originals.set(name, original);
      SFTP.prototype[name] = function (this: any, ...args: unknown[]) {
        if (this.outgoing.state !== 'open' || this.incoming.state !== 'open') { late.push(name); return; }
        answered++;
        return original.apply(this, args);
      };
    }
    dir = makeTempDir('sftp-gone');
    const root = path.join(dir, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'f.bin'), Buffer.alloc(2_000_000));
    fs.writeFileSync(path.join(dir, 'local.bin'), Buffer.alloc(2_000_000));
    db = new DatabaseManager(path.join(dir, 'test.db'));
    await db.init();
    port = await getFreePort();
    const listenerId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
    // the speed limits delay each reply: a burst of 32 chunks takes about two seconds
    for (const username of ['slow', 'fast']) {
      db.createUser({ username, password: 'pw', passwordEnabled: true, publicKey: '', guiEnabled: false });
      const id = db.getUser(username)!.id!;
      db.addVirtualPath({ userId: id, virtualPath: '/', localPath: root, ...FULL_VPATH_PERMS });
      db.subscribeUserToListener(id, listenerId);
    }
    db.updateUser('slow', { downloadLimitKBps: 500, uploadLimitKBps: 500 });
    server = new SFTPServer(db.getListener(listenerId)!, db);
    await server.start();
  });

  afterAll(async () => {
    await server?.stop();
    db?.close();
    for (const [name, original] of originals) SFTP.prototype[name] = original;
    removeDir(dir);
  });

  beforeEach(() => { late.length = 0; answered = 0; });

  const connect = async (username: string) => {
    const conn = new Client();
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      conn.on('ready', () => conn.sftp((err, s) => err ? reject(err) : resolve(s)));
      conn.on('error', reject);
      conn.connect({ host: '127.0.0.1', port, username, password: 'pw' });
    });
    conn.on('error', () => undefined);
    sftp.on('error', () => undefined);
    return { conn, sftp };
  };
  const leave: Record<string, (c: { conn: Client; sftp: SFTPWrapper }) => void> = {
    'loses the network': c => { (c.conn as any)._sock.destroy(); },
    disconnects: c => { c.conn.end(); },
    'closes the SFTP channel only': c => { c.sftp.end(); },
  };

  for (const [how, go] of Object.entries(leave)) {
    test.each(['download', 'upload'])(`a speed-limited client ${how} during a %s`, async direction => {
      const c = await connect('slow');
      if (direction === 'download') c.sftp.fastGet('/f.bin', path.join(dir, 'back.bin'), { concurrency: 32 }, () => undefined);
      else c.sftp.fastPut(path.join(dir, 'local.bin'), `/up-${how.length}.bin`, { concurrency: 32 }, () => undefined);
      await sleep(400);
      expect(answered).toBeGreaterThan(0);
      go(c);
      await sleep(3500); // past the last delayed reply
      c.conn.end();
      expect(late).toEqual([]);
    }, 15_000);
  }

  test('a client that leaves behind a burst of all kinds of requests', async () => {
    const c = await connect('fast');
    const quiet = () => undefined;
    for (let i = 0; i < 40; i++) {
      c.sftp.stat('/f.bin', quiet);
      c.sftp.readdir('/', quiet);
      c.sftp.realpath('/f.bin', quiet);
      c.sftp.mkdir(`/d${i}`, quiet);
      c.sftp.open('/f.bin', 'r', quiet);
      c.sftp.rename(`/d${i}`, `/e${i}`, quiet);
      c.sftp.rmdir(`/e${i}`, quiet);
      c.sftp.unlink('/none', quiet);
    }
    c.conn.end();
    await sleep(1000);
    expect(late).toEqual([]);
  });

  test('the server still serves others afterwards', async () => {
    const c = await connect('fast');
    const size = await new Promise((resolve, reject) => c.sftp.stat('/f.bin', (err, s) => err ? reject(err) : resolve(s.size)));
    c.conn.end();
    expect(size).toBe(2_000_000);
  });
});

describe('dropLateReplies', () => {
  test.each(REPLIES)('%s reaches ssh2 only while the channel is open both ways', name => {
    const sent = jest.fn();
    const channel: any = { incoming: { state: 'open' }, outgoing: { state: 'open' }, [name]: sent };
    dropLateReplies(channel);
    channel[name](7, 'x');
    expect(sent).toHaveBeenCalledWith(7, 'x');
    for (const [incoming, outgoing] of [['open', 'closing'], ['open', 'closed'], ['eof', 'open'], ['closed', 'open']]) {
      channel.incoming.state = incoming;
      channel.outgoing.state = outgoing;
      channel[name](8, 'y');
    }
    expect(sent).toHaveBeenCalledTimes(1);
  });

  test('replies are sent when ssh2 does not tell the state of the channel', () => {
    const sent = jest.fn();
    const channel: any = { status: sent };
    dropLateReplies(channel);
    channel.status(1, 0);
    expect(sent).toHaveBeenCalledWith(1, 0);
  });
});
