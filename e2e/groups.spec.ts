/**
 * User groups, through the real web GUI: create a group by clicking, then prove
 * that a user with no access of their own can sign in over SFTP and use the
 * group's folder with the group's permissions; removing them from the group
 * (REST API, as scripts do) takes the access away again.
 */
import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import {
  DialogLog, RunningServer, getFreePort, openPanel, seedAndStart, sftpCanLogin, sftpClient, signInAdmin, tableRow,
} from './helpers';

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let sftpPort: number;
let teamDir: string;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];
const DANA = { password: 'Dana-Pass-1234' };

test.beforeAll(async ({ browser }) => {
  sftpPort = await getFreePort();
  srv = await seedAndStart('groups', (db, workDir) => {
    teamDir = path.join(workDir, 'team');
    fs.mkdirSync(teamDir);
    fs.writeFileSync(path.join(teamDir, 'plan.txt'), 'team plan');
    db.createListener({ name: 'Team SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true, tlsMode: 'none' });
    db.createUser({ username: 'dana', password: DANA.password, passwordEnabled: true, guiEnabled: false });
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

test('a user without access of their own cannot sign in', async () => {
  expect(await sftpCanLogin(sftpPort, 'dana', DANA)).toBe(false);
});

test('create a group in the Users panel', async () => {
  await openPanel(page, 'users');
  await expect(page.locator('#groups-table')).toContainText('No groups yet');
  await page.locator('#groups-card').getByRole('button', { name: 'Add Group' }).click();
  await expect(page.locator('#groupModal')).toBeVisible();
  await page.fill('#groupName', 'Planners');
  await page.fill('#groupDescription', 'Read the team plan');
  await page.locator('#groupMembers').getByLabel('dana').check();
  const listener = page.locator('#groupListeners .group-listener', { hasText: 'Team SFTP' });
  await listener.locator('.gl-enabled').check();
  await listener.locator('.gl-perm[data-perm="canDelete"]').uncheck();
  await page.click('#groupAddFolderBtn');
  const folder = page.locator('#groupFolders .group-folder').first();
  await folder.locator('.gf-virtual').fill('/team');
  await folder.locator('.gf-local').fill(teamDir);
  await folder.locator('.gf-flag[data-flag="canWrite"]').uncheck();
  await page.getByRole('button', { name: 'Save group' }).click();
  await expect(page.locator('#groupModal')).toBeHidden();
  await expect(tableRow(page, '#groups-table', 'Planners')).toContainText('1');
  await expect(tableRow(page, '#users-table tbody', 'dana').locator('.user-groups')).toHaveText('Planners');
  expect(dialogs.messages).toEqual([]);
});

test('the member signs in over SFTP and gets the group folder, read-only', async () => {
  const c = await sftpClient(sftpPort, 'dana', DANA);
  try {
    expect((await c.get('/team/plan.txt')).toString()).toBe('team plan');
    await expect(c.put(Buffer.from('x'), '/team/new.txt')).rejects.toThrow();
  } finally {
    await c.end();
  }
  expect(fs.existsSync(path.join(teamDir, 'new.txt'))).toBe(false);
});

test('editing reopens the saved group; a duplicate name is refused', async () => {
  await tableRow(page, '#groups-table', 'Planners').getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#groupModalTitle')).toHaveText('Edit Group: Planners');
  await expect(page.locator('#groupMembers').getByLabel('dana')).toBeChecked();
  await expect(page.locator('#groupFolders .gf-virtual')).toHaveValue('/team');
  await page.click('#groupModal .close-btn');

  await page.locator('#groups-card').getByRole('button', { name: 'Add Group' }).click();
  await page.fill('#groupName', 'planners');
  const since = dialogs.mark();
  await page.getByRole('button', { name: 'Save group' }).click();
  await dialogs.waitFor(/already exists/, { since });
  await page.click('#groupModal .close-btn');
});

test('REST API: removing the member takes the access away; deleting the group from the GUI', async () => {
  const api = page.context().request;
  const list = await (await api.get('/api/groups')).json();
  expect(list).toEqual([expect.objectContaining({ name: 'Planners', memberCount: 1 })]);
  const res = await api.put(`/api/groups/${list[0].id}`, { data: { members: [] } });
  expect(res.status()).toBe(200);
  expect((await res.json()).members).toEqual([]);
  expect(await sftpCanLogin(sftpPort, 'dana', DANA)).toBe(false);

  expect((await api.post('/api/groups', { data: { name: 'Bad', members: ['ghost'] } })).status()).toBe(400);

  await openPanel(page, 'dashboard');
  await openPanel(page, 'users');
  await tableRow(page, '#groups-table', 'Planners').getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('#groups-table')).toContainText('No groups yet');
  expect((await api.get(`/api/groups/${list[0].id}`)).status()).toBe(404);
});
