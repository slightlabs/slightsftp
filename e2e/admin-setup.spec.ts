/**
 * Admin GUI, first steps and accounts: the first-run setup wizard, two-factor
 * sign-in for the admin, and read-only GUI users. A real browser drives the
 * real dist/web-only.js; results are checked with real SFTP clients and the
 * file portal.
 */
import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { ADMIN_PASSWORD, DIST, RunningServer, getFreePort, openPanel, openUserTab, seedAndStart, sftpClient, signInAdmin } from './helpers';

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
    await expect(page.locator('#twoFactorCodes')).toBeVisible();
    const codes = (await page.locator('#twoFactorCodeList').textContent())!.trim().split('\n');
    expect(codes).toHaveLength(10);
    await modal.getByRole('button', { name: 'I have saved them' }).click();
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

    // a recovery code signs in too, once
    await page.getByRole('button', { name: 'Logout' }).click();
    await page.fill('#username', 'admin');
    await page.fill('#password', ADMIN_PASSWORD);
    await page.click('#loginBtn');
    await expect(page.locator('#totpGroup')).toBeVisible();
    await page.fill('#password', ADMIN_PASSWORD);
    await page.fill('#totp', codes[0]);
    await page.click('#loginBtn');
    await expect(page).toHaveURL(`${srv.baseURL}/`);

    // new ones replace the old
    await page.click('#twoFactorBtn');
    await expect(page.locator('#twoFactorCodesLeft')).toHaveText('9 recovery codes left.');
    await page.fill('#twoFactorDisableCode', codes[1]);
    await modal.getByRole('button', { name: 'New recovery codes' }).click();
    await expect(page.locator('#twoFactorCodeList')).not.toContainText(codes[2]);
    await expect(page.locator('#twoFactorCodeList')).toHaveText(/^([A-Z2-9]{4}(-[A-Z2-9]{4}){2}\s*){10}$/);
    await modal.getByRole('button', { name: 'I have saved them' }).click();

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

test.describe('accounts that are off or expire', () => {
  const userRow = (page: import('@playwright/test').Page) => page.locator('#users-table tbody tr', { hasText: 'terry' });
  const edit = async (page: import('@playwright/test').Page, change: (form: import('@playwright/test').Locator) => Promise<unknown>) => {
    await userRow(page).getByRole('button', { name: 'Edit' }).click();
    const form = page.locator('#editUserForm');
    await openUserTab(page, 'Sign-in');
    await change(form);
    await form.getByRole('button', { name: /Save|Update/ }).click();
    await expect(page.locator('#editUserModal')).not.toHaveClass(/active/);
  };
  const portalStatus = async (page: import('@playwright/test').Page) =>
    (await page.request.post(`${srv.baseURL}/portal/api/login`, { data: { username: 'terry', password: 'Terry-Pass-12' } })).status();

  test('are created with an end date, turned off and on again', async ({ browser }) => {
    const { page, errors } = await signInAdmin(browser, srv.baseURL);
    await openPanel(page, 'users');
    await page.getByRole('button', { name: 'Add User' }).click();
    const form = page.locator('#addUserForm');
    await form.locator('[name=username]').fill('terry');
    await form.locator('[name=password]').fill('Terry-Pass-12');
    await form.locator('details').evaluateAll(all => all.forEach(d => { (d as HTMLDetailsElement).open = true; }));
    await form.locator('[name=portalEnabled]').check();
    await form.locator('[name=mustChangePassword]').uncheck();
    await form.locator('[name=expiresOn]').fill('2035-06-30');
    await form.getByRole('button', { name: 'Create User' }).click();
    await expect(userRow(page)).toContainText('Until');
    expect(await portalStatus(page)).toBe(200);

    await edit(page, async f => {
      await expect(f.locator('[name=expiresOn]')).toHaveValue('2035-06-30');
      await f.locator('[name=disabled]').check();
    });
    await expect(userRow(page).locator('.tag', { hasText: /^Off$/ })).toBeVisible();
    expect(await portalStatus(page)).toBe(403);

    await edit(page, async f => {
      await f.locator('[name=disabled]').uncheck();
      await f.locator('[name=expiresOn]').fill('2020-01-01');
    });
    await expect(userRow(page)).toContainText('Expired');
    expect(await portalStatus(page)).toBe(403);

    await edit(page, f => f.locator('[name=expiresOn]').fill(''));
    await expect(userRow(page)).not.toContainText('Expired');
    expect(await portalStatus(page)).toBe(200);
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

// last: from here on every sign-in of this server needs a code
test.describe('required two-factor sign-in', () => {
  test('an admin turns it on for GUI users; the next one to sign in sets it up on the way', async ({ browser }) => {
    const { page, dialogs, errors } = await signInAdmin(browser, srv.baseURL);
    const require2fa = async () => {
      await openPanel(page, 'security');
      await page.selectOption('#requireTwoFactor', 'gui');
      await page.locator('#twoFactorPolicyForm').getByRole('button', { name: 'Save' }).click();
    };
    await require2fa();
    await dialogs.waitFor(/your own account first/);
    await expect(page.locator('#requireTwoFactor')).toHaveValue('off');

    await page.click('#twoFactorBtn');
    await page.locator('#twoFactorModal').getByRole('button', { name: 'Set up' }).click();
    await expect(page.locator('#twoFactorQr svg')).toBeVisible();
    await page.fill('#twoFactorCode', totp((await page.locator('#twoFactorSecret').textContent())!.trim(), Date.now()));
    await page.locator('#twoFactorModal').getByRole('button', { name: 'Turn on' }).click();
    await page.locator('#twoFactorModal').getByRole('button', { name: 'I have saved them' }).click();
    await require2fa();
    await dialogs.waitFor(/requirement saved/);
    await page.click('#twoFactorBtn');
    await expect(page.locator('#twoFactorOffBtn')).toBeDisabled();
    await page.context().close();

    const context = await browser.newContext();
    const vera = await context.newPage();
    await vera.goto(`${srv.baseURL}/login`);
    await vera.fill('#username', 'vera');
    await vera.fill('#password', 'Vera-Pass-456'); // as the test above left it
    await vera.click('#loginBtn');
    await expect(vera.locator('#twoFactorForm')).toBeVisible();
    await expect(vera.locator('#setupQr svg')).toBeVisible();
    // the dashboard is not reachable around it
    expect((await vera.request.get(`${srv.baseURL}/api/users`)).status()).toBe(403);
    await vera.fill('#setupCode', '000000');
    await vera.click('#setupBtn');
    await expect(vera.locator('#errorMessage')).toContainText('not valid');
    await vera.fill('#setupCode', totp((await vera.locator('#setupSecret').textContent())!.trim(), Date.now()));
    await vera.click('#setupBtn');
    await expect(vera.locator('#recoveryCodes')).toHaveText(/^([A-Z2-9]{4}(-[A-Z2-9]{4}){2}\s*){10}$/);
    await vera.click('#recoveryDone');
    await expect(vera).toHaveURL(`${srv.baseURL}/`);
    await expect(vera.locator('#currentUser')).toHaveText('vera');
    await context.close();
    expect(errors).toEqual([]);
  });
});
