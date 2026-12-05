/**
 * Email notifications through the real web GUI and server: set up SMTP in the
 * Webhooks panel, send a test email, then upload over SFTP and receive the
 * notification at a local SMTP server.
 */
import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import {
  DialogLog, RunningServer, allListenerPerms, fullVirtualPath, getFreePort, openPanel, seedAndStart, sftpClient, signInAdmin,
} from './helpers';
import { startFakeSmtp, FakeSmtp } from '../src/__tests__/helpers/fake-smtp';

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let smtp: FakeSmtp;
let sftpPort: number;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];
const GINA = { password: 'Gina-Pass-1234' };

test.beforeAll(async ({ browser }) => {
  smtp = await startFakeSmtp({ user: 'mailer', pass: 'Mail-Pass-1' }); // plain SMTP: a local relay
  sftpPort = await getFreePort();
  srv = await seedAndStart('email', (db, workDir) => {
    const home = path.join(workDir, 'gina');
    fs.mkdirSync(home);
    const listenerId = db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true, tlsMode: 'none' });
    const gina = db.createUser({ username: 'gina', password: GINA.password, passwordEnabled: true, guiEnabled: false });
    db.subscribeUserToListener(gina, listenerId);
    db.setPermission(allListenerPerms(gina, listenerId));
    db.addVirtualPath(fullVirtualPath(gina, '/', home));
  });
  ({ page, dialogs, errors } = await signInAdmin(browser, srv.baseURL));
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
  await smtp?.close();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test('set up SMTP in the Webhooks panel and send a test email', async () => {
  await openPanel(page, 'webhooks');
  const card = page.locator('#email-card');
  await card.getByLabel('SMTP server').fill('127.0.0.1');
  await card.getByLabel('Port').fill(String(smtp.port));
  await card.getByLabel('Encryption').selectOption('none');
  await card.getByLabel('Username (optional)').fill('mailer');
  await card.getByLabel('Password').fill('Mail-Pass-1');
  await card.getByLabel('From').fill('SLightSFTP <files@example.com>');
  await card.getByLabel('To (comma separated)').fill('ops@example.com');
  await card.getByRole('button', { name: 'Send test email' }).click();
  await expect(card.locator('#emailTestResult')).toContainText('Sent');
  expect(smtp.messages).toHaveLength(1);
  expect(smtp.messages[0].data).toContain('Test message');
});

test('save with uploads chosen; an SFTP upload arrives as an email', async () => {
  const card = page.locator('#email-card');
  await card.locator('input[name="enabled"]').check();
  await card.locator('#em-upload').check();
  await card.getByLabel('Collect for (seconds)').fill('0');
  const since = dialogs.mark();
  await card.getByRole('button', { name: 'Save' }).click();
  await dialogs.waitFor(/Email settings saved/, { since });

  // the password was saved, and is not sent back to the page
  const saved = await (await page.context().request.get('/api/email')).json();
  expect(saved).toMatchObject({ enabled: true, hasPassword: true, events: ['alert', 'upload'] });
  expect(JSON.stringify(saved)).not.toContain('Mail-Pass-1');

  const c = await sftpClient(sftpPort, 'gina', GINA);
  try {
    await c.put(Buffer.from('quarterly numbers'), '/q4.csv');
  } finally {
    await c.end();
  }
  await expect.poll(() => smtp.messages.length, { timeout: 15_000 }).toBe(2);
  expect(smtp.messages[1].data).toMatch(/Subject: \[SLightSFTP .*\] Upload: \/q4\.csv/);
  expect(smtp.messages[1].to).toEqual(['ops@example.com']);
});
