/**
 * portal-uploads.test.ts — large portal uploads that continue after a lost
 * connection, through the real web server.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { PortalUploads, UPLOAD_EXPIRY_MS } from '../portal-uploads';
import { getQuotaManager } from '../quota';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

jest.setTimeout(30000);
const PW = 'Up-Load-Pass-1';
const DATA = crypto.randomBytes(300_000);

describe('resumable portal uploads', () => {
  let dir: string;
  let db: DatabaseManager;
  let web: WebServer;
  let port: number;
  let base: string;
  const homes: Record<string, string> = {};
  const agents: Record<string, ReturnType<typeof request.agent>> = {};
  const cookies: Record<string, string> = {};

  const user = async (name: string, extra: object = {}, perms: object = {}) => {
    const id = db.createUser({ username: name, password: PW, passwordEnabled: true, guiEnabled: false, portalEnabled: true, ...extra });
    homes[name] = path.join(dir, name);
    fs.mkdirSync(homes[name]);
    db.addVirtualPath({ userId: id, virtualPath: '/', localPath: homes[name], ...FULL_VPATH_PERMS, ...perms });
    agents[name] = request.agent(base);
    const res = await agents[name].post('/portal/api/login').send({ username: name, password: PW }).expect(200);
    cookies[name] = res.headers['set-cookie'][0].split(';')[0];
  };
  const begin = (name: string, file: string, size = DATA.length, lastModified = 1) =>
    agents[name].post('/portal/api/uploads').send({ path: file, size, lastModified });
  const put = (name: string, id: string, offset: number, body: Buffer) =>
    agents[name].put(`/portal/api/uploads/${id}?offset=${offset}`).set('Content-Type', 'application/octet-stream').send(body);
  const temps = (name: string) => fs.readdirSync(homes[name]).filter(f => f.endsWith('.part'));
  /** A PUT that announces `body` whole, sends only `sent` bytes of it, and then stays silent. */
  const halfPut = (name: string, id: string, offset: number, body: Buffer, sent: number) => {
    const req = http.request({ port, method: 'PUT', path: `/portal/api/uploads/${id}?offset=${offset}`,
      headers: { cookie: cookies[name], 'content-type': 'application/octet-stream', 'content-length': body.length } });
    const failed = new Promise<void>(resolve => { req.on('error', () => resolve()); req.on('close', () => resolve()); });
    req.write(body.subarray(0, sent));
    return { req, failed };
  };

  beforeAll(async () => {
    dir = makeTempDir('uploads');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    port = await getFreePort();
    web = new WebServer(db, new ServerManager(db), port);
    await web.start();
    base = `http://127.0.0.1:${port}`;
    await user('una');
    await user('eli');
  });
  afterAll(async () => {
    await web.stop();
    db.close();
    removeDir(dir);
  });

  test('a file in pieces: hidden until complete, then it replaces the old one', async () => {
    fs.writeFileSync(path.join(homes.una, 'a.bin'), 'old');
    const { id, offset } = (await begin('una', '/a.bin').expect(200)).body;
    expect(offset).toBe(0);
    expect((await put('una', id, 0, DATA.subarray(0, 100_000)).expect(200)).body).toEqual({ offset: 100_000 });
    expect(temps('una')).toHaveLength(1);
    const listed = (await agents.una.get('/portal/api/list?path=/').expect(200)).body.files;
    expect(listed.map((f: { name: string }) => f.name)).toEqual(['a.bin']);
    expect(fs.readFileSync(path.join(homes.una, 'a.bin'), 'utf8')).toBe('old');

    expect((await put('una', id, 100_000, DATA.subarray(100_000)).expect(200)).body).toEqual({ done: true, path: '/a.bin', size: DATA.length });
    expect(fs.readFileSync(path.join(homes.una, 'a.bin')).equals(DATA)).toBe(true);
    expect(temps('una')).toEqual([]);
    expect(db.listPortalUploads('una')).toEqual([]);
    // a browser that missed the answer asks again
    expect((await agents.una.get(`/portal/api/uploads/${id}`).expect(200)).body.done).toBe(true);
    const sum = crypto.createHash('sha256').update(DATA).digest('hex');
    await waitFor(() => db.getRecentActivities(undefined, 20).some(a => a.action === 'PORTAL_UPLOAD' && a.path === '/a.bin' && a.bytes === DATA.length && a.checksum === sum));
  });

  test('after a broken connection the same file goes on where it stopped', async () => {
    const { id } = (await begin('una', '/b.bin').expect(200)).body;
    const half = halfPut('una', id, 0, DATA, 70_000);
    await waitFor(() => temps('una').some(f => fs.statSync(path.join(homes.una, f)).size === 70_000));
    half.req.destroy();
    const again = (await begin('una', '/b.bin').expect(200)).body; // as after reloading the page
    expect(again).toEqual({ id, offset: 70_000 });
    // a piece for another place is refused, and says where to go on
    expect((await put('una', id, 0, DATA).expect(409)).body.offset).toBe(70_000);
    await put('una', id, 70_000, DATA.subarray(70_000)).expect(200);
    expect(fs.readFileSync(path.join(homes.una, 'b.bin')).equals(DATA)).toBe(true);
  });

  test('a request the server still waits for is taken over at once', async () => {
    const { id } = (await begin('una', '/c.bin').expect(200)).body;
    const stuck = halfPut('una', id, 0, DATA, 50_000);
    await waitFor(() => temps('una').some(f => fs.statSync(path.join(homes.una, f)).size === 50_000));
    expect((await agents.una.get(`/portal/api/uploads/${id}`).expect(200)).body).toEqual({ offset: 50_000 });
    await stuck.failed;
    await put('una', id, 50_000, DATA.subarray(50_000)).expect(200);
    expect(fs.readFileSync(path.join(homes.una, 'c.bin')).equals(DATA)).toBe(true);
  });

  test('a changed file (size or date), or another user, starts anew', async () => {
    const first = (await begin('una', '/d.bin').expect(200)).body.id;
    await put('una', first, 0, DATA.subarray(0, 1000)).expect(200);
    expect((await begin('una', '/d.bin', DATA.length, 2).expect(200)).body).toMatchObject({ offset: 0 });
    expect((await begin('una', '/d.bin', DATA.length + 1).expect(200)).body).toMatchObject({ offset: 0 });
    for (const res of [await agents.eli.get(`/portal/api/uploads/${first}`), await put('eli', first, 1000, DATA), await agents.eli.delete(`/portal/api/uploads/${first}`)]) {
      expect(res.status).toBe(404);
    }
    expect((await begin('una', '/d.bin').expect(200)).body).toEqual({ id: first, offset: 1000 });
    for (const u of db.listPortalUploads('una')) await agents.una.delete(`/portal/api/uploads/${u.id}`).expect(200);
    expect(temps('una')).toEqual([]);
    expect(fs.existsSync(path.join(homes.una, 'd.bin'))).toBe(false);
  });

  test('more than announced, bad sizes, missing folders and missing permissions are refused', async () => {
    const { id } = (await begin('una', '/e.bin', 1000).expect(200)).body;
    await put('una', id, 0, DATA.subarray(0, 1001)).expect(400);
    expect(temps('una')).toEqual([]);
    for (const size of [0, -1, 1.5, 'x', null, 2 ** 60]) expect((await agents.una.post('/portal/api/uploads').send({ path: '/e', size })).status).toBe(400);
    await begin('una', '/nowhere/e.bin').expect(404);
    await begin('una', '/').expect(400);
    fs.mkdirSync(path.join(homes.una, 'folder'));
    await begin('una', '/folder').expect(409);
    await begin('una', '/../eli/x').expect(403);

    await user('rob', {}, { canWrite: false });
    await begin('rob', '/x').expect(403);
    // taken away while the upload runs
    const later = (await begin('eli', '/x').expect(200)).body.id;
    await put('eli', later, 0, DATA.subarray(0, 10)).expect(200);
    const vp = db.getVirtualPaths(db.getUser('eli')!.id!)[0];
    db.updateVirtualPath({ ...vp, canWrite: false });
    await put('eli', later, 10, DATA.subarray(10)).expect(403);
    expect(fs.existsSync(path.join(homes.eli, 'x'))).toBe(false);
    db.updateVirtualPath({ ...vp, canWrite: true });
  });

  (process.platform === 'win32' ? test.skip : test)('a link put in place of the temporary file is not followed', async () => {
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'untouched');
    const { id } = (await begin('una', '/f.bin').expect(200)).body;
    fs.symlinkSync(victim, path.join(homes.una, `.${id}.part`));
    await put('una', id, 0, DATA).expect(200);
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(path.join(homes.una, 'f.bin')).isFile()).toBe(true);
  });

  test('the quota holds: at the start, and for the running total', async () => {
    await user('kim', { quotaBytes: 400_000 });
    await begin('kim', '/big', 400_001).expect(413);
    const one = (await begin('kim', '/one').expect(200)).body.id;
    await put('kim', one, 0, DATA.subarray(0, 200_000)).expect(200);
    const two = await begin('kim', '/two');
    expect(two.status).toBe(413); // the first has taken 200 kB of it already
    await put('kim', one, 200_000, DATA.subarray(200_000)).expect(200);
    // replacing the same file fits, although old and new together do not
    const again = (await begin('kim', '/one', DATA.length, 9).expect(200)).body.id;
    await put('kim', again, 0, DATA).expect(200);
    getQuotaManager(db).invalidate('kim');
    expect((await getQuotaManager(db).usage(db.getUser('kim')!)).usedBytes).toBe(DATA.length);
  });

  test('unfinished uploads are removed after a day; the rest stay', async () => {
    const { id } = (await begin('una', '/g.bin').expect(200)).body;
    await put('una', id, 0, DATA.subarray(0, 5000)).expect(200);
    const uploads = new PortalUploads(db, { resolve: () => { throw new Error('not used'); }, logActivity: () => undefined });
    try {
      expect(await uploads.removeStale(Date.now() + UPLOAD_EXPIRY_MS - 60_000)).toBe(0);
      expect(temps('una')).toHaveLength(1);
      expect(await uploads.removeStale(Date.now() + UPLOAD_EXPIRY_MS + 1000)).toBeGreaterThan(0);
      expect(temps('una')).toEqual([]);
    } finally { uploads.close(); }
    await agents.una.get(`/portal/api/uploads/${id}`).expect(404);
    // a path that is not one of ours (an edited backup) is never deleted
    const precious = path.join(dir, 'precious.txt');
    fs.writeFileSync(precious, 'keep');
    db.savePortalUpload({ id: 'odd', username: 'una', virtualPath: '/p', localPath: '/p', tempPath: precious, size: 1, lastModified: 0, updatedAt: 0 });
    const more = new PortalUploads(db, { resolve: () => { throw new Error('not used'); }, logActivity: () => undefined });
    await more.removeStale();
    more.close();
    expect(fs.existsSync(precious)).toBe(true);
    expect(db.getPortalUpload('odd')).toBeUndefined();
  });

  test('requests may take as long as they need, unless nothing arrives any more', async () => {
    const server = (web as unknown as { server: http.Server }).server;
    expect(server.requestTimeout).toBe(0); // Node's default ends every upload after five minutes
    const normal = web.stalledBodyMs;
    web.stalledBodyMs = 400;
    try {
      // bytes keep coming for longer than the limit
      const slow = await new Promise<number>((resolve, reject) => {
        const req = http.request({ port, method: 'PUT', path: '/portal/api/upload?path=/slow.bin', headers: { cookie: cookies.una, 'content-type': 'application/octet-stream', 'content-length': 10 } }, res => { res.resume(); resolve(res.statusCode!); });
        req.on('error', reject);
        let n = 0;
        const timer = setInterval(() => { req.write('x'); if (++n === 10) { clearInterval(timer); req.end(); } }, 150);
      });
      expect(slow).toBe(201);
      // nothing comes: closed
      const socket = net.connect(port, '127.0.0.1');
      const closed = new Promise<number>(resolve => { const t = Date.now(); socket.on('close', () => resolve(Date.now() - t)); });
      socket.on('error', () => undefined);
      socket.write(`PUT /portal/api/upload?path=/stall.bin HTTP/1.1\r\nHost: x\r\nCookie: ${cookies.una}\r\nContent-Type: application/octet-stream\r\nContent-Length: 100\r\n\r\nabc`);
      expect(await closed).toBeLessThan(5000);
      await waitFor(() => temps('una').length === 0);
      expect(fs.existsSync(path.join(homes.una, 'stall.bin'))).toBe(false);
    } finally { web.stalledBodyMs = normal; }
  });
});
