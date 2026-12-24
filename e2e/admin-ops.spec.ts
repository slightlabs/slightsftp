/**
 * Admin GUI, day-to-day operations: the dashboard, FTP / FTPS listeners,
 * user options (SSH keys, IP restriction, quota), webhooks, the recycle bin,
 * shared links and the activity-log tools. Everything is done by clicking in
 * a real browser against dist/web-only.js and checked with real clients.
 */
import { test, expect, Page } from '@playwright/test';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  openUserTab,
  DialogLog, RunningServer, allListenerPerms, fullVirtualPath, generateSshKeyPair, getFreePort, openPanel, seedAndStart,
  sftpCanLogin, sftpClient, signInAdmin, startRecorder, tableRow,
} from './helpers';

const ftp = require('basic-ftp');

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let sftpPort: number;
let carlHome: string;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];
const CARL = { password: 'Carl-Pass-1234' };

const userRow = (name: string) => page.locator('#users-table tbody tr', { has: page.locator('td:first-child', { hasText: new RegExp(`^${name}\\b`) }) });
const listenerCard = (name: string) => page.locator('#listeners-list .listener-card', { has: page.locator('h3', { hasText: new RegExp(`^${name}$`) }) });

async function sftpDo(fn: (c: any) => Promise<void>, user = 'carl', auth: any = CARL): Promise<void> {
  const client = await sftpClient(sftpPort, user, auth);
  try { await fn(client); } finally { await client.end(); }
}

/** Edit User → subscribe to a listener with all permissions and map "/" (all rights) to a folder. */
async function grantInGui(username: string, listenerName: string, folder: string): Promise<void> {
  await openPanel(page, 'users');
  await userRow(username).getByRole('button', { name: 'Edit' }).click();
  const modal = page.locator('#editUserModal');
  await expect(modal).toHaveClass(/active/);
  await openUserTab(page, 'Access');
  await modal.locator('label', { hasText: listenerName }).click();
  const box = modal.locator('#userListenersCheckboxes .checkbox-group', { hasText: listenerName }).locator('input[id^="listener-"]');
  const listenerId = await box.getAttribute('value');
  await modal.locator(`#permissions-${listenerId}`).getByRole('button', { name: 'Select All' }).click();
  if (!(await page.locator('#virtualPathsList').textContent())?.includes(folder)) {
    await openUserTab(page, 'Folders');
    await modal.getByRole('button', { name: 'Add Virtual Path' }).click();
    await page.fill('#vpVirtualPath', '/');
    await page.fill('#vpRealPath', folder);
    for (const id of ['#vpCanWrite', '#vpCanAppend', '#vpCanDelete', '#vpCanCreateDir', '#vpCanRename']) await page.check(id);
    await page.locator('#virtualPathForm').getByRole('button', { name: 'OK' }).click();
  }
  await modal.getByRole('button', { name: 'Update User' }).click();
  await expect(modal).not.toHaveClass(/active/);
}

test.beforeAll(async ({ browser }) => {
  sftpPort = await getFreePort();
  srv = await seedAndStart('ops', (db, workDir) => {
    carlHome = path.join(workDir, 'carl');
    fs.mkdirSync(carlHome);
    fs.writeFileSync(path.join(carlHome, 'report.txt'), 'quarterly report');
    const listenerId = db.createListener({ name: 'Main SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true, tlsMode: 'none' });
    const carl = db.createUser({ username: 'carl', password: CARL.password, passwordEnabled: true, guiEnabled: false, portalEnabled: true });
    db.subscribeUserToListener(carl, listenerId);
    db.setPermission(allListenerPerms(carl, listenerId));
    db.addVirtualPath(fullVirtualPath(carl, '/', carlHome));
  });
  ({ page, dialogs, errors } = await signInAdmin(browser, srv.baseURL));
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test.describe('dashboard', () => {
  test('shows users, running listeners, live sessions and recent activity', async () => {
    await openPanel(page, 'dashboard');
    await expect(page.locator('#totalUsersCount')).toHaveText('2');
    await expect(page.locator('#active-listeners')).toContainText('Main SFTP');
    await expect(page.locator('#active-listeners')).toContainText(`127.0.0.1:${sftpPort}`);
    await expect(page.locator('#server-overview')).toContainText('Running');

    const client = await sftpClient(sftpPort, 'carl', CARL);
    try {
      await client.get('/report.txt');
      await expect(page.locator('#activeSessionsCount')).toHaveText('1', { timeout: 15_000 });
      await expect(page.locator('#activeUsersCount')).toHaveText('1');
      await expect(page.locator('#dashboard-activity')).toContainText('carl', { timeout: 15_000 });
    } finally {
      await client.end();
    }
    await expect(page.locator('#activeSessionsCount')).toHaveText('0', { timeout: 15_000 });
  });
});

test.describe('FTP and FTPS listeners', () => {
  let ftpPort: number;
  let ftpsPort: number;

  test('an FTP listener added in the GUI serves the user over plain FTP', async () => {
    ftpPort = await getFreePort();
    await openPanel(page, 'listeners');
    await page.getByRole('button', { name: 'Add Listener' }).click();
    const form = page.locator('#addListenerForm');
    await form.locator('[name=name]').fill('Office FTP');
    await form.locator('[name=protocol]').selectOption('FTP');
    await expect(form.locator('[name=tlsMode]')).toBeVisible();
    await form.locator('[name=bindingIp]').fill('127.0.0.1');
    await form.locator('[name=port]').fill(String(ftpPort));
    await form.getByRole('button', { name: 'Create Listener' }).click();
    await expect(page.locator('#addListenerModal')).not.toHaveClass(/active/);
    await expect(listenerCard('Office FTP')).toContainText('Running');
    await expect(listenerCard('Office FTP')).toContainText('Protocol: FTP');

    await grantInGui('carl', 'Office FTP', carlHome);
    const client = new ftp.Client(5000);
    try {
      await client.access({ host: '127.0.0.1', port: ftpPort, user: 'carl', password: CARL.password });
      expect((await client.list('/')).map((f: any) => f.name)).toContain('report.txt');
    } finally {
      client.close();
    }
  });

  test('an FTPS-required listener refuses plain logins and accepts TLS', async () => {
    ftpsPort = await getFreePort();
    await openPanel(page, 'listeners');
    await page.getByRole('button', { name: 'Add Listener' }).click();
    const form = page.locator('#addListenerForm');
    await form.locator('[name=name]').fill('Secure FTP');
    await form.locator('[name=protocol]').selectOption('FTP');
    await form.locator('[name=bindingIp]').fill('127.0.0.1');
    await form.locator('[name=port]').fill(String(ftpsPort));
    await form.locator('[name=tlsMode]').selectOption('required');
    await form.getByRole('button', { name: 'Create Listener' }).click();
    await expect(listenerCard('Secure FTP')).toContainText('FTPS (TLS required)');
    await expect(listenerCard('Secure FTP')).toContainText('Running');
    await grantInGui('carl', 'Secure FTP', carlHome);

    const plain = new ftp.Client(5000);
    await expect(plain.access({ host: '127.0.0.1', port: ftpsPort, user: 'carl', password: CARL.password })).rejects.toThrow();
    plain.close();
    const secure = new ftp.Client(5000);
    try {
      await secure.access({ host: '127.0.0.1', port: ftpsPort, user: 'carl', password: CARL.password, secure: true, secureOptions: { rejectUnauthorized: false } });
      expect((await secure.list('/')).map((f: any) => f.name)).toContain('report.txt');
    } finally {
      secure.close();
    }
  });

  test('the SFTP listener card shows the host key fingerprints', async () => {
    await openPanel(page, 'listeners');
    await expect(listenerCard('Main SFTP')).toContainText(/Host key \(Ed25519\):\s*SHA256:.*Host key \(RSA\):\s*SHA256:/s);
  });

  test('Edit on the web GUI server: Cancel leaves it alone; Save keeps the settings for the next start', async () => {
    await listenerCard('Web GUI Server').getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#editWebPortModal')).toHaveClass(/active/);
    // a browser cannot move the server it is served by: no port field, and the note says so
    await expect(page.locator('#webServerPort')).toBeHidden();
    await expect(page.locator('#editWebPortModal')).toContainText('after you restart the server');
    await page.locator('#editWebPortModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#editWebPortModal')).not.toHaveClass(/active/);

    // a slow answer with the saved address must not overwrite what is typed
    let answered = false;
    await page.route('**/api/settings/webBindAddress', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
      answered = true;
    }, { times: 1 });
    await listenerCard('Web GUI Server').getByRole('button', { name: 'Edit' }).click();
    await page.fill('#webServerBind', '127.0.0.1');
    await expect.poll(() => answered).toBe(true);
    await page.waitForTimeout(300);
    await expect(page.locator('#webServerBind')).toHaveValue('127.0.0.1');
    const since = dialogs.mark();
    await page.locator('#editWebPortForm button[type="submit"]').click();
    await dialogs.waitFor(/Restart the server to apply/, { since });
    await expect(page.locator('#editWebPortModal')).not.toHaveClass(/active/);
    await listenerCard('Web GUI Server').getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#webServerBind')).toHaveValue('127.0.0.1');
    await page.locator('#editWebPortModal').getByRole('button', { name: 'Cancel' }).click();
  });

  test('Delete removes a listener after confirming', async () => {
    dialogs.dismissNext = true;
    await listenerCard('Secure FTP').getByRole('button', { name: 'Delete' }).click();
    await dialogs.waitFor(/delete this listener/);
    await expect(listenerCard('Secure FTP')).toBeVisible();
    await listenerCard('Secure FTP').getByRole('button', { name: 'Delete' }).click();
    await expect(listenerCard('Secure FTP')).toHaveCount(0);
    const client = new ftp.Client(2000);
    await expect(client.access({ host: '127.0.0.1', port: ftpsPort, user: 'carl', password: CARL.password, secure: true, secureOptions: { rejectUnauthorized: false } })).rejects.toThrow();
    client.close();
  });
});

test.describe('user options', () => {
  test('a key-only user signs in with the SSH key from Add User, not with a password', async () => {
    const keys = generateSshKeyPair();
    await openPanel(page, 'users');
    await page.getByRole('button', { name: 'Add User' }).click();
    const form = page.locator('#addUserForm');
    await form.locator('[name=username]').fill('kim');
    await form.locator('[name=password]').fill('Kim-Pass-12345');
    await form.locator('[name=passwordEnabled]').uncheck();
    await form.locator('[name=publicKey]').fill(`${keys.public} kim@laptop`);
    await form.getByRole('button', { name: 'Create User' }).click();
    await expect(page.locator('#addUserModal')).not.toHaveClass(/active/);
    await expect(userRow('kim').locator('td').nth(1)).toHaveText('✗');
    await expect(userRow('kim').locator('td').nth(2)).toHaveText('✓');

    const kimHome = path.join(srv.workDir, 'kim');
    fs.mkdirSync(kimHome);
    await grantInGui('kim', 'Main SFTP', kimHome);
    expect(await sftpCanLogin(sftpPort, 'kim', { privateKey: keys.private })).toBe(true);
    expect(await sftpCanLogin(sftpPort, 'kim', { password: 'Kim-Pass-12345' })).toBe(false);
  });

  test('an IP restriction refuses sign-ins from other addresses', async () => {
    await userRow('carl').getByRole('button', { name: 'Edit' }).click();
    const form = page.locator('#editUserForm');
    await form.locator('[name=allowedIps]').fill('203.0.113.7');
    await page.locator('#editUserModal').getByRole('button', { name: 'Update User' }).click();
    await expect(userRow('carl')).toContainText('IP limited');
    expect(await sftpCanLogin(sftpPort, 'carl', CARL)).toBe(false);

    await userRow('carl').getByRole('button', { name: 'Edit' }).click();
    await form.locator('[name=allowedIps]').fill('127.0.0.1, 10.0.0.0/8');
    await page.locator('#editUserModal').getByRole('button', { name: 'Update User' }).click();
    await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);
    expect(await sftpCanLogin(sftpPort, 'carl', CARL)).toBe(true);
  });

  test('a storage quota stops uploads beyond it and Edit User shows the usage', async () => {
    await userRow('carl').getByRole('button', { name: 'Edit' }).click();
    const form = page.locator('#editUserForm');
    await openUserTab(page, 'Limits');
    await form.locator('[name=quotaMb]').fill('1');
    await page.locator('#editUserModal').getByRole('button', { name: 'Update User' }).click();
    await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);

    // ssh2-sftp-client's put() does not report refused writes, so check what the server kept
    await sftpDo(async c => {
      await c.put(Buffer.alloc(300 * 1024, 1), '/small.bin');
      await c.put(Buffer.alloc(2 * 1024 * 1024, 2), '/big.bin').catch(() => undefined);
    });
    expect(fs.statSync(path.join(carlHome, 'small.bin')).size).toBe(300 * 1024);
    expect(fs.statSync(path.join(carlHome, 'big.bin')).size).toBeLessThanOrEqual(1024 * 1024);
    await openPanel(page, 'activity');
    await expect(page.locator('#full-activity-log')).toContainText('WRITE_DENIED (quota exceeded)');
    await openPanel(page, 'users');

    await userRow('carl').getByRole('button', { name: 'Edit' }).click();
    await openUserTab(page, 'Limits');
    await expect(form.locator('.quota-usage')).toContainText(/KB|MB/);
    await form.locator('[name=quotaMb]').fill('');
    await page.locator('#editUserModal').getByRole('button', { name: 'Update User' }).click();
    await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);
    await sftpDo(async c => { await c.delete('/small.bin'); if (await c.exists('/big.bin')) await c.delete('/big.bin'); });
  });
});

test.describe('webhooks', () => {
  test('a signed JSON webhook gets test and upload events, can be paused, and deleted', async () => {
    const hook = await startRecorder();
    try {
      await openPanel(page, 'webhooks');
      await expect(page.locator('#webhooks-table')).toContainText('No webhooks yet');
      await page.getByRole('button', { name: 'Add Webhook' }).click();
      const form = page.locator('#addWebhookForm');
      await form.locator('[name=name]').fill('Uploads to CI');
      await form.locator('[name=url]').fill(hook.url);
      await expect(form.locator('#wh-upload')).toBeChecked();
      await form.locator('label[for="wh-delete"]').click();
      await form.locator('[name=usernameFilter]').fill('carl');
      await form.locator('[name=format]').selectOption('json');
      await form.locator('[name=secret]').fill('hook-secret');
      await form.getByRole('button', { name: 'Create Webhook' }).click();
      await expect(page.locator('#addWebhookModal')).not.toHaveClass(/active/);

      const row = tableRow(page, '#webhooks-table', 'Uploads to CI');
      await expect(row).toContainText('Upload, Delete');
      await expect(row).toContainText('user carl');
      await row.getByRole('button', { name: 'Test' }).click();
      await dialogs.waitFor(/Test event delivered \(HTTP 200\)/);
      expect(JSON.parse(hook.requests[0].body).event).toBe('test');

      await sftpDo(async c => { await c.put(Buffer.from('new file'), '/hooked.txt'); });
      await expect.poll(() => hook.requests.length).toBe(2);
      const delivery = hook.requests[1];
      expect(JSON.parse(delivery.body)).toMatchObject({ event: 'upload', username: 'carl', path: '/hooked.txt' });
      const expected = 'sha256=' + crypto.createHmac('sha256', 'hook-secret').update(delivery.body).digest('hex');
      expect(delivery.headers['x-slightsftp-signature']).toBe(expected);
      await openPanel(page, 'dashboard');
      await openPanel(page, 'webhooks');
      await expect(row.locator('td').nth(3)).not.toHaveText('—');

      // paused: no more deliveries
      await row.locator('input[type=checkbox]').uncheck();
      await expect(row.locator('input[type=checkbox]')).not.toBeChecked();
      await sftpDo(async c => { await c.put(Buffer.from('quiet'), '/quiet.txt'); });
      await page.waitForTimeout(1000);
      expect(hook.requests).toHaveLength(2);

      await row.getByRole('button', { name: 'Delete' }).click();
      await expect(page.locator('#webhooks-table')).toContainText('No webhooks yet');
    } finally {
      await hook.close();
    }
  });
});

test.describe('automatic actions', () => {
  test('an uploaded file is moved by a rule made in the GUI; a clean-up rule is previewed, run, edited and deleted', async () => {
    await openPanel(page, 'automations');
    await expect(page.locator('#automations-table')).toContainText('No automatic actions yet');
    await page.getByRole('button', { name: 'Add Action' }).click();
    const form = page.locator('#automationForm');
    await expect(form.locator('#au-days')).toBeHidden();
    await form.getByLabel('Name', { exact: true }).fill('Sort CSV');
    await form.getByLabel('Only for user (optional)').fill('carl');
    await form.getByLabel('Only in folder (optional)').fill('/drop');
    await form.getByLabel('Only file names like (optional)').fill('*.csv');
    await form.getByLabel('Target folder', { exact: true }).fill('/drop');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#automationResult')).toContainText('must be a different folder');
    await form.getByLabel('Target folder', { exact: true }).fill('/sorted/{user}');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#automationModal')).not.toHaveClass(/active/);
    const sort = tableRow(page, '#automations-table', 'Sort CSV');
    await expect(sort).toContainText('Move uploaded files in /drop named *.csv to /sorted/{user}; user carl');

    // as WinSCP does it: a temporary name first
    await sftpDo(async c => {
      await c.mkdir('/drop');
      await c.put(Buffer.from('a;b'), '/drop/data.csv.filepart');
      await c.rename('/drop/data.csv.filepart', '/drop/data.csv');
      await c.put(Buffer.from('stays'), '/drop/note.txt');
    });
    const moved = path.join(carlHome, 'sorted', 'carl', 'data.csv');
    await expect.poll(() => fs.existsSync(moved), { timeout: 30_000 }).toBe(true);
    expect(fs.readFileSync(moved, 'utf8')).toBe('a;b');
    expect(fs.readdirSync(path.join(carlHome, 'drop'))).toEqual(['note.txt']);
    await openPanel(page, 'dashboard');
    await openPanel(page, 'automations');
    await expect(sort).toContainText('ok: moved /drop/data.csv to /sorted/carl/data.csv');

    await page.getByRole('button', { name: 'Add Action' }).click();
    await form.getByLabel('What to do').selectOption('schedule:delete');
    await expect(form.getByLabel('Target folder', { exact: true })).toBeHidden();
    await form.getByLabel('In folder', { exact: true }).fill('/drop');
    await form.getByLabel('Files not changed for (days)').fill('1');
    await form.getByRole('button', { name: 'Preview' }).click();
    await expect(page.locator('#automationResult')).toHaveText('Nothing would be deleted now.');
    await form.getByLabel('Name', { exact: true }).fill('Tidy up');
    await form.getByRole('button', { name: 'Save' }).click();
    const tidy = tableRow(page, '#automations-table', 'Tidy up');
    await expect(tidy).toContainText('next:');
    await tidy.getByRole('button', { name: 'Run now' }).click();
    await dialogs.waitFor(/"Tidy up": ok: 0 files deleted/);
    expect(fs.existsSync(path.join(carlHome, 'drop', 'note.txt'))).toBe(true); // too new

    await tidy.getByRole('button', { name: 'Edit' }).click();
    await expect(form.getByLabel('Files not changed for (days)')).toHaveValue('1');
    await form.getByLabel('Files not changed for (days)').fill('45');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(tidy).toContainText('not changed for 45 days');
    for (const row of [tidy, sort]) await row.getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('#automations-table')).toContainText('No automatic actions yet');
  });
});

test.describe('recycle bin', () => {
  test('files deleted over SFTP can be restored, deleted forever, or emptied; it can be switched off', async () => {
    await sftpDo(async c => { await c.delete('/hooked.txt'); });
    await openPanel(page, 'trash');
    const item = tableRow(page, '#trash-table', '/hooked.txt');
    await expect(item).toContainText('carl');
    await item.getByRole('button', { name: 'Restore' }).click();
    await expect(item).toHaveCount(0);
    expect(fs.readFileSync(path.join(carlHome, 'hooked.txt'), 'utf8')).toBe('new file');

    await sftpDo(async c => { await c.delete('/hooked.txt'); });
    await openPanel(page, 'dashboard');
    await openPanel(page, 'trash');
    await item.getByRole('button', { name: 'Delete forever' }).click();
    await expect(item).toHaveCount(0);
    expect(fs.existsSync(path.join(carlHome, 'hooked.txt'))).toBe(false);

    await sftpDo(async c => { await c.delete('/quiet.txt'); await c.put(Buffer.from('x'), '/tmp1.txt'); await c.delete('/tmp1.txt'); });
    await openPanel(page, 'dashboard');
    await openPanel(page, 'trash');
    await expect(tableRow(page, '#trash-table', '/tmp1.txt')).toBeVisible();
    const inBin = await page.locator('#trash-table tr').count(); // includes earlier tests' deletes
    expect(inBin).toBeGreaterThanOrEqual(2);
    await page.locator('#trash').getByRole('button', { name: 'Empty' }).click();
    await dialogs.waitFor(new RegExp(`Deleted ${inBin} item\\(s\\)`));
    await expect(page.locator('#trash-table')).toContainText('The recycle bin is empty');

    const settings = page.locator('#trashSettingsForm');
    await settings.locator('[name=retentionDays]').fill('14');
    await settings.locator('label[for="trashEnabled"]').click();
    await settings.getByRole('button', { name: 'Save' }).click();
    await page.reload();
    await openPanel(page, 'trash');
    await expect(settings.locator('[name=enabled]')).not.toBeChecked();
    await expect(settings.locator('[name=retentionDays]')).toHaveValue('14');
    await sftpDo(async c => { await c.put(Buffer.from('gone'), '/gone.txt'); await c.delete('/gone.txt'); });
    await openPanel(page, 'dashboard');
    await openPanel(page, 'trash');
    await expect(page.locator('#trash-table')).toContainText('The recycle bin is empty');

    await settings.locator('[name=enabled]').check();
    await settings.getByRole('button', { name: 'Save' }).click();
    await expect(settings.locator('[name=enabled]')).toBeChecked();
  });
});

test.describe('shared links', () => {
  test('links users made in the portal are listed and Revoke disables them', async ({ browser }) => {
    const portal = await browser.newContext({ baseURL: srv.baseURL });
    const login = await portal.request.post('/portal/api/login', { data: { username: 'carl', password: CARL.password } });
    expect(login.ok()).toBe(true);
    const created = await (await portal.request.post('/portal/api/shares', { data: { path: '/report.txt', maxDownloads: 5 } })).json();
    expect(created.url).toMatch(/\/s\//);

    await openPanel(page, 'shares');
    const row = tableRow(page, '#shares-table', '/report.txt');
    await expect(row).toContainText('carl');
    await expect(row).toContainText('Download');
    await expect(row).toContainText('0 / 5');
    await expect(row).toContainText('active');

    await row.getByRole('button', { name: 'Revoke' }).click();
    await expect(row).toContainText('revoked');
    await expect(row.getByRole('button', { name: 'Revoke' })).toHaveCount(0);

    const visitor = await portal.newPage();
    await visitor.goto(created.url);
    await expect(visitor.locator('#errorTitle')).toHaveText('Link unavailable');
    await portal.close();
  });
});

test.describe('activity log tools', () => {
  test('Save downloads the log as CSV and Copy puts it on the clipboard', async () => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.baseURL });
    await openPanel(page, 'activity');
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^activity-log-\d{4}-\d\d-\d\d\.csv$/);
    const csv = fs.readFileSync((await download.path())!, 'utf8');
    expect(csv.split('\n')[0]).toBe('Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256');
    expect(csv).toMatch(/"carl","UPLOAD","\/hooked\.txt"/);
    // (no message: the browser shows the download itself)

    await page.getByRole('button', { name: 'Copy' }).click();
    await dialogs.waitFor(/copied to clipboard/);
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toMatch(/\[Main SFTP\] carl: UPLOAD \/hooked\.txt/);
  });

  test('Settings changes the retention period and Cleanup Now runs it', async () => {
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.locator('#logSettingsModal')).toHaveClass(/active/);
    await expect(page.locator('#logRetentionDays')).toHaveValue('30');
    await expect(page.locator('#oldLogsStatus')).toContainText('Found 0 log(s)');
    await page.fill('#logRetentionDays', '7');
    await page.locator('#logSettingsForm').getByRole('button', { name: 'Save Settings' }).click();
    await dialogs.waitFor(/retention period updated to 7 days/);
    await expect(page.locator('#logRetentionDisplay')).toHaveText('7');

    await page.getByRole('button', { name: 'Settings' }).click();
    await page.locator('#logSettingsForm').getByRole('button', { name: 'Cleanup Now' }).click();
    await dialogs.waitFor(/Deleted 0 old activity log entries/);
  });

  test('Clear by Date and Clear All delete entries after confirming', async () => {
    const before = Number(await page.locator('#activityCount').textContent());
    expect(before).toBeGreaterThan(5);

    // a date in the past keeps everything
    await page.getByRole('button', { name: 'Clear by Date' }).click();
    await expect(page.locator('#clearActivityModal')).toHaveClass(/active/);
    await page.locator('#clearActivityForm').getByRole('button', { name: 'Clear Logs' }).click();
    await dialogs.waitFor(/Deleted 0 activity log entries/);

    // cancelling Clear All keeps everything too
    dialogs.dismissNext = true;
    await page.getByRole('button', { name: 'Clear All' }).click();
    await dialogs.waitFor(/delete ALL activity logs/);
    await expect(page.locator('#activityCount')).not.toHaveText('0');

    const since = dialogs.mark();
    await page.getByRole('button', { name: 'Clear All' }).click();
    const message = await dialogs.waitFor(/Deleted \d+ activity log entries\.$/, { since });
    expect(Number(message.match(/Deleted (\d+)/)![1])).toBeGreaterThanOrEqual(before);
    await expect.poll(async () => Number(await page.locator('#activityCount').textContent())).toBeLessThanOrEqual(2);
  });
});
