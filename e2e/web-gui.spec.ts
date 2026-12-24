/**
 * Web GUI end-to-end: a real Chromium browser drives the real web GUI served by
 * the real `dist/web-only.js` entrypoint. Everything an admin does is done by
 * clicking through the UI; the result is then proven with real SFTP clients.
 */
import { test, expect, Page, Dialog } from '@playwright/test';
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { generateSshKeyPair, getFreePort, makeTempDir, openUserTab, startWebOnlyServer, stopProcess } from './helpers';

const SftpClient = require('ssh2-sftp-client');

test.describe.configure({ mode: 'serial' });

let workDir: string;
let ftpRoot: string;
let server: ChildProcess;
let webPort: number;
let sftpPort: number;
let page: Page;
const dialogs: string[] = [];

const sftp = async (port = sftpPort, username = 'webuser', password = 'Web#Pass1') => {
  const client = new SftpClient();
  await client.connect({ host: '127.0.0.1', port, username, password, readyTimeout: 5000, retries: 0 });
  return client;
};

const nav = (panel: string) => page.locator(`.sidebar-item[data-panel="${panel}"]`).click();
const card = (name: string) => page.locator('#listeners-list .listener-card', { has: page.locator('h3', { hasText: new RegExp(`^${name}$`) }) });
const userRow = (name: string) => page.locator('#users-table tbody tr', { has: page.locator('td:first-child', { hasText: new RegExp(`^${name}$`) }) });

test.beforeAll(async ({ browser }) => {
  workDir = makeTempDir('web');
  ftpRoot = path.join(workDir, 'files');
  fs.mkdirSync(ftpRoot);
  fs.writeFileSync(path.join(ftpRoot, 'readme.txt'), 'served by slightsftp');
  [webPort, sftpPort] = [await getFreePort(), await getFreePort()];
  server = await startWebOnlyServer(workDir, webPort);

  const context = await browser.newContext({ acceptDownloads: true, baseURL: `http://127.0.0.1:${webPort}` });
  page = await context.newPage();
  page.on('dialog', async (d: Dialog) => { dialogs.push(d.message()); await d.accept(); });
  page.on('pageerror', err => { throw err; });
});

test.afterAll(async () => {
  await page?.context().close();
  await stopProcess(server);
  fs.rmSync(workDir, { recursive: true, force: true });
});

test('unauthenticated visitors are sent to the login page', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator('#loginForm')).toBeVisible();
});

test('a wrong password shows an error and keeps the user on the login page', async () => {
  await page.fill('#username', 'admin');
  await page.fill('#password', 'not-the-password');
  await page.click('#loginBtn');
  await expect(page.locator('#errorMessage')).toHaveText('Invalid credentials');
  await expect(page.locator('#password')).toHaveValue('');
  await expect(page).toHaveURL(/\/login$/);
});

test('the first admin must choose a new password, then lands on the dashboard', async () => {
  await page.fill('#username', 'admin');
  // a fresh install generates the password (no more admin123)
  const initialPassword = fs.readFileSync(path.join(workDir, 'initial-admin-password.txt'), 'utf8').trim();
  await page.fill('#password', initialPassword);
  await page.click('#loginBtn');
  await expect(page.locator('#changePasswordForm')).toBeVisible();
  await expect(page.locator('#loginForm')).toBeHidden();

  await page.fill('#newPassword', 'admin123');
  await page.fill('#confirmPassword', 'admin123');
  await page.click('#changePasswordBtn');
  await expect(page.locator('#errorMessage')).toContainText('other than the default');

  await page.fill('#newPassword', 'Br0wser-Admin!');
  await page.fill('#confirmPassword', 'Br0wser-Admin!');
  await page.click('#changePasswordBtn');
  await expect(page).toHaveURL(`http://127.0.0.1:${webPort}/`);
  // first run: the setup wizard greets the admin; these tests set things up by hand
  await expect(page.locator('#setupWizard')).toHaveClass(/active/);
  await page.locator('#setupStep1').getByRole('button', { name: 'Skip' }).click();
  await expect(page.locator('#setupWizard')).not.toHaveClass(/active/);
  await expect(page.locator('#currentUser')).toHaveText('admin');
  await expect(page.locator('#totalUsersCount')).toHaveText('1');
  await expect(page.locator('#server-overview')).toContainText('Total Listeners');
});

test('the dashboard follows the system dark mode and can be switched', async () => {
  const bodyBg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.emulateMedia({ colorScheme: 'light' });
  expect(await bodyBg()).toBe('rgb(244, 246, 251)');
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await bodyBg()).toBe('rgb(18, 20, 26)');
  await page.click('#themeBtn'); // dark (explicit)
  await page.click('#themeBtn'); // light (explicit) wins over the system setting
  expect(await bodyBg()).toBe('rgb(244, 246, 251)');
  await page.reload();
  expect(await bodyBg()).toBe('rgb(244, 246, 251)'); // remembered
  await page.click('#themeBtn'); // back to system
  expect(await bodyBg()).toBe('rgb(18, 20, 26)');
  // Section headings and listener names stay readable on the dark cards.
  const headingColors = await page.evaluate(() =>
    [...document.querySelectorAll('.card h2, .listener-card h3')]
      .filter(el => (el as HTMLElement).offsetParent)
      .map(el => getComputedStyle(el).color));
  expect(headingColors.length).toBeGreaterThan(0);
  expect(new Set(headingColors)).toEqual(new Set(['rgb(230, 232, 238)']));
  await page.emulateMedia({ colorScheme: 'light' });
});

test('Help & feedback opens the GitHub forms in a new tab with version and setup filled in', async () => {
  const requests: { url: string; referer?: string }[] = [];
  await page.context().route('https://github.com/**', async route => {
    requests.push({ url: route.request().url(), referer: (await route.request().allHeaders()).referer });
    await route.fulfill({ contentType: 'text/html', body: '<title>stub</title>' });
  });
  await page.click('#helpBtn');
  await expect(page.locator('#helpModal')).toHaveClass(/active/);
  const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  await expect(page.locator('#helpInfo')).toContainText(`${version} (`);

  const [tab] = await Promise.all([page.context().waitForEvent('page'), page.click('#helpBug')]);
  await tab.waitForLoadState();
  const opened = new URL(requests[0].url);
  expect(opened.pathname).toBe('/slightlabs/slightsftp/issues/new');
  expect(opened.searchParams.get('template')).toBe('bug_report.yml');
  expect(opened.searchParams.get('version')).toContain(version);
  expect(opened.searchParams.get('deployment')).toBeTruthy();
  expect(requests[0].referer).toBeUndefined(); // the server's address is not passed on
  await tab.close();
  await page.context().unroute('https://github.com/**');

  await page.keyboard.press('Escape');
  await expect(page.locator('#helpModal')).not.toHaveClass(/active/);
});

test('admin creates an SFTP listener from the Listeners panel', async () => {
  await nav('listeners');
  await expect(card('Web GUI Server')).toContainText('Running');
  await expect(card('Web GUI Server').getByRole('button', { name: 'Stop' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Add Listener' }).click();
  const form = page.locator('#addListenerForm');
  await form.locator('[name=name]').fill('Browser SFTP');
  await form.locator('[name=protocol]').selectOption('SFTP');
  await form.locator('[name=bindingIp]').fill('127.0.0.1');
  await form.locator('[name=port]').fill(String(sftpPort));
  await form.getByRole('button', { name: 'Create Listener' }).click();

  await expect(page.locator('#addListenerModal')).not.toHaveClass(/active/);
  await expect(card('Browser SFTP')).toContainText(`127.0.0.1:${sftpPort}`);
  await page.reload();
  await nav('listeners');
  await expect(card('Browser SFTP')).toContainText('Running');
});

test('admin creates a user from the Users panel', async () => {
  await nav('users');
  await page.getByRole('button', { name: 'Add User' }).click();
  const form = page.locator('#addUserForm');
  await form.locator('[name=username]').fill('webuser');
  await form.locator('[name=password]').fill('Web#Pass1');
  await form.getByRole('button', { name: 'Create User' }).click();
  await expect(userRow('webuser')).toBeVisible();
  await expect(userRow('admin').getByRole('button', { name: 'Delete' })).toHaveCount(0);
});

test('admin grants the user a listener, permissions and a virtual path via Edit User', async () => {
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  const modal = page.locator('#editUserModal');
  await expect(modal).toHaveClass(/active/);

  await openUserTab(page, 'Access');
  const listenerBox = modal.locator('label', { hasText: 'Browser SFTP' });
  await listenerBox.click();
  const listenerId = await modal.locator('input[id^="listener-"]:checked').getAttribute('value');
  const perms = modal.locator(`#permissions-${listenerId}`);
  await expect(perms).toBeVisible();
  await perms.getByRole('button', { name: 'Select All' }).click();

  await openUserTab(page, 'Folders');
  await modal.getByRole('button', { name: 'Add Virtual Path' }).click();
  await page.fill('#vpVirtualPath', '/');
  await page.fill('#vpRealPath', ftpRoot);
  await page.check('#vpCanDelete');
  await page.check('#vpCanCreateDir');
  await page.check('#vpCanRename');
  await page.locator('#virtualPathForm').getByRole('button', { name: 'OK' }).click();
  await expect(page.locator('#virtualPathsList')).toContainText(ftpRoot);

  await modal.getByRole('button', { name: 'Update User' }).click();
  await expect(modal).not.toHaveClass(/active/);

  // Re-open: everything must have been persisted on the server
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  await expect(modal.locator(`#listener-${listenerId}`)).toBeChecked();
  await expect(modal.locator(`#perm-${listenerId}-canDelete`)).toBeChecked();
  await expect(page.locator('#virtualPathsList')).toContainText(ftpRoot);
  await modal.locator('.close-btn').click();
});

test('the GUI-provisioned user can really use SFTP', async () => {
  const client = await sftp();
  try {
    expect((await client.get('/readme.txt')).toString()).toBe('served by slightsftp');
    await client.put(Buffer.from('uploaded through sftp'), '/from-client.txt');
    await client.mkdir('/reports');
    await client.rename('/from-client.txt', '/reports/from-client.txt');
  } finally {
    await client.end();
  }
  expect(fs.readFileSync(path.join(ftpRoot, 'reports', 'from-client.txt'), 'utf8')).toBe('uploaded through sftp');
});

test('Active Sessions shows a live connection and Disconnect drops it', async () => {
  const client = await sftp();
  const closed = new Promise(resolve => client.client.once('close', resolve));
  try {
    await nav('sessions');
    const row = page.locator('#sessions-table tr', { hasText: 'webuser' });
    await expect(row).toContainText('Browser SFTP');
    await expect(row).toContainText('127.0.0.1');

    dialogs.length = 0;
    await row.getByRole('button', { name: 'Disconnect' }).click();
    await closed;
    // the confirmation alert is shown after the API call returns, which can trail the socket close
    await expect.poll(() => dialogs).toEqual(expect.arrayContaining([expect.stringContaining('disconnect user "webuser"'), 'User "webuser" has been disconnected.']));
    await expect(page.locator('#sessions-table')).toContainText('No active sessions');
  } finally {
    await client.end().catch(() => undefined);
  }
});

test('Files panel browses the user\'s tree and downloads a file', async () => {
  await nav('files');
  await page.selectOption('#fileBrowserUser', 'webuser');
  const item = (name: string) => page.locator('#fileList .file-item', { has: page.locator('.file-name', { hasText: new RegExp(`^${name}$`) }) });
  await expect(item('readme.txt')).toBeVisible();

  await item('reports').getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('#fileBreadcrumb')).toContainText('reports');
  const downloadPromise = page.waitForEvent('download');
  await item('from-client.txt').getByRole('button', { name: 'Download' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('from-client.txt');
  expect(fs.readFileSync((await download.path())!, 'utf8')).toBe('uploaded through sftp');

  await page.locator('#fileBreadcrumb .breadcrumb-item').first().click();
  await expect(item('readme.txt')).toBeVisible();
});

test('hostile file names uploaded over SFTP cannot inject markup into the GUI', async () => {
  const evil = '<img src=x onerror="alert(document.cookie)">.txt';
  const client = await sftp();
  try {
    await client.put(Buffer.from('x'), `/${evil}`);
  } finally {
    await client.end();
  }
  dialogs.length = 0;
  await nav('files');
  await page.selectOption('#fileBrowserUser', 'webuser');
  await expect(page.locator('#fileList .file-name', { hasText: evil })).toBeVisible();
  await nav('activity');
  await expect(page.locator('#full-activity-log')).toContainText(evil);
  await nav('dashboard');
  await expect(page.locator('#dashboard-activity')).toContainText('webuser');
  expect(await page.locator('#fileList img, #full-activity-log img, #dashboard-activity img').count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test('Activity Log shows server events and its settings can be changed', async () => {
  await nav('activity');
  await expect(page.locator('#full-activity-log')).toContainText('webuser');
  expect(Number(await page.locator('#activityCount').textContent())).toBeGreaterThan(5);

  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.locator('#oldLogsStatus')).toContainText('older than 30 days');
  await page.fill('#logRetentionDays', '60');
  await page.locator('#logSettingsForm').getByRole('button', { name: 'Save Settings' }).click();
  await expect(page.locator('#logRetentionDisplay')).toHaveText('60');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save' }).click();
  const csv = fs.readFileSync((await (await downloadPromise).path())!, 'utf8');
  expect(csv.split('\n')[0]).toBe('Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256');
  expect(csv).toContain('webuser');
});

test('"Also apply to subfolders" switched off in the GUI is enforced over SFTP', async () => {
  await nav('users');
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  const modal = page.locator('#editUserModal');
  await expect(page.locator('#editUserTitle')).toHaveText('Edit User: webuser');
  await openUserTab(page, 'Folders');
  await page.locator('#virtualPathsList').getByRole('button', { name: 'Edit' }).click();
  // clicking the label text toggles the box
  await expect(page.locator('#vpApplyToSubdirs')).toBeChecked();
  await page.locator('label[for="vpApplyToSubdirs"]').click();
  await expect(page.locator('#vpApplyToSubdirs')).not.toBeChecked();
  await page.locator('#virtualPathForm').getByRole('button', { name: 'OK' }).click();
  await expect(page.locator('#virtualPathsList')).toContainText('this folder only');
  await modal.getByRole('button', { name: 'Update User' }).click();
  await expect(modal).not.toHaveClass(/active/);

  const client = await sftp();
  try {
    expect((await client.get('/readme.txt')).toString()).toBe('served by slightsftp');
    await expect(client.list('/reports')).rejects.toThrow(/denied/i);
    await expect(client.get('/reports/from-client.txt')).rejects.toThrow(/denied/i);
  } finally {
    await client.end();
  }

  // switch it back on
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  await openUserTab(page, 'Folders');
  await page.locator('#virtualPathsList').getByRole('button', { name: 'Edit' }).click();
  await page.check('#vpApplyToSubdirs');
  await page.locator('#virtualPathForm').getByRole('button', { name: 'OK' }).click();
  await modal.getByRole('button', { name: 'Update User' }).click();
  await expect(modal).not.toHaveClass(/active/);
  const again = await sftp();
  try {
    expect((await again.list('/reports')).map((f: any) => f.name)).toContain('from-client.txt');
  } finally {
    await again.end();
  }
});

test('the GUI role can only be chosen for users with GUI access', async () => {
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  const modal = page.locator('#editUserModal');
  const gui = modal.locator('[name="guiEnabled"]');
  const role = modal.locator('[name="guiRole"]');
  await openUserTab(page, 'Access');
  await expect(gui).not.toBeChecked();
  await expect(role).toBeDisabled();
  await gui.check();
  await expect(role).toBeEnabled();
  await gui.uncheck();
  await expect(role).toBeDisabled();
  await modal.locator('.close-btn').click();
});

test('Edit User has tabs: they work from the keyboard, and Sign-in is always first', async () => {
  const edit = userRow('webuser').getByRole('button', { name: 'Edit' });
  await edit.click();
  const form = page.locator('#editUserForm');
  await expect(form.getByRole('tab')).toHaveText(['Sign-in', 'Access', 'Folders', 'Limits']);
  await expect(form.getByRole('tab', { name: 'Sign-in' })).toHaveAttribute('aria-selected', 'true');
  await expect(form.locator('[name=publicKey]')).toBeVisible();
  await expect(form.locator('[name=quotaMb]')).toBeHidden();

  await form.getByRole('tab', { name: 'Sign-in' }).focus();
  await page.keyboard.press('ArrowLeft'); // wraps around to the last one
  await expect(form.getByRole('tab', { name: 'Limits' })).toBeFocused();
  await expect(form.getByLabel(/Storage quota/)).toBeVisible();
  await expect(form.locator('[name=publicKey]')).toBeHidden();

  // the next time the dialog opens, it starts over on Sign-in
  await page.keyboard.press('Escape');
  await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);
  await expect(edit).toBeFocused();
  await edit.click();
  await expect(form.getByRole('tab', { name: 'Sign-in' })).toHaveAttribute('aria-selected', 'true');
  await page.locator('#editUserModal').getByRole('button', { name: 'Cancel' }).click();
});

test('a mistake on a hidden Edit User tab brings that tab up instead of blocking silently', async () => {
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  const modal = page.locator('#editUserModal');
  await openUserTab(page, 'Limits');
  await modal.locator('[name=quotaMb]').fill('-5');
  await openUserTab(page, 'Sign-in');
  await modal.getByRole('button', { name: 'Update User' }).click();
  await expect(modal).toHaveClass(/active/);
  await expect(modal.locator('[name=quotaMb]')).toBeFocused();
  await expect(modal.getByRole('tab', { name: 'Limits' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
});

test('dialogs keep the keyboard inside, close topmost-first with Escape, and have accessible names', async () => {
  await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit User: webuser' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press(i < 18 ? 'Tab' : 'Shift+Tab');
    expect(await page.evaluate(() => !!document.activeElement!.closest('#editUserModal'))).toBe(true);
  }
  await openUserTab(page, 'Folders');
  await dialog.getByRole('button', { name: 'Add Virtual Path' }).click();
  await expect(page.locator('#vpVirtualPath')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#virtualPathModal')).not.toHaveClass(/active/);
  await expect(page.locator('#editUserModal')).toHaveClass(/active/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);
});

test('Add User keeps the rarely needed fields folded away, and opens the fold for a mistake in it', async () => {
  await page.getByRole('button', { name: 'Add User' }).click();
  const form = page.locator('#addUserForm');
  await expect(form.getByLabel('Username')).toBeFocused();
  await expect(form.locator('[name=quotaMb]')).toBeHidden();
  await form.getByText('More options').click();
  await form.locator('[name=username]').fill('folded');
  await form.locator('[name=quotaMb]').fill('-1');
  await form.getByText('More options').click();
  await form.getByRole('button', { name: 'Create User' }).click();
  await expect(form.locator('[name=quotaMb]')).toBeVisible();
  await form.locator('[name=quotaMb]').fill('');
  await form.locator('[name=username]').fill('');
  await page.keyboard.press('Escape');
});

test('the sidebar works from the keyboard and the heading names the open panel', async () => {
  const link = page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Shared Links' });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#shares')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Shared Links');
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.sidebar [aria-current]')).toHaveCount(1);
});

test('every visible field in the admin screen has an accessible name', async () => {
  for (const panel of ['dashboard', 'listeners', 'users', 'files', 'automations', 'webhooks', 'storage', 'security', 'trash', 'activity']) {
    await nav(panel);
    await page.waitForTimeout(150);
    const unnamed = await page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('input, select, textarea')]
      .filter(el => el.offsetParent && !el.labels?.length && !el.getAttribute('aria-label'))
      .map(el => `${el.form?.id || ''} ${el.name || el.id}`));
    expect(unnamed, panel).toEqual([]);
  }
});

test('on a narrow window the menu moves to the top and nothing overflows sideways', async () => {
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 420, height: 800 });
  await nav('dashboard');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(420);
  expect((await page.locator('.content').boundingBox())!.width).toBeGreaterThan(400);
  await page.setViewportSize(size);
});

test('the Security panel has jump links to its sections', async () => {
  await nav('security');
  const links = page.locator('#security .panel-nav a');
  expect(await links.count()).toBeGreaterThanOrEqual(3);
  const last = links.last();
  const target = await last.getAttribute('href');
  await last.click();
  await expect(page.locator(target!)).toBeInViewport();
});

test('the Activity Log can be filtered', async () => {
  await nav('activity');
  const visible = page.locator('#full-activity-log .activity-item:visible');
  const total = await visible.count();
  expect(total).toBeGreaterThan(3);
  await page.fill('#activityFilter', 'webuser UPLOAD');
  await expect.poll(() => visible.count()).toBeLessThan(total);
  for (const text of await visible.allTextContents()) {
    expect(text).toContain('webuser');
    expect(text).toContain('UPLOAD');
  }
  await page.fill('#activityFilter', 'no-such-entry-anywhere');
  await expect(page.locator('#full-activity-log')).toContainText('No entries match the filter');
  await page.fill('#activityFilter', '');
  // the log keeps refreshing, so compare against what is there now: nothing stays hidden
  await expect.poll(async () =>
    (await visible.count()) === (await page.locator('#full-activity-log .activity-item').count())
  ).toBe(true);
  expect(await visible.count()).toBeGreaterThanOrEqual(total);
  await expect(page.locator('#full-activity-log .filter-empty')).toHaveCount(0);
});

test('the Activity Log is filtered by user, action and day on the server, and saved as CSV', async () => {
  await nav('activity');
  const items = page.locator('#full-activity-log .activity-item');
  await page.fill('#activityUser', 'webuser');
  await page.fill('#activityAction', 'upload');
  await expect.poll(async () => (await items.allTextContents()).every(t => /webuser: \S*UPLOAD/.test(t))).toBe(true);
  expect(await items.count()).toBeGreaterThan(0);
  const download = page.waitForEvent('download');
  await page.locator('#activity').getByRole('button', { name: 'Save', exact: true }).click();
  const file = await (await download).path();
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  expect(lines[0]).toBe('Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256');
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines.slice(1)) expect(line).toMatch(/,"webuser","\w*UPLOAD\w*",/);

  await page.fill('#activityTo', '2020-01-01');
  await expect(page.locator('#full-activity-log')).toHaveText('No entries match the filter');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('#activityUser')).toHaveValue('');
  await expect.poll(() => items.count()).toBeGreaterThan(lines.length);
});

test('a user\'s SSH key can be added and taken away again', async () => {
  const key = generateSshKeyPair();
  const modal = page.locator('#editUserModal');
  const canUseKey = async () => {
    const client = new SftpClient();
    client.on('error', () => undefined);
    try {
      await client.connect({ host: '127.0.0.1', port: sftpPort, username: 'webuser', privateKey: key.private, readyTimeout: 5000, retries: 0 });
      return true;
    } catch { return false; } finally { await client.end().catch(() => undefined); }
  };
  const saveKeys = async (text: string) => {
    await nav('users');
    await userRow('webuser').getByRole('button', { name: 'Edit' }).click();
    await modal.locator('[name=publicKey]').fill(text);
    await modal.getByRole('button', { name: 'Update User' }).click();
    await expect(modal).not.toHaveClass(/active/);
  };
  await saveKeys(key.public);
  expect(await canUseKey()).toBe(true);
  await saveKeys('');
  expect(await canUseKey()).toBe(false);
  await nav('listeners');
});

test('Edit moves the running listener to a new port', async () => {
  const newPort = await getFreePort();
  await nav('listeners');
  await card('Browser SFTP').getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.locator('#editListenerForm');
  await expect(form.locator('[name=name]')).toHaveValue('Browser SFTP');
  await form.locator('[name=port]').fill(String(newPort));
  await form.getByRole('button', { name: 'Update Listener' }).click();
  await expect(card('Browser SFTP')).toContainText(`127.0.0.1:${newPort}`);

  const client = await sftp(newPort);
  await client.end();
  sftpPort = newPort;
});

test('Stop takes the listener offline', async () => {
  await card('Browser SFTP').getByRole('button', { name: 'Stop' }).click();
  await expect(card('Browser SFTP')).toContainText('Stopped');
  await expect(sftp()).rejects.toThrow();
  await card('Browser SFTP').getByRole('button', { name: 'Start' }).click();
  await expect(card('Browser SFTP')).toContainText('Running');
});

test('deleting the user from the GUI revokes access', async () => {
  await nav('users');
  await userRow('webuser').getByRole('button', { name: 'Delete' }).click();
  await expect(userRow('webuser')).toHaveCount(0);
  await expect(sftp()).rejects.toThrow();
});

test('Logout ends the web session and returns to the login page', async () => {
  await page.getByRole('button', { name: 'Logout' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get('/api/users')).status()).toBe(401);
});
