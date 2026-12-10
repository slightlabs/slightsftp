import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { Browser, Dialog, Page } from '@playwright/test';

export const ROOT = path.resolve(__dirname, '..');
export const DIST = path.join(ROOT, 'dist');

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `slightsftp-e2e-${prefix}-`));
}

export function httpStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(url, res => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
  });
}

export async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await httpStatus(url)) < 500) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

/** Start the real headless entrypoint (dist/web-only.js) in an isolated working directory. */
export async function startWebOnlyServer(cwd: string, port: number): Promise<ChildProcess> {
  if (!fs.existsSync(path.join(DIST, 'web-only.js'))) {
    throw new Error('dist/ is missing — run `npm run build` (or `npm run test:e2e`) first');
  }
  const child = spawn(process.execPath, [path.join(DIST, 'web-only.js')], {
    cwd,
    env: { ...process.env, WEB_PORT: String(port), SLIGHTSFTP_NO_UPDATE_CHECK: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', d => { output += d; });
  child.stderr!.on('data', d => { output += d; });
  try {
    await waitForHttp(`http://127.0.0.1:${port}/login`);
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(`${(err as Error).message}\n--- server output ---\n${output}`);
  }
  return child;
}

/** Full listener-level permissions for a user on a listener. */
export const allListenerPerms = (userId: number, listenerId: number) => ({
  userId, listenerId, canRead: true, canCreate: true, canEdit: true, canAppend: true,
  canDelete: true, canList: true, canCreateDir: true, canRename: true,
});

/** A virtual path with every permission, covering subfolders. */
export const fullVirtualPath = (userId: number, virtualPath: string, localPath: string) => ({
  userId, virtualPath, localPath, canRead: true, canWrite: true, canAppend: true, canDelete: true,
  canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true,
});

export interface RunningServer {
  workDir: string;
  server: ChildProcess;
  port: number;
  baseURL: string;
  stop(): Promise<void>;
}

/**
 * Seed config.db in a fresh working directory with the compiled DatabaseManager
 * (an admin "admin" / ADMIN_PASSWORD exists and the setup wizard is done unless
 * the seed says otherwise), then start dist/web-only.js on a free port.
 */
export const ADMIN_PASSWORD = 'Admin-Pass-1';
export async function seedAndStart(
  prefix: string,
  seed: (db: any, workDir: string) => void | Promise<void> = () => undefined,
  options: { admin?: boolean; setupComplete?: boolean } = {},
): Promise<RunningServer> {
  const workDir = makeTempDir(prefix);
  const { DatabaseManager } = require(path.join(DIST, 'database.js'));
  const db = new DatabaseManager(path.join(workDir, 'config.db'));
  await db.init();
  if (options.admin !== false) db.createUser({ username: 'admin', password: ADMIN_PASSWORD, passwordEnabled: true, guiEnabled: true });
  if (options.setupComplete !== false) db.setSetting('setupComplete', 'true');
  await seed(db, workDir);
  db.close();
  const port = await getFreePort();
  const server = await startWebOnlyServer(workDir, port);
  return {
    workDir, server, port, baseURL: `http://127.0.0.1:${port}`,
    async stop() {
      await stopProcess(server);
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/**
 * Browser dialogs (alert / confirm / prompt) recorded, and answered: prompts take
 * the next queued answer (or their default), confirms are accepted unless
 * `dismissNext` is set.
 */
export class DialogLog {
  messages: string[] = [];
  answers: string[] = [];
  dismissNext = false;
  attach(page: Page): void {
    page.on('dialog', async (d: Dialog) => {
      this.messages.push(d.message());
      if (this.dismissNext && d.type() === 'confirm') {
        this.dismissNext = false;
        await d.dismiss();
      } else if (d.type() === 'prompt') {
        await d.accept(this.answers.length ? this.answers.shift() : d.defaultValue());
      } else {
        await d.accept();
      }
    });
  }
  get last(): string | undefined { return this.messages[this.messages.length - 1]; }
  /** A position in the log, for waitFor(..., { since }). */
  mark(): number { return this.messages.length; }
  /** Wait until a dialog whose text matches has been shown (after `since`, if given). */
  async waitFor(pattern: RegExp, { timeoutMs = 10_000, since = 0 }: { timeoutMs?: number; since?: number } = {}): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.messages.slice(since).find(m => pattern.test(m));
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`No dialog matching ${pattern}; saw:\n${this.messages.join('\n')}`);
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

/** Sign in to the admin GUI in a new browser context. Page errors fail the test. */
export async function signInAdmin(
  browser: Browser, baseURL: string, username = 'admin', password = ADMIN_PASSWORD,
): Promise<{ page: Page; dialogs: DialogLog; errors: Error[] }> {
  const context = await browser.newContext({ baseURL, acceptDownloads: true });
  const page = await context.newPage();
  const dialogs = new DialogLog();
  dialogs.attach(page);
  const errors: Error[] = [];
  page.on('pageerror', err => errors.push(err));
  await page.goto('/login');
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('#loginBtn');
  await page.waitForURL(`${baseURL}/`);
  await page.locator('#currentUser').filter({ hasText: username }).waitFor();
  return { page, dialogs, errors };
}

/** Open a panel from the sidebar. */
/** Open a tab of the Edit User dialog (it starts on Sign-in). */
export const openUserTab = (page: Page, tab: 'Sign-in' | 'Access' | 'Folders' | 'Limits') =>
  page.locator('#editUserForm').getByRole('tab', { name: tab }).click();

export const openPanel = (page: Page, panel: string) => page.locator(`.sidebar-item[data-panel="${panel}"]`).click();

/** A row of an admin table whose text contains `text`. */
export const tableRow = (page: Page, tbody: string, text: string | RegExp) => page.locator(`${tbody} tr`, { hasText: text });

/** Connect a real SFTP client (password or private key). */
export async function sftpClient(port: number, username: string, auth: { password?: string; privateKey?: string | Buffer }): Promise<any> {
  const SftpClient = require('ssh2-sftp-client');
  const client = new SftpClient();
  await client.connect({ host: '127.0.0.1', port, username, ...auth, readyTimeout: 5000, retries: 0 });
  return client;
}

/** Try an SFTP login and report whether it worked. */
export async function sftpCanLogin(port: number, username: string, auth: { password?: string; privateKey?: string | Buffer }): Promise<boolean> {
  try {
    const client = await sftpClient(port, username, auth);
    await client.end();
    return true;
  } catch {
    return false;
  }
}

/** Collects HTTP requests sent to it (a stand-in for Slack, a SIEM webhook, ...). */
export async function startRecorder(): Promise<{ url: string; requests: { headers: http.IncomingHttpHeaders; body: string }[]; close(): Promise<void> }> {
  const requests: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { requests.push({ headers: req.headers, body }); res.writeHead(200).end('ok'); });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const { port } = srv.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}/hook`, requests, close: () => new Promise(r => srv.close(() => r())) };
}

export async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(r => child.once('exit', r));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

/**
 * An Ed25519 key pair (OpenSSH format) that ssh2 can read back. ssh2's own
 * generateKeyPairSync drops the leading zero byte of a public key that starts
 * with one (about 1 key in 256), and such a key is then rejected as malformed.
 */
export function generateSshKeyPair(): { private: string; public: string } {
  const { utils } = require('ssh2');
  for (;;) {
    const key = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(key.private) instanceof Error) && !(utils.parseKey(key.public) instanceof Error)) return key;
  }
}
