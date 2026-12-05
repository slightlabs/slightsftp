/**
 * Let's Encrypt settings in the Security panel of the real web GUI, and the
 * public challenge path (/.well-known/acme-challenge/) on the real server. The
 * protocol itself is covered by src/__tests__/acme*.test.ts.
 */
import { test, expect, Page } from '@playwright/test';
import { DialogLog, RunningServer, httpStatus, openPanel, seedAndStart, signInAdmin } from './helpers';

test.describe.configure({ mode: 'serial' });

let srv: RunningServer;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];

test.beforeAll(async ({ browser }) => {
  srv = await seedAndStart('acme');
  ({ page, dialogs, errors } = await signInAdmin(browser, srv.baseURL));
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test('the challenge path is public: unknown tokens get 404, not the sign-in page', async () => {
  expect(await httpStatus(`${srv.baseURL}/.well-known/acme-challenge/unknown-token`)).toBe(404);
});

test('settings are validated and saved from the Security panel', async () => {
  await openPanel(page, 'security');
  const card = page.locator('#acme-card');
  await expect(card.locator('#acmeStatus')).toContainText('Not set up');
  await card.getByLabel('Domain names (comma separated)').fill('files.example.com, www.example.com');
  await card.getByLabel('Certificate authority').selectOption('staging');
  await card.getByLabel('Challenge port (0: through the web server only)').fill('0');
  await card.locator('input[name="enabled"]').check();

  let since = dialogs.mark();
  await card.getByRole('button', { name: 'Save' }).click();
  await dialogs.waitFor(/terms of service/, { since });

  await card.locator('input[name="agreeTos"]').check();
  // turning it on starts a request to the real staging CA; keep it off here and save the rest
  await card.locator('input[name="enabled"]').uncheck();
  since = dialogs.mark();
  await card.getByRole('button', { name: 'Save' }).click();
  await dialogs.waitFor(/^Saved\.$/, { since });

  const saved = await (await page.context().request.get('/api/acme')).json();
  expect(saved.settings).toMatchObject({ enabled: false, agreeTos: true, domains: ['files.example.com', 'www.example.com'], directory: 'staging', httpPort: 0 });

  await openPanel(page, 'dashboard');
  await openPanel(page, 'security');
  await expect(card.getByLabel('Domain names (comma separated)')).toHaveValue('files.example.com, www.example.com');
  await expect(card.getByLabel('Certificate authority')).toHaveValue('staging');
});

test('the API refuses bad settings', async () => {
  const api = page.context().request;
  const r = await api.put('/api/acme', { data: { domains: ['*.example.com'] } });
  expect(r.status()).toBe(400);
  expect((await r.json()).error).toMatch(/not a domain name/);
});
