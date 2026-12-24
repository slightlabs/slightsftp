/**
 * Brute-force protection against bursts: checking a password takes a while, so
 * guesses sent all at once are all under way before the first one has failed.
 * Those still being checked when the address gets banned must be refused too,
 * the right password included, and must not tell whether they were right.
 */
import * as path from 'path';
import request from 'supertest';
import * as ftp from 'basic-ftp';
import { Client } from 'ssh2';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { getLoginGuard, saveGuardSettings } from '../login-guard';
import { getFreePort, makeTempDir, removeDir, FULL_VPATH_PERMS } from './helpers/test-env';

jest.setTimeout(30000);

const PASSWORD = 'Right-Pass-123';
const MAX_FAILURES = 3;
const BURST = 20;
/** Wrong guesses, then the right password. */
const guesses = [...Array.from({ length: BURST - 1 }, (_, i) => `wrong-${i}`), PASSWORD];
/** The right one is sent last, while the others are still being checked. */
const inTurn = (password: string) => new Promise(resolve => setTimeout(resolve, password === PASSWORD ? 20 : 0));

let dir: string;
let db: DatabaseManager;
let manager: ServerManager;
let web: WebServer;
let url: string;
let shareToken: string;
const ports = { sftp: 0, ftp: 0 };

beforeAll(async () => {
  dir = makeTempDir('burst');
  db = new DatabaseManager(path.join(dir, 'config.db'));
  await db.init();
  const id = db.createUser({ username: 'ann', password: PASSWORD, passwordEnabled: true, guiEnabled: true, portalEnabled: true });
  db.addVirtualPath({ userId: id, virtualPath: '/', localPath: dir, ...FULL_VPATH_PERMS });
  db.setSetting('webdavEnabled', 'true');
  manager = new ServerManager(db);
  for (const protocol of ['SFTP', 'FTP'] as const) {
    const port = await getFreePort();
    ports[protocol === 'SFTP' ? 'sftp' : 'ftp'] = port;
    const listener = db.createListener({ name: protocol, protocol, bindingIp: '127.0.0.1', port, enabled: true });
    db.subscribeUserToListener(id, listener);
    await manager.startListener(listener);
  }
  const port = await getFreePort();
  web = new WebServer(db, manager, port);
  await web.start();
  url = `http://127.0.0.1:${port}`;

  const agent = request.agent(url);
  await agent.post('/portal/api/login').send({ username: 'ann', password: PASSWORD }).expect(200);
  const share = await agent.post('/portal/api/shares').send({ path: '/', type: 'download', password: PASSWORD });
  shareToken = share.body.token ?? String(share.body.url).split('/s/')[1];
  expect(shareToken).toBeTruthy();
  // (loopback is never banned by default)
  saveGuardSettings(db, { maxFailures: MAX_FAILURES, windowMinutes: 10, banMinutes: 15, allowlist: '' });
});

afterAll(async () => {
  await web.stop();
  await manager.stopAllListeners();
  db.close();
  removeDir(dir);
});

beforeEach(() => getLoginGuard(db).unban('127.0.0.1'));

describe('a burst of guesses gets no more tries than the ban allows', () => {
  const basic = (user: string, password: string) => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  const http: Array<[string, (user: string, password: string) => Promise<{ status: number }>]> = [
    ['web GUI', async (username, password) => request(url).post('/api/login').send({ username, password })],
    ['file portal', async (username, password) => request(url).post('/portal/api/login').send({ username, password })],
    ['WebDAV', async (username, password) => request(url).get('/webdav/').set('Authorization', basic(username, password))],
    ['share link', async (_user, password) => request(url).post(`/s/${shareToken}/unlock`).send({ password })],
  ];

  test.each(http)('%s', async (_name, attempt) => {
    const statuses = (await Promise.all(guesses.map(p => inTurn(p).then(() => attempt('ann', p))))).map(r => r.status);
    expect(statuses.filter(s => s === 401)).toHaveLength(MAX_FAILURES);
    expect(statuses.filter(s => s === 429)).toHaveLength(BURST - MAX_FAILURES);
  });

  // otherwise the answer would tell which accounts exist
  test.each(http.slice(0, 3))('%s: the same for an account that does not exist', async (_name, attempt) => {
    const statuses = (await Promise.all(guesses.map(p => inTurn(p).then(() => attempt('nobody', p))))).map(r => r.status);
    expect(statuses.filter(s => s === 401)).toHaveLength(MAX_FAILURES);
    expect(statuses.filter(s => s === 429)).toHaveLength(BURST - MAX_FAILURES);
  });

  /** All connections first, then every password at once. */
  const failures = () => db.getRecentActivities(undefined, 1000).filter(a => /^LOGIN_FAILED \(Invalid password\)/.test(a.action)).length;

  test('FTP', async () => {
    const before = failures();
    const clients = guesses.map(() => new ftp.Client(10_000));
    await Promise.all(clients.map(c => c.connect('127.0.0.1', ports.ftp)));
    const results = await Promise.all(clients.map((c, i) => inTurn(guesses[i]).then(() => c.login('ann', guesses[i])).then(() => 'in', () => 'refused')));
    clients.forEach(c => c.close());
    expect(results).not.toContain('in');
    expect(failures() - before).toBe(MAX_FAILURES);
  });

  test('SFTP', async () => {
    const before = failures();
    let waiting = guesses.length;
    let go = () => { /* set below */ };
    const all = new Promise<void>(resolve => { go = resolve; });
    const results = await Promise.all(guesses.map(password => new Promise<string>(resolve => {
      const c = new Client();
      let tried = false;
      c.on('ready', () => { c.end(); resolve('in'); });
      c.on('error', () => resolve('refused'));
      c.on('close', () => resolve('refused'));
      c.connect({
        host: '127.0.0.1', port: ports.sftp, username: 'ann', readyTimeout: 15_000,
        authHandler: ((_left: unknown, _partial: unknown, next: (m: unknown) => void) => {
          if (tried) { next(false); return; }
          tried = true;
          if (--waiting === 0) go();
          void all.then(() => inTurn(password)).then(() => next({ type: 'password', username: 'ann', password }));
        }) as never,
      });
    })));
    expect(results).not.toContain('in');
    expect(failures() - before).toBe(MAX_FAILURES);
  });
});
