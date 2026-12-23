/**
 * File portal end-to-end: a real browser uses /files served by dist/web-only.js.
 */
import { test, expect, Page } from '@playwright/test';
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { DIST, getFreePort, makeTempDir, startWebOnlyServer, stopProcess } from './helpers';

test.describe.configure({ mode: 'serial' });

let workDir: string;
let home: string;
let server: ChildProcess;
let page: Page;
const pageErrors: Error[] = [];

const row = (name: string) => page.locator('#rows .row', { has: page.locator('.name button', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });

test.beforeAll(async ({ browser }) => {
  workDir = makeTempDir('portal');
  home = path.join(workDir, 'home');
  fs.mkdirSync(path.join(home, 'docs', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'sub', 'inner.txt'), 'deep inside the shared folder');
  fs.writeFileSync(path.join(home, 'welcome.txt'), 'hi from the portal');
  fs.writeFileSync(path.join(home, '<img src=x onerror="window.__pwned=1">.txt'), 'x');

  // Seed the database the server will open, using the compiled DatabaseManager
  const { DatabaseManager } = require(path.join(DIST, 'database.js'));
  const db = new DatabaseManager(path.join(workDir, 'config.db'));
  await db.init();
  db.createUser({ username: 'admin', password: 'Admin-Pass-1', passwordEnabled: true, guiEnabled: true });
  const id = db.createUser({ username: 'pam', password: 'Temp-Pass-1', passwordEnabled: true, guiEnabled: false, portalEnabled: true, mustChangePassword: true, quotaBytes: 50 * 1024 * 1024 });
  db.addVirtualPath({ userId: id, virtualPath: '/', localPath: home, canRead: true, canWrite: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true });
  // a user without a "/" mapping: their folder sits two levels down
  fs.mkdirSync(path.join(workDir, 'p2024'));
  fs.writeFileSync(path.join(workDir, 'p2024', 'beach.jpg'), 'jpg');
  const nina = db.createUser({ username: 'nina', password: 'Nina-Pass-12', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
  db.addVirtualPath({ userId: nina, virtualPath: '/photos/2024', localPath: path.join(workDir, 'p2024'), canRead: true, canWrite: false, canAppend: false, canDelete: false, canList: true, canCreateDir: false, canRename: false, applyToSubdirs: true });
  const gus = db.createUser({ username: 'gus', password: 'Gus-Pass-123', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
  db.addVirtualPath({ userId: gus, virtualPath: '/', localPath: path.join(workDir, 'p2024'), canRead: true, canWrite: false, canAppend: false, canDelete: false, canList: true, canCreateDir: false, canRename: false, applyToSubdirs: true });
  db.setGroupMembers(db.createGroup({ name: 'Careful', requireTwoFactor: true }), [gus]);
  db.close();

  const port = await getFreePort();
  server = await startWebOnlyServer(workDir, port);
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}`, acceptDownloads: true });
  page = await context.newPage();
  page.on('pageerror', err => pageErrors.push(err));
});

test.afterAll(async () => {
  await page?.context().close();
  await stopProcess(server);
  fs.rmSync(workDir, { recursive: true, force: true });
});

test('signs in and must choose a new password first', async () => {
  await page.goto('/files');
  await page.fill('#username', 'pam');
  await page.fill('#password', 'nope');
  await page.click('#loginBtn');
  await expect(page.locator('#loginError')).toHaveText('Invalid username or password');

  await page.fill('#password', 'Temp-Pass-1');
  await page.click('#loginBtn');
  await expect(page.locator('#changeView')).toBeVisible();
  await page.fill('#newPassword', 'Pam-New-Pass-1');
  await page.fill('#confirmPassword', 'Pam-New-Pass-1');
  await page.getByRole('button', { name: 'Save and continue' }).click();
  // the files view, not only the name: the name check alone also passes on a hidden header
  await expect(page.locator('#filesView')).toBeVisible();
  await expect(page.locator('#who')).toHaveText('pam');
});

test('lists files, folders first, and renders hostile names as text', async () => {
  await expect(page.locator('#rows .row .name button').first()).toHaveText('docs');
  await expect(row('welcome.txt')).toBeVisible();
  await expect(row('<img src=x onerror="window.__pwned=1">.txt')).toBeVisible();
  expect(await page.locator('#rows img').count()).toBe(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
});

test('downloads a file', async () => {
  const pending = page.waitForEvent('download');
  await row('welcome.txt').getByRole('button', { name: 'Download' }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('welcome.txt');
  expect(fs.readFileSync((await download.path())!, 'utf8')).toBe('hi from the portal');
});

test('uploads with the Upload button and by drag and drop', async () => {
  await page.locator('#fileInput').setInputFiles([{ name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') }]);
  await expect(row('report.pdf')).toBeVisible();
  expect(fs.readFileSync(path.join(home, 'report.pdf'), 'utf8')).toBe('%PDF-1.4 fake');

  const dataTransfer = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped content'], 'dropped.txt', { type: 'text/plain' }));
    return dt;
  });
  await page.dispatchEvent('#listPanel', 'dragenter', { dataTransfer });
  await expect(page.locator('#dropzone')).toBeVisible();
  await page.dispatchEvent('#listPanel', 'drop', { dataTransfer });
  await expect(row('dropped.txt')).toBeVisible();
  await expect(page.locator('#dropzone')).toBeHidden();
  expect(fs.readFileSync(path.join(home, 'dropped.txt'), 'utf8')).toBe('dropped content');
});

test('a large upload goes on after the connection breaks, and after the page was reloaded', async () => {
  test.setTimeout(90_000);
  const MB = 1024 * 1024;
  const big = path.join(workDir, 'big.bin');
  fs.writeFileSync(big, Buffer.from(Array.from({ length: 20 }, (_, i) => Buffer.alloc(MB, i + 1).toString('latin1')).join(''), 'latin1'));
  const pieces: number[] = [];
  let cut = 0;
  let offline = false;
  await page.route(/\/portal\/api\/uploads/, route => {
    const offset = new URL(route.request().url()).searchParams.get('offset');
    if (offline || (offset === String(8 * MB) && cut++ === 0)) return route.abort('connectionreset');
    if (offset !== null) pieces.push(Number(offset) / MB);
    return route.continue();
  });
  await page.setInputFiles('#fileInput', big);
  await expect(page.locator('.upload', { hasText: 'big.bin' })).toContainText('trying again');
  await expect(row('big.bin')).toBeVisible({ timeout: 30_000 });
  expect(pieces).toEqual([0, 8, 16]); // the first piece was not sent twice
  expect(fs.readFileSync(path.join(home, 'big.bin')).equals(fs.readFileSync(big))).toBe(true);

  // the same file under a new date is a new upload; this time the page goes away half-way
  const later = new Date(Date.now() - 60_000);
  fs.utimesSync(big, later, later);
  fs.appendFileSync(big, 'changed');
  fs.utimesSync(big, later, later);
  pieces.length = 0;
  const first = page.waitForResponse(/uploads\/\w+\?offset=0$/);
  await page.setInputFiles('#fileInput', big);
  await first;
  offline = true;
  await page.reload();
  await expect(page.locator('#filesView')).toBeVisible();
  const kept = fs.readdirSync(home).filter(f => f.endsWith('.part'));
  expect(kept).toHaveLength(1);
  await expect(page.locator('#rows')).not.toContainText('.part');
  offline = false;
  pieces.length = 0;
  await page.setInputFiles('#fileInput', big);
  await expect.poll(() => fs.statSync(path.join(home, 'big.bin')).size, { timeout: 30_000 }).toBe(20 * MB + 7);
  expect(pieces[0]).toBeGreaterThan(0);
  expect(fs.readFileSync(path.join(home, 'big.bin')).equals(fs.readFileSync(big))).toBe(true);

  // and one that is cancelled leaves nothing behind
  offline = true;
  fs.appendFileSync(big, 'again');
  await page.setInputFiles('#fileInput', big);
  await expect(page.locator('.upload', { hasText: 'trying again' })).toBeVisible();
  offline = false;
  await page.locator('.upload', { hasText: 'trying again' }).getByTitle('Cancel this upload').click();
  await expect(page.locator('.upload', { hasText: 'trying again' })).toHaveCount(0);
  await page.unroute(/\/portal\/api\/uploads/);
  await expect.poll(() => fs.readdirSync(home).filter(f => f.endsWith('.part'))).toEqual([]);
  await expect(page.locator('#filesView')).toBeVisible();
  fs.rmSync(path.join(home, 'big.bin'));
  await page.reload();
  await expect(row('big.bin')).toHaveCount(0);
});

test('creates a folder, opens it and navigates back with the breadcrumb', async () => {
  page.once('dialog', d => d.accept('Invoices'));
  await page.getByRole('button', { name: 'New folder' }).click();
  await row('Invoices').locator('.name button').click();
  await expect(page.locator('#crumbs')).toContainText('Invoices');
  await expect(page.locator('#rows')).toContainText('This folder is empty');
  await page.locator('#crumbs button', { hasText: 'My files' }).click();
  await expect(row('welcome.txt')).toBeVisible();
});

test('renames and deletes', async () => {
  page.once('dialog', d => d.accept('final-report.pdf'));
  await row('report.pdf').getByRole('button', { name: 'Rename' }).click();
  await expect(row('final-report.pdf')).toBeVisible();
  expect(fs.existsSync(path.join(home, 'final-report.pdf'))).toBe(true);

  page.once('dialog', d => d.accept());
  await row('final-report.pdf').getByRole('button', { name: 'Delete' }).click();
  await expect(row('final-report.pdf')).toHaveCount(0);
  expect(fs.existsSync(path.join(home, 'final-report.pdf'))).toBe(false);
});

test('shares a file with a password-protected link that works in another browser', async ({ browser }) => {
  await row('welcome.txt').getByRole('button', { name: 'Share' }).click();
  await expect(page.locator('#shareDialog')).toBeVisible();
  await expect(page.locator('#shareLink')).toHaveValue('');
  await page.fill('#shareLimit', '3');
  await page.fill('#sharePassword', 'letmein');
  await page.click('#shareCreate');
  await expect(page.locator('#shareLink')).toHaveValue(/\/s\/[A-Za-z0-9_-]+$/);
  const url = await page.locator('#shareLink').inputValue();
  await expect.poll(() => page.locator('#shareQr').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.click('#shareClose');

  const visitor = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await visitor.goto(url);
  await expect(visitor.getByText('This link is password protected')).toBeVisible();
  const passwordInput = visitor.getByLabel('Password');
  await expect(passwordInput).toBeVisible();
  await passwordInput.fill('nope');
  await visitor.getByRole('button', { name: 'Unlock' }).click();
  await expect(visitor.locator('#lockError')).toHaveText('Wrong password');
  await passwordInput.fill('letmein');
  await visitor.getByRole('button', { name: 'Unlock' }).click();
  await expect(visitor.locator('#fileName')).toHaveText('welcome.txt');
  await expect(visitor.locator('#fileMeta')).toContainText('Shared by pam');
  await expect(visitor.locator('#fileMeta')).toContainText('3 downloads left');
  const pending = visitor.waitForEvent('download');
  await visitor.click('#fileDownload');
  expect(fs.readFileSync((await (await pending).path())!, 'utf8')).toBe('hi from the portal');
  await visitor.context().close();
});

test('"Request files" lets an outsider upload into a folder without seeing it', async ({ browser }) => {
  await row('docs').locator('.name button').click();
  await expect(page.locator('#crumbs')).toContainText('docs');
  await page.click('#requestBtn');
  await expect(page.locator('#shareSub')).toContainText('“docs”');
  await page.click('#shareCreate');
  await expect(page.locator('#shareError')).toBeHidden();
  await expect(page.locator('#shareLink')).toHaveValue(/\/s\//);
  const url = await page.locator('#shareLink').inputValue();
  await page.click('#shareClose');

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(url);
  await expect(visitor.locator('#uploadTitle')).toHaveText('Send files to pam');
  await visitor.locator('#picker').setInputFiles([{ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('INVOICE') }]);
  await expect(visitor.locator('.upload.done')).toContainText('invoice.pdf uploaded');
  await visitor.locator('#picker').setInputFiles([{ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('SECOND') }]);
  await expect(visitor.locator('.upload.done').first()).toContainText('invoice (1).pdf uploaded');
  await visitor.context().close();

  expect(fs.readFileSync(path.join(home, 'docs', 'invoice.pdf'), 'utf8')).toBe('INVOICE');
  expect(fs.readFileSync(path.join(home, 'docs', 'invoice (1).pdf'), 'utf8')).toBe('SECOND');
  await page.reload();
  await expect(row('invoice.pdf')).toBeVisible();
  await page.locator('#crumbs button', { hasText: 'My files' }).click();
});

test('My links lists links and revoking one disables it', async ({ browser }) => {
  await page.click('#mySharesBtn');
  const items = page.locator('#sharesList .item');
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText('/docs');
  await expect(items.first()).toContainText('Upload link');
  await expect(items.nth(1)).toContainText('/welcome.txt');
  await expect(items.nth(1)).toContainText('1 download of 3');

  const uploadUrl = (await page.request.get('/portal/api/shares').then(r => r.json()))[0].url;
  await items.first().getByRole('button', { name: 'Revoke' }).click();
  await expect(items.first()).toContainText('revoked');
  await page.click('#sharesClose');

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(uploadUrl);
  await expect(visitor.locator('#errorTitle')).toHaveText('Link unavailable');
  await visitor.context().close();
});

test('the Size and Modified columns line up for files and folders', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const left = async (loc: ReturnType<Page['locator']>) => (await loc.boundingBox())!.x;
  const head = page.locator('#rows .row.head, .row.head').first();
  const headDate = await left(head.locator('.date'));
  const headSize = await head.locator('.size').boundingBox();
  for (const name of ['docs', 'welcome.txt']) {
    expect(Math.abs(await left(row(name).locator('.date')) - headDate)).toBeLessThan(2);
    const size = await row(name).locator('.size').boundingBox();
    expect(Math.abs(size!.x + size!.width - (headSize!.x + headSize!.width))).toBeLessThan(2);
  }
});

test('searches this folder and the ones below, and clears again', async () => {
  await page.fill('#search', 'INNER');
  await expect(row('inner.txt')).toBeVisible();
  await expect(row('inner.txt')).toContainText('in docs/sub');
  await expect(row('welcome.txt')).toHaveCount(0);
  await page.fill('#search', 'no-such-name');
  await expect(page.locator('#rows')).toContainText('Nothing here is called “no-such-name”');
  await page.fill('#search', '');
  await expect(row('welcome.txt')).toBeVisible();
});

test('a file found by searching is renamed and deleted where it is', async () => {
  fs.writeFileSync(path.join(home, 'docs', 'sub', 'found-me.txt'), 'x');
  await page.fill('#search', 'found');
  page.once('dialog', d => d.accept('found-you.txt'));
  await row('found-me.txt').getByRole('button', { name: 'Rename' }).click();
  await expect(row('found-you.txt')).toBeVisible(); // still the search results
  expect(fs.existsSync(path.join(home, 'docs', 'sub', 'found-you.txt'))).toBe(true);
  page.once('dialog', d => d.accept());
  await row('found-you.txt').getByRole('button', { name: 'Delete' }).click();
  await expect(row('found-you.txt')).toHaveCount(0);
  expect(fs.existsSync(path.join(home, 'docs', 'sub', 'found-you.txt'))).toBe(false);
  await page.fill('#search', '');
  await expect(row('welcome.txt')).toBeVisible();
});

const zipNames = (file: string) => {
  const zip = fs.readFileSync(file).toString('latin1');
  return [...zip.matchAll(/PK\x01\x02[\s\S]{42}/g)].map(m => {
    const at = m.index! + 46;
    return zip.slice(at, at + zip.charCodeAt(m.index! + 28) + zip.charCodeAt(m.index! + 29) * 256);
  }).sort();
};

test('selects several files and downloads them as a ZIP', async () => {
  await expect(page.locator('#selection')).toBeHidden();
  await row('welcome.txt').getByRole('checkbox').check();
  await row('docs').getByRole('checkbox').check();
  await expect(page.locator('#selectionCount')).toHaveText('2 selected');
  const pending = page.waitForEvent('download');
  await page.click('#zipBtn');
  const download = await pending;
  expect(download.suggestedFilename()).toBe('files.zip');
  expect(zipNames((await download.path())!)).toEqual(expect.arrayContaining(['welcome.txt', 'docs/invoice.pdf', 'docs/sub/inner.txt']));
  await page.click('#clearSelectionBtn');
  await expect(page.locator('#selection')).toBeHidden();
  await expect(row('welcome.txt').getByRole('checkbox')).not.toBeChecked();
});

test('a folder downloads as a ZIP from its own row', async () => {
  const pending = page.waitForEvent('download');
  await row('docs').getByRole('button', { name: 'Download' }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('docs.zip');
  expect(zipNames((await download.path())!)).toContain('docs/sub/inner.txt');
});

test('selects everything, and deletes several at once', async () => {
  fs.mkdirSync(path.join(home, 'tidy'));
  for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(home, 'tidy', f), f);
  await page.reload();
  await row('tidy').locator('.name button').click();
  await expect(row('b.txt')).toBeVisible();
  await page.locator('#selectAll').check();
  await expect(page.locator('#selectionCount')).toHaveText('2 selected');
  page.once('dialog', d => { expect(d.message()).toContain('2 items'); void d.accept(); });
  await page.click('#deleteSelectedBtn');
  await expect(page.locator('#rows')).toContainText('This folder is empty');
  expect(fs.readdirSync(path.join(home, 'tidy')).filter(f => f.endsWith('.txt'))).toEqual([]);
  await page.locator('#crumbs button', { hasText: 'My files' }).click();
  page.once('dialog', d => d.accept());
  await row('tidy').getByRole('button', { name: 'Delete' }).click();
  await expect(row('tidy')).toHaveCount(0);
});

test('previews text and images; other files download', async () => {
  fs.writeFileSync(path.join(home, 'note.html'), '<b onclick="x">markup stays text</b>');
  fs.writeFileSync(path.join(home, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  fs.writeFileSync(path.join(home, 'data.bin'), 'binary');
  await page.reload();
  await row('note.html').locator('.name button').click();
  await expect(page.locator('#previewBody pre')).toHaveText('<b onclick="x">markup stays text</b>');
  await page.click('#previewClose');

  await row('dot.png').locator('.name button').click();
  await expect.poll(() => page.locator('#previewBody img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('#previewDialog')).toBeHidden();

  const pending = page.waitForEvent('download');
  await row('data.bin').locator('.name button').click();
  expect((await pending).suggestedFilename()).toBe('data.bin');
  for (const f of ['note.html', 'dot.png', 'data.bin']) fs.rmSync(path.join(home, f));
  await page.reload();
  await expect(row('welcome.txt')).toBeVisible();
});

test('a user whose folder is mapped deeper sees the folders leading to it', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: page.url().replace(/\/files.*$/, '') });
  const other = await context.newPage();
  try {
    await other.goto('/files');
    await other.fill('#username', 'nina');
    await other.fill('#password', 'Nina-Pass-12');
    await other.click('#loginBtn');
    const entry = (name: string) => other.locator('#rows .row .name button', { hasText: new RegExp(`^${name}$`) });
    await entry('photos').click();
    await entry('2024').click();
    await expect(entry('beach.jpg')).toBeVisible();
    // read-only: no upload into a folder that only leads to the mapping
    expect((await other.request.put('/portal/api/upload?path=/stray.txt', { data: 'x' })).status()).toBe(403);
  } finally {
    await context.close();
  }
});

test('works at phone width', async () => {
  await page.setViewportSize({ width: 375, height: 740 });
  await expect(row('welcome.txt').getByRole('button', { name: 'Download' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test('turns on two-factor sign-in and then needs a code to sign in', async () => {
  const { totp } = require(path.join(DIST, 'totp.js'));
  await page.click('#twoFactorBtn');
  await page.click('#tfBegin');
  await expect(page.locator('#tfSecret')).toHaveText(/^[A-Z2-7]{32}$/);
  const secret = await page.locator('#tfSecret').textContent();
  await expect.poll(() => page.locator('#tfQr').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.fill('#tfCode', '000000');
  await page.click('#tfEnable');
  await expect(page.locator('#tfError')).toContainText('not valid');
  await page.fill('#tfCode', totp(secret, Date.now()));
  await page.click('#tfEnable');
  await expect(page.locator('#tfCodeList')).toHaveText(/^([A-Z2-9]{4}(-[A-Z2-9]{4}){2}\s*){10}$/);
  await page.click('#tfCodesDone');
  await expect(page.locator('#twoFactorDialog')).toBeHidden();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#who')).toHaveText(''); // the previous user's name is cleared
  await page.fill('#username', 'pam');
  await page.fill('#password', 'Pam-New-Pass-1');
  await page.click('#loginBtn');
  await expect(page.locator('#totpField')).toBeVisible();
  await expect(page.locator('#loginError')).toBeHidden();
  await page.fill('#password', 'Pam-New-Pass-1');
  await page.fill('#totp', totp(secret, Date.now() + 30_000)); // next step: the setup code was consumed
  await page.click('#loginBtn');
  // the files view, not only the name: the name check alone also passes on a hidden header
  await expect(page.locator('#filesView')).toBeVisible();
  await expect(page.locator('#who')).toHaveText('pam');
});

test('a member of a group that requires two-factor sign-in sets it up before seeing files', async ({ browser }) => {
  const { totp } = require(path.join(DIST, 'totp.js'));
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const gus = await context.newPage();
  const signIn = async (code?: string) => {
    await gus.goto('/files');
    await gus.fill('#username', 'gus');
    await gus.fill('#password', 'Gus-Pass-123');
    await gus.click('#loginBtn');
    if (!code) return;
    await expect(gus.locator('#totpField')).toBeVisible();
    await gus.fill('#password', 'Gus-Pass-123');
    await gus.fill('#totp', code);
    await gus.click('#loginBtn');
  };
  await signIn();
  await expect(gus.locator('#requireView')).toBeVisible();
  await expect(gus.locator('#filesView')).toBeHidden();
  await gus.click('#requireBegin');
  await expect(gus.locator('#tfSecret')).toHaveText(/^[A-Z2-7]{32}$/);
  await gus.fill('#tfCode', totp(await gus.locator('#tfSecret').textContent(), Date.now()));
  await gus.click('#tfEnable');
  await expect(gus.locator('#tfCodeList')).toContainText('-');
  const codes = (await gus.locator('#tfCodeList').textContent())!.trim().split('\n');
  expect(codes).toHaveLength(10);
  await gus.keyboard.press('Escape'); // closing the dialog this way goes on as well
  await expect(gus.locator('#filesView')).toBeVisible();
  await expect(gus.locator('#rows')).toContainText('beach.jpg');

  await gus.getByRole('button', { name: 'Sign out' }).click();
  await signIn(codes[3]);
  await expect(gus.locator('#filesView')).toBeVisible();
  await gus.click('#twoFactorBtn');
  await expect(gus.locator('#tfLeft')).toHaveText('Recovery codes left: 9.');
  await expect(gus.locator('#tfDisable')).toBeHidden(); // required
  await context.close();
});

test('shows the storage used against the quota', async () => {
  await expect(page.locator('#usage')).toHaveText(/^[\d.]+ (B|KB) of 50(\.0)? MB used$/);
});

test('deleted files go to the recycle bin and can be restored from it', async () => {
  await page.locator('#fileInput').setInputFiles([{ name: 'oops.txt', mimeType: 'text/plain', buffer: Buffer.from('keep me') }]);
  await expect(row('oops.txt')).toBeVisible();
  page.once('dialog', d => d.accept());
  await row('oops.txt').getByRole('button', { name: 'Delete' }).click();
  await expect(row('oops.txt')).toHaveCount(0);

  await page.click('#trashBtn');
  await expect(page.locator('#trashDialog')).toBeVisible();
  const item = page.locator('#trashList .item', { hasText: '/oops.txt' });
  await expect(item).toContainText('deleted');
  await item.getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('#toast')).toContainText('Restored');
  await expect(item).toHaveCount(0);
  await page.click('#trashClose');
  await expect(row('oops.txt')).toBeVisible();
  expect(fs.readFileSync(path.join(home, 'oops.txt'), 'utf8')).toBe('keep me');
});

test('a folder link lets a visitor open subfolders and download from them', async ({ browser }) => {
  await row('docs').getByRole('button', { name: 'Share' }).click();
  await expect(page.locator('#shareDialog')).toBeVisible();
  await page.click('#shareCreate');
  await expect(page.locator('#shareLink')).toHaveValue(/\/s\//);
  const url = await page.locator('#shareLink').inputValue();
  await page.click('#shareClose');

  const visitor = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await visitor.goto(url);
  await expect(visitor.locator('#folderName')).toHaveText('docs');
  await expect(visitor.locator('#folderMeta')).toContainText('Shared by pam');
  await visitor.locator('#folderList .item', { hasText: 'sub' }).locator('.n button').click();
  await expect(visitor.locator('#crumbs')).toContainText('sub');
  const pending = visitor.waitForEvent('download');
  await visitor.locator('#folderList .item', { hasText: 'inner.txt' }).getByRole('button', { name: 'Download' }).click();
  expect(fs.readFileSync((await (await pending).path())!, 'utf8')).toBe('deep inside the shared folder');
  await visitor.locator('#crumbs button', { hasText: 'docs' }).click();
  await expect(visitor.locator('#folderList')).toContainText('invoice.pdf');
  await visitor.context().close();
});

test('a link with a download limit stops working after the last download', async ({ browser }) => {
  await row('welcome.txt').getByRole('button', { name: 'Share' }).click();
  await page.fill('#shareLimit', '1');
  await page.fill('#sharePassword', '');
  await page.click('#shareCreate');
  await expect(page.locator('#shareLink')).toHaveValue(/\/s\//);
  const url = await page.locator('#shareLink').inputValue();
  await page.click('#shareClose');

  const visitor = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await visitor.goto(url);
  await expect(visitor.locator('#fileMeta')).toContainText('1 download left');
  const pending = visitor.waitForEvent('download');
  await visitor.click('#fileDownload');
  await (await pending).path();
  await visitor.reload();
  await expect(visitor.locator('#errorTitle')).toBeVisible();
  await expect(visitor.locator('#errorText')).not.toBeEmpty();
  await expect(visitor.locator('#fileDownload')).toBeHidden();
  await visitor.context().close();
});

test('signs out', async () => {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#loginView')).toBeVisible();
  await page.reload();
  await expect(page.locator('#loginView')).toBeVisible();
  expect(pageErrors).toEqual([]);
});
