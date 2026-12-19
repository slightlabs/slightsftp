/**
 * review-fixes-web.test.ts — web regression tests for the findings of the
 * December 2026 full code review (v1.18.0) against the real web server:
 * WebDAV moves that would delete their own source, hidden files, long names,
 * share links and HEAD, the recycle bin after access changes, sign-in timing
 * and two-factor codes, and single sign-on.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AddressInfo } from 'net';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { getLoginGuard } from '../login-guard';
import { generateTotpSecret } from '../totp';
import { forgetOidcCaches, saveOidcSettings } from '../oidc';
import { getQuotaManager } from '../quota';
import * as password from '../password';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir } from './helpers/test-env';

jest.setTimeout(30000);

const PASS = 'Test-Pass-1';
let dir: string;
let db: DatabaseManager;
let web: WebServer;
let base: string;
const at = (...p: string[]) => path.join(dir, ...p);
const write = (file: string, data = 'x') => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), data); };

function user(username: string, folders: Array<[string, string, object?]>, extra: object = {}): number {
  const id = db.createUser({ username, password: PASS, passwordEnabled: true, guiEnabled: false, portalEnabled: true, ...extra });
  for (const [virtualPath, localPath, perms] of folders) {
    fs.mkdirSync(localPath, { recursive: true });
    db.addVirtualPath({ userId: id, virtualPath, localPath, ...FULL_VPATH_PERMS, ...perms });
  }
  return id;
}
const dav = async (username: string, method: string, url: string, destination?: string) => {
  const res = await fetch(`${base}/webdav${url}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from(`${username}:${PASS}`).toString('base64')}`, depth: '1', ...(destination ? { destination: `${base}/webdav${destination}` } : {}) },
  });
  return { status: res.status, text: await res.text() };
};
const portal = async (username: string) => {
  const agent = request.agent(base);
  await agent.post('/portal/api/login').send({ username, password: PASS }).expect(200);
  return agent;
};

beforeAll(async () => {
  dir = makeTempDir('review-web');
  db = new DatabaseManager(at('config.db'));
  await db.init();
  db.setSetting('recycleBinDir', at('bin'));
  db.setSetting('webdavEnabled', 'true');
  const port = await getFreePort();
  web = new WebServer(db, new ServerManager(db), port, { host: '127.0.0.1' });
  await web.start();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await web.stop();
  db.close();
  removeDir(dir);
});

describe('WebDAV MOVE and COPY never delete their own source', () => {
  beforeAll(() => {
    user('mover', [['/', at('mv')], ['/one', at('same')], ['/two', at('same')], ['/held/ro', at('mv/held/ro'), { canDelete: false, canRename: false }]]);
  });

  test.each(['MOVE', 'COPY'])('%s of a folder onto its parent is refused', async method => {
    write('mv/p/child/doc.txt');
    write('mv/p/other.txt');
    expect((await dav('mover', method, '/p/child', '/p')).status).toBe(409);
    expect((await dav('mover', method, '/p/child/doc.txt', '/p')).status).toBe(409);
    expect((await dav('mover', method, '/p', '/p/child/new')).status).toBe(409);
    expect(fs.existsSync(at('mv/p/child/doc.txt')) && fs.existsSync(at('mv/p/other.txt'))).toBe(true);
  });

  test.each(['MOVE', 'COPY'])('%s of a file onto itself through another folder or a link is refused', async method => {
    write('same/z.txt', 'Z');
    expect((await dav('mover', method, '/one/z.txt', '/two/z.txt')).status).toBe(403);
    expect(fs.readFileSync(at('same/z.txt'), 'utf8')).toBe('Z');
    write('mv/real.txt', 'R');
    fs.rmSync(at('mv/link.txt'), { force: true });
    fs.symlinkSync(at('mv/real.txt'), at('mv/link.txt'));
    expect((await dav('mover', method, '/link.txt', '/real.txt')).status).toBe(403);
    expect(fs.readFileSync(at('mv/real.txt'), 'utf8')).toBe('R');
  });

  test('ordinary moves and overwrites still work', async () => {
    write('mv/a.txt', 'new');
    write('mv/b.txt', 'old');
    expect((await dav('mover', 'MOVE', '/a.txt', '/b.txt')).status).toBe(204);
    expect(fs.readFileSync(at('mv/b.txt'), 'utf8')).toBe('new');
    expect((await dav('mover', 'COPY', '/b.txt', '/two/b.txt')).status).toBe(201);
    write('mv/up/inner/f.txt', 'F');
    expect((await dav('mover', 'MOVE', '/up/inner', '/inner')).status).toBe(201);
    expect((await dav('mover', 'MOVE', '/b.txt', '/B.txt')).status).toBe(201);
    expect(fs.existsSync(at('mv/B.txt'))).toBe(true);
  });

  test('a folder that holds another shared folder cannot be moved, replaced or deleted', async () => {
    write('mv/held/ro/f.txt');
    write('mv/some.txt');
    expect((await dav('mover', 'MOVE', '/held', '/elsewhere')).status).toBe(403);
    expect((await dav('mover', 'DELETE', '/held')).status).toBe(403);
    expect((await dav('mover', 'MOVE', '/some.txt', '/held')).status).toBe(403);
    const agent = await portal('mover');
    await agent.post('/portal/api/rename').send({ from: '/held', to: '/elsewhere' }).expect(403);
    expect(fs.existsSync(at('mv/held/ro/f.txt'))).toBe(true);
  });
});

test('WebDAV: a file name with a control character does not break the listing', async () => {
  user('ctrl', [['/', at('ctrl')]]);
  write('ctrl/bad\x01name.txt');
  const { status, text } = await dav('ctrl', 'PROPFIND', '/');
  expect(status).toBe(207);
  expect(text).not.toContain('\x01');
  expect(text).toContain('bad%01name.txt'); // the address still identifies it
});

describe('portal and share links', () => {
  beforeAll(() => { user('pat', [['/', at('pat')], ['/extra', at('extra')]]); });

  test('hidden files can be downloaded, also through a link', async () => {
    write('pat/.env', 'HIDDEN');
    write('pat/.conf/n.txt', 'N');
    const agent = await portal('pat');
    expect((await agent.get('/portal/api/download?path=/.env').buffer().expect(200)).body.toString()).toBe('HIDDEN');
    await agent.get('/portal/api/download?path=/.conf/n.txt').expect(200);
    const share = (await agent.post('/portal/api/shares').send({ type: 'download', path: '/.env', maxDownloads: 1 }).expect(201)).body;
    await request(base).get(`${new URL(share.url).pathname}/download`).expect(200);
  });

  test('HEAD does not use up a download', async () => {
    write('pat/n.txt', 'hello');
    const agent = await portal('pat');
    const share = (await agent.post('/portal/api/shares').send({ type: 'download', path: '/n.txt', maxDownloads: 1 }).expect(201)).body;
    const url = `${new URL(share.url).pathname}/download`;
    const head = await request(base).head(url).expect(200);
    expect(head.headers['content-length']).toBe('5');
    expect(head.headers['content-disposition']).toContain('n.txt');
    await request(base).get(url).expect(200);
    await request(base).get(url).expect(410);
    await request(base).head(url).expect(410);
  });

  test('names up to the file system limit work; longer ones are refused with a reason', async () => {
    const agent = await portal('pat');
    const ok = `${'n'.repeat(251)}.txt`;
    const tooLong = `${'n'.repeat(252)}.txt`;
    const upload = (name: string) => agent.put(`/portal/api/upload?path=/${name}`).set('content-type', 'application/octet-stream').send('x');
    await upload(ok).expect(201);
    expect((await upload(tooLong).expect(400)).body.error).toMatch(/too long/);
    expect((await dav('pat', 'PUT', `/w${ok.slice(1)}`)).status).toBe(201);
    expect((await dav('pat', 'PUT', `/w${tooLong.slice(1)}`)).status).toBe(400);
    const drop = (await agent.post('/portal/api/shares').send({ type: 'upload', path: '/extra' }).expect(201)).body;
    await request(base).put(`${new URL(drop.url).pathname}/upload?name=s${ok.slice(1, 200)}`).send('x').expect(201);
    expect(fs.readdirSync(at('pat')).filter(n => n.endsWith('.part'))).toEqual([]);
  });
});

describe('recycle bin', () => {
  test('restoring needs access to the folder now, not only when the file was deleted', async () => {
    const id = user('tess', [['/', at('tess')], ['/proj', at('proj')]]);
    write('proj/t.txt', 'T');
    const agent = await portal('tess');
    await agent.delete('/portal/api/file?path=/proj/t.txt').expect(200);
    const item = db.listTrashItems('tess')[0];
    const vp = db.getVirtualPaths(id).find(v => v.virtualPath === '/proj')!;
    db.updateVirtualPath({ ...vp, canWrite: false });
    await agent.post(`/portal/api/trash/${item.id}/restore`).expect(403);
    db.deleteVirtualPath(vp.id!); // "/proj" now leads somewhere else: below "/"
    await agent.post(`/portal/api/trash/${item.id}/restore`).expect(403);
    expect(fs.existsSync(at('proj/t.txt'))).toBe(false);
    db.addVirtualPath({ userId: id, virtualPath: '/proj', localPath: at('proj'), ...FULL_VPATH_PERMS });
    await agent.post(`/portal/api/trash/${item.id}/restore`).expect(200);
    expect(fs.readFileSync(at('proj/t.txt'), 'utf8')).toBe('T');
  });

  test('a new account does not get the deleted files of an earlier one with its name', async () => {
    user('sam', [['/', at('sam1')]]);
    write('sam1/private.txt', 'P');
    await (await portal('sam')).delete('/portal/api/file?path=/private.txt').expect(200);
    db.deleteUser('sam');
    user('sam', [['/', at('sam2')]]);
    expect((await (await portal('sam')).get('/portal/api/trash').expect(200)).body).toEqual([]);
    // an administrator still sees them
    expect(db.listTrashItems().find(i => i.virtualPath === '/private.txt')!.username).toBe('sam (deleted account)');
  });

  test('items left by accounts deleted in an earlier version are detached too', () => {
    db.addTrashItem({ username: 'ghost', virtualPath: '/g', originalPath: at('g'), trashPath: at('bin/g'), size: 1 } as any);
    user('ghost', []);
    expect(db.listTrashItems('ghost')).toEqual([]);
  });
});

describe('sign-in', () => {
  test('every refusal takes a password check, so timing does not tell which accounts exist', async () => {
    user('no-portal', [], { portalEnabled: false });
    user('no-password', [], { passwordEnabled: false });
    const dummy = jest.spyOn(password, 'verifyPasswordHashAsync');
    for (const username of ['nobody', 'no-portal', 'no-password']) {
      dummy.mockClear();
      await request(base).post('/portal/api/login').send({ username, password: 'x' }).expect(401);
      expect([username, dummy.mock.calls.length]).toEqual([username, 1]);
      dummy.mockClear();
      expect((await dav(username, 'PROPFIND', '/')).status).toBe(401);
      expect([username, dummy.mock.calls.length]).toEqual([username, 1]);
    }
    dummy.mockRestore();
  });

  test('wrong two-factor codes count as failed sign-ins when turning it off', async () => {
    user('totp', [], { guiEnabled: true, guiRole: 'admin' });
    const agent = await portal('totp');
    await agent.post('/api/login').send({ username: 'totp', password: PASS }).expect(200);
    db.updateUser('totp', { totpSecret: generateTotpSecret(), totpEnabled: true });
    const guard = getLoginGuard(db);
    const allowlist = db.getSetting('loginGuardAllowlist');
    const failures = jest.spyOn(guard, 'recordFailure');
    await agent.post('/portal/api/2fa/disable').send({ code: '000000' }).expect(400);
    await agent.post('/api/2fa/disable').send({ code: '000000' }).expect(400);
    expect(failures).toHaveBeenCalledTimes(2);
    const banned = jest.spyOn(guard, 'isBanned').mockReturnValue(true);
    await agent.post('/portal/api/2fa/disable').send({ code: '000000' }).expect(429);
    await agent.post('/api/2fa/disable').send({ code: '000000' }).expect(429);
    banned.mockRestore();
    failures.mockRestore();
    expect(db.getSetting('loginGuardAllowlist')).toBe(allowlist);
    expect(db.getUser('totp')!.totpEnabled).toBe(true);
  });

  test('a sign-in request without a body is a bad request', async () => {
    await request(base).post('/api/login').expect(400);
    await request(base).post('/api/login').send({ username: ['a'], password: 'x' }).expect(400);
  });

  test('anonymous requests cannot use up single sign-on', async () => {
    const idp = http.createServer((_req, res) => {
      const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, jwks_uri: `${issuer}/k` }));
    });
    await new Promise<void>(r => { idp.listen(0, '127.0.0.1', () => r()); });
    const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    try {
      saveOidcSettings(db, { enabled: true, issuer, clientId: 'x', gui: true, portal: true });
      const start = async () => (await fetch(`${base}/auth/oidc/start`, { redirect: 'manual' })).headers;
      for (let i = 0; i < 22; i++) await Promise.all(Array.from({ length: 50 }, start));
      const headers = await start();
      expect(headers.get('location')).toContain(`${issuer}/a?`);
      // what the server needs later is in the cookie, unreadable for the browser
      const state = new URL(headers.get('location')!).searchParams.get('state')!;
      expect(headers.getSetCookie().join()).not.toContain(state);
    } finally {
      saveOidcSettings(db, { enabled: false });
      forgetOidcCaches();
      idp.closeAllConnections();
      await new Promise(r => idp.close(r));
    }
  });
});

// as docs/configuration.html says
test('group folders do not count towards a member\'s quota', async () => {
  const { createGroup } = require('../groups');
  user('quota', [['/', at('quota')]], { quotaBytes: 1000 });
  write('quota/a', 'aaaa');
  write('quota-team/b', 'b'.repeat(5000));
  createGroup(db, { name: 'Quota team', members: ['quota'], folders: [{ virtualPath: '/team', localPath: at('quota-team') }] });
  expect((await getQuotaManager(db).usage(db.getUser('quota')!)).usedBytes).toBe(4);
});
