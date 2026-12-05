/**
 * WebDAV (webdav.ts) against a real HTTP server, database and files: sign-in,
 * the same folders and permissions as SFTP / FTP (groups included), the
 * methods Windows Explorer, macOS Finder and rclone use, quota, the recycle
 * bin, the activity log, and the hardening (path traversal, pages that must
 * not run on the admin origin).
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import express from 'express';
import { AddressInfo } from 'net';
import { DatabaseManager } from '../database';
import { createWebdavHandler, WEBDAV_SETTING } from '../webdav';
import { classifyActivity } from '../webhooks';
import { validateSetting } from '../settings-policy';
import * as groups from '../groups';
import { VirtualPath } from '../types';
import { FULL_VPATH_PERMS, makeTempDir, removeDir } from './helpers/test-env';

jest.setTimeout(30000);

let dir: string;
let db: DatabaseManager;
let server: http.Server;
let base: string;
let docs: string;
let readonlyDir: string;
let team: string;
const log: Array<{ username: string; action: string; path: string; success: boolean; extra?: any }> = [];

const PASS = 'Dav-Pass-12345';
const auth = (user = 'dana', pass = PASS) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');

async function dav(method: string, urlPath: string, opts: { headers?: Record<string, string>; body?: string | Buffer; user?: string; pass?: string; noAuth?: boolean } = {}) {
  const headers: Record<string, string> = { ...(opts.noAuth ? {} : { authorization: auth(opts.user, opts.pass) }), ...(opts.headers || {}) };
  const res = await fetch(base + urlPath, { method, headers, body: opts.body as any });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, text: buf.toString('utf8'), buf };
}

beforeAll(async () => {
  dir = makeTempDir('webdav');
  db = new DatabaseManager(path.join(dir, 'config.db'));
  await db.init();
  db.setSetting('recycleBinDir', path.join(dir, 'bin'));
  db.setSetting(WEBDAV_SETTING, 'true');
  docs = path.join(dir, 'docs');
  readonlyDir = path.join(dir, 'readonly');
  team = path.join(dir, 'team');
  for (const d of [docs, readonlyDir, team]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(docs, 'hello.txt'), 'hello world');
  fs.writeFileSync(path.join(readonlyDir, 'fixed.txt'), 'do not touch');
  fs.writeFileSync(path.join(team, 'plan.txt'), 'team plan');

  const dana = db.createUser({ username: 'dana', password: PASS, passwordEnabled: true, guiEnabled: false });
  db.updateUser('dana', { portalEnabled: true } as any);
  db.addVirtualPath({ userId: dana, virtualPath: '/docs', localPath: docs, ...FULL_VPATH_PERMS } as VirtualPath);
  db.addVirtualPath({ userId: dana, virtualPath: '/readonly', localPath: readonlyDir, ...FULL_VPATH_PERMS, canWrite: false, canAppend: false, canDelete: false, canRename: false, canCreateDir: false } as VirtualPath);
  groups.createGroup(db, { name: 'Team', members: ['dana'], folders: [{ virtualPath: '/team', localPath: team, canDelete: false, canCreateDir: true }] });

  db.createUser({ username: 'noweb', password: PASS, passwordEnabled: true, guiEnabled: false }); // portal access off
  db.createUser({ username: 'twofa', password: PASS, passwordEnabled: true, guiEnabled: false });
  db.updateUser('twofa', { portalEnabled: true, totpEnabled: true, totpSecret: 'JBSWY3DPEHPK3PXP' } as any);

  const app = express();
  app.use('/webdav', createWebdavHandler(db, { logActivity: (username, action, p, success, extra) => log.push({ username, action, path: p, success, extra }) }));
  server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise(r => server.close(r));
  db.close();
  removeDir(dir);
});

describe('switching it on and signing in', () => {
  test('the setting is a validated true/false', () => {
    expect(validateSetting(WEBDAV_SETTING, 'true')).toBeNull();
    expect(validateSetting(WEBDAV_SETTING, 'yes')).toMatch(/true.*false/);
  });

  test('off: nothing is served', async () => {
    db.setSetting(WEBDAV_SETTING, 'false');
    try {
      expect((await dav('PROPFIND', '/webdav/')).status).toBe(404);
    } finally {
      db.setSetting(WEBDAV_SETTING, 'true');
    }
  });

  test('without credentials: a Basic challenge; OPTIONS advertises DAV once signed in', async () => {
    const r = await dav('PROPFIND', '/webdav/', { noAuth: true });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Basic realm="SLightSFTP WebDAV"/);
    const o = await dav('OPTIONS', '/webdav/');
    expect(o.status).toBe(200);
    expect(o.headers.get('dav')).toBe('1, 2');
    expect(o.headers.get('allow')).toContain('PROPFIND');
  });

  test('wrong password, unknown user or no web file access are refused and logged', async () => {
    expect((await dav('PROPFIND', '/webdav/', { pass: 'wrong' })).status).toBe(401);
    expect((await dav('PROPFIND', '/webdav/', { user: 'ghost' })).status).toBe(401);
    expect((await dav('PROPFIND', '/webdav/', { user: 'noweb' })).status).toBe(401);
    expect(log.filter(l => l.action === 'WEBDAV_LOGIN_FAILED').map(l => l.username)).toEqual(expect.arrayContaining(['dana', 'ghost', 'noweb']));
    expect(classifyActivity({ action: 'WEBDAV_LOGIN_FAILED', success: false })).toBe('login_failed');
  });

  test('two-factor accounts are told to use something else', async () => {
    const r = await dav('PROPFIND', '/webdav/', { user: 'twofa' });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/two-factor/);
  });

  test('a changed password ends the remembered sign-in at once', async () => {
    db.createUser({ username: 'erin', password: PASS, passwordEnabled: true, guiEnabled: false });
    db.updateUser('erin', { portalEnabled: true } as any);
    expect((await dav('PROPFIND', '/webdav/', { user: 'erin', headers: { depth: '0' } })).status).toBe(207);
    db.updateUser('erin', { password: 'Another-Pass-987' } as any);
    expect((await dav('PROPFIND', '/webdav/', { user: 'erin', headers: { depth: '0' } })).status).toBe(401);
    expect((await dav('PROPFIND', '/webdav/', { user: 'erin', pass: 'Another-Pass-987', headers: { depth: '0' } })).status).toBe(207);
    db.updateUser('erin', { portalEnabled: false } as any); // and turning web access off, too
    expect((await dav('PROPFIND', '/webdav/', { user: 'erin', pass: 'Another-Pass-987', headers: { depth: '0' } })).status).toBe(401);
  });
});

describe('browsing', () => {
  test('the top level lists the user\'s folders, group folders included', async () => {
    const r = await dav('PROPFIND', '/webdav/', { headers: { depth: '1' } });
    expect(r.status).toBe(207);
    const hrefs = [...r.text.matchAll(/<D:href>([^<]+)<\/D:href>/g)].map(m => m[1]);
    expect(hrefs).toEqual(['/webdav/', '/webdav/docs/', '/webdav/readonly/', '/webdav/team/']);
    expect(r.text).toContain('<D:collection/>');
  });

  test('a folder lists its files with size, type and dates; Depth 0 only the folder', async () => {
    const r = await dav('PROPFIND', '/webdav/docs', { headers: { depth: '1' } });
    expect(r.status).toBe(207);
    expect(r.text).toContain('<D:href>/webdav/docs/hello.txt</D:href>');
    expect(r.text).toContain('<D:getcontentlength>11</D:getcontentlength>');
    expect(r.text).toContain('<D:getcontenttype>text/plain</D:getcontenttype>');
    expect(r.text).toMatch(/<D:getlastmodified>\w{3}, \d\d \w{3} \d{4}/);
    const zero = await dav('PROPFIND', '/webdav/docs/', { headers: { depth: '0' } });
    expect(zero.text).not.toContain('hello.txt');
    expect((await dav('PROPFIND', '/webdav/docs/missing.txt', { headers: { depth: '0' } })).status).toBe(404);
    expect((await dav('PROPFIND', '/webdav/elsewhere', { headers: { depth: '0' } })).status).toBe(404);
  });

  test('names are percent-encoded in hrefs and decoded in requests', async () => {
    fs.writeFileSync(path.join(docs, 'a b&c.txt'), 'x');
    const r = await dav('PROPFIND', '/webdav/docs/', { headers: { depth: '1' } });
    expect(r.text).toContain('<D:href>/webdav/docs/a%20b%26c.txt</D:href>');
    expect((await dav('GET', '/webdav/docs/a%20b%26c.txt')).text).toBe('x');
  });

  test('path tricks are refused (sent raw: fetch would normalise them)', async () => {
    const raw = (p: string) => new Promise<number>((resolve, reject) => {
      const req = http.request(base + '/webdav/', { method: 'GET', path: p, headers: { authorization: auth() } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.end();
    });
    for (const p of ['/webdav/docs/%2e%2e/%2e%2e/config.db', '/webdav/docs/..%2f..%2fconfig.db', '/webdav/docs/%5c..%5cconfig.db', '/webdav/docs/x%00.txt']) {
      expect([400, 403, 404]).toContain(await raw(p));
    }
  });
});

describe('reading', () => {
  test('GET a file, as a download that never runs as a page on this origin', async () => {
    fs.writeFileSync(path.join(docs, 'page.html'), '<script>alert(1)</script>');
    const r = await dav('GET', '/webdav/docs/page.html');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
    expect(r.headers.get('content-disposition')).toMatch(/^attachment/);
    const hello = await dav('GET', '/webdav/docs/hello.txt');
    expect(hello.text).toBe('hello world');
    expect(hello.headers.get('etag')).toMatch(/^W\/"/);
    expect(log.some(l => l.action === 'WEBDAV_DOWNLOAD' && l.path === '/docs/hello.txt')).toBe(true);
  });

  test('ranges (players and Explorer read files in pieces)', async () => {
    const before = log.filter(l => l.action === 'WEBDAV_DOWNLOAD').length;
    const r = await dav('GET', '/webdav/docs/hello.txt', { headers: { range: 'bytes=6-' } });
    expect(r.status).toBe(206);
    expect(r.text).toBe('world');
    expect(r.headers.get('content-range')).toBe('bytes 6-10/11');
    expect((await dav('GET', '/webdav/docs/hello.txt', { headers: { range: 'bytes=-5' } })).text).toBe('world');
    expect((await dav('GET', '/webdav/docs/hello.txt', { headers: { range: 'bytes=50-' } })).status).toBe(416);
    expect(log.filter(l => l.action === 'WEBDAV_DOWNLOAD').length).toBe(before); // a later piece is not a new download
  });

  test('a folder in a browser is a plain list of links', async () => {
    const r = await dav('GET', '/webdav/docs/');
    expect(r.headers.get('content-type')).toMatch(/text\/html/);
    expect(r.text).toContain('<a href="/webdav/docs/hello.txt">hello.txt</a>');
  });
});

describe('writing', () => {
  test('PUT creates (201) and replaces (204) with the checksum logged', async () => {
    const r = await dav('PUT', '/webdav/docs/new.txt', { body: 'first' });
    expect(r.status).toBe(201);
    expect(fs.readFileSync(path.join(docs, 'new.txt'), 'utf8')).toBe('first');
    expect((await dav('PUT', '/webdav/docs/new.txt', { body: 'second' })).status).toBe(204);
    expect(fs.readFileSync(path.join(docs, 'new.txt'), 'utf8')).toBe('second');
    const entry = log.filter(l => l.action === 'WEBDAV_UPLOAD').pop()!;
    expect(entry).toMatchObject({ username: 'dana', path: '/docs/new.txt', extra: { bytes: 6 } });
    expect(entry.extra.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(classifyActivity({ action: 'WEBDAV_UPLOAD', success: true })).toBe('upload');
    expect(fs.readdirSync(docs).some(f => f.endsWith('.part'))).toBe(false);
  });

  test('a JSON file is stored as sent (WebDAV bodies are never parsed)', async () => {
    expect((await dav('PUT', '/webdav/docs/data.json', { body: '{"a":1}', headers: { 'content-type': 'application/json' } })).status).toBe(201);
    expect(fs.readFileSync(path.join(docs, 'data.json'), 'utf8')).toBe('{"a":1}');
  });

  test('read-only folders, the virtual top level and missing folders refuse writes', async () => {
    expect((await dav('PUT', '/webdav/readonly/x.txt', { body: 'x' })).status).toBe(403);
    expect((await dav('PUT', '/webdav/top.txt', { body: 'x' })).status).toBe(404);
    expect((await dav('PUT', '/webdav/docs/nowhere/x.txt', { body: 'x' })).status).toBe(409);
    expect(fs.existsSync(path.join(readonlyDir, 'x.txt'))).toBe(false);
  });

  test('MKCOL', async () => {
    expect((await dav('MKCOL', '/webdav/docs/sub')).status).toBe(201);
    expect(fs.statSync(path.join(docs, 'sub')).isDirectory()).toBe(true);
    expect((await dav('MKCOL', '/webdav/docs/sub')).status).toBe(405);
    expect((await dav('MKCOL', '/webdav/docs/a/b')).status).toBe(409);
    expect((await dav('MKCOL', '/webdav/readonly/sub')).status).toBe(403);
  });

  test('MOVE renames; Overwrite: F keeps an existing file; shared folders cannot be moved', async () => {
    fs.writeFileSync(path.join(docs, 'm1.txt'), 'one');
    fs.writeFileSync(path.join(docs, 'm2.txt'), 'two');
    expect((await dav('MOVE', '/webdav/docs/m1.txt', { headers: { destination: `${base}/webdav/docs/sub/moved.txt` } })).status).toBe(201);
    expect(fs.readFileSync(path.join(docs, 'sub', 'moved.txt'), 'utf8')).toBe('one');
    expect((await dav('MOVE', '/webdav/docs/sub/moved.txt', { headers: { destination: '/webdav/docs/m2.txt', overwrite: 'F' } })).status).toBe(412);
    expect((await dav('MOVE', '/webdav/docs/sub/moved.txt', { headers: { destination: '/webdav/docs/m2.txt' } })).status).toBe(204);
    expect(fs.readFileSync(path.join(docs, 'm2.txt'), 'utf8')).toBe('one');
    expect((await dav('MOVE', '/webdav/docs', { headers: { destination: '/webdav/docs2' } })).status).toBe(404);
    expect((await dav('MOVE', '/webdav/docs/m2.txt', { headers: { destination: 'http://evil.example/other/x' } })).status).toBe(502);
    expect((await dav('MOVE', '/webdav/readonly/fixed.txt', { headers: { destination: '/webdav/readonly/moved.txt' } })).status).toBe(403);
  });

  test('COPY a folder with its contents, between mappings', async () => {
    fs.mkdirSync(path.join(docs, 'tree', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'tree', 'deep', 'leaf.txt'), 'leaf');
    expect((await dav('COPY', '/webdav/docs/tree', { headers: { destination: '/webdav/team/tree-copy' } })).status).toBe(201);
    expect(fs.readFileSync(path.join(team, 'tree-copy', 'deep', 'leaf.txt'), 'utf8')).toBe('leaf');
    expect(fs.existsSync(path.join(docs, 'tree', 'deep', 'leaf.txt'))).toBe(true);
    expect((await dav('COPY', '/webdav/docs/tree', { headers: { destination: '/webdav/docs/tree/inside' } })).status).toBe(409);
  });

  test('DELETE sends files to the recycle bin; shared folders and no-delete folders refuse', async () => {
    fs.writeFileSync(path.join(docs, 'bin-me.txt'), 'bye');
    expect((await dav('DELETE', '/webdav/docs/bin-me.txt')).status).toBe(204);
    expect(fs.existsSync(path.join(docs, 'bin-me.txt'))).toBe(false);
    expect(db.listTrashItems('dana').map(i => i.virtualPath)).toContain('/docs/bin-me.txt');
    expect((await dav('DELETE', '/webdav/docs/tree')).status).toBe(204);
    expect(fs.existsSync(path.join(docs, 'tree'))).toBe(false);
    expect((await dav('DELETE', '/webdav/docs')).status).toBe(403);
    expect((await dav('DELETE', '/webdav/team/plan.txt')).status).toBe(403); // group folder without Delete
    expect((await dav('DELETE', '/webdav/docs/never.txt')).status).toBe(404);
    expect(classifyActivity({ action: 'WEBDAV_DELETE', success: true })).toBe('delete');
  });

  test('LOCK / UNLOCK / PROPPATCH as Windows and macOS send them', async () => {
    const lockBody = '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>me</D:href></D:owner></D:lockinfo>';
    const r = await dav('LOCK', '/webdav/docs/locked.docx', { body: lockBody, headers: { 'content-type': 'application/xml', timeout: 'Second-3600' } });
    expect(r.status).toBe(201); // locking a new name creates an empty file
    expect(r.headers.get('lock-token')).toMatch(/^<opaquelocktoken:[0-9a-f-]+>$/);
    expect(r.text).toContain('<D:lockdiscovery>');
    expect(fs.statSync(path.join(docs, 'locked.docx')).size).toBe(0);
    const token = r.headers.get('lock-token')!;
    const refresh = await dav('LOCK', '/webdav/docs/locked.docx', { headers: { if: `(${token})` } });
    expect(refresh.status).toBe(200);
    expect(refresh.headers.get('lock-token')).toBe(token);
    expect((await dav('LOCK', '/webdav/readonly/fixed.txt', { body: lockBody })).status).toBe(403);

    const patch = '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop>'
      + '<Z:Win32LastModifiedTime>Wed, 02 Dec 2026 10:00:00 GMT</Z:Win32LastModifiedTime><Z:Win32FileAttributes>00000020</Z:Win32FileAttributes>'
      + '</D:prop></D:set></D:propertyupdate>';
    const p = await dav('PROPPATCH', '/webdav/docs/locked.docx', { body: patch });
    expect(p.status).toBe(207);
    expect(p.text).toContain('<Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/>');
    expect(p.text).toContain('HTTP/1.1 200 OK');
    expect((await dav('UNLOCK', '/webdav/docs/locked.docx', { headers: { 'lock-token': token } })).status).toBe(204);
  });

  test('quota: an upload that does not fit is refused with 507', async () => {
    db.updateUser('dana', { quotaBytes: 1024 * 1024 } as any);
    try {
      const big = Buffer.alloc(2 * 1024 * 1024, 1);
      const r = await dav('PUT', '/webdav/docs/big.bin', { body: big });
      expect(r.status).toBe(507);
      expect(fs.existsSync(path.join(docs, 'big.bin'))).toBe(false);
    } finally {
      db.updateUser('dana', { quotaBytes: null } as any);
    }
  });
});
