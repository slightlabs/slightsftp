/**
 * Production hardening, end to end: the "not encrypted" warning on plain HTTP
 * from another machine, and listening on one address only (webBindAddress).
 */
import * as http from 'http';
import * as os from 'os';
import { test, expect, chromium, Browser } from '@playwright/test';
import { ADMIN_PASSWORD, RunningServer, seedAndStart } from './helpers';

/** A non-loopback IPv4 address of this machine, if it has one. */
function lanAddress(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return undefined;
}

/** Whether a plain HTTP GET reaches the server at host:port. */
function reachable(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.get({ host, port, path: '/login', timeout: 3000 }, res => { res.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

test.describe('plain-HTTP warning', () => {
  let srv: RunningServer;
  let browser: Browser;
  test.beforeAll(async () => {
    srv = await seedAndStart('slightsftp-e2e-http-warning-');
    // "gui.test" stands for the server's name on the network: not this machine as far as the page knows
    browser = await chromium.launch({ args: ['--host-resolver-rules=MAP gui.test 127.0.0.1'] });
  });
  test.afterAll(async () => {
    await browser?.close();
    await srv?.stop();
  });

  test('opened by name over HTTP: the sign-in page and the dashboard warn', async () => {
    const page = await browser.newPage();
    const url = `http://gui.test:${srv.port}`;
    await page.goto(`${url}/login`);
    await expect(page.locator('#httpWarning')).toBeVisible();
    await expect(page.locator('#httpWarning')).toContainText('not encrypted');
    await page.fill('#username', 'admin');
    await page.fill('#password', ADMIN_PASSWORD);
    await page.click('#loginBtn');
    await page.waitForURL(`${url}/`);
    await expect(page.locator('#httpWarning')).toBeVisible();
    await expect(page.locator('#httpWarning')).toContainText('Turn on HTTPS');
    await page.close();
  });

  test('opened on this machine (127.0.0.1): no warning', async () => {
    const page = await browser.newPage();
    await page.goto(`${srv.baseURL}/login`);
    await expect(page.locator('#loginBtn')).toBeVisible();
    await expect(page.locator('#httpWarning')).toBeHidden();
    await page.fill('#username', 'admin');
    await page.fill('#password', ADMIN_PASSWORD);
    await page.click('#loginBtn');
    await page.waitForURL(`${srv.baseURL}/`);
    await expect(page.locator('#currentUser')).toContainText('admin');
    await expect(page.locator('#httpWarning')).toBeHidden();
    await page.close();
  });
});

test.describe('listen address', () => {
  const lan = lanAddress();

  test('by default the server is reachable on every address', async () => {
    test.skip(!lan, 'this machine has no network address besides loopback');
    const srv = await seedAndStart('slightsftp-e2e-bind-default-');
    try {
      expect(await reachable('127.0.0.1', srv.port)).toBe(true);
      expect(await reachable(lan!, srv.port)).toBe(true);
    } finally {
      await srv.stop();
    }
  });

  test('with webBindAddress 127.0.0.1 it is reachable only from this machine', async () => {
    const srv = await seedAndStart('slightsftp-e2e-bind-local-', db => db.setSetting('webBindAddress', '127.0.0.1'));
    try {
      expect(await reachable('127.0.0.1', srv.port)).toBe(true);
      if (lan) expect(await reachable(lan, srv.port)).toBe(false);
    } finally {
      await srv.stop();
    }
  });
});
