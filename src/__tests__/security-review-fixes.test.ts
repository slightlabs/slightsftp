/**
 * security-review-fixes.test.ts — regression tests for the findings of the
 * December 2026 code review: SFTP handle and quota rules, sign-in attempt
 * limits, sessions ending when access changes, FTP refusing sign-in before
 * TLS, links that lead out of a folder, share links, the recycle bin and the
 * quota, audit entries, and the smaller hardening items.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as http from 'http';
import express from 'express';
import request from 'supertest';
import * as WS from 'ws';
import * as ftp from 'basic-ftp';
import { AddressInfo } from 'net';
import { Client, SFTPWrapper } from 'ssh2';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { MAX_AUTH_ATTEMPTS } from '../sftp-server';
import { FTPServer } from '../ftp-server';
import { LoginGuard, MAX_TRACKED_ADDRESSES } from '../login-guard';
import { TotpAlreadyEnabledError, beginTotpSetup, confirmTotpSetup } from '../two-factor';
import { safeFileName } from '../shares';
import { getQuotaManager } from '../quota';
import { purgeItem } from '../recycle-bin';
import { createApiToken } from '../api-tokens';
import { statListedEntry } from '../path-utils';
import { createWebdavHandler, WEBDAV_SETTING } from '../webdav';
import { setCertificateDir } from '../tls';
import * as password from '../password';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

jest.setTimeout(60000);

const PASS = 'Review-Pass-1';
const LOCALHOST_ALLOWLIST = '127.0.0.0/8, ::1';

let dir: string;
let outside: string;
let db: DatabaseManager;
let manager: ServerManager;
let web: WebServer;
let base: string;
let sftpPort: number;
let ftpPlainPort: number;
let ftpTlsPort: number;
const ids: Record<string, number> = {};

const call = <T>(fn: (cb: (err: any, value?: T) => void) => void) =>
  new Promise<T>((resolve, reject) => fn((err, value) => err ? reject(err) : resolve(value as T)));

function sftpConnect(username: string, pw = PASS): Promise<{ conn: Client; sftp: SFTPWrapper }> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('ready', () => conn.sftp((err, sftp) => err ? reject(err) : resolve({ conn, sftp })));
    conn.on('error', reject);
    // a server that hangs up cleanly (banned address) closes without an error
    conn.on('close', () => reject(new Error('connection closed')));
    conn.connect({ host: '127.0.0.1', port: sftpPort, username, password: pw, readyTimeout: 10000 });
  });
}

/** Keep offering wrong passwords; resolves with how many the server let the client try. */
function guessPasswords(username: string, max = 20): Promise<number> {
  return new Promise(resolve => {
    let tries = 0;
    const conn = new Client();
    conn.on('error', () => undefined);
    conn.on('close', () => resolve(tries));
    conn.connect({
      host: '127.0.0.1', port: sftpPort, username, readyTimeout: 30000,
      authHandler: ((_methods: any, _partial: any, next: any) => {
        if (tries >= max) return next(false);
        tries++;
        next({ type: 'password', username, password: `wrong-${tries}` });
      }) as any,
    });
  });
}

const login = async (username: string, pw = PASS, route = '/api/login') => {
  const agent = request.agent(base);
  await agent.post(route).send({ username, password: pw }).expect(200);
  return agent;
};

const activities = () => db.getRecentActivities(undefined, 500);

function unbanLocalhost() {
  for (const ban of db.listIpBans()) db.deleteIpBan(ban.ip);
  db.setSetting('ipAllowlist', LOCALHOST_ALLOWLIST);
  db.setSetting('bruteForceMaxFailures', '5');
}

beforeAll(async () => {
  dir = makeTempDir('review-fixes');
  setCertificateDir(dir);
  outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret');

  db = new DatabaseManager(path.join(dir, 'config.db'));
  await db.init();
  db.setSetting('recycleBinDir', path.join(dir, 'trash'));
  db.setSetting(WEBDAV_SETTING, 'true');

  sftpPort = await getFreePort();
  ftpPlainPort = await getFreePort();
  ftpTlsPort = await getFreePort();
  ids.sftp = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true });
  ids.ftp = db.createListener({ name: 'FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPlainPort, enabled: true, tlsMode: 'none' });
  ids.ftps = db.createListener({ name: 'FTPS', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpTlsPort, enabled: true, tlsMode: 'required' });

  const mk = (username: string, extra: any = {}) => {
    const home = path.join(dir, 'home-' + username);
    fs.mkdirSync(home);
    ids[username] = db.createUser({ username, password: PASS, passwordEnabled: true, guiEnabled: false, portalEnabled: true, ...extra });
    db.addVirtualPath({ userId: ids[username], virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS });
    for (const l of [ids.sftp, ids.ftp, ids.ftps]) db.subscribeUserToListener(ids[username], l);
    return home;
  };
  // sam: an ordinary user with a drop folder they may append to but not read
  const samHome = mk('sam');
  fs.symlinkSync(outside, path.join(samHome, 'escape'));
  fs.writeFileSync(path.join(samHome, 'inner.txt'), 'inner');
  fs.symlinkSync(path.join(samHome, 'inner.txt'), path.join(samHome, 'inner-link'));
  const drop = path.join(dir, 'drop');
  fs.mkdirSync(drop);
  fs.writeFileSync(path.join(drop, 'existing.txt'), 'someone else wrote this');
  db.addVirtualPath({ userId: ids.sam, virtualPath: '/drop', localPath: drop, ...FULL_VPATH_PERMS, canRead: false, canList: false });
  mk('quinn', { quotaBytes: 1000 });
  mk('kim');
  mk('olive');
  fs.symlinkSync(outside, path.join(dir, 'home-olive', 'escape'));
  fs.writeFileSync(path.join(dir, 'home-olive', 'shared.txt'), 'shared content');
  mk('pat', { guiEnabled: true });
  db.createUser({ username: 'admin', password: 'Admin-Pass-1', passwordEnabled: true, guiEnabled: true });

  manager = new ServerManager(db);
  await manager.startAllEnabledListeners();
  const port = await getFreePort();
  web = new WebServer(db, manager, port);
  await web.start();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await web?.stop();
  await manager?.stopAllListeners();
  db?.close();
  removeDir(dir);
});

// whatever a test leaves behind, later tests start with no bans
afterEach(() => unbanLocalhost());

describe('SFTP', () => {
  test('a handle opened for writing only cannot read the file', async () => {
    const { conn, sftp } = await sftpConnect('sam');
    try {
      const handle = await call<Buffer>(cb => sftp.open('/drop/existing.txt', 'a', cb));
      const buf = Buffer.alloc(64);
      await expect(call<number>(cb => sftp.read(handle, buf, 0, 64, 0, cb as any))).rejects.toThrow(/denied/i);
      expect(buf.toString('utf8')).not.toContain('someone else');
      await call<void>(cb => sftp.close(handle, cb));
    } finally {
      conn.end();
    }
  });

  test('appending counts every byte against the quota, whatever offset the client sends', async () => {
    const { conn, sftp } = await sftpConnect('quinn');
    try {
      const handle = await call<Buffer>(cb => sftp.open('/log.txt', 'a', cb));
      const chunk = Buffer.alloc(600, 'a');
      await call<void>(cb => sftp.write(handle, chunk, 0, chunk.length, 0, cb));
      await expect(call<void>(cb => sftp.write(handle, chunk, 0, chunk.length, 0, cb))).rejects.toThrow();
      await call<void>(cb => sftp.close(handle, cb)).catch(() => undefined);
    } finally {
      conn.end();
    }
    expect(fs.statSync(path.join(dir, 'home-quinn', 'log.txt')).size).toBe(600);
  });

  test('a listing leaves out links that lead outside the folder, keeps those inside', async () => {
    const { conn, sftp } = await sftpConnect('sam');
    try {
      const names = (await call<any[]>(cb => sftp.readdir('/', cb))).map(e => e.filename);
      expect(names).toContain('inner-link');
      expect(names).not.toContain('escape');
    } finally {
      conn.end();
    }
  });

  test('one connection may not keep guessing passwords', async () => {
    db.setSetting('bruteForceMaxFailures', '100');
    try {
      const tries = await guessPasswords('sam');
      expect(tries).toBeGreaterThanOrEqual(MAX_AUTH_ATTEMPTS);
      expect(tries).toBeLessThanOrEqual(MAX_AUTH_ATTEMPTS + 1);
    } finally {
      unbanLocalhost();
    }
  });

  test('an unknown user is refused after the same password work as a wrong password', async () => {
    const spy = jest.spyOn(password, 'verifyPasswordHashAsync');
    try {
      await expect(sftpConnect('nobody-here', 'whatever')).rejects.toThrow();
      expect(spy).toHaveBeenCalledWith(password.timingDummyHash(), 'whatever');
    } finally {
      spy.mockRestore();
    }
  });

  test('a banned address is disconnected, and the ban holds for later connections', async () => {
    db.setSetting('ipAllowlist', '');
    db.setSetting('bruteForceMaxFailures', '3');
    try {
      const tries = await guessPasswords('sam');
      expect(tries).toBeLessThanOrEqual(4);
      await expect(sftpConnect('sam')).rejects.toThrow();
    } finally {
      unbanLocalhost();
    }
    const { conn } = await sftpConnect('sam'); // works again once unbanned
    conn.end();
  });
});

describe('sessions end when access changes', () => {
  test('a save that changes nothing keeps the session; a password reset ends it', async () => {
    const { conn, sftp } = await sftpConnect('kim');
    const closed = new Promise<void>(resolve => conn.once('close', () => resolve()));
    try {
      manager.applyAccessChange(['kim'], () => db.updateUser('kim', { uploadLimitKBps: null } as any));
      await call<any[]>(cb => sftp.readdir('/', cb)); // still connected

      const admin = await login('admin', 'Admin-Pass-1');
      await admin.put('/api/users/kim').send({ password: 'Brand-New-Pass-2' }).expect(200);
      await closed;
      expect(activities().some(a => a.username === 'kim' && a.action.startsWith('SESSIONS_ENDED'))).toBe(true);
    } finally {
      conn.end();
      db.updateUser('kim', { password: PASS });
    }
  });

  test('removing a folder ends the session; deleting another user\'s folder by id is refused', async () => {
    const extra = path.join(dir, 'kim-extra');
    fs.mkdirSync(extra);
    const vpId = db.addVirtualPath({ userId: ids.kim, virtualPath: '/extra', localPath: extra, ...FULL_VPATH_PERMS });
    const admin = await login('admin', 'Admin-Pass-1');
    // the id belongs to kim, not sam
    await admin.delete(`/api/users/sam/virtual-paths/${vpId}`).expect(404);
    expect(db.getVirtualPaths(ids.kim).some(v => v.virtualPath === '/extra')).toBe(true);

    const { conn } = await sftpConnect('kim');
    const closed = new Promise<void>(resolve => conn.once('close', () => resolve()));
    await admin.delete(`/api/users/kim/virtual-paths/${vpId}`).expect(200);
    await closed;
    expect(db.getVirtualPaths(ids.kim).some(v => v.virtualPath === '/extra')).toBe(false);
  });
});

describe('FTP', () => {
  test('"TLS required" refuses USER before the client has switched to TLS', async () => {
    const lines: string[] = [];
    const socket = net.connect(ftpTlsPort, '127.0.0.1');
    socket.setEncoding('utf8');
    socket.on('data', d => lines.push(...String(d).split('\r\n').filter(Boolean)));
    try {
      await waitFor(() => lines.some(l => l.startsWith('220')));
      socket.write('USER sam\r\n');
      await waitFor(() => lines.some(l => /^(331|530)/.test(l)));
      const reply = lines.find(l => /^(331|530)/.test(l))!;
      expect(reply).toMatch(/^530 .*encrypted/);
      socket.write('PASS whatever\r\n');
      await waitFor(() => lines.filter(l => l.startsWith('530')).length >= 2);
    } finally {
      socket.destroy();
    }
  });

  test('an unknown user is refused after the same password work, with the same message', async () => {
    const spy = jest.spyOn(password, 'verifyPasswordHashAsync');
    const client = new ftp.Client(5000);
    try {
      await expect(client.access({ host: '127.0.0.1', port: ftpPlainPort, user: 'nobody-here', password: 'whatever' })).rejects.toThrow(/Invalid credentials|530/);
      expect(spy).toHaveBeenCalledWith(password.timingDummyHash(), 'whatever');
    } finally {
      client.close();
      spy.mockRestore();
    }
  });

  test('passive-mode addresses are kept per connection', () => {
    const server = (manager as any).servers.get(ids.ftp) as FTPServer;
    const s = server as any;
    s.rememberControlAddress('198.51.100.9', 'a', '10.0.0.1');
    s.rememberControlAddress('198.51.100.9', 'b', '10.0.0.2');
    s.forgetControlAddress('198.51.100.9', 'b');
    expect(server.controlAddressFor('198.51.100.9')).toBe('10.0.0.1');
    s.forgetControlAddress('198.51.100.9', 'a');
    expect(server.controlAddressFor('198.51.100.9')).toBeUndefined();
  });
});

describe('links out of a folder', () => {
  test('statListedEntry hides links that escape the root', async () => {
    const home = path.join(dir, 'home-sam');
    expect(await statListedEntry(home, path.join(home, 'escape'))).toBeNull();
    expect((await statListedEntry(home, path.join(home, 'inner-link')))?.isFile()).toBe(true);
    expect((await statListedEntry(home, path.join(home, 'inner.txt')))?.isFile()).toBe(true);
  });

  test('the portal and the admin file browser leave them out', async () => {
    const agent = await login('olive', PASS, '/portal/api/login');
    const names = (await agent.get('/portal/api/list?path=/').expect(200)).body.files.map((f: any) => f.name);
    expect(names).toContain('shared.txt');
    expect(names).not.toContain('escape');

    const admin = await login('admin', 'Admin-Pass-1');
    const browse = (await admin.get('/api/files/browse').query({ username: 'olive', path: '/' }).expect(200)).body;
    const browsed = (browse.files || browse).map((f: any) => f.name);
    expect(browsed).not.toContain('escape');
  });

  describe('WebDAV', () => {
    let server: http.Server;
    let davBase: string;
    let davRoot: string;
    let readonlyDir: string;
    const auth = 'Basic ' + Buffer.from(`dave:${PASS}`).toString('base64');
    const dav = (method: string, url: string, headers: Record<string, string> = {}) =>
      fetch(davBase + url, { method, headers: { authorization: auth, ...headers } });

    beforeAll(async () => {
      davRoot = path.join(dir, 'dav');
      readonlyDir = path.join(dir, 'dav-readonly');
      fs.mkdirSync(path.join(davRoot, 'folder'), { recursive: true });
      fs.mkdirSync(readonlyDir);
      fs.symlinkSync(outside, path.join(davRoot, 'folder', 'escape'));
      fs.writeFileSync(path.join(davRoot, 'folder', 'own.txt'), 'own');
      fs.writeFileSync(path.join(davRoot, 'a.txt'), 'new content');
      fs.writeFileSync(path.join(readonlyDir, 'fixed.txt'), 'do not touch');
      const id = db.createUser({ username: 'dave', password: PASS, passwordEnabled: true, guiEnabled: false, portalEnabled: true } as any);
      db.addVirtualPath({ userId: id, virtualPath: '/docs', localPath: davRoot, ...FULL_VPATH_PERMS });
      db.addVirtualPath({ userId: id, virtualPath: '/readonly', localPath: readonlyDir, ...FULL_VPATH_PERMS, canWrite: false, canAppend: false, canDelete: false, canRename: false, canCreateDir: false });
      const app = express();
      app.use('/webdav', createWebdavHandler(db, { logActivity: () => undefined }));
      server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      davBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => { await new Promise(r => server.close(r)); });

    test('PROPFIND leaves out a link that leads outside', async () => {
      const text = await (await dav('PROPFIND', '/webdav/docs/folder/', { depth: '1' })).text();
      expect(text).toContain('own.txt');
      expect(text).not.toContain('escape');
    });

    test('COPY onto a file the user may not write is refused before anything is removed', async () => {
      const res = await dav('COPY', '/webdav/docs/a.txt', { destination: `${davBase}/webdav/readonly/fixed.txt`, overwrite: 'T' });
      expect(res.status).toBe(403);
      expect(fs.readFileSync(path.join(readonlyDir, 'fixed.txt'), 'utf8')).toBe('do not touch');
    });

    test('deleting a folder removes the link, never what it points to', async () => {
      const res = await dav('DELETE', '/webdav/docs/folder/');
      expect(res.status).toBeLessThan(300);
      expect(fs.existsSync(path.join(davRoot, 'folder'))).toBe(false);
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('outside secret');
    });
  });
});

describe('share links', () => {
  let owner: ReturnType<typeof request.agent>;
  const tokenOf = (url: string) => url.split('/s/')[1];
  beforeAll(async () => { owner = await login('olive', PASS, '/portal/api/login'); });

  test('who shared a locked link is only shown once it is unlocked', async () => {
    const share = (await owner.post('/portal/api/shares').send({ path: '/shared.txt', type: 'download', password: 'link-pass' }).expect(201)).body;
    const token = tokenOf(share.url);
    const visitor = request.agent(base);
    expect((await visitor.get(`/s/${token}/info`).expect(200)).body.owner).toBeUndefined();
    await visitor.post(`/s/${token}/unlock`).send({ password: 'link-pass' }).expect(200);
    expect((await visitor.get(`/s/${token}/info`).expect(200)).body.owner).toBe('olive');
  });

  test('range requests that continue a download are not counted as new downloads', async () => {
    const share = (await owner.post('/portal/api/shares').send({ path: '/shared.txt', type: 'download', maxDownloads: 1 }).expect(201)).body;
    const token = tokenOf(share.url);
    await request(base).get(`/s/${token}/download`).expect(200);
    const resumed = await request(base).get(`/s/${token}/download`).set('Range', 'bytes=3-');
    expect(resumed.status).toBe(206);
    expect(resumed.text).toBe('shared content'.slice(3));
    // a new download from the start is still refused
    await request(base).get(`/s/${token}/download`).expect(410);
    await request(base).get(`/s/${token}/download`).set('Range', 'bytes=0-').expect(410);
  });

  test('a range request cannot dodge the download limit of an unused link', async () => {
    const share = (await owner.post('/portal/api/shares').send({ path: '/shared.txt', type: 'download', maxDownloads: 1 }).expect(201)).body;
    const token = tokenOf(share.url);
    await request(base).get(`/s/${token}/download`).set('Range', 'bytes=3-').expect(206);
    await request(base).get(`/s/${token}/download`).expect(410);
  });

  test('links stop working when the owner loses web file access', async () => {
    const share = (await owner.post('/portal/api/shares').send({ path: '/shared.txt', type: 'download' }).expect(201)).body;
    const token = tokenOf(share.url);
    await request(base).get(`/s/${token}/download`).expect(200);
    db.updateUser('olive', { portalEnabled: false } as any);
    try {
      const res = await request(base).get(`/s/${token}/download`);
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      db.updateUser('olive', { portalEnabled: true } as any);
    }
  });

  test.each([
    ['report.pdf', 'report.pdf'],
    ['dir/report.pdf', 'report.pdf'],
    ['file.txt:hidden', null],
    ['what?.txt', null],
    ['a<b>.txt', null],
    ['quote".txt', null],
    ['pipe|.txt', null],
    ['star*.txt', null],
    ['CON', null],
    ['nul.txt', null],
    ['com1.log', null],
    ['LPT9', null],
    ['trailing.', null],
    ['console.txt', 'console.txt'],
    ['..', null],
  ])('safeFileName(%p) → %p', (input, expected) => {
    expect(safeFileName(input)).toBe(expected);
  });
});

describe('two-factor sign-in', () => {
  test('enrolment cannot be restarted while two-factor sign-in is on', async () => {
    db.updateUser('pat', { totpEnabled: true, totpSecret: 'JBSWY3DPEHPK3PXP', totpPendingSecret: 'KRSXG5CTMVRXEZLU' } as any);
    try {
      await expect(beginTotpSetup(db, 'pat')).rejects.toBeInstanceOf(TotpAlreadyEnabledError);
      expect(() => confirmTotpSetup(db, 'pat', '123456')).toThrow(TotpAlreadyEnabledError);
      expect(db.getUser('pat')!.totpSecret).toBe('JBSWY3DPEHPK3PXP');
    } finally {
      db.updateUser('pat', { totpEnabled: false, totpSecret: null, totpPendingSecret: null } as any);
    }
  });
});

describe('web GUI', () => {
  test('clearing the activity log is itself logged', async () => {
    const admin = await login('admin', 'Admin-Pass-1');
    await admin.delete('/api/activity').expect(200);
    expect(activities().some(a => a.username === 'admin' && a.action === 'WEB_ACTIVITY_LOG_CLEARED')).toBe(true);
    await admin.post('/api/activity/cleanup').expect(200);
    expect(activities().filter(a => a.action === 'WEB_ACTIVITY_LOG_CLEARED').length).toBeGreaterThanOrEqual(2);
  });

  test('editing a webhook is logged', async () => {
    const admin = await login('admin', 'Admin-Pass-1');
    const created = (await admin.post('/api/webhooks').send({ name: 'Hook', url: 'https://hooks.example.invalid/x', events: ['login_failed'] })).body;
    const id = created.id ?? db.listWebhooks()[0]?.id;
    expect(id).toBeDefined();
    await admin.put(`/api/webhooks/${id}`).send({ name: 'Hook renamed' }).expect(200);
    expect(activities().some(a => a.action === 'WEB_WEBHOOK_UPDATED' && a.path === 'Hook renamed')).toBe(true);
  });

  test('guessing the current password in "change password" counts towards a ban', async () => {
    db.setSetting('ipAllowlist', '');
    db.setSetting('bruteForceMaxFailures', '2');
    try {
      const pat = await login('pat');
      for (let i = 0; i < 2; i++) {
        await pat.post('/api/change-password').send({ currentPassword: `guess-${i}`, newPassword: 'Another-Pass-9' }).expect(401);
      }
      await pat.post('/api/change-password').send({ currentPassword: PASS, newPassword: 'Another-Pass-9' }).expect(429);
      expect(db.checkPassword('pat', PASS)).toBe(true);
    } finally {
      unbanLocalhost();
    }
  });

  test('a password changed with an API token ends every sign-in', async () => {
    const { token } = createApiToken(db, 'pat', 'cli');
    const pat = await login('pat');
    await pat.get('/api/listeners').expect(200);
    await request(base).post('/api/change-password').set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: PASS, newPassword: 'Token-Changed-7' }).expect(200);
    await pat.get('/api/listeners').expect(401);
    db.updateUser('pat', { password: PASS });
  });

  test('a live connection opened with an API token ends when the token is revoked', async () => {
    const { token, info } = createApiToken(db, 'pat', 'live');
    const ws = new WS.WebSocket(base.replace('http', 'ws'), { headers: { Authorization: `Bearer ${token}` } });
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    const pat = await login('pat');
    await pat.delete(`/api/tokens/${info.id}`).expect(200);
    expect(await closed).toBe(4401);
  });
});

describe('quota and the recycle bin', () => {
  test('files in the recycle bin count against the quota until purged', async () => {
    const quota = getQuotaManager(db);
    const user = db.getUser('quinn')!;
    quota.invalidate('quinn');
    const before = (await quota.usage(user)).usedBytes;
    const trashFolder = path.join(dir, 'trash', 'manual');
    fs.mkdirSync(trashFolder, { recursive: true });
    fs.writeFileSync(path.join(trashFolder, 'old.bin'), Buffer.alloc(300));
    const itemId = db.addTrashItem({ username: 'quinn', virtualPath: '/old.bin', originalPath: path.join(dir, 'home-quinn', 'old.bin'), trashPath: path.join(trashFolder, 'old.bin'), size: 300 });
    quota.invalidate('quinn');
    expect((await quota.usage(user)).usedBytes).toBe(before + 300);

    purgeItem(db, db.listTrashItems('quinn').find(i => i.id === itemId)!);
    expect((await quota.usage(user)).usedBytes).toBe(before);
  });
});

describe('the sign-in failure tracker', () => {
  test('stays bounded however many addresses fail', () => {
    const settings: Record<string, string> = { ipAllowlist: '', bruteForceMaxFailures: '1000' };
    const fakeDb: any = { getSetting: (k: string) => settings[k], getIpBan: () => undefined, listIpBans: () => [] };
    const guard = new LoginGuard(fakeDb);
    for (let i = 0; i < MAX_TRACKED_ADDRESSES + 500; i++) {
      guard.recordFailure(`2001:db8::${i.toString(16)}`, 'test');
    }
    expect(guard.trackedAddresses).toBeLessThanOrEqual(MAX_TRACKED_ADDRESSES);
  });
});
