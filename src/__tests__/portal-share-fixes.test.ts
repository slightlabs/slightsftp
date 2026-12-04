/**
 * portal-share-fixes.test.ts — the file portal and share links honour the
 * same rules as SFTP/FTP, re-check access on every request, and count
 * downloads atomically; changing a password ends every sign-in.
 */
import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { endSignIns } from '../sessions';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

jest.setTimeout(30000);

describe('portal and share-link fixes', () => {
  let dir: string;
  let prevCertDir: string | undefined;
  let db: DatabaseManager;
  let web: WebServer;
  let base: string;
  let home: string;
  let ids: Record<string, number> = {};

  const login = async (username: string, password = 'Test-Pass-1') => {
    const agent = request.agent(base);
    const res = await agent.post('/portal/api/login').send({ username, password });
    return { agent, res };
  };
  const tokenOf = (url: string) => url.split('/s/')[1];

  beforeAll(async () => {
    dir = makeTempDir('portal-share-fixes');
    prevCertDir = process.env.SLIGHTSFTP_CERT_DIR;
    process.env.SLIGHTSFTP_CERT_DIR = dir;
    home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, 'sub', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(home, 'top.txt'), 'top');
    fs.writeFileSync(path.join(home, 'sub', 'inner.txt'), 'inner');
    fs.mkdirSync(path.join(dir, 'p2024'));
    fs.writeFileSync(path.join(dir, 'p2024', 'pic.jpg'), 'jpg');
    fs.mkdirSync(path.join(dir, 'drop'));

    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    db.setSetting('recycleBinDir', path.join(dir, 'trash'));
    const mk = (username: string) => (ids[username] = db.createUser({ username, password: 'Test-Pass-1', passwordEnabled: true, guiEnabled: false, portalEnabled: true }));

    mk('flat');
    db.addVirtualPath({ userId: ids.flat, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS, applyToSubdirs: false });
    mk('nested');
    db.addVirtualPath({ userId: ids.nested, virtualPath: '/photos/2024', localPath: path.join(dir, 'p2024'), ...FULL_VPATH_PERMS });
    mk('owner');
    db.addVirtualPath({ userId: ids.owner, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS });
    db.addVirtualPath({ userId: ids.owner, virtualPath: '/drop', localPath: path.join(dir, 'drop'), ...FULL_VPATH_PERMS });
    mk('roaming');
    db.addVirtualPath({ userId: ids.roaming, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS });
    db.createUser({ username: 'admin', password: 'Admin-Pass-1', passwordEnabled: true, guiEnabled: true });

    const port = await getFreePort();
    web = new WebServer(db, new ServerManager(db), port);
    await web.start();
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await web.stop();
    db.close();
    if (prevCertDir === undefined) delete process.env.SLIGHTSFTP_CERT_DIR;
    else process.env.SLIGHTSFTP_CERT_DIR = prevCertDir;
    removeDir(dir);
  });

  describe('portal', () => {
    test('"apply to subdirectories" off: subfolders cannot be opened or written', async () => {
      const { agent } = await login('flat');
      const root = (await agent.get('/portal/api/list?path=/').expect(200)).body;
      expect(root.files.map((f: any) => f.name)).toEqual(['sub', 'top.txt']);
      await agent.get('/portal/api/download?path=/top.txt').expect(200);
      await agent.get('/portal/api/list?path=/sub').expect(403);
      await agent.get('/portal/api/download?path=/sub/inner.txt').expect(403);
      await agent.put('/portal/api/upload?path=/sub/new.txt').send('x').expect(403);
      expect(fs.existsSync(path.join(home, 'sub', 'new.txt'))).toBe(false);
    });

    test('folders that only lead to a mapping are listed, level by level', async () => {
      const { agent } = await login('nested');
      expect((await agent.get('/portal/api/list?path=/').expect(200)).body.files.map((f: any) => f.name)).toEqual(['photos']);
      expect((await agent.get('/portal/api/list?path=/photos').expect(200)).body.files.map((f: any) => f.name)).toEqual(['2024']);
      expect((await agent.get('/portal/api/list?path=/photos/2024').expect(200)).body.files.map((f: any) => f.name)).toEqual(['pic.jpg']);
      await agent.put('/portal/api/upload?path=/stray.txt').send('x').expect(403);
    });

    test('a shared root folder cannot be renamed', async () => {
      const { agent } = await login('owner');
      const res = await agent.post('/portal/api/rename').send({ from: '/drop', to: '/dropped' });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/shared root/i);
      expect(fs.existsSync(path.join(dir, 'drop'))).toBe(true);
    });

    test('an IP restriction added after sign-in applies to the next request', async () => {
      const { agent } = await login('roaming');
      await agent.get('/portal/api/list?path=/').expect(200);
      db.updateUser('roaming', { allowedIps: '203.0.113.7' });
      const denied = await agent.get('/portal/api/list?path=/');
      expect(denied.status).toBe(401);
      db.updateUser('roaming', { allowedIps: '' });
    });
  });

  describe('share links', () => {
    let owner: ReturnType<typeof request.agent>;
    beforeAll(async () => { ({ agent: owner } = await login('owner')); });

    test('concurrent downloads never exceed the download limit', async () => {
      const share = (await owner.post('/portal/api/shares').send({ path: '/top.txt', type: 'download', maxDownloads: 2 }).expect(201)).body;
      const token = tokenOf(share.url);
      const results = await Promise.all(Array.from({ length: 6 }, () => request(base).get(`/s/${token}/download`)));
      expect(results.filter(r => r.status === 200)).toHaveLength(2);
      expect(results.filter(r => r.status === 410)).toHaveLength(4);
    });

    test('claimShareDownload is atomic and respects "no limit"', () => {
      const id = db.createShare({ token: 'tok-claim', owner: 'owner', virtualPath: '/top.txt', type: 'download', maxDownloads: 1 } as any);
      expect(db.claimShareDownload(id)).toBe(true);
      expect(db.claimShareDownload(id)).toBe(false);
      const unlimited = db.createShare({ token: 'tok-unlimited', owner: 'owner', virtualPath: '/top.txt', type: 'download' } as any);
      for (let i = 0; i < 5; i++) expect(db.claimShareDownload(unlimited)).toBe(true);
    });

    test('a folder link stops working when the owner loses List on that folder', async () => {
      const share = (await owner.post('/portal/api/shares').send({ path: '/sub', type: 'download' }).expect(201)).body;
      const token = tokenOf(share.url);
      await request(base).get(`/s/${token}/list`).expect(200);
      const vp = db.getVirtualPaths(ids.owner).find(v => v.virtualPath === '/')!;
      db.updateVirtualPath({ ...vp, canList: false });
      try {
        const res = await request(base).get(`/s/${token}/list`);
        expect([403, 404, 410]).toContain(res.status);
      } finally {
        db.updateVirtualPath({ ...vp, canList: true });
      }
    });

    test('simultaneous drop-box uploads of the same name never overwrite each other', async () => {
      const share = (await owner.post('/portal/api/shares').send({ path: '/drop', type: 'upload' }).expect(201)).body;
      const token = tokenOf(share.url);
      const bodies = ['one', 'two', 'three', 'four'];
      const results = await Promise.all(bodies.map(b => request(base).put(`/s/${token}/upload?name=report.txt`).set('Content-Type', 'application/octet-stream').send(Buffer.from(b))));
      results.forEach(r => expect(r.status).toBeLessThan(300));
      const files = fs.readdirSync(path.join(dir, 'drop')).filter(n => n.startsWith('report'));
      expect(files).toHaveLength(4);
      const contents = files.map(n => fs.readFileSync(path.join(dir, 'drop', n), 'utf8')).sort();
      expect(contents).toEqual([...bodies].sort());
    });
  });

  describe('changing a password ends every sign-in', () => {
    test('an admin resetting a portal user\'s password signs that user out of the portal', async () => {
      const { agent } = await login('roaming');
      await agent.get('/portal/api/me').expect(200);
      const admin = request.agent(base);
      await admin.post('/api/login').send({ username: 'admin', password: 'Admin-Pass-1' }).expect(200);
      await admin.put('/api/users/roaming').send({ password: 'New-Pass-123' }).expect((r) => { if (r.status >= 300) throw new Error(`status ${r.status}: ${JSON.stringify(r.body)}`); });
      await agent.get('/portal/api/me').expect(401);
      expect((await login('roaming', 'New-Pass-123')).res.status).toBe(200);
    });

    test('endSignIns keeps the session of the user who made the change', async () => {
      const first = await login('owner');
      const second = await login('owner');
      const cookie = String(second.res.headers['set-cookie']).match(/portalSession=([^;]+)/)![1];
      endSignIns(db, 'owner', { portal: cookie });
      await first.agent.get('/portal/api/me').expect(401);
      await second.agent.get('/portal/api/me').expect(200);
    });
  });
});
