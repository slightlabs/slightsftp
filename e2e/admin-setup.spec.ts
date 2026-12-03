/**
 * Admin GUI, first steps and accounts: the first-run setup wizard, two-factor
 * sign-in for the admin, and read-only GUI users. A real browser drives the
 * real dist/web-only.js; results are checked with real SFTP clients and the
 * file portal.
 */
import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { ADMIN_PASSWORD, DIST, RunningServer, getFreePort, openPanel, seedAndStart, sftpClient, signInAdmin } from './helpers';

test.describe.configure({ mode: 'serial' });

const { totp } = require(path.join(DIST, 'totp.js'));

let srv: RunningServer;
let sftpPort: number;
let shared: string;

test.beforeAll(async () => {
  sftpPort = await getFreePort();
  srv = await seedAndStart('setup', (db, workDir) => {
    shared = path.join(workDir, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'hello.txt'), 'hello from the wizard');
    db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true, tlsMode: 'none' });
  }, { setupComplete: false });
});

test.afterAll(async () => {
  await srv?.stop();
});

test.describe('first-run setup wizard', () => {
  test('checks the input, then shares a folder that works over SFTP and in the portal', async ({ browser }) => {
    // a fresh server where the admin is the only user greets them with the wizard
    const { page, dialogs, errors } = await signInAdmin(browser, srv.baseURL);
    const wizard = page.locator('#setupWizard');
    await expect(wizard).toHaveClass(/active/);

    const share = wizard.getByRole('button', { name: 'Share folder' });
    await share.click();
    await dialogs.waitFor(/Choose the folder to share/);

    // "Browse..." in a browser asks for a server-side path
    dialogs.answers.push(shared);
    await wizard.getByRole('button', { name: 'Browse...' }).click();
    await expect(page.locator('#setupFolder')).toHaveValue(shared);

    await page.fill('#setupUser', 'not a name!');
    await share.click();
    await dialogs.waitFor(/letters, digits/);
    await page.fill('#setupUser', 'alice');
    await page.fill('#setupPassword', 'short');
    await share.click();
    await dialogs.waitFor(/at least 8 characters/);
    await page.fill('#setupPassword', 'Alice-Pass-1');
    await share.click();

    await expect(page.locator('#setupStep2')).toBeVisible();
    await expect(page.locator('#setupDoneUser')).toHaveText('alice');
    await expect(page.locator('#setupConnect')).toContainText(`sftp -P ${sftpPort} alice@127.0.0.1`);
    await expect(page.locator('#setupPortalUrl')).toHaveText(`${srv.baseURL}/files`);
    await expect(page.locator('#setupFingerprint')).toHaveText(/^SHA256:/);
    await wizard.getByRole('button', { name: 'Go to dashboard' }).click();
    await expect(wizard).not.toHaveClass(/active/);

    // what the wizard promised works: SFTP with uploads allowed...
    const client = await sftpClient(sftpPort, 'alice', { password: 'Alice-Pass-1' });
    try {
      expect((await client.get('/hello.txt')).toString()).toBe('hello from the wizard');
      await client.put(Buffer.from('from alice'), '/upload.txt');
    } finally {
      await client.end();
    }
    expect(fs.readFileSync(path.join(shared, 'upload.txt'), 'utf8')).toBe('from alice');

    // ...and the file portal
    const portal = await (await browser.newContext({ baseURL: srv.baseURL })).newPage();
    await portal.goto('/files');
    await portal.fill('#username', 'alice');
    await portal.fill('#password', 'Alice-Pass-1');
    await portal.click('#loginBtn');
    await expect(portal.locator('#rows')).toContainText('hello.txt');
    await portal.context().close();

    // the wizard does not come back
    await page.reload();
    await expect(page.locator('#currentUser')).toHaveText('admin');
    await expect(wizard).not.toHaveClass(/active/);
    expect(errors).toEqual([]);
    await page.context().close();
  });
});

test.describe('two-factor sign-in for the admin', () => {
  test('is set up from the header, then needed to sign in, and can be turned off', async ({ browser }) => {
    const { page, dialogs, errors } = await signInAdmin(browser, srv.baseURL);
    await page.click('#twoFactorBtn');
    const modal = page.locator('#twoFactorModal');
    await expect(modal).toHaveClass(/active/);
    await expect(page.locator('#twoFactorOff')).toBeVisible();
    await modal.getByRole('button', { name: 'Set up' }).click();
    await expect(page.locator('#twoFactorQr svg')).toBeVisible();
    const secret = (await page.locator('#twoFactorSecret').textContent())!.trim();
    expect(secret).toMatch(/^[A-Z2-7]{16,}$/);

    await page.fill('#twoFactorCode', '000000');
    await modal.getByRole('button', { name: 'Turn on' }).click();
    await expect.poll(() => dialogs.messages.length).toBeGreaterThan(0);
    expect(dialogs.last).not.toMatch(/now on/);
    await expect(modal).toHaveClass(/active/);

    await page.fill('#twoFactorCode', totp(secret, Date.now() - 30_000));
    await modal.getByRole('button', { name: 'Turn on' }).click();
    await dialogs.waitFor(/Two-factor sign-in is now on/);
    await expect(modal).not.toHaveClass(/active/);

    // sign out: signing back in now needs a code
    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.fill('#username', 'admin');
    await page.fill('#password', ADMIN_PASSWORD);
    await page.click('#loginBtn');
    await expect(page.locator('#totpGroup')).toBeVisible();
    await page.fill('#totp', '123456');
    await page.click('#loginBtn');
    await expect(page.locator('#errorMessage')).not.toBeEmpty();
    await expect(page).toHaveURL(/\/login$/);
    await page.fill('#password', ADMIN_PASSWORD);
    await page.fill('#totp', totp(secret, Date.now()));
    await page.click('#loginBtn');
    await expect(page).toHaveURL(`${srv.baseURL}/`);
    await expect(page.locator('#currentUser')).toHaveText('admin');

    // the modal now offers to turn it off, with a current code
    await page.click('#twoFactorBtn');
    await expect(page.locator('#twoFactorOn')).toBeVisible();
    await page.fill('#twoFactorDisableCode', totp(secret, Date.now() + 30_000));
    await modal.getByRole('button', { name: 'Turn off' }).click();
    await dialogs.waitFor(/Two-factor sign-in is now off/);

    // and the next sign-in needs only the password again
    await page.getByRole('button', { name: 'Logout' }).click();
    await page.fill('#username', 'admin');
    await page.fill('#password', ADMIN_PASSWORD);
    await page.click('#loginBtn');
    await expect(page).toHaveURL(`${srv.baseURL}/`);
    expect(errors).toEqual([]);
    await page.context().close();
  });
});

test.describe('read-only GUI users', () => {
  test('are created with the read-only role in Add User', async ({ browser }) => {
    const { page, errors } = await signInAdmin(browser, srv.baseURL);
    await openPanel(page, 'users');
    await page.getByRole('button', { name: 'Add User' }).click();
    const form = page.locator('#addUserForm');
    await form.locator('[name=username]').fill('vera');
    await form.locator('[name=password]').fill('Vera-Pass-123');
    await form.locator('[name=guiEnabled]').check();
    await form.locator('[name=guiRole]').selectOption('viewer');
    await form.getByRole('button', { name: 'Create User' }).click();
    await expect(page.locator('#addUserModal')).not.toHaveClass(/active/);
    await expect(page.locator('#users-table tbody tr', { hasText: 'vera' })).toContainText('✓ read-only');
    expect(errors).toEqual([]);
    await page.context().close();
  });

  test('see everything but cannot change anything', async ({ browser }) => {
    const { page, dialogs, errors } = await signInAdmin(browser, srv.baseURL, 'vera', 'Vera-Pass-123');
    await expect(page.locator('#readOnlyBanner')).toContainText('Read-only account');

    await openPanel(page, 'users');
    await expect(page.locator('#users-table tbody')).toContainText('admin');
    await expect(page.locator('#users-table tbody')).toContainText('alice');

    await page.getByRole('button', { name: 'Add User' }).click();
    const form = page.locator('#addUserForm');
    await form.locator('[name=username]').fill('mallory');
    await form.locator('[name=password]').fill('Mallory-Pass-1');
    await form.getByRole('button', { name: 'Create User' }).click();
    await dialogs.waitFor(/read-only/i);
    await page.locator('#addUserModal .close-btn').click();

    await openPanel(page, 'listeners');
    await expect(page.locator('#listeners-list')).toContainText('SFTP');
    await page.locator('#listeners-list .listener-card', { hasText: `127.0.0.1:${sftpPort}` }).getByRole('button', { name: 'Stop' }).click();
    await dialogs.waitFor(/read-only/i);

    // nothing changed: the user does not exist and the listener still serves
    const admin = await signInAdmin(browser, srv.baseURL);
    await openPanel(admin.page, 'users');
    await expect(admin.page.locator('#users-table tbody')).toContainText('alice');
    await expect(admin.page.locator('#users-table tbody')).not.toContainText('mallory');
    const client = await sftpClient(sftpPort, 'alice', { password: 'Alice-Pass-1' });
    await client.end();
    await admin.page.context().close();

    expect(errors).toEqual([]);
    await page.context().close();
  });
});

test.describe('ended sign-ins', () => {
  test('an open dashboard goes back to the sign-in page when its sign-in is ended elsewhere', async ({ browser }) => {
    const vera = await signInAdmin(browser, srv.baseURL, 'vera', 'Vera-Pass-123');
    await expect(vera.page.locator('#readOnlyBanner')).toBeVisible();

    // the admin resets vera's password: all her sign-ins end
    const admin = await signInAdmin(browser, srv.baseURL);
    await openPanel(admin.page, 'users');
    await admin.page.locator('#users-table tbody tr', { hasText: 'vera' }).getByRole('button', { name: 'Edit' }).click();
    await admin.page.locator('#editUserForm [name=password]').fill('Vera-Pass-456');
    await admin.page.locator('#editUserModal').getByRole('button', { name: 'Update User' }).click();
    await expect(admin.page.locator('#editUserModal')).not.toHaveClass(/active/);
    await admin.page.context().close();

    // her open dashboard notices on its next refresh, without errors
    await expect(vera.page).toHaveURL(/\/login$/, { timeout: 15_000 });
    await expect(vera.page.locator('#loginForm')).toBeVisible();
    expect(vera.errors).toEqual([]);
    expect(vera.dialogs.messages).toEqual([]);
    await vera.page.fill('#username', 'vera');
    await vera.page.fill('#password', 'Vera-Pass-456');
    await vera.page.click('#loginBtn');
    await expect(vera.page).toHaveURL(`${srv.baseURL}/`);
    await vera.page.context().close();
  });
});
