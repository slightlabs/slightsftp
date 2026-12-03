/**
 * Admin GUI, Security panel: brute-force protection and bans, directory
 * (LDAP) settings, protocol security, backup and restore, scheduled backups,
 * API tokens and audit export (checksums + syslog). Each setting is made by
 * clicking through the real web GUI and then proven to take effect.
 */
import { test, expect, Page } from '@playwright/test';
import * as crypto from 'crypto';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as path from 'path';
import {
  DialogLog, RunningServer, allListenerPerms, fullVirtualPath, getFreePort, openPanel,
  seedAndStart, sftpCanLogin, sftpClient, signInAdmin, tableRow,
} from './helpers';

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let sftpPort: number;
let home: string;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];
const BOB = { password: 'Bob-Pass-1234' };

test.beforeAll(async ({ browser }) => {
  sftpPort = await getFreePort();
  srv = await seedAndStart('security', (db, workDir) => {
    home = path.join(workDir, 'bob');
    fs.mkdirSync(home);
    const listenerId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true, tlsMode: 'none' });
    const bob = db.createUser({ username: 'bob', password: BOB.password, passwordEnabled: true, guiEnabled: false });
    db.subscribeUserToListener(bob, listenerId);
    db.setPermission(allListenerPerms(bob, listenerId));
    db.addVirtualPath(fullVirtualPath(bob, '/', home));
  });
  ({ page, dialogs, errors } = await signInAdmin(browser, srv.baseURL));
  await openPanel(page, 'security');
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

/** Reload the page and come back to the Security panel (proves settings were saved). */
async function reloadSecurity(): Promise<void> {
  await page.reload();
  await expect(page.locator('#currentUser')).toHaveText('admin');
  await openPanel(page, 'security');
}

test.describe('brute-force protection', () => {
  test('bans an address after repeated failed SFTP logins; Unban lets it back in', async () => {
    const form = page.locator('#securitySettingsForm');
    await expect(form.locator('[name=allowlist]')).toHaveValue('127.0.0.0/8, ::1');
    await form.locator('[name=enabled]').check();
    await form.locator('[name=maxFailures]').fill('2');
    await form.locator('[name=windowMinutes]').fill('10');
    await form.locator('[name=banMinutes]').fill('5');
    await form.locator('[name=allowlist]').fill(''); // let this test machine be banned
    await form.getByRole('button', { name: 'Save' }).click();
    await dialogs.waitFor(/Security settings saved/);

    await reloadSecurity();
    await expect(form.locator('[name=maxFailures]')).toHaveValue('2');
    await expect(form.locator('[name=banMinutes]')).toHaveValue('5');
    await expect(form.locator('[name=allowlist]')).toHaveValue('');
    await expect(page.locator('#bans-table')).toContainText('No banned addresses');

    for (let i = 0; i < 2; i++) expect(await sftpCanLogin(sftpPort, 'bob', { password: 'wrong-password' })).toBe(false);
    // now even the right password is refused
    expect(await sftpCanLogin(sftpPort, 'bob', BOB)).toBe(false);

    await reloadSecurity();
    const ban = page.locator('#bans-table tr', { hasText: '127.0.0.1' });
    await expect(ban).toBeVisible();
    await expect(ban).toContainText(/SFTP|failed/i);
    await ban.getByRole('button', { name: 'Unban' }).click();
    await expect(page.locator('#bans-table')).toContainText('No banned addresses');
    expect(await sftpCanLogin(sftpPort, 'bob', BOB)).toBe(true);

    // put the default allowlist back for the rest of the suite
    await form.locator('[name=allowlist]').fill('127.0.0.0/8, ::1');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => dialogs.messages.filter(m => /Security settings saved/.test(m)).length).toBe(2);
  });
});

test.describe('protocol security', () => {
  test('the SSH algorithm profile and minimum TLS version are saved', async () => {
    await expect(page.locator('#sshAlgorithms')).toHaveValue('modern');
    await expect(page.locator('#tlsMinVersion')).toHaveValue('TLSv1.2');
    await page.selectOption('#sshAlgorithms', 'compatible');
    await page.selectOption('#tlsMinVersion', 'TLSv1.3');
    await page.locator('#cryptoPolicyForm').getByRole('button', { name: 'Save' }).click();
    await dialogs.waitFor(/Restart the listeners/);
    await reloadSecurity();
    await expect(page.locator('#sshAlgorithms')).toHaveValue('compatible');
    await expect(page.locator('#tlsMinVersion')).toHaveValue('TLSv1.3');

    await page.selectOption('#sshAlgorithms', 'modern');
    await page.selectOption('#tlsMinVersion', 'TLSv1.2');
    await page.locator('#cryptoPolicyForm').getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => dialogs.messages.filter(m => /Restart the listeners/.test(m)).length).toBe(2);
  });
});

test.describe('directory sign-in (LDAP)', () => {
  test('settings are saved, the password is never shown back, and Test connection reports failures', async () => {
    const deadPort = await getFreePort(); // nothing listens here
    const form = page.locator('#ldapForm');
    await form.locator('[name=url]').fill(`ldap://127.0.0.1:${deadPort}`);
    await form.locator('[name=baseDn]').fill('DC=example,DC=com');
    await form.locator('[name=bindDn]').fill('CN=svc,DC=example,DC=com');
    await form.locator('[name=bindPassword]').fill('Svc-Secret-1');
    await form.locator('[name=userFilter]').fill('(sAMAccountName={username})');
    await form.locator('[name=startTls]').check();
    await form.getByRole('button', { name: 'Save' }).click();
    await dialogs.waitFor(/Directory settings saved/);

    await reloadSecurity();
    await expect(form.locator('[name=url]')).toHaveValue(`ldap://127.0.0.1:${deadPort}`);
    await expect(form.locator('[name=baseDn]')).toHaveValue('DC=example,DC=com');
    await expect(form.locator('[name=userFilter]')).toHaveValue('(sAMAccountName={username})');
    await expect(form.locator('[name=startTls]')).toBeChecked();
    await expect(form.locator('[name=bindPassword]')).toHaveValue('');
    await expect(form.locator('[name=bindPassword]')).toHaveAttribute('placeholder', 'unchanged');

    dialogs.answers.push(''); // the prompt for a user name to look up
    await form.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.locator('#ldapTestResult')).toHaveText(/^❌ /, { timeout: 20_000 });
  });
});

test.describe('backup and restore', () => {
  let backupFile: string;

  test('without a passphrase the download asks first, and cancelling downloads nothing', async () => {
    let downloaded = false;
    const onDownload = () => { downloaded = true; };
    page.on('download', onDownload);
    dialogs.dismissNext = true;
    await page.getByRole('button', { name: 'Download backup' }).click();
    await dialogs.waitFor(/WITHOUT encryption/);
    await page.waitForTimeout(500);
    page.off('download', onDownload);
    expect(downloaded).toBe(false);
  });

  test('an encrypted backup downloads and restores deleted users', async () => {
    await page.fill('#backupPassphrase', 'Backup-Pass-1');
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download backup' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/^slightsftp-backup-\d{4}-\d\d-\d\d\.json$/);
    backupFile = path.join(srv.workDir, 'downloaded-backup.json');
    await download.saveAs(backupFile);
    // encrypted: only the cipher envelope is readable, not the database or keys
    const bundle = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
    expect(bundle).toMatchObject({ format: 'slightsftp-backup-encrypted', cipher: 'aes-256-gcm' });
    expect(bundle.database).toBeUndefined();
    expect(bundle.files).toBeUndefined();

    // delete bob in the GUI
    await openPanel(page, 'users');
    await tableRow(page, '#users-table tbody', 'bob').getByRole('button', { name: 'Delete' }).click();
    await expect(tableRow(page, '#users-table tbody', 'bob')).toHaveCount(0);
    expect(await sftpCanLogin(sftpPort, 'bob', BOB)).toBe(false);

    // a wrong passphrase is refused with a hint
    await openPanel(page, 'security');
    await page.fill('#backupPassphrase', 'not-the-passphrase');
    let chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Restore from backup…' }).click();
    await (await chooser).setFiles(backupFile);
    await dialogs.waitFor(/Restore failed/);
    expect(dialogs.last).toMatch(/passphrase/i);

    await page.fill('#backupPassphrase', 'Backup-Pass-1');
    chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Restore from backup…' }).click();
    await (await chooser).setFiles(backupFile);
    await dialogs.waitFor(/Restored \d+ user\(s\) and 1 listener\(s\)/);

    await openPanel(page, 'users');
    await expect(tableRow(page, '#users-table tbody', 'bob')).toBeVisible();
    await expect.poll(() => sftpCanLogin(sftpPort, 'bob', BOB), { timeout: 15_000 }).toBe(true);
    await openPanel(page, 'security');
  });
});

test.describe('scheduled backups', () => {
  test('the schedule is saved and "Back up now" writes an encrypted backup to the folder', async () => {
    const dir = path.join(srv.workDir, 'scheduled');
    const form = page.locator('#backupScheduleForm');
    await expect(page.locator('#backupScheduleStatus')).toHaveText('No scheduled backup has run yet.');
    await form.locator('[name=enabled]').check();
    await form.locator('[name=intervalHours]').fill('12');
    await form.locator('[name=keep]').fill('3');
    await form.locator('[name=directory]').fill(dir);
    await form.locator('[name=passphrase]').fill('Sched-Pass-1');
    await form.getByRole('button', { name: 'Save schedule' }).click();
    await dialogs.waitFor(/Backup schedule saved/);

    await reloadSecurity();
    await expect(form.locator('[name=enabled]')).toBeChecked();
    await expect(form.locator('[name=intervalHours]')).toHaveValue('12');
    await expect(form.locator('[name=keep]')).toHaveValue('3');
    await expect(form.locator('[name=directory]')).toHaveValue(dir);
    await expect(form.locator('[name=passphrase]')).toHaveAttribute('placeholder', 'Unchanged (set)');

    await form.getByRole('button', { name: 'Back up now' }).click();
    const message = await dialogs.waitFor(/Backup written to/);
    expect(message).toContain(dir);
    expect(message).toContain('(encrypted)');
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8')).format).toBe('slightsftp-backup-encrypted');
    await expect(page.locator('#backupScheduleStatus')).toContainText('Last run');
  });
});

test.describe('API tokens', () => {
  test('a token is shown once, works with the REST API, records its use, and stops working when revoked', async () => {
    const form = page.locator('#apiTokenForm');
    await form.locator('[name=name]').fill('ci script');
    await form.locator('[name=expiresInDays]').fill('30');
    await form.getByRole('button', { name: 'Create token' }).click();
    await expect(page.locator('#newApiToken')).toBeVisible();
    const token = (await page.locator('#newApiTokenValue').textContent())!.trim();
    expect(token).toMatch(/^sst_/);
    const row = tableRow(page, '#api-tokens-table', 'ci script');
    await expect(row).toContainText(token.slice(0, 8));
    await expect(row).not.toContainText(token);
    await expect(row.locator('td').nth(3)).toHaveText('—'); // never used
    await expect(row.locator('td').nth(4)).not.toHaveText('Never');

    const call = () => fetch(`${srv.baseURL}/api/users`, { headers: { Authorization: `Bearer ${token}` } });
    const ok = await call();
    expect(ok.status).toBe(200);
    expect((await ok.json()).map((u: any) => u.username)).toContain('bob');

    await reloadSecurity();
    await expect(row.locator('td').nth(3)).not.toHaveText('—');

    await row.getByRole('button', { name: 'Revoke' }).click();
    await expect(row).toHaveCount(0);
    expect((await call()).status).toBe(401);
  });
});

test.describe('audit export', () => {
  test('uploads get SHA-256 checksums and activity is forwarded to syslog', async () => {
    const syslog = dgram.createSocket('udp4');
    const received: string[] = [];
    syslog.on('message', msg => received.push(msg.toString()));
    await new Promise<void>(r => syslog.bind(0, '127.0.0.1', () => r()));
    const syslogPort = syslog.address().port;
    try {
      const form = page.locator('#auditSettingsForm');
      await form.locator('[name=checksumUploads]').check();
      await form.locator('[name=syslogEnabled]').check();
      await form.locator('[name=syslogHost]').fill('127.0.0.1');
      await form.locator('[name=syslogPort]').fill(String(syslogPort));
      await form.locator('[name=syslogProtocol]').selectOption('udp');
      await form.locator('[name=syslogFacility]').fill('16');
      await form.getByRole('button', { name: 'Save' }).click();
      await dialogs.waitFor(/Audit settings saved/);

      await form.getByRole('button', { name: 'Send test message' }).click();
      await dialogs.waitFor(/Test message sent/);
      await expect.poll(() => received.length).toBeGreaterThan(0);

      const content = Buffer.from('audited content');
      const client = await sftpClient(sftpPort, 'bob', BOB);
      try {
        await client.put(content, '/audited.txt');
      } finally {
        await client.end();
      }
      await expect.poll(() => received.some(m => m.includes('bob') && /UPLOAD/.test(m) && m.includes('/audited.txt'))).toBe(true);

      const sha = crypto.createHash('sha256').update(content).digest('hex');
      await openPanel(page, 'activity');
      const entry = page.locator('#full-activity-log .activity-item', { hasText: '/audited.txt' }).filter({ hasText: 'UPLOAD' });
      await expect(entry.first()).toContainText(`sha256:${sha.slice(0, 12)}`);
      await openPanel(page, 'security');
    } finally {
      syslog.close();
    }
  });
});
