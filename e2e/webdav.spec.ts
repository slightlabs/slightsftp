/**
 * WebDAV on the real headless server: switched on from the Listeners panel of
 * the web GUI, then used as a WebDAV client would (PROPFIND, PUT, GET, MOVE,
 * DELETE) with the user's folders, and refused for cross-site writes.
 */
import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { RunningServer, openPanel, seedAndStart, signInAdmin } from './helpers';

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let page: Page;
let errors: Error[];
let home: string;
const AUTH = 'Basic ' + Buffer.from('frank:Frank-Pass-1234').toString('base64');

const dav = (method: string, p: string, init: { body?: string; headers?: Record<string, string> } = {}) =>
  fetch(srv.baseURL + p, { method, body: init.body, headers: { authorization: AUTH, ...(init.headers || {}) } });

test.beforeAll(async ({ browser }) => {
  srv = await seedAndStart('webdav', (db, workDir) => {
    home = path.join(workDir, 'frank');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'notes.txt'), 'my notes');
    const id = db.createUser({ username: 'frank', password: 'Frank-Pass-1234', passwordEnabled: true, guiEnabled: false });
    db.updateUser('frank', { portalEnabled: true });
    db.addVirtualPath({ userId: id, virtualPath: '/', localPath: home, canRead: true, canWrite: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true });
  });
  ({ page, errors } = await signInAdmin(browser, srv.baseURL));
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test('off by default', async () => {
  expect((await dav('PROPFIND', '/webdav/', { headers: { depth: '1' } })).status).toBe(404);
});

test('switch it on in the Listeners panel', async () => {
  await openPanel(page, 'listeners');
  const box = page.locator('#webdavEnabled');
  await expect(box).not.toBeChecked();
  await box.check();
  await expect.poll(async () => (await dav('PROPFIND', '/webdav/', { headers: { depth: '1' } })).status).toBe(207);
  await openPanel(page, 'dashboard');
  await openPanel(page, 'listeners');
  await expect(box).toBeChecked();
});

test('a WebDAV client lists, uploads, downloads, renames and deletes', async () => {
  const list = await (await dav('PROPFIND', '/webdav/', { headers: { depth: '1' } })).text();
  expect(list).toContain('<D:href>/webdav/notes.txt</D:href>');

  // a JSON body must reach the file untouched (WebDAV is mounted before the body parsers)
  expect((await dav('PUT', '/webdav/settings.json', { body: '{"theme":"dark"}', headers: { 'content-type': 'application/json' } })).status).toBe(201);
  expect(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');
  expect(await (await dav('GET', '/webdav/notes.txt')).text()).toBe('my notes');

  expect((await dav('MOVE', '/webdav/settings.json', { headers: { destination: `${srv.baseURL}/webdav/renamed.json` } })).status).toBe(201);
  expect(fs.existsSync(path.join(home, 'renamed.json'))).toBe(true);
  expect((await dav('DELETE', '/webdav/renamed.json')).status).toBe(204);
  expect(fs.existsSync(path.join(home, 'renamed.json'))).toBe(false);
});

test('a folder moved onto its own parent is refused and stays', async () => {
  const dav = (method: string, where: string, headers: Record<string, string> = {}) =>
    fetch(`${srv.baseURL}/webdav${where}`, { method, headers: { authorization: AUTH, ...headers } });
  expect((await dav('MKCOL', '/parent')).status).toBe(201);
  expect((await dav('MKCOL', '/parent/child')).status).toBe(201);
  expect((await dav('MOVE', '/parent/child', { destination: `${srv.baseURL}/webdav/parent`, overwrite: 'T' })).status).toBe(409);
  expect((await dav('PROPFIND', '/parent/child', { depth: '0' })).status).toBe(207);
  expect((await dav('DELETE', '/parent')).status).toBe(204);
});

test('a write from another site is refused', async () => {
  const r = await dav('PUT', '/webdav/evil.txt', { body: 'x', headers: { origin: 'https://evil.example' } });
  expect(r.status).toBe(403);
  expect(fs.existsSync(path.join(home, 'evil.txt'))).toBe(false);
});

test('WebDAV activity shows in the activity log', async () => {
  const api = page.context().request;
  const entries = await (await api.get('/api/activity?limit=50')).json();
  const actions = entries.map((e: any) => e.action);
  expect(actions).toEqual(expect.arrayContaining(['WEBDAV_LOGIN', 'WEBDAV_UPLOAD', 'WEBDAV_DOWNLOAD', 'WEBDAV_RENAME', 'WEBDAV_DELETE']));
});
