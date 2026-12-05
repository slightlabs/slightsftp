/**
 * Product screenshots for the README and the website (docs/images/).
 *
 * Not part of the test run: `npm run screenshots` builds and runs only this
 * project. It seeds a realistic server (listeners, users, folders, shared
 * links), generates real activity with SFTP and FTP clients, then captures the
 * admin GUI (light and dark), the file portal and a share-link page.
 */
import { test, expect, Page } from '@playwright/test';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import {
  ROOT, RunningServer, allListenerPerms, fullVirtualPath, getFreePort, openPanel, seedAndStart, sftpClient, signInAdmin,
} from './helpers';

const ftp = require('basic-ftp');

const OUT = path.join(ROOT, 'docs', 'images');
const VIEWPORT = { width: 1440, height: 900 };

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let sftpPort: number;
let ftpPort: number;
let openSession: any;

const PEOPLE = [
  { username: 'alice', password: 'Alice-Pass-2026', folders: { 'Projects/Website redesign': ['brief.pdf', 'homepage-v3.fig', 'copy-deck.docx'], 'Projects/Annual report': ['report-draft.docx', 'charts.xlsx'], Invoices: ['INV-1042.pdf', 'INV-1043.pdf'] } },
  { username: 'bob', password: 'Bob-Pass-2026', folders: { Backups: ['db-2026-12-01.sql.gz', 'db-2026-12-02.sql.gz'] } },
  { username: 'carol', password: 'Carol-Pass-2026', folders: { Photos: ['IMG_2031.jpg', 'IMG_2032.jpg', 'IMG_2033.jpg'] } },
  { username: 'scanner', password: 'Scanner-Pass-2026', folders: { Inbox: [] } },
];

function portIsFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.createServer().once('error', () => resolve(false)).listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
  });
}

/** A steady trickle of SFTP requests, so the live activity chart has a shape. */
async function trickle(ms: number): Promise<void> {
  const c = await sftpClient(sftpPort, 'alice', { password: PEOPLE[0].password });
  const end = Date.now() + ms;
  let i = 0;
  while (Date.now() < end) {
    await c.list('/Projects');
    if (i % 3 === 0) await c.get('/Invoices/INV-1043.pdf');
    if (i % 7 === 0) await c.stat('/missing-' + i).catch(() => undefined); // a few errors
    i++;
    await new Promise(r => setTimeout(r, 120 + 200 * Math.abs(Math.sin(i / 4))));
  }
  await c.end();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.mouse.move(0, VIEWPORT.height - 1); // no hover effects
  await page.waitForTimeout(400); // let charts and counters settle
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

test.beforeAll(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // The usual ports read better in the pictures; fall back to free ones if taken.
  sftpPort = (await portIsFree(2222)) ? 2222 : await getFreePort();
  ftpPort = (await portIsFree(2121)) ? 2121 : await getFreePort();
  srv = await seedAndStart('shots', (db, workDir) => {
    for (const l of db.getAllListeners()) db.deleteListener(l.id);
    const sftp = db.createListener({ name: 'Office SFTP', protocol: 'SFTP', bindingIp: '0.0.0.0', port: sftpPort, enabled: true, tlsMode: 'none' });
    const ftps = db.createListener({ name: 'Scanner FTP', protocol: 'FTP', bindingIp: '0.0.0.0', port: ftpPort, enabled: true, tlsMode: 'optional' });
    for (const p of PEOPLE) {
      const home = path.join(workDir, 'data', p.username);
      for (const [folder, files] of Object.entries(p.folders)) {
        fs.mkdirSync(path.join(home, folder), { recursive: true });
        for (const f of files) fs.writeFileSync(path.join(home, folder, f), crypto.randomBytes(20_000 + crypto.randomInt(400_000)));
      }
      const id = db.createUser({
        username: p.username, password: p.password, passwordEnabled: true, guiEnabled: false, portalEnabled: true,
        quotaBytes: p.username === 'alice' ? 5 * 1024 ** 3 : null,
      });
      const listener = p.username === 'scanner' ? ftps : sftp;
      db.subscribeUserToListener(id, listener);
      db.setPermission(allListenerPerms(id, listener));
      db.addVirtualPath(fullVirtualPath(id, '/', home));
    }
    // a group, so the Users panel shows what groups look like
    const staff = db.createGroup({ name: 'Office staff', description: 'Shared office folders' });
    db.setGroupMembers(staff, ['alice', 'bob', 'carol'].map(u => db.getUser(u).id));
    db.subscribeGroupToListener(staff, sftp);
    db.createShare({ token: crypto.randomBytes(16).toString('hex'), owner: 'alice', type: 'download', virtualPath: '/Projects/Annual report/report-draft.docx', expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(), maxDownloads: 10 });
    db.createShare({ token: crypto.randomBytes(16).toString('hex'), owner: 'alice', type: 'upload', virtualPath: '/Invoices', expiresAt: new Date(Date.now() + 30 * 864e5).toISOString() });
  });

  // Real traffic, so the dashboard, sessions and activity log have something to show.
  const alice = await sftpClient(sftpPort, 'alice', { password: PEOPLE[0].password });
  await alice.put(crypto.randomBytes(2_500_000), '/Projects/Website redesign/hero-video.mp4');
  await alice.get('/Invoices/INV-1042.pdf');
  await alice.list('/Projects');
  await alice.end();
  const bob = await sftpClient(sftpPort, 'bob', { password: PEOPLE[1].password });
  await bob.put(crypto.randomBytes(8_000_000), '/Backups/db-2026-12-05.sql.gz');
  await bob.end();
  await sftpClient(sftpPort, 'bob', { password: 'wrong-password' }).catch(() => undefined);
  const scanner = new ftp.Client();
  await scanner.access({ host: '127.0.0.1', port: ftpPort, user: 'scanner', password: PEOPLE[3].password });
  const { Readable } = require('stream');
  await scanner.uploadFrom(Readable.from(crypto.randomBytes(600_000)), '/Inbox/scan-0001.pdf');
  await scanner.uploadFrom(Readable.from(crypto.randomBytes(450_000)), '/Inbox/scan-0002.pdf');
  scanner.close();
  // One connection left open for the live sessions view.
  openSession = await sftpClient(sftpPort, 'carol', { password: PEOPLE[2].password });
  await openSession.list('/Photos');
});

test.afterAll(async () => {
  await openSession?.end().catch(() => undefined);
  await srv?.stop();
});

test('admin GUI', async ({ browser }) => {
  const { page } = await signInAdmin(browser, srv.baseURL);
  await page.setViewportSize(VIEWPORT);

  await openPanel(page, 'dashboard');
  await trickle(15_000);
  await shot(page, 'dashboard');

  await openPanel(page, 'listeners');
  await expect(page.locator('#listeners-list').getByText('Scanner FTP')).toBeVisible();
  await shot(page, 'listeners');

  await openPanel(page, 'users');
  await expect(page.locator('#users-table tbody tr', { hasText: 'alice' })).toBeVisible();
  await shot(page, 'users');

  await page.locator('#users-table tbody tr', { hasText: 'alice' }).getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#editUserModal')).toHaveClass(/active/);
  await shot(page, 'edit-user');
  await page.locator('#editUserModal .close-btn').click();

  await openPanel(page, 'sessions');
  await shot(page, 'sessions');

  await openPanel(page, 'activity');
  await shot(page, 'activity');

  await openPanel(page, 'dashboard');
  await trickle(15_000);
  await page.click('#themeBtn');
  await shot(page, 'dashboard-dark');
  await page.context().close();
});

test('file portal and share link', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: srv.baseURL, viewport: VIEWPORT });
  const page = await context.newPage();
  await page.goto('/files');
  await page.fill('#username', 'alice');
  await page.fill('#password', PEOPLE[0].password);
  await page.click('#loginBtn');
  await expect(page.locator('#filesView')).toBeVisible();
  await page.getByText('Projects', { exact: true }).first().click();
  await page.getByText('Website redesign', { exact: true }).first().click();
  await expect(page.getByText('hero-video.mp4')).toBeVisible();
  await shot(page, 'portal');

  const visitor = await browser.newContext({ baseURL: srv.baseURL, viewport: { width: 1100, height: 380 } });
  const shares: { url: string; type: string }[] = await (await page.request.get('/portal/api/shares')).json();
  const download = shares.find(s => s.type === 'download');
  expect(download).toBeTruthy();
  const vp = await visitor.newPage();
  await vp.goto(new URL(download!.url).pathname);
  await shot(vp, 'share-link');
  await visitor.close();
  await context.close();
});
