/**
 * Single sign-on through the real web GUI, server and a local OpenID Connect
 * provider: set it up in the Security panel, then sign in with the button on the
 * web GUI's and the portal's sign-in pages.
 */
import { test, expect, Page } from '@playwright/test';
import { DialogLog, RunningServer, openPanel, seedAndStart, signInAdmin } from './helpers';
import { startFakeOidc, FakeOidc } from '../src/__tests__/helpers/fake-oidc';

test.describe.configure({ mode: 'serial' });

const CLIENT = 'slightsftp-e2e';
const SECRET = 'E2e-Client-Secret';
let srv: RunningServer;
let idp: FakeOidc;
let page: Page;
let dialogs: DialogLog;
let errors: Error[];

test.beforeAll(async ({ browser }) => {
  idp = await startFakeOidc({ clientId: CLIENT, clientSecret: SECRET });
  srv = await seedAndStart('oidc', db => {
    db.createUser({ username: 'hana', password: 'Hana-Pass-1234', passwordEnabled: true, guiEnabled: true });
    db.updateUser('hana', { portalEnabled: true });
  });
  ({ page, dialogs, errors } = await signInAdmin(browser, srv.baseURL));
});

test.afterAll(async () => {
  await page?.context().close();
  await srv?.stop();
  await idp?.close();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test('checkboxes inside their labels sit on the same line as the text', async () => {
  // .form-group inputs are full width; a checkbox inside a <label> must not be
  for (const [panel, card] of [['security', '#oidc-card'], ['security', '#acme-card'], ['webhooks', '#email-card'], ['security', '#backupScheduleForm']] as const) {
    await openPanel(page, panel);
    const boxes = page.locator(`${card} .form-group label > input[type="checkbox"]`);
    const n = await boxes.count();
    expect(n).toBeGreaterThan(0);
    for (let i = 0; i < n; i++) {
      const box = boxes.nth(i);
      if (!(await box.isVisible())) continue;
      const b = (await box.boundingBox())!;
      const l = (await box.locator('xpath=..').boundingBox())!;
      expect(b.width, `${card} checkbox ${i} width`).toBeLessThan(40);
      expect(b.x - l.x, `${card} checkbox ${i} starts its label`).toBeLessThan(5);
      expect(b.y, `${card} checkbox ${i} on the first line`).toBeLessThan(l.y + 20);
    }
  }
});

test('set up single sign-on in the Security panel', async () => {
  await openPanel(page, 'security');
  const card = page.locator('#oidc-card');
  await expect(card.locator('#oidcRedirect')).toHaveValue(`${srv.baseURL}/auth/oidc/callback`);
  await card.getByLabel('Enable single sign-on').check();
  await card.getByLabel('Issuer URL').fill(idp.issuer);
  await card.getByLabel('Client (application) ID').fill(CLIENT);
  await card.getByLabel('Client secret').fill(SECRET);
  await card.getByLabel(/Ignore the domain/).check();
  await card.getByLabel(/Allowed domains/).fill('contoso.com');
  await card.getByLabel('Button label').fill('Sign in with Contoso');
  const since = dialogs.mark();
  await card.getByRole('button', { name: 'Save' }).click();
  await dialogs.waitFor(/Single sign-on settings saved/, { since });
  await expect(card.getByLabel('Client secret')).toHaveAttribute('placeholder', /saved/);
});

test('web GUI: the button signs hana@contoso.com in as hana', async ({ browser }) => {
  idp.nextUser = { sub: 'h-1', preferred_username: 'hana@contoso.com' };
  const ctx = await browser.newContext({ baseURL: srv.baseURL });
  try {
    const p = await ctx.newPage();
    await p.goto('/login');
    await p.getByRole('link', { name: 'Sign in with Contoso' }).click();
    await expect(p).toHaveURL(`${srv.baseURL}/`);
    await expect(p.locator('#currentUser, .user-info').first()).toContainText('hana');
  } finally {
    await ctx.close();
  }
});

test('portal: the button signs in; an unknown person sees why not', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: srv.baseURL });
  try {
    const p = await ctx.newPage();
    idp.nextUser = { sub: 'x-9', preferred_username: 'stranger@contoso.com' };
    await p.goto('/files');
    await p.getByRole('link', { name: 'Sign in with Contoso' }).click();
    await expect(p.locator('#loginError')).toContainText('stranger has no SLightSFTP account');
    await expect(p).toHaveURL(`${srv.baseURL}/files`); // the error is taken out of the address

    idp.nextUser = { sub: 'h-1', preferred_username: 'hana@contoso.com' };
    await p.getByRole('link', { name: 'Sign in with Contoso' }).click();
    await expect(p.locator('#filesView')).toBeVisible();
  } finally {
    await ctx.close();
  }
});
