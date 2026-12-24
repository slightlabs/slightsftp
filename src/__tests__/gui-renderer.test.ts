/**
 * @jest-environment jsdom
 *
 * gui-renderer.test.ts — drives the REAL dashboard GUI (src/index.html +
 * src/renderer.js) in jsdom. `require('electron')` is answered with a fake
 * ipcRenderer backed by an in-memory model, so every click / form submission
 * is verified by the exact IPC call it produces and the DOM it renders.
 */
import * as fs from 'fs';
import { DASHBOARD_SCRIPTS, readGuiFile } from './helpers/gui-sources';
import * as path from 'path';

type Handler = (...args: any[]) => any;

const SRC = path.join(__dirname, '..');
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const XSS = '<img src=x onerror="window.__pwned=true">';

// ─── in-memory backend model ───────────────────────────────────────────────
const model = {
  listeners: [
    { id: 1, name: 'Main SFTP', protocol: 'SFTP', bindingIp: '0.0.0.0', port: 2222, enabled: true },
    { id: 2, name: 'Legacy FTP', protocol: 'FTP', bindingIp: '0.0.0.0', port: 2121, enabled: true },
  ],
  running: new Set<number>([1]),
  webRunning: false,
  users: [
    { id: 1, username: 'admin', passwordEnabled: true, publicKey: '', guiEnabled: true },
    { id: 2, username: 'carol', passwordEnabled: true, publicKey: 'AAAAB3Nza', guiEnabled: false },
  ],
  userListeners: { 2: [1] } as Record<number, number[]>,
  permissions: {
    '2:1': { userId: 2, listenerId: 1, canRead: true, canCreate: true, canEdit: true, canAppend: false, canDelete: false, canList: true, canCreateDir: false, canRename: false },
  } as Record<string, any>,
  virtualPaths: {
    2: [{ id: 10, userId: 2, virtualPath: '/', localPath: '/srv/carol', canRead: true, canWrite: true, canAppend: true, canDelete: false, canList: true, canCreateDir: false, canRename: false, applyToSubdirs: true }],
  } as Record<number, any[]>,
  sessions: [
    { sessionId: 's-1', username: 'carol', protocol: 'SFTP', listenerId: 1, listenerName: 'Main SFTP', ipAddress: '10.0.0.5', connectedAt: new Date(Date.now() - 65_000).toISOString(),
      uploadedBytes: 2 * 1024 * 1024, downloadedBytes: 512,
      transfers: [{ path: `/${XSS}.iso`, direction: 'upload', bytes: 1024 * 1024, startedAt: new Date().toISOString(), bytesPerSecond: 256 * 1024 }] },
  ],
  activities: [
    { id: 1, listenerId: 1, username: 'carol', action: 'UPLOAD', path: `/${XSS}.txt`, success: true, timestamp: nowSql(), bytes: 2048, checksum: 'a'.repeat(64) },
    { id: 2, listenerId: 1, username: 'carol', action: 'LOGIN_FAILED', path: '/', success: false, timestamp: nowSql() },
    { id: 3, listenerId: null, username: 'admin', action: 'GUI_LOGIN', path: '/', success: true, timestamp: nowSql() },
  ],
  settings: { logRetentionDays: '30' } as Record<string, string>,
  adminTotp: false,
  tokens: [] as any[],
  ldap: { enabled: false, url: '', baseDn: '', bindDn: '', userFilter: '(uid={username})', tlsVerify: true } as any,
  trashSettings: { enabled: true, retentionDays: 30 },
  trash: [
    { id: 1, username: 'carol', virtualPath: `/${XSS}.doc`, size: 4096, deletedAt: new Date().toISOString() },
    { id: 2, username: 'carol', virtualPath: '/old.txt', size: 10, deletedAt: new Date().toISOString() },
  ] as any[],
  automations: [] as any[],
  webhooks: [] as any[],
  groups: [] as any[],
  oidc: { enabled: false, issuer: '', clientId: '', scopes: 'openid email profile', usernameClaim: 'preferred_username', stripDomain: false, gui: true, portal: true, buttonLabel: 'Sign in with single sign-on', publicUrl: '', hasClientSecret: false, redirectUri: 'http://localhost:3000/auth/oidc/callback' } as any,
  email: { enabled: false, host: 'smtp.example.com', port: 587, security: 'starttls', verifyTls: true, username: 'mailer', from: 'files@example.com', to: ['ops@example.com'], events: ['alert'], usernameFilter: '', pathPrefix: '', batchSeconds: 60, hasPassword: true, lastResult: 'failed 2026-12-05T10:00:00Z: 535 Authentication failed' } as any,
  acme: { settings: { enabled: false, domains: [], email: '', directory: 'production', httpPort: 80, agreeTos: false }, status: { state: 'off' } } as any,
  storage: [] as any[],
  audit: { checksumUploads: true, syslog: { enabled: false, host: '', port: 514, protocol: 'udp', facility: 16 } } as any,
  backupSchedule: { enabled: false, intervalHours: 24, keep: 7, directory: '', hasPassphrase: false, lastRunAt: null, lastResult: null } as any,
  security: { enabled: true, maxFailures: 5, windowMinutes: 10, banMinutes: 15, allowlist: '127.0.0.0/8, ::1' },
  service: { state: 'unsupported', webPort: 3000, url: null } as { state: string; webPort: number; url: string | null; error?: string },
  bans: [{ ip: '203.0.113.9', reason: `5 failed logins in 10 min (last: SFTP as ${XSS})`, bannedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 900_000).toISOString() }] as any[],
  shares: [
    { id: 7, owner: 'carol', virtualPath: `/${XSS}.pdf`, type: 'download', status: 'active', downloadCount: 1, maxDownloads: 5, expiresAt: null, hasPassword: true },
    { id: 8, owner: 'carol', virtualPath: '/inbox', type: 'upload', status: 'expired', downloadCount: 0, maxDownloads: null, expiresAt: '2026-01-01T00:00:00.000Z', hasPassword: false },
  ] as any[],
  files: {
    '/': [
      { name: 'sub', isDirectory: true, size: 0, mtime: new Date().toISOString() },
      { name: "it's here.txt", isDirectory: false, size: 2048, mtime: new Date().toISOString() },
      { name: `${XSS}.txt`, isDirectory: false, size: 1, mtime: new Date().toISOString() },
    ],
    '/sub': [{ name: 'deep.txt', isDirectory: false, size: 10, mtime: new Date().toISOString() }],
  } as Record<string, any[]>,
};

const backend: Record<string, Handler> = {
  'get-authenticated-user': () => ({ username: 'admin', id: 1, totpEnabled: model.adminTotp }),
  'totp-setup': () => ({ secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: 'otpauth://totp/x', qrSvg: '<svg id="qr-svg"></svg>' }),
  'totp-enable': (code: string) => { if (code !== '123456') throw new Error("Error invoking remote method 'totp-enable': Error: That code is not valid."); model.adminTotp = true; return { success: true, recoveryCodes: ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'] }; },
  'totp-recovery-codes': (code: string) => { if (code !== '123456') throw new Error("Error invoking remote method 'totp-recovery-codes': Error: Invalid two-factor code"); return { recoveryCodes: ['GGGG-HHHH-JJJJ'] }; },
  'totp-disable': () => { model.adminTotp = false; return { success: true }; },
  'get-server-identity': () => ({ sshHostKeyFingerprint: 'SHA256:abcDEF123' }),
  'get-shares': () => model.shares,
  'get-automations': () => model.automations,
  'create-automation': (r: any) => {
    if (r.targetFolder === '/') throw new Error('The target folder must be a different folder');
    const rule = { id: model.automations.length + 1, enabled: true, lastRunAt: null, ...r };
    model.automations.push(rule);
    return rule;
  },
  'update-automation': (id: number, u: any) => Object.assign(model.automations.find(r => r.id === id)!, u),
  'delete-automation': (id: number) => { model.automations = model.automations.filter(r => r.id !== id); return { success: true }; },
  'preview-automation': (r: any) => (r.folder === '/empty' ? { files: 0, bytes: 0, list: [] }
    : { files: 3, bytes: 2048, list: [{ username: 'carol', path: `/${XSS}.log`, size: 1, modified: '2026-01-01T00:00:00.000Z' }] }),
  'run-automation': (id: number) => { Object.assign(model.automations.find(r => r.id === id)!, { lastRunAt: new Date().toISOString(), lastResult: 'failed: 1 file deleted, 1 failed' }); return { files: 1, failed: 1, message: 'failed: 1 file deleted, 1 failed' }; },
  'get-webhooks': () => model.webhooks,
  'get-security-settings': () => model.security,
  'set-security-settings': (u: any) => { Object.assign(model.security, u); return model.security; },
  'get-ip-bans': () => model.bans,
  'get-api-tokens': () => model.tokens,
  'get-ldap-settings': () => ({ ...model.ldap, hasBindPassword: true }),
  'set-ldap-settings': (u: any) => { Object.assign(model.ldap, u); return model.ldap; },
  'test-ldap': (u: string) => ({ ok: true, message: u ? `Found uid=${u},dc=example,dc=com` : 'Connected' }),
  'get-app-info': () => ({ version: '1.5.0', deployment: 'Docker', system: 'linux x64' }),
  'check-for-update': () => ({ currentVersion: '1.5.0', latestVersion: '1.6.0', updateAvailable: true, url: 'https://github.com/slightlabs/slightsftp/releases/tag/v1.6.0' }),
  'open-external': () => true,
  'export-backup': () => ({ success: true, path: '/home/admin/slightsftp-backup.json' }),
  'import-backup': () => ({ success: true, users: 3, listeners: 2, restoredFiles: [] }),
  'create-api-token': (name: string) => { const t = { id: model.tokens.length + 1, name, hint: 'sst_abc123', createdAt: new Date().toISOString(), lastUsedAt: null, expiresAt: null }; model.tokens.push(t); return { ...t, token: 'sst_abc123SECRET' }; },
  'revoke-api-token': (id: number) => { model.tokens = model.tokens.filter(t => t.id !== id); return { success: true }; },
  'get-trash': () => ({ settings: model.trashSettings, items: model.trash }),
  'set-trash-settings': (u: any) => Object.assign(model.trashSettings, u),
  'restore-trash-item': (id: number) => { model.trash = model.trash.filter(t => t.id !== id); return { success: true }; },
  'purge-trash-item': (id: number) => { model.trash = model.trash.filter(t => t.id !== id); return { success: true }; },
  'empty-trash': () => { const count = model.trash.length; model.trash = []; return { success: true, count }; },
  'get-audit-settings': () => model.audit,
  'get-backup-schedule': () => model.backupSchedule,
  'set-backup-schedule': (u: any) => {
    const { passphrase, ...rest } = u;
    Object.assign(model.backupSchedule, rest, passphrase === undefined ? {} : { hasPassphrase: passphrase !== null });
    return model.backupSchedule;
  },
  'run-backup-now': () => {
    Object.assign(model.backupSchedule, { lastRunAt: new Date().toISOString(), lastResult: 'ok: slightsftp-backup-20261127T000000Z.json' });
    return { success: true, file: '/data/backups/slightsftp-backup-20261127T000000Z.json', encrypted: model.backupSchedule.hasPassphrase };
  },
  'set-audit-settings': (u: any) => { model.audit = { ...model.audit, ...u, syslog: { ...model.audit.syslog, ...(u.syslog || {}) } }; return model.audit; },
  'test-syslog': () => ({ ok: false, error: 'connect ECONNREFUSED' }),
  'unban-ip': (ip: string) => { model.bans = model.bans.filter(b => b.ip !== ip); return { success: true }; },
  'create-webhook': (h: any) => { const hook = { id: model.webhooks.length + 1, enabled: true, lastStatus: null, hasSecret: !!h.secret, ...h }; model.webhooks.push(hook); return hook; },
  'update-webhook': (id: number, u: any) => { Object.assign(model.webhooks.find(h => h.id === id)!, u); return model.webhooks.find(h => h.id === id); },
  'delete-webhook': (id: number) => { model.webhooks = model.webhooks.filter(h => h.id !== id); return { success: true }; },
  'test-webhook': () => ({ ok: true, status: 200, attempts: 1 }),
  'get-storage-connections': () => model.storage,
  'create-storage-connection': (input: any) => {
    const { secretAccessKey, connectionString, accountKey, ...rest } = input.config;
    const conn = { id: model.storage.length + 1, name: input.name, type: input.type, config: { ...rest, hasSecretAccessKey: !!secretAccessKey }, usedBy: [] };
    model.storage.push(conn);
    return conn;
  },
  'update-storage-connection': (id: number, input: any) => { const c = model.storage.find(x => x.id === id)!; c.name = input.name; return c; },
  'delete-storage-connection': (id: number) => {
    const c = model.storage.find(x => x.id === id)!;
    if (c.usedBy.length) throw new Error("Error invoking remote method 'delete-storage-connection': Error: Still used by carol → /cloud");
    model.storage = model.storage.filter(x => x.id !== id);
    return { success: true };
  },
  'test-storage-connection': (input: any) => (input.config?.bucket === 'wrong' ? { ok: false, message: 'NoSuchBucket' } : { ok: true, message: 'Connected: listing, upload, download and delete all work' }),
  'revoke-share': (id: number) => { model.shares.find(x => x.id === id)!.status = 'revoked'; return { success: true }; },
  'logout': () => ({ success: true }),
  'get-all-listener-statuses': () => [
    ...model.listeners.map(l => ({ listener: l, running: model.running.has(l.id) })),
    { listener: { id: -1, name: 'Web GUI Server', protocol: 'HTTP', bindingIp: '0.0.0.0', port: 3000, enabled: true }, running: model.webRunning },
  ],
  'get-all-listeners': () => model.listeners,
  'get-listener': (id: number) => model.listeners.find(l => l.id === id),
  'create-listener': (l: any) => { const id = model.listeners.length + 1; model.listeners.push({ ...l, id }); return id; },
  'update-listener': (id: number, u: any) => { Object.assign(model.listeners.find(l => l.id === id)!, u); },
  'delete-listener': (id: number) => { model.listeners = model.listeners.filter(l => l.id !== id); },
  'start-listener': (id: number) => { model.running.add(id); },
  'stop-listener': (id: number) => { model.running.delete(id); },
  'get-web-server-status': () => ({ running: model.webRunning, port: model.webRunning ? 3000 : null }),
  'get-service-status': () => ({ ...model.service }),
  'install-service': (port: number) => {
    model.service = { state: 'running', webPort: port, url: `http://localhost:${port}` };
    return { ...model.service };
  },
  'uninstall-service': () => { model.service = { state: 'not-installed', webPort: model.service.webPort, url: null }; return { ...model.service }; },
  'stop-service': () => { model.service = { ...model.service, state: 'stopped', url: null }; return { ...model.service }; },
  'start-service': () => { model.service = { ...model.service, state: 'running', url: `http://localhost:${model.service.webPort}` }; return { ...model.service }; },
  'restart-service': () => ({ ...model.service }),
  'start-web-server': (port?: number) => { model.webRunning = true; return { success: true, port: port || 3000 }; },
  'stop-web-server': () => { model.webRunning = false; return { success: true }; },
  'get-all-users': () => model.users,
  'get-oidc-settings': () => JSON.parse(JSON.stringify(model.oidc)),
  'set-oidc-settings': (input: any) => {
    if (input.enabled && !input.issuer) throw new Error('Enter the issuer URL of your identity provider');
    Object.assign(model.oidc, input, { hasClientSecret: model.oidc.hasClientSecret || !!input.clientSecret }); delete model.oidc.clientSecret; return model.oidc;
  },
  'get-email-settings': () => JSON.parse(JSON.stringify(model.email)),
  'set-email-settings': (input: any) => { Object.assign(model.email, input, { to: String(input.to).split(/[\s,]+/).filter(Boolean) }); delete model.email.password; return model.email; },
  'test-email': (input: any) => { if (input.host === 'bad.example.com') throw new Error('connect ECONNREFUSED'); return { ok: true }; },
  'get-acme': () => JSON.parse(JSON.stringify(model.acme)),
  'set-acme': (input: any) => {
    if (input.enabled && !input.agreeTos) throw new Error('Accept the certificate authority\'s terms of service');
    model.acme.settings = { ...model.acme.settings, ...input, domains: String(input.domains).split(/[\s,]+/).filter(Boolean) };
    return JSON.parse(JSON.stringify(model.acme));
  },
  'issue-acme-certificate': () => {
    model.acme.status = { state: 'valid', domains: model.acme.settings.domains, notAfter: '2027-03-01T00:00:00.000Z' };
    return JSON.parse(JSON.stringify(model.acme));
  },
  'get-groups': () => model.groups.map(g => ({ id: g.id, name: g.name, description: g.description, memberCount: g.members.length })),
  'get-group': (id: number) => JSON.parse(JSON.stringify(model.groups.find(g => g.id === id))),
  'get-group-memberships': () => Object.fromEntries(model.users.map(u => [u.username, model.groups.filter(g => g.members.includes(u.username)).map(g => g.name)])),
  'create-group': (g: any) => {
    if (model.groups.some(x => x.name.toLowerCase() === g.name.toLowerCase())) throw new Error(`A group named "${g.name}" already exists`);
    const group = { ...g, id: model.groups.length + 1, folders: g.folders.map((f: any, i: number) => ({ ...f, id: 100 + i })) };
    model.groups.push(group);
    return group;
  },
  'update-group': (id: number, g: any) => { Object.assign(model.groups.find(x => x.id === id)!, g); return model.groups.find(x => x.id === id); },
  'delete-group': (id: number) => { model.groups = model.groups.filter(g => g.id !== id); return { success: true }; },
  'get-user': (u: string) => model.users.find(x => x.username === u),
  'create-user': (u: any) => { model.users.push({ ...u, id: model.users.length + 1 }); return model.users.length; },
  'update-user': () => undefined,
  'delete-user': (u: string) => { model.users = model.users.filter(x => x.username !== u); },
  'get-user-listeners': (id: number) => model.userListeners[id] || [],
  'get-user-usage': () => ({ usedBytes: 5 * 1024 * 1024, quotaBytes: 10 * 1024 * 1024 }),
  'get-virtual-paths': (id: number) => (model.virtualPaths[id] || []).map(v => ({ ...v })),
  'get-permission': (u: number, l: number) => model.permissions[`${u}:${l}`],
  'select-directory': () => '/picked/folder',
  'get-active-sessions': () => model.sessions,
  'disconnect-session': (id: string) => { const before = model.sessions.length; model.sessions = model.sessions.filter(s => s.sessionId !== id); return model.sessions.length < before; },
  'get-recent-activities': () => model.activities,
  'get-activity-count': () => model.activities.length,
  'get-all-settings': () => model.settings,
  'get-setting': (k: string) => model.settings[k],
  'set-setting': (k: string, v: string) => { model.settings[k] = v; },
  'get-old-logs-stats': () => ({ count: 4 }),
  'cleanup-old-activities': () => ({ count: 4 }),
  'clear-all-activities': () => { const count = model.activities.length; model.activities = []; return { count }; },
  'clear-activities-by-date': () => ({ count: 2 }),
  'export-activity-log': () => ({ success: true }),
  'browse-files': (_u: string, p: string) => {
    if (!model.files[p]) throw new Error('Path not found');
    return { files: model.files[p] };
  },
  'download-file': (_u: string, p: string) => ({ success: true, savedPath: `/home/admin/Downloads${p}` }),
};

const ipcRenderer = {
  invoke: jest.fn(async (channel: string, ...args: any[]) => {
    const handler = backend[channel];
    if (!handler) throw new Error(`Unknown IPC channel: ${channel}`);
    return handler(...args);
  }),
  on: jest.fn(),
};

// ─── helpers ───────────────────────────────────────────────────────────────
const realSetImmediate: (cb: () => void) => void = jest.requireActual('timers').setImmediate;
const flush = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise<void>(r => realSetImmediate(r)); };
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as unknown as T;
const $$ = (sel: string) => Array.from(document.querySelectorAll(sel)) as HTMLElement[];
const calls = (channel: string) => ipcRenderer.invoke.mock.calls.filter(([c]) => c === channel).map(([, ...a]) => a);
const lastCall = (channel: string) => calls(channel).at(-1);
const buttonByText = (root: ParentNode, text: string) =>
  Array.from(root.querySelectorAll('button')).find(b => b.textContent!.trim() === text) as HTMLButtonElement;
const openPanel = async (panel: string) => { $(`.sidebar-item[data-panel="${panel}"]`).click(); await flush(); };
const setField = (form: HTMLFormElement, name: string, value: string | boolean) => {
  const el = form.querySelector(`[name="${name}"]`) as HTMLInputElement;
  if (typeof value === 'boolean') el.checked = value; else el.value = value;
};
const submit = async (form: HTMLFormElement) => {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await flush();
};

// ─── bootstrap the real page ───────────────────────────────────────────────
beforeAll(async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });

  // jsdom has no canvas implementation: give the activity chart a no-op 2D context
  const noop = () => undefined;
  const ctx = new Proxy({}, { get: (_t, prop) => (prop === 'measureText' ? () => ({ width: 10 }) : noop), set: () => true });
  (HTMLCanvasElement.prototype as any).getContext = () => ctx;

  (window as any).alert = jest.fn();
  (window as any).confirm = jest.fn(() => true);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: jest.fn().mockResolvedValue(undefined) }, configurable: true });
  (window as any).require = (mod: string) => {
    if (mod === 'electron') return { ipcRenderer };
    throw new Error(`Cannot find module '${mod}'`);
  };

  const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  document.documentElement.innerHTML = html.replace(/<script src="[^"]+"><\/script>/g, '');

  for (const file of DASHBOARD_SCRIPTS) {
    const script = document.createElement('script');
    script.textContent = readGuiFile(file);
    document.body.appendChild(script);
  }
  document.dispatchEvent(new Event('DOMContentLoaded'));
  window.dispatchEvent(new Event('DOMContentLoaded'));
  await flush();
});

afterAll(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

beforeEach(() => {
  (window.alert as jest.Mock).mockClear();
  (window.confirm as jest.Mock).mockClear().mockReturnValue(true);
});

// ─── tests ─────────────────────────────────────────────────────────────────
describe('Dashboard GUI (index.html + renderer.js)', () => {
  test('page script only uses IPC channels the backend knows', () => {
    const unknown = ipcRenderer.invoke.mock.calls.map(([c]) => c).filter(c => !backend[c]);
    expect(unknown).toEqual([]);
  });

  describe('dashboard panel', () => {
    test('shows the signed-in user', () => {
      expect($('#currentUser').textContent).toBe('admin');
    });

    test('renders user, session and listener statistics', () => {
      expect($('#totalUsersCount').textContent).toBe('2');
      expect($('#activeSessionsCount').textContent).toBe('1');
      expect($('#activeUsersCount').textContent).toBe('1');
      const overview = $('#server-overview').textContent!.replace(/\s+/g, ' ');
      expect(overview).toContain('3 Total Listeners');
      expect(overview).toContain('1 Running');
      expect(overview).toContain('2 Stopped');
      expect($('#active-listeners').textContent).toContain('Main SFTP');
      expect($('#active-listeners').textContent).not.toContain('Legacy FTP');
    });

    test('the activity chart legend sits below the chart, not over the newest data', () => {
      const legend = $('#chartLegend');
      expect(legend.textContent).toMatch(/Success\s*Errors/);
      expect(legend.closest('.chart')).toBeNull();
      expect($('#activityChart').parentElement!.contains(legend)).toBe(false);
    });

    test('renders recent activity with success / error styling and listener names', () => {
      const items = $$('#dashboard-activity .activity-item');
      expect(items).toHaveLength(3);
      expect(items[1].classList.contains('activity-error')).toBe(true);
      expect(items[2].textContent).toContain('[Admin GUI] admin: GUI_LOGIN');
    });

    test('shows transfers in progress with speed', () => {
      const live = $('#live-transfers').textContent!.replace(/\s+/g, ' ');
      expect(live).toContain(`carol /${XSS}.iso — 1 MB at 256 KB/s (SFTP)`);
      expect($('#live-transfers').querySelector('img')).toBeNull();
    });

    test('activity paths are rendered as text, never as HTML (no script injection)', () => {
      const upload = $$('#dashboard-activity .activity-item')[0];
      expect(upload.querySelector('img')).toBeNull();
      expect(upload.textContent).toContain(XSS);
      expect(upload.textContent).toContain('(2 KB) sha256:aaaaaaaaaaaa…');
      expect((window as any).__pwned).toBeUndefined();
    });

    test('auto-refreshes when the main process pushes an activity update', async () => {
      const handler = ipcRenderer.on.mock.calls.find(([ch]) => ch === 'activity-update')![1];
      const before = calls('get-active-sessions').length;
      handler();
      await flush();
      expect(calls('get-active-sessions').length).toBeGreaterThan(before);
    });

    test('the activity chart polls every second', async () => {
      const before = calls('get-recent-activities').length;
      jest.advanceTimersByTime(3000);
      await flush();
      expect(calls('get-recent-activities').length).toBeGreaterThanOrEqual(before + 3);
    });

    test('the activity chart counts every entry logged since the last poll, whatever its timestamp', async () => {
      const lastPoint = () => (window as any).eval('activityChartData[activityChartData.length - 1]');
      jest.advanceTimersByTime(1000);
      await flush();
      // Timestamps have whole-second precision, so entries look up to a second older than they are.
      const stamp = new Date(Date.now() - 1900).toISOString().replace('T', ' ').slice(0, 19);
      const saved = model.activities;
      const nextId = Math.max(...saved.map(a => a.id)) + 1;
      model.activities = [
        { id: nextId + 2, listenerId: 1, username: 'carol', action: 'STAT_FAILED', path: '/x', success: false, timestamp: stamp },
        { id: nextId + 1, listenerId: 1, username: 'carol', action: 'OPENDIR', path: '/', success: true, timestamp: stamp },
        { id: nextId, listenerId: 1, username: 'carol', action: 'OPEN', path: '/a', success: true, timestamp: stamp },
        ...saved,
      ];
      try {
        jest.advanceTimersByTime(1000);
        await flush();
        expect(lastPoint()).toMatchObject({ success: 2, error: 1 });
        jest.advanceTimersByTime(1000);
        await flush();
        expect(lastPoint()).toMatchObject({ success: 0, error: 0 }); // not counted twice
        model.activities = []; // the log was cleared
        jest.advanceTimersByTime(1000);
        await flush();
        expect(lastPoint()).toMatchObject({ success: 0, error: 0 });
      } finally {
        model.activities = saved;
      }
    });
  });

  describe('first-run setup wizard', () => {
    let savedUsers: any[];
    beforeAll(() => { savedUsers = model.users; model.users = [model.users[0]]; delete model.settings.setupComplete; });
    afterAll(() => { model.users = savedUsers; });

    test('is not shown once other users exist or setup was completed', async () => {
      model.users = savedUsers;
      await (window as any).maybeShowSetupWizard();
      expect($('#setupWizard').classList.contains('active')).toBe(false);
      model.users = [savedUsers[0]];
      model.settings.setupComplete = 'true';
      await (window as any).maybeShowSetupWizard();
      expect($('#setupWizard').classList.contains('active')).toBe(false);
      delete model.settings.setupComplete;
    });

    test('validates input, creates a user with access to the folder, and shows how to connect', async () => {
      await (window as any).maybeShowSetupWizard();
      expect($('#setupWizard').classList.contains('active')).toBe(true);

      buttonByText($('#setupStep1'), 'Share folder').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Choose the folder to share.');

      buttonByText($('#setupStep1'), 'Browse...').click();
      await flush();
      expect($<HTMLInputElement>('#setupFolder').value).toBe('/picked/folder');
      $<HTMLInputElement>('#setupUser').value = 'erin';
      $<HTMLInputElement>('#setupPassword').value = 'short';
      buttonByText($('#setupStep1'), 'Share folder').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/at least 8/);

      $<HTMLInputElement>('#setupPassword').value = 'Erin-Pass-123';
      $<HTMLInputElement>('#setupWrite').checked = false;
      buttonByText($('#setupStep1'), 'Share folder').click();
      await flush();

      expect(lastCall('create-user')).toEqual([{ username: 'erin', password: 'Erin-Pass-123', passwordEnabled: true, guiEnabled: false, portalEnabled: true }]);
      const [name, , listeners, vps, perms] = lastCall('update-user')!;
      expect(name).toBe('erin');
      expect(listeners).toEqual([1]);
      expect(vps).toEqual([expect.objectContaining({ virtualPath: '/', localPath: '/picked/folder', canRead: true, canWrite: false, canDelete: false })]);
      expect(perms[0]).toMatchObject({ listenerId: 1, canRead: true, canCreate: false });
      expect($('#setupConnect').textContent).toContain('sftp -P 2222 erin@');
      expect($('#setupFingerprint').textContent).toBe('SHA256:abcDEF123');
      expect(model.settings.setupComplete).toBe('true');

      buttonByText($('#setupStep2'), 'Go to dashboard').click();
      expect($('#setupWizard').classList.contains('active')).toBe(false);
    });
  });

  describe('update notification', () => {
    test('a newer release shows a banner that opens the release page', async () => {
      expect($('#updateBanner').style.display).toBe('block');
      expect($('#updateBanner').textContent).toContain('SLightSFTP 1.6.0 is available (you have 1.5.0)');
      $('#updateLink').click();
      await flush();
      expect(lastCall('open-external')).toEqual(['https://github.com/slightlabs/slightsftp/releases/tag/v1.6.0']);
    });
  });

  describe('help & feedback', () => {
    const target = (id: string) => new URL(($(id) as HTMLAnchorElement).href);

    test('links to the GitHub forms, with version and setup filled in', async () => {
      $('#helpBtn').click();
      await flush();
      expect($('#helpModal').classList.contains('active')).toBe(true);

      const about = '1.5.0 (Docker, linux x64)';
      const bug = target('#helpBug');
      expect(bug.origin + bug.pathname).toBe('https://github.com/slightlabs/slightsftp/issues/new');
      expect(Object.fromEntries(bug.searchParams)).toEqual({ template: 'bug_report.yml', version: about, deployment: 'Docker' });
      expect(Object.fromEntries(target('#helpFeature').searchParams)).toEqual({ template: 'feature_request.yml' });
      expect(Object.fromEntries(target('#helpQuestion').searchParams)).toEqual({ template: 'question.yml', version: about });
      expect($('#helpInfo').textContent).toContain(about);
    });

    test('the desktop app opens them in the system browser', async () => {
      $('#helpQuestion strong').click();
      await flush();
      expect(lastCall('open-external')).toEqual([target('#helpQuestion').href]);
      $('#helpModal .close-btn').click();
      expect($('#helpModal').classList.contains('active')).toBe(false);
    });
  });

  describe('theme', () => {
    test('the toggle cycles system → dark → light → system and remembers the choice', () => {
      const html = document.documentElement;
      expect(html.dataset.theme).toBeUndefined();
      $('#themeBtn').click();
      expect(html.dataset.theme).toBe('dark');
      expect(localStorage.getItem('slightsftp-theme')).toBe('dark');
      $('#themeBtn').click();
      expect(html.dataset.theme).toBe('light');
      $('#themeBtn').click();
      expect(html.dataset.theme).toBeUndefined();
      expect(localStorage.getItem('slightsftp-theme')).toBeNull();
      expect($('#themeBtn').title).toBe('Theme: follow system');
    });
  });

  describe('navigation', () => {
    test.each(['listeners', 'sessions', 'users', 'files', 'shares', 'automations', 'webhooks', 'security', 'trash', 'activity', 'dashboard'])('sidebar switches to the %s panel', async panel => {
      await openPanel(panel);
      expect($$('.panel.active').map(p => p.id)).toEqual([panel]);
      expect($$('.sidebar-item.active').map(i => i.dataset.panel)).toEqual([panel]);
    });
  });

  describe('listeners panel', () => {
    beforeAll(() => openPanel('listeners'));

    const card = (name: string) => $$('#listeners-list .listener-card').find(c => c.querySelector('h3')!.textContent === name)!;

    test('lists every listener plus the Web GUI server with status and actions', () => {
      const names = $$('#listeners-list .listener-card h3').map(h => h.textContent);
      expect(names).toEqual(['Main SFTP', 'Legacy FTP', 'Web GUI Server']);
      expect(card('Main SFTP').textContent).toContain('Running');
      expect(card('Main SFTP').textContent).toContain('0.0.0.0:2222');
      expect(buttonByText(card('Main SFTP'), 'Stop')).toBeTruthy();
      expect(buttonByText(card('Legacy FTP'), 'Start')).toBeTruthy();
      expect(card('Web GUI Server').textContent).toContain('Security Note');
      expect(card('Main SFTP').textContent).toContain('Host key: SHA256:abcDEF123');
      expect(card('Legacy FTP').textContent).not.toContain('Host key');
    });

    test('Start / Stop buttons call the matching IPC and refresh the card', async () => {
      buttonByText(card('Legacy FTP'), 'Start').click();
      await flush();
      expect(lastCall('start-listener')).toEqual([2]);
      expect(buttonByText(card('Legacy FTP'), 'Stop')).toBeTruthy();

      buttonByText(card('Legacy FTP'), 'Stop').click();
      await flush();
      expect(lastCall('stop-listener')).toEqual([2]);
      expect(buttonByText(card('Legacy FTP'), 'Start')).toBeTruthy();
    });

    test('Add Listener modal submits a typed listener and closes', async () => {
      buttonByText($('#listeners'), 'Add Listener').click();
      expect($('#addListenerModal').classList.contains('active')).toBe(true);

      const form = $<HTMLFormElement>('#addListenerForm');
      setField(form, 'name', 'Partner SFTP');
      const protocol = form.querySelector('[name=protocol]') as HTMLSelectElement;
      protocol.value = 'SFTP';
      protocol.dispatchEvent(new Event('change'));
      expect((form.querySelector('[data-ftp-only]') as HTMLElement).style.display).toBe('none');
      setField(form, 'bindingIp', '127.0.0.1');
      setField(form, 'port', '2022');
      setField(form, 'enabled', false);
      await submit(form);

      expect(lastCall('create-listener')).toEqual([{ name: 'Partner SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 2022, enabled: false, tlsMode: 'none' }]);
      expect($('#addListenerModal').classList.contains('active')).toBe(false);
      expect(card('Partner SFTP')).toBeTruthy();
    });

    test('Edit pre-fills the form and saves the change for the right listener', async () => {
      buttonByText(card('Legacy FTP'), 'Edit').click();
      await flush();
      const form = $<HTMLFormElement>('#editListenerForm');
      expect($('#editListenerModal').classList.contains('active')).toBe(true);
      expect((form.querySelector('[name=id]') as HTMLInputElement).value).toBe('2');
      expect((form.querySelector('[name=name]') as HTMLInputElement).value).toBe('Legacy FTP');
      expect((form.querySelector('[name=port]') as HTMLInputElement).value).toBe('2121');

      expect((form.querySelector('[data-ftp-only]') as HTMLElement).style.display).toBe('');
      setField(form, 'port', '2100');
      (form.querySelector('[name=tlsMode]') as HTMLSelectElement).value = 'required';
      await submit(form);
      expect(lastCall('update-listener')).toEqual([2, { name: 'Legacy FTP', bindingIp: '0.0.0.0', port: 2100, enabled: true, tlsMode: 'required' }]);
      expect(card('Legacy FTP').textContent).toContain('FTPS (TLS required)');
      expect(card('Legacy FTP').textContent).toContain('0.0.0.0:2100');
    });

    test('Delete asks for confirmation and does nothing when cancelled', async () => {
      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      buttonByText(card('Partner SFTP'), 'Delete').click();
      await flush();
      expect(calls('delete-listener')).toHaveLength(0);

      buttonByText(card('Partner SFTP'), 'Delete').click();
      await flush();
      expect(lastCall('delete-listener')).toEqual([3]);
      expect(card('Partner SFTP')).toBeUndefined();
    });

    test('Web GUI server can be started from the desktop app', async () => {
      buttonByText(card('Web GUI Server'), 'Start').click();
      await flush();
      expect(calls('start-web-server')).toHaveLength(1);
      expect((window.alert as jest.Mock).mock.calls[0][0]).toMatch(/started successfully on port 3000/);
      expect(card('Web GUI Server').textContent).toContain('http://localhost:3000');
    });
  });

  describe('WebDAV card', () => {
    afterAll(() => { delete model.settings.webdavEnabled; });
    test('shows the saved setting and saves a change at once', async () => {
      model.settings.webdavEnabled = 'true';
      await openPanel('dashboard');
      await openPanel('listeners');
      const box = $('#webdavEnabled') as HTMLInputElement;
      expect(box.checked).toBe(true);
      expect($('#webdav-card').textContent).toMatch(/Use HTTPS/);
      box.checked = false;
      box.dispatchEvent(new Event('change'));
      await flush();
      expect(lastCall('set-setting')).toEqual(['webdavEnabled', 'false']);
    });
  });

  describe('Windows service card', () => {
    afterAll(() => { model.service = { state: 'unsupported', webPort: 3000, url: null }; });
    const card = () => $('#windows-service-card');

    test('is hidden where the service is not available (macOS, Linux, development)', async () => {
      await openPanel('listeners');
      expect(card().hidden).toBe(true);
    });

    test('offers to install, with the web GUI port, and installs on confirmation', async () => {
      model.service = { state: 'not-installed', webPort: 3000, url: null };
      await openPanel('dashboard');
      await openPanel('listeners');
      expect(card().hidden).toBe(false);
      expect(card().textContent).toMatch(/sign out of Windows/);
      ($('#servicePort') as HTMLInputElement).value = '8443';
      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      $('#serviceInstallBtn').click();
      await flush();
      expect(calls('install-service')).toHaveLength(0); // declined
      $('#serviceInstallBtn').click();
      await flush();
      expect(lastCall('install-service')).toEqual([8443]);
      expect(card().textContent).toContain('Running');
      expect(card().querySelector('a')!.getAttribute('href')).toBe('http://localhost:8443');
      expect(card().textContent).toMatch(/restart the service/i);
    });

    test('rejects an invalid port without calling the backend', async () => {
      model.service = { state: 'not-installed', webPort: 3000, url: null };
      await openPanel('dashboard');
      await openPanel('listeners');
      const before = calls('install-service').length;
      ($('#servicePort') as HTMLInputElement).value = '70000';
      $('#serviceInstallBtn').click();
      await flush();
      expect(window.alert).toHaveBeenCalledWith('Enter a port between 1 and 65535');
      expect(calls('install-service')).toHaveLength(before);
    });

    test('stop, start, restart and remove', async () => {
      model.service = { state: 'running', webPort: 3000, url: 'http://localhost:3000' };
      await openPanel('dashboard');
      await openPanel('listeners');
      $('#serviceRestartBtn').click();
      await flush();
      expect(calls('restart-service')).toHaveLength(1);
      $('#serviceStopBtn').click();
      await flush();
      expect(card().textContent).toContain('Stopped');
      $('#serviceStartBtn').click();
      await flush();
      expect(card().textContent).toContain('Running');
      $('#serviceRemoveBtn').click();
      await flush();
      expect(calls('uninstall-service')).toHaveLength(1);
      expect($('#serviceInstallBtn')).not.toBeNull();
    });

    test('a failure is shown to the user', async () => {
      model.service = { state: 'running', webPort: 3000, url: 'http://localhost:3000' };
      await openPanel('dashboard');
      await openPanel('listeners');
      const saved = backend['restart-service'];
      backend['restart-service'] = () => { throw new Error('Service restart failed: Access is denied.'); };
      try {
        $('#serviceRestartBtn').click();
        await flush();
        expect(window.alert).toHaveBeenCalledWith('Service restart failed: Access is denied.');
      } finally {
        backend['restart-service'] = saved;
      }
    });
  });

  describe('web GUI server settings', () => {
    beforeAll(() => openPanel('listeners'));
    const webCard = () => $$('#listeners-list .listener-card').find(c => c.querySelector('h3')!.textContent === 'Web GUI Server')!;

    test('the "not encrypted" banner is not shown in the desktop app', () => {
      expect($('#httpWarning').hidden).toBe(true);
    });

    test('a plain-HTTP web server shows the security warning', () => {
      expect(webCard().textContent).toContain('passwords travel unencrypted');
    });

    test('Edit with "Use HTTPS" and a listen address saves both and restarts on the new port', async () => {
      model.settings.webBindAddress = '10.0.0.5';
      buttonByText(webCard(), 'Edit').click();
      await flush();
      jest.advanceTimersByTime(200);
      expect($('#editWebPortModal').classList.contains('active')).toBe(true);
      expect($<HTMLInputElement>('#webServerHttps').checked).toBe(false);
      expect($<HTMLInputElement>('#webServerBind').value).toBe('10.0.0.5'); // pre-filled from the setting

      $<HTMLInputElement>('#webServerHttps').checked = true;
      $<HTMLInputElement>('#webServerBind').value = ' 127.0.0.1 ';
      $<HTMLInputElement>('#webServerPort').value = '3443';
      backend['start-web-server'] = (port?: number) => { model.webRunning = true; return { success: true, port, https: true, url: `https://localhost:${port}` }; };
      await submit($<HTMLFormElement>('#editWebPortForm'));

      expect(calls('set-setting').slice(-2)).toEqual([['webHttps', 'true'], ['webBindAddress', '127.0.0.1']]);
      expect(calls('stop-web-server').length).toBeGreaterThan(0);
      expect(lastCall('start-web-server')).toEqual([3443]);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toContain('https://localhost:3443');
    });
  });

  describe('users panel', () => {
    beforeAll(() => openPanel('users'));

    const row = (username: string) => $$('#users-table tbody tr').find(r => r.children[0].textContent === username)!;

    test('lists users with auth flags; admin cannot be deleted', () => {
      expect($$('#users-table tbody tr')).toHaveLength(2);
      expect(Array.from(row('carol').children).slice(1, 4).map(c => c.textContent)).toEqual(['✓', '✓', '✗']);
      expect(buttonByText(row('admin'), 'Delete')).toBeUndefined();
      expect(buttonByText(row('carol'), 'Delete')).toBeTruthy();
    });

    test('Add User submits the form values', async () => {
      buttonByText($('#users'), 'Add User').click();
      const form = $<HTMLFormElement>('#addUserForm');
      setField(form, 'username', 'dave');
      setField(form, 'password', 'p@ss');
      setField(form, 'guiEnabled', true);
      setField(form, 'mustChangePassword', true);
      await submit(form);
      expect(lastCall('create-user')).toEqual([{ username: 'dave', password: 'p@ss', passwordEnabled: true, publicKey: undefined, guiEnabled: true, guiRole: 'admin', mustChangePassword: true, portalEnabled: false, allowedIps: '', authSource: 'local', quotaMb: '', uploadLimitKBps: '', downloadLimitKBps: '', disabled: false, expiresAt: '' }]);
      expect(row('dave')).toBeTruthy();
    });

    test('usernames are rendered as text', async () => {
      model.users.push({ id: 99, username: XSS, passwordEnabled: false, publicKey: '', guiEnabled: false });
      await openPanel('users');
      expect($('#users-table').querySelector('img')).toBeNull();
      expect(row(XSS)).toBeTruthy();
      model.users.pop();
      await openPanel('users');
    });

    describe('Edit User dialog', () => {
      beforeAll(async () => {
        buttonByText(row('carol'), 'Edit').click();
        await flush();
      });

      test('opens pre-filled with the user, listener subscriptions and permissions', () => {
        expect($('#editUserModal').classList.contains('active')).toBe(true);
        const form = $<HTMLFormElement>('#editUserForm');
        expect((form.querySelector('[name=username]') as HTMLInputElement).value).toBe('carol');
        expect((form.querySelector('[name=publicKey]') as HTMLTextAreaElement).value).toBe('AAAAB3Nza');
        expect($<HTMLInputElement>('#listener-1').checked).toBe(true);
        expect($<HTMLInputElement>('#listener-2').checked).toBe(false);
        expect($('#permissions-2').style.display).toBe('none');
        expect($<HTMLInputElement>('#perm-1-canRead').checked).toBe(true);
        expect($<HTMLInputElement>('#perm-1-canCreate').checked).toBe(true);
        expect($<HTMLInputElement>('#perm-1-canDelete').checked).toBe(false);
        expect($('#virtualPathsList').textContent).toContain('/srv/carol');
        expect($('#editUserForm .quota-usage').textContent).toBe('Currently using 5 MB of 10 MB');
      });

      test('ticking a listener reveals its permission grid', () => {
        $<HTMLInputElement>('#listener-2').click();
        expect($('#permissions-2').style.display).toBe('block');
      });

      test('"Read Only" preset leaves only read + list ticked', () => {
        buttonByText($('#permissions-2'), 'Read Only').click();
        const ticked = $$('#permissions-2 input[type=checkbox]').filter(c => (c as HTMLInputElement).checked).map(c => c.id);
        expect(ticked.sort()).toEqual(['perm-2-canList', 'perm-2-canRead']);
      });

      test('virtual paths can be added (with folder picker), edited and removed', async () => {
        buttonByText($('#editUserModal'), 'Add Virtual Path').click();
        expect($('#virtualPathModal').classList.contains('active')).toBe(true);
        $<HTMLInputElement>('#vpVirtualPath').value = '/shared';
        buttonByText($('#virtualPathModal'), 'Browse...').click();
        await flush();
        expect($<HTMLInputElement>('#vpRealPath').value).toBe('/picked/folder');
        $<HTMLInputElement>('#vpCanDelete').checked = true;
        await submit($<HTMLFormElement>('#virtualPathForm'));
        expect($('#virtualPathsList').textContent).toContain('/shared');

        const items = () => $$('#virtualPathsList .virtual-path-item');
        buttonByText(items()[0], 'Edit').click();
        expect($<HTMLInputElement>('#vpVirtualPath').value).toBe('/');
        $<HTMLInputElement>('#vpCanWrite').checked = false;
        await submit($<HTMLFormElement>('#virtualPathForm'));
        expect(items()[0].textContent).not.toMatch(/Write/);

        model.virtualPaths[2].push({ id: 11, userId: 2, virtualPath: '/tmp-remove', localPath: '/x' });
      });

      test('saving sends subscriptions, per-listener permissions and virtual paths', async () => {
        // turn "List Directories" OFF for listener 1 — this must be honoured
        $<HTMLInputElement>('#perm-1-canList').checked = false;
        const form = $<HTMLFormElement>('#editUserForm');
        setField(form, 'password', 'n3w');
        await submit(form);

        const [username, updates, listeners, vps, perms] = lastCall('update-user')!;
        expect(username).toBe('carol');
        expect(updates).toEqual({ password: 'n3w', passwordEnabled: true, publicKey: 'AAAAB3Nza', guiEnabled: false, guiRole: 'admin', mustChangePassword: false, portalEnabled: false, allowedIps: '', authSource: 'local', quotaMb: '', uploadLimitKBps: '', downloadLimitKBps: '', disabled: false }); // the expiry was not touched
        expect(listeners).toEqual([1, 2]);

        const p1 = perms.find((p: any) => p.listenerId === 1);
        const p2 = perms.find((p: any) => p.listenerId === 2);
        expect(p1).toMatchObject({ userId: 2, canRead: true, canCreate: true, canEdit: true, canList: false, canDelete: false });
        expect(p2).toMatchObject({ canRead: true, canList: true, canCreate: false, canEdit: false, canDelete: false });

        expect(vps.map((v: any) => v.virtualPath)).toEqual(['/', '/shared']);
        expect(vps[0]).toMatchObject({ localPath: '/srv/carol', canWrite: false });
        expect(vps[1]).toMatchObject({ localPath: '/picked/folder', canDelete: true, userId: 2 });
        expect($('#editUserModal').classList.contains('active')).toBe(false);
      });
    });

    test('Delete user confirms then removes the row', async () => {
      buttonByText(row('dave'), 'Delete').click();
      await flush();
      expect((window.confirm as jest.Mock).mock.calls[0][0]).toContain('dave');
      expect(lastCall('delete-user')).toEqual(['dave']);
      expect(row('dave')).toBeUndefined();
    });
  });

  describe('security panel', () => {
    beforeAll(() => openPanel('security'));

    test('shows the protection settings and current bans (reasons as text)', () => {
      const f = $<HTMLFormElement>('#securitySettingsForm').elements as any;
      expect(f.namedItem('enabled').checked).toBe(true);
      expect(f.namedItem('maxFailures').value).toBe('5');
      expect(f.namedItem('allowlist').value).toBe('127.0.0.0/8, ::1');
      const row = $$('#bans-table tr')[0];
      expect(row.textContent).toContain('203.0.113.9');
      expect(row.querySelector('img')).toBeNull();
    });

    test('directory sign-in settings save (bind password only when typed) and test', async () => {
      const f = $<HTMLFormElement>('#ldapForm');
      expect((f.elements as any).namedItem('bindPassword').placeholder).toBe('unchanged');
      (f.elements as any).namedItem('enabled').checked = true;
      (f.elements as any).namedItem('url').value = 'ldaps://dc01.example.com';
      (f.elements as any).namedItem('baseDn').value = 'DC=example,DC=com';
      await submit(f);
      expect(lastCall('set-ldap-settings')).toEqual([{ enabled: true, url: 'ldaps://dc01.example.com', baseDn: 'DC=example,DC=com', bindDn: '', bindPassword: '', userFilter: '(uid={username})', tlsVerify: true, startTls: false }]);

      (window as any).prompt = jest.fn(() => 'dora');
      buttonByText(f, 'Test connection').click();
      await flush();
      expect(lastCall('test-ldap')).toEqual(['dora']);
      expect($('#ldapTestResult').textContent).toBe('✅ Found uid=dora,dc=example,dc=com');
    });

    test('protocol security: defaults to the modern SSH profile and TLS 1.2, and saves the settings', async () => {
      expect($<HTMLSelectElement>('#sshAlgorithms').value).toBe('modern');
      expect($<HTMLSelectElement>('#tlsMinVersion').value).toBe('TLSv1.2');
      $<HTMLSelectElement>('#sshAlgorithms').value = 'compatible';
      $<HTMLSelectElement>('#tlsMinVersion').value = 'TLSv1.3';
      await submit($<HTMLFormElement>('#cryptoPolicyForm'));
      expect(calls('set-setting').slice(-3)).toEqual([['sshAlgorithms', 'compatible'], ['sshHostKeys', 'rsa'], ['tlsMinVersion', 'TLSv1.3']]);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/Restart the listeners/);
      expect($<HTMLSelectElement>('#sshAlgorithms').value).toBe('compatible');
    });

    test('scheduled backups: the form saves typed values, keeps or clears the passphrase, and runs on demand', async () => {
      const f = $<HTMLFormElement>('#backupScheduleForm');
      expect($('#backupScheduleStatus').textContent).toBe('No scheduled backup has run yet.');
      (f.elements as any).namedItem('enabled').checked = true;
      (f.elements as any).namedItem('intervalHours').value = '12';
      (f.elements as any).namedItem('keep').value = '14';
      (f.elements as any).namedItem('directory').value = ' /mnt/nas/backups ';
      (f.elements as any).namedItem('passphrase').value = 'long enough phrase';
      await submit(f);
      expect(lastCall('set-backup-schedule')).toEqual([{ enabled: true, intervalHours: 12, keep: 14, directory: '/mnt/nas/backups', passphrase: 'long enough phrase' }]);
      expect((f.elements as any).namedItem('passphrase').value).toBe('');
      expect((f.elements as any).namedItem('passphrase').placeholder).toBe('Unchanged (set)');

      // saving again without typing a passphrase leaves it alone
      await submit(f);
      expect(lastCall('set-backup-schedule')![0]).not.toHaveProperty('passphrase');
      (f.elements as any).namedItem('clearPassphrase').checked = true;
      await submit(f);
      expect(lastCall('set-backup-schedule')![0].passphrase).toBeNull();

      buttonByText(f, 'Back up now').click();
      await flush();
      expect(calls('run-backup-now')).toHaveLength(1);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Backup written to /data/backups/slightsftp-backup-20261127T000000Z.json');
      expect($('#backupScheduleStatus').textContent).toContain('ok: slightsftp-backup-20261127T000000Z.json');
    });

    test('backup and restore buttons', async () => {
      // without a passphrase the user confirms an unencrypted backup
      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      buttonByText($('#security'), 'Download backup').click();
      await flush();
      expect(calls('export-backup')).toHaveLength(0);
      buttonByText($('#security'), 'Download backup').click();
      await flush();
      expect(lastCall('export-backup')).toEqual(['']);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Backup saved to /home/admin/slightsftp-backup.json');

      // with one, it is passed along for both download and restore
      $<HTMLInputElement>('#backupPassphrase').value = 'correct horse';
      buttonByText($('#security'), 'Download backup').click();
      await flush();
      expect(lastCall('export-backup')).toEqual(['correct horse']);
      expect(calls('import-backup')).toHaveLength(0);
      buttonByText($('#security'), 'Restore from backup…').click();
      await flush();
      expect(lastCall('import-backup')).toEqual(['correct horse']);
      $<HTMLInputElement>('#backupPassphrase').value = '';

      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      buttonByText($('#security'), 'Restore from backup…').click();
      await flush();
      expect(calls('import-backup')).toHaveLength(1);
      buttonByText($('#security'), 'Restore from backup…').click();
      await flush();
      expect(calls('import-backup')).toHaveLength(2);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Restored 3 user(s) and 2 listener(s).');
    });

    test('API tokens: create shows the token once; revoke removes it', async () => {
      expect($('#api-tokens-table').textContent).toContain('No tokens');
      const f = $<HTMLFormElement>('#apiTokenForm');
      (f.elements as any).namedItem('name').value = `CI ${XSS}`;
      await submit(f);
      expect(lastCall('create-api-token')).toEqual([`CI ${XSS}`, '90']);
      expect($('#newApiTokenValue').textContent).toBe('sst_abc123SECRET');
      expect($('#api-tokens-table').textContent).toContain('sst_abc123…');
      expect($('#api-tokens-table').textContent).not.toContain('SECRET');
      expect($('#api-tokens-table').querySelector('img')).toBeNull();
      buttonByText($$('#api-tokens-table tr')[0], 'Revoke').click();
      await flush();
      expect(lastCall('revoke-api-token')).toEqual([1]);
    });

    test('audit export settings load, save and test', async () => {
      const f = $<HTMLFormElement>('#auditSettingsForm');
      expect((f.elements as any).namedItem('checksumUploads').checked).toBe(true);
      expect((f.elements as any).namedItem('syslogPort').value).toBe('514');
      (f.elements as any).namedItem('syslogEnabled').checked = true;
      (f.elements as any).namedItem('syslogHost').value = 'siem.example.com';
      (f.elements as any).namedItem('syslogProtocol').value = 'tcp';
      await submit(f);
      expect(lastCall('set-audit-settings')).toEqual([{ checksumUploads: true, syslog: { enabled: true, host: 'siem.example.com', port: 514, protocol: 'tcp', facility: 16 } }]);
      buttonByText(f, 'Send test message').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Could not send: connect ECONNREFUSED');
    });

    test('saving sends typed settings; Unban removes the row', async () => {
      const f = $<HTMLFormElement>('#securitySettingsForm');
      (f.elements as any).namedItem('maxFailures').value = '8';
      (f.elements as any).namedItem('allowlist').value = '10.0.0.0/8';
      await submit(f);
      expect(lastCall('set-security-settings')).toEqual([{ enabled: true, maxFailures: 8, windowMinutes: 10, banMinutes: 15, allowlist: '10.0.0.0/8' }]);

      buttonByText($$('#bans-table tr')[0], 'Unban').click();
      await flush();
      expect(lastCall('unban-ip')).toEqual(['203.0.113.9']);
      expect($('#bans-table').textContent).toContain('No banned addresses');
    });
  });

  describe('recycle bin panel', () => {
    beforeAll(() => openPanel('trash'));

    test('lists deleted files (names as text) and restores / purges them', async () => {
      const rows = () => $$('#trash-table tr');
      expect(rows()).toHaveLength(2);
      expect(rows()[0].textContent).toContain('4 KB');
      expect($('#trash-table').querySelector('img')).toBeNull();

      buttonByText(rows()[0], 'Restore').click();
      await flush();
      expect(lastCall('restore-trash-item')).toEqual([1]);
      expect(rows()).toHaveLength(1);

      buttonByText(rows()[0], 'Delete forever').click();
      await flush();
      expect(lastCall('purge-trash-item')).toEqual([2]);
      expect($('#trash-table').textContent).toContain('The recycle bin is empty');
    });

    test('settings are saved', async () => {
      const f = $<HTMLFormElement>('#trashSettingsForm');
      expect((f.elements as any).namedItem('retentionDays').value).toBe('30');
      (f.elements as any).namedItem('retentionDays').value = '14';
      await submit(f);
      expect(lastCall('set-trash-settings')).toEqual([{ enabled: true, retentionDays: 14 }]);
    });
  });

  describe('automatic actions panel', () => {
    beforeAll(() => openPanel('automations'));
    const visible = (id: string) => $<HTMLElement>(id).style.display !== 'none';
    const choose = (form: HTMLFormElement, kind: string) => { setField(form, 'kind', kind); $('#au-kind').dispatchEvent(new Event('change')); };

    test('an upload rule: fields that do not apply are hidden, an error stays in the dialog', async () => {
      expect($('#automations-table').textContent).toContain('No automatic actions yet');
      buttonByText($('#automations'), 'Add Action').click();
      const form = $<HTMLFormElement>('#automationForm');
      expect([visible('#automationTargetFields'), visible('#automationScheduleFields'), visible('#automationPreviewBtn')]).toEqual([true, false, false]);
      setField(form, 'name', `Sort ${XSS}`);
      setField(form, 'folder', '/in');
      setField(form, 'filePattern', '*.csv');
      setField(form, 'targetFolder', '/');
      await submit(form);
      expect($('#automationResult').textContent).toContain('must be a different folder');
      expect($('#automationModal').classList.contains('active')).toBe(true);
      setField(form, 'targetFolder', '/done/{year}');
      await submit(form);
      expect(lastCall('create-automation')).toEqual([{ trigger: 'upload', action: 'move', name: `Sort ${XSS}`, usernameFilter: '', folder: '/in', filePattern: '*.csv', onConflict: 'rename', targetFolder: '/done/{year}' }]);
      const row = $$('#automations-table tr')[0];
      expect(row.textContent).toContain('Move uploaded files in /in named *.csv to /done/{year}; every user');
      expect(row.querySelector('img')).toBeNull();
      expect(row.textContent).not.toContain('Run now');
    });

    test('a scheduled delete: preview, save, run now, edit, switch off and delete', async () => {
      buttonByText($('#automations'), 'Add Action').click();
      const form = $<HTMLFormElement>('#automationForm');
      choose(form, 'schedule:delete');
      expect([visible('#automationTargetFields'), visible('#automationScheduleFields'), visible('#automationPreviewBtn')]).toEqual([false, true, true]);
      setField(form, 'folder', '/empty');
      $('#automationPreviewBtn').click();
      await flush();
      expect($('#automationResult').textContent).toBe('Nothing would be deleted now.');
      setField(form, 'folder', '/logs');
      $('#automationPreviewBtn').click();
      await flush();
      expect($('#automationResult').textContent).toMatch(/3 files \(2 KB\) would be deleted now:[\s\S]*and 2 more/);
      expect($('#automationResult').querySelector('img')).toBeNull();
      setField(form, 'name', 'Tidy');
      setField(form, 'usernameFilter', 'carol');
      await submit(form);
      expect(lastCall('create-automation')?.[0]).toMatchObject({ trigger: 'schedule', action: 'delete', olderThanDays: '30', intervalHours: '24' });
      expect(lastCall('create-automation')?.[0]).not.toHaveProperty('targetFolder');
      const row = () => $$('#automations-table tr')[1];
      expect(row().textContent).toContain('Delete files in /logs, not changed for 30 days; user carol; every 24 hours');

      buttonByText(row(), 'Run now').click();
      await flush();
      expect(lastCall('run-automation')).toEqual([2]);
      expect(row().textContent).toContain('failed: 1 file deleted, 1 failed');

      buttonByText(row(), 'Edit').click();
      expect($('#automationModalTitle').textContent).toBe('Edit Automatic Action');
      expect((form.elements as any).namedItem('folder').value).toBe('/logs');
      setField(form, 'olderThanDays', '7');
      await submit(form);
      expect(lastCall('update-automation')).toEqual([2, expect.objectContaining({ olderThanDays: '7', action: 'delete' })]);

      const toggle = row().querySelector('input[type=checkbox]') as HTMLInputElement;
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
      await flush();
      expect(lastCall('update-automation')).toEqual([2, { enabled: false }]);
      buttonByText(row(), 'Delete').click();
      await flush();
      expect(lastCall('delete-automation')).toEqual([2]);
      expect($$('#automations-table tr')).toHaveLength(1);
    });
  });

  describe('webhooks panel', () => {
    beforeAll(() => openPanel('webhooks'));

    test('starts empty and Add Webhook creates one from the form', async () => {
      expect($('#webhooks-table').textContent).toContain('No webhooks yet');
      buttonByText($('#webhooks'), 'Add Webhook').click();
      const form = $<HTMLFormElement>('#addWebhookForm');
      setField(form, 'name', `Notify ${XSS}`);
      setField(form, 'url', 'https://hooks.example.com/abc');
      $<HTMLInputElement>('#wh-delete').checked = true;
      setField(form, 'pathPrefix', '/incoming');
      (form.querySelector('[name=format]') as HTMLSelectElement).value = 'json';
      setField(form, 'secret', 'shh');
      await submit(form);

      expect(lastCall('create-webhook')).toEqual([{ name: `Notify ${XSS}`, url: 'https://hooks.example.com/abc', events: ['upload', 'delete'], usernameFilter: '', pathPrefix: '/incoming', format: 'json', secret: 'shh' }]);
      const row = $$('#webhooks-table tr')[0];
      expect(row.textContent).toContain('Upload, Delete');
      expect(row.textContent).toContain('under /incoming');
      expect(row.querySelector('img')).toBeNull();
    });

    test('Test, enable/disable and Delete', async () => {
      buttonByText($$('#webhooks-table tr')[0], 'Test').click();
      await flush();
      expect(lastCall('test-webhook')).toEqual([1]);
      expect((window.alert as jest.Mock).mock.calls[0][0]).toBe('Test event delivered (HTTP 200).');

      const toggle = $$('#webhooks-table tr')[0].querySelector('input[type=checkbox]') as HTMLInputElement;
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
      await flush();
      expect(lastCall('update-webhook')).toEqual([1, { enabled: false }]);

      buttonByText($$('#webhooks-table tr')[0], 'Delete').click();
      await flush();
      expect(lastCall('delete-webhook')).toEqual([1]);
      expect($('#webhooks-table').textContent).toContain('No webhooks yet');
    });
  });

  describe('cloud storage panel', () => {
    beforeAll(() => openPanel('storage'));

    test('starts empty; Add Connection tests and saves an S3 bucket', async () => {
      expect($('#storage-table').textContent).toContain('No cloud storage yet');
      buttonByText($('#storage'), 'Add Connection').click();
      expect($('#storageModal').classList.contains('active')).toBe(true);
      const form = $<HTMLFormElement>('#storageForm');
      expect($('#storage-s3-fields').style.display).toBe('');
      expect($('#storage-azure-fields').style.display).toBe('none');
      setField(form, 'name', `Team ${XSS}`);
      setField(form, 'bucket', 'wrong');
      setField(form, 'accessKeyId', 'AKIA1');
      setField(form, 'secretAccessKey', 'SECRET1');
      buttonByText(form, 'Test connection').click();
      await flush();
      expect($('#storageTestResult').textContent).toBe('✗ NoSuchBucket');

      setField(form, 'bucket', 'team-files');
      setField(form, 'endpoint', 'https://s3.example.com');
      $<HTMLInputElement>('#storage-path-style').checked = true;
      buttonByText(form, 'Test connection').click();
      await flush();
      expect($('#storageTestResult').textContent).toMatch(/^✓ Connected/);
      await submit(form);

      expect(lastCall('create-storage-connection')).toEqual([{
        name: `Team ${XSS}`, type: 's3',
        config: { bucket: 'team-files', region: '', endpoint: 'https://s3.example.com', accessKeyId: 'AKIA1', secretAccessKey: 'SECRET1', forcePathStyle: true },
      }]);
      expect($('#storageModal').classList.contains('active')).toBe(false);
      const row = $$('#storage-table tr')[0];
      expect(row.textContent).toContain('team-files @ https://s3.example.com');
      expect(row.textContent).toContain('not used');
      expect(row.querySelector('img')).toBeNull();
    });

    test('switching to Azure shows the container and key fields', () => {
      buttonByText($('#storage'), 'Add Connection').click();
      const type = $<HTMLSelectElement>('#storageType');
      type.value = 'azure';
      type.dispatchEvent(new Event('change'));
      expect($('#storage-s3-fields').style.display).toBe('none');
      expect($('#storage-azure-fields').style.display).toBe('');
      $<HTMLElement>('#storageModal .close-btn').click();
    });

    test('Edit pre-fills everything but the secret, which stays saved when left empty', async () => {
      buttonByText($$('#storage-table tr')[0], 'Edit').click();
      const form = $<HTMLFormElement>('#storageForm');
      expect((form.elements.namedItem('bucket') as HTMLInputElement).value).toBe('team-files');
      expect((form.elements.namedItem('secretAccessKey') as HTMLInputElement).value).toBe('');
      expect((form.elements.namedItem('secretAccessKey') as HTMLInputElement).placeholder).toMatch(/saved/);
      expect($<HTMLSelectElement>('#storageType').disabled).toBe(true);
      setField(form, 'name', 'Team files');
      await submit(form);
      const [id, input] = lastCall('update-storage-connection')!;
      expect(id).toBe(1);
      expect(input).toMatchObject({ name: 'Team files', type: 's3', config: { bucket: 'team-files', secretAccessKey: '' } });
      expect($$('#storage-table tr')[0].textContent).toContain('Team files');
    });

    test('Test on a row reports the result', async () => {
      buttonByText($$('#storage-table tr')[0], 'Test').click();
      await flush();
      expect(lastCall('test-storage-connection')).toEqual([{ name: 'Team files' }, 1]);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/^"Team files": Connected/);
    });

    test('a virtual path can point at the bucket, and shows as a cloud location', async () => {
      await openPanel('users');
      const carol = $$('#users-table tr').find(r => r.textContent!.includes('carol'))!;
      buttonByText(carol, 'Edit').click();
      await flush();
      buttonByText($('#editUserModal'), 'Add Virtual Path').click();
      await flush();
      const storage = $<HTMLSelectElement>('#vpStorage');
      expect(Array.from(storage.options).map(o => o.textContent)).toEqual(['This computer', '☁ Team files (S3)']);
      storage.value = '1';
      storage.dispatchEvent(new Event('change'));
      expect($('#vpRealPathLabel').textContent).toBe('Folder in the bucket (optional)');
      expect($('#vpBrowseBtn').style.display).toBe('none');
      expect($<HTMLInputElement>('#vpRealPath').required).toBe(false);
      $<HTMLInputElement>('#vpVirtualPath').value = '/cloud';
      $<HTMLInputElement>('#vpRealPath').value = '/team//docs/../x/';
      await submit($<HTMLFormElement>('#virtualPathForm'));
      const item = $$('#virtualPathsList .virtual-path-item').find(i => i.textContent!.includes('/cloud'))!;
      expect(item.textContent).toContain('☁ Team files / team/docs/x');

      // editing re-selects the bucket and shows just the folder
      buttonByText(item, 'Edit').click();
      await flush();
      expect($<HTMLSelectElement>('#vpStorage').value).toBe('1');
      expect($<HTMLInputElement>('#vpRealPath').value).toBe('team/docs/x');
      // switching back to this computer restores the local path field
      $<HTMLSelectElement>('#vpStorage').value = 'local';
      $<HTMLSelectElement>('#vpStorage').dispatchEvent(new Event('change'));
      expect($('#vpRealPathLabel').textContent).toBe('Real Path');
      expect($<HTMLInputElement>('#vpRealPath').required).toBe(true);
      $<HTMLSelectElement>('#vpStorage').value = '1';
      await submit($<HTMLFormElement>('#virtualPathForm'));

      await submit($<HTMLFormElement>('#editUserForm'));
      const vps = lastCall('update-user')![3];
      expect(vps.find((v: any) => v.virtualPath === '/cloud').localPath).toBe('cloud://1/team/docs/x');
    });

    test('deleting a connection that is in use shows why it was refused', async () => {
      model.storage[0].usedBy = ['carol → /cloud'];
      await openPanel('storage');
      expect($$('#storage-table tr')[0].textContent).toContain('carol → /cloud');
      buttonByText($$('#storage-table tr')[0], 'Delete').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/Still used by carol/);
      model.storage[0].usedBy = [];
      buttonByText($$('#storage-table tr')[0], 'Delete').click();
      await flush();
      expect(lastCall('delete-storage-connection')).toEqual([1]);
      expect($('#storage-table').textContent).toContain('No cloud storage yet');
    });
  });

  describe('two-factor sign-in', () => {
    test('setting up shows the QR code and key, and a valid code turns it on', async () => {
      buttonByText(document.body, 'Two-factor').click();
      await flush();
      expect($('#twoFactorModal').classList.contains('active')).toBe(true);
      expect($('#twoFactorOff').style.display).toBe('block');
      buttonByText($('#twoFactorOff'), 'Set up').click();
      await flush();
      expect($('#twoFactorQr').querySelector('#qr-svg')).toBeTruthy();
      expect($('#twoFactorSecret').textContent).toBe('JBSWY3DPEHPK3PXP');

      $<HTMLInputElement>('#twoFactorCode').value = '000000';
      buttonByText($('#twoFactorSetup'), 'Turn on').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('That code is not valid.'); // IPC wrapper stripped

      $<HTMLInputElement>('#twoFactorCode').value = '123456';
      buttonByText($('#twoFactorSetup'), 'Turn on').click();
      await flush();
      expect(lastCall('totp-enable')).toEqual(['123456']);
      expect($('#twoFactorCodeList').textContent).toBe('AAAA-BBBB-CCCC\nDDDD-EEEE-FFFF');
      buttonByText($('#twoFactorCodes'), 'I have saved them').click();
      expect($('#twoFactorModal').classList.contains('active')).toBe(false);
    });

    test('new recovery codes need a valid code', async () => {
      buttonByText(document.body, 'Two-factor').click();
      await flush();
      expect($('#twoFactorCodesLeft').textContent).toMatch(/no recovery codes/);
      $<HTMLInputElement>('#twoFactorDisableCode').value = '999999';
      buttonByText($('#twoFactorOn'), 'New recovery codes').click();
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toBe('Invalid two-factor code');
      $<HTMLInputElement>('#twoFactorDisableCode').value = '123456';
      buttonByText($('#twoFactorOn'), 'New recovery codes').click();
      await flush();
      expect($('#twoFactorCodeList').textContent).toBe('GGGG-HHHH-JJJJ');
      buttonByText($('#twoFactorCodes'), 'I have saved them').click();
    });

    test('when on, the dialog offers to turn it off with a code', async () => {
      buttonByText(document.body, 'Two-factor').click();
      await flush();
      expect($('#twoFactorOn').style.display).toBe('block');
      $<HTMLInputElement>('#twoFactorDisableCode').value = '222333';
      buttonByText($('#twoFactorOn'), 'Turn off').click();
      await flush();
      expect(lastCall('totp-disable')).toEqual(['222333']);
    });

    test('admins can reset a user\'s 2FA from Edit User (but not turn it on)', async () => {
      await openPanel('users');
      const user = model.users.find(u => u.username === 'carol')! as any;
      user.totpEnabled = false;
      buttonByText($$('#users-table tbody tr').find(r => r.children[0].textContent!.startsWith('carol'))!, 'Edit').click();
      await flush();
      const box = $<HTMLFormElement>('#editUserForm').elements.namedItem('totpEnabled') as HTMLInputElement;
      expect(box.checked).toBe(false);
      expect(box.disabled).toBe(true);
      closeEdit();

      user.totpEnabled = true;
      buttonByText($$('#users-table tbody tr').find(r => r.children[0].textContent!.startsWith('carol'))!, 'Edit').click();
      await flush();
      expect(box.checked).toBe(true);
      expect(box.disabled).toBe(false);
      box.checked = false;
      await submit($<HTMLFormElement>('#editUserForm'));
      expect(lastCall('update-user')![1]).toMatchObject({ totpEnabled: false });
      user.totpEnabled = false;
    });

    function closeEdit() { ($('#editUserModal .close-btn') as HTMLElement).click(); }
  });

  describe('shared links panel', () => {
    beforeAll(() => openPanel('shares'));

    test('lists every link with status, usage and expiry; paths are text', () => {
      const rows = $$('#shares-table tr');
      expect(rows).toHaveLength(2);
      const first = Array.from(rows[0].children).map(c => c.textContent!.trim());
      expect(first.slice(0, 5)).toEqual(['carol', `/${XSS}.pdf 🔒`, 'Download', 'active', '1 / 5']);
      expect(first[5]).toBe('Never');
      expect($('#shares-table').querySelector('img')).toBeNull();
      expect(buttonByText(rows[1], 'Revoke')).toBeUndefined(); // expired
    });

    test('Revoke asks for confirmation and updates the row', async () => {
      buttonByText($$('#shares-table tr')[0], 'Revoke').click();
      await flush();
      expect(lastCall('revoke-share')).toEqual([7]);
      expect($$('#shares-table tr')[0].textContent).toContain('revoked');
    });
  });

  describe('active sessions panel', () => {
    beforeAll(() => openPanel('sessions'));

    test('shows session details including duration', () => {
      const cells = Array.from($$('#sessions-table tr')[0].children).map(c => c.textContent!.trim());
      expect(cells.slice(0, 4)).toEqual(['carol', 'SFTP', 'Main SFTP', '10.0.0.5']);
      expect(cells[5]).toMatch(/^1m \d+s$/);
      expect(cells[6]).toContain('↑ 2 MB ↓ 512 Bytes');
      expect(cells[6]).toContain(`↑ /${XSS}.iso — 1 MB at 256 KB/s`);
    });

    test('Disconnect confirms, calls IPC and shows the empty state', async () => {
      buttonByText($('#sessions-table'), 'Disconnect').click();
      await flush();
      expect(lastCall('disconnect-session')).toEqual(['s-1']);
      expect((window.alert as jest.Mock).mock.calls[0][0]).toContain('carol');
      expect($('#sessions-table').textContent).toContain('No active sessions');
    });

    test('refreshes every 5 seconds while visible', async () => {
      const before = calls('get-active-sessions').length;
      jest.advanceTimersByTime(5000);
      await flush();
      expect(calls('get-active-sessions').length).toBeGreaterThan(before);
    });
  });

  describe('file browser panel', () => {
    beforeAll(async () => {
      await openPanel('files');
      const select = $<HTMLSelectElement>('#fileBrowserUser');
      select.value = 'carol';
      select.dispatchEvent(new Event('change'));
      await flush();
    });

    const fileItem = (name: string) => $$('#fileList .file-item').find(i => i.querySelector('.file-name')!.textContent === name)!;

    test('user selector lists all users and loads the root listing', () => {
      expect(Array.from($<HTMLSelectElement>('#fileBrowserUser').options).map(o => o.value)).toEqual(['', 'admin', 'carol']);
      expect(lastCall('browse-files')).toEqual(['carol', '/']);
      expect($('#fileBrowserContent').style.display).toBe('block');
      expect(fileItem("it's here.txt").textContent).toContain('2 KB');
    });

    test('file names are rendered as text', () => {
      expect($('#fileList').querySelector('img')).toBeNull();
      expect(fileItem(`${XSS}.txt`)).toBeTruthy();
    });

    test('files whose names contain quotes can still be downloaded', async () => {
      buttonByText(fileItem("it's here.txt"), 'Download').click();
      await flush();
      expect(lastCall('download-file')).toEqual(['carol', "/it's here.txt"]);
      expect((window.alert as jest.Mock).mock.calls[0][0]).toContain('/home/admin/Downloads');
    });

    test('opening a folder updates the breadcrumb; clicking Root goes back', async () => {
      buttonByText(fileItem('sub'), 'Open').click();
      await flush();
      expect(lastCall('browse-files')).toEqual(['carol', '/sub']);
      expect($('#fileBreadcrumb').textContent).toContain('sub');

      buttonByText(fileItem('deep.txt'), 'Download').click();
      await flush();
      expect(lastCall('download-file')).toEqual(['carol', '/sub/deep.txt']);

      ($('#fileBreadcrumb .breadcrumb-item') as HTMLElement).click();
      await flush();
      expect(lastCall('browse-files')).toEqual(['carol', '/']);
    });

    test('backend errors are surfaced to the user', async () => {
      await (window as any).browsePath('/missing');
      expect((window.alert as jest.Mock).mock.calls[0][0]).toMatch(/Failed to browse path: Path not found/);
    });
  });

  describe('activity log panel', () => {
    beforeAll(() => openPanel('activity'));

    test('shows entries, total count and retention', () => {
      expect($$('#full-activity-log .activity-item')).toHaveLength(3);
      expect($('#activityCount').textContent).toBe('3');
      expect($('#logRetentionDisplay').textContent).toBe('30');
      expect($('#full-activity-log').querySelector('img')).toBeNull();
    });

    test('Copy puts a readable log on the clipboard', async () => {
      buttonByText($('#activity'), 'Copy').click();
      await flush();
      const text = (navigator.clipboard.writeText as jest.Mock).mock.calls[0][0];
      expect(text.split('\n')).toHaveLength(3);
      expect(text).toContain('[Main SFTP] carol: UPLOAD');
    });

    test('Save exports what matches the filters', async () => {
      buttonByText($('#activity'), 'Save').click();
      await flush();
      expect(lastCall('export-activity-log')).toEqual([{ text: '', user: '', action: '', from: '', to: '', failed: false }]);
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/saved successfully/);
      $<HTMLInputElement>('#activityUser').value = ' carol ';
      $<HTMLInputElement>('#activityFrom').value = '2026-01-02';
      $<HTMLInputElement>('#activityTo').value = '2026-01-02';
      $<HTMLInputElement>('#activityFailuresOnly').checked = true;
      buttonByText($('#activity'), 'Save').click();
      await flush();
      const [filter] = lastCall('export-activity-log')!;
      expect(filter).toMatchObject({ user: 'carol', failed: true, from: new Date(2026, 0, 2).toISOString() });
      expect(Date.parse(filter.to) - Date.parse(filter.from)).toBe(24 * 3600_000 - 1); // the whole day
      $<HTMLFormElement>('#activityFilters').reset();
    });

    test('log settings show old-log stats and save the retention period', async () => {
      buttonByText($('#activity'), 'Settings').click();
      await flush();
      expect($('#oldLogsStatus').textContent).toContain('Found 4 log(s) older than 30 days');
      $<HTMLInputElement>('#logRetentionDays').value = '90';
      await submit($<HTMLFormElement>('#logSettingsForm'));
      expect(lastCall('set-setting')).toEqual(['logRetentionDays', '90']);
      expect($('#logRetentionDisplay').textContent).toBe('90');
    });

    test('Clear by Date sends an ISO timestamp', async () => {
      buttonByText($('#activity'), 'Clear by Date').click();
      $<HTMLInputElement>('#clearBeforeDate').value = '2026-01-01T00:00';
      await submit($<HTMLFormElement>('#clearActivityForm'));
      expect(lastCall('clear-activities-by-date')![0]).toBe(new Date('2026-01-01T00:00').toISOString());
      expect((window.alert as jest.Mock).mock.calls[0][0]).toBe('Deleted 2 activity log entries.');
    });

    test('Clear All empties the log', async () => {
      buttonByText($('#activity'), 'Clear All').click();
      await flush();
      expect(calls('clear-all-activities')).toHaveLength(1);
      expect($('#full-activity-log').textContent).toContain('No activity yet');
      expect($('#activityCount').textContent).toBe('0');
    });
  });

  describe('usability details', () => {
    test('sizes from zero to petabytes', () => {
      const format = (window as any).formatBytes;
      expect([0, -1, NaN, 0.5, 1536, 2 * 1024 ** 4, 3 * 1024 ** 5, 5000 * 1024 ** 5].map(format))
        .toEqual(['0 Bytes', '0 Bytes', '0 Bytes', '0.5 Bytes', '1.5 KB', '2 TB', '3 PB', '5000 PB']);
    });

    beforeAll(() => {
      (Element.prototype as any).scrollIntoView = jest.fn();
    });

    test('theme and 2FA are neutral header buttons, not red like Logout', () => {
      expect($('#themeBtn').className).toBe('btn-header');
      expect($('#twoFactorBtn').className).toBe('btn-header');
      expect(buttonByText(document.body, 'Logout').className).toBe('btn-logout');
    });

    test('the setup wizard shows the file-portal address when the portal was switched on', () => {
      const shown = $<HTMLInputElement>('#setupPortal').checked;
      expect($('#setupPortalLine').style.display).toBe(shown ? 'block' : 'none');
      if (shown) expect($('#setupPortalUrl').textContent).toMatch(/^http:\/\/[^/]+\/files$/);
    });

    test('the Security panel starts with jump links to each section', async () => {
      await openPanel('security');
      const links = $$('#security .panel-nav a');
      const headings = $$('#security > .card h2');
      expect(links.length).toBe(headings.length);
      expect(links.map(a => a.textContent)).toEqual(headings.map(h => h.textContent!.trim()));
      links[1].click();
      expect((Element.prototype as any).scrollIntoView).toHaveBeenCalled();
    });

    test('clicking the text of a checkbox (label without "for") toggles it', () => {
      const group = document.createElement('div');
      group.className = 'checkbox-group';
      group.innerHTML = '<input type="checkbox" id="tmpBox"><label>Toggle me</label>';
      document.body.appendChild(group);
      const box = group.querySelector('input') as HTMLInputElement;
      const label = group.querySelector('label') as HTMLElement;
      label.click();
      expect(box.checked).toBe(true);
      label.click();
      expect(box.checked).toBe(false);
      box.disabled = true;
      label.click();
      expect(box.checked).toBe(false);
      group.parentNode!.removeChild(group);
    });

    test('every virtual-path permission checkbox has a clickable label', () => {
      for (const id of ['vpCanRead', 'vpCanList', 'vpCanWrite', 'vpCanAppend', 'vpCanCreateDir', 'vpCanRename', 'vpCanDelete', 'vpApplyToSubdirs']) {
        expect(document.querySelector(`label[for="${id}"]`)).toBeTruthy();
      }
      expect($('#virtualPathModal').textContent).toMatch(/only work with the files directly in this folder/);
    });

    test('the Edit User dialog names the user; GUI role is only editable with GUI access, and is kept', async () => {
      await openPanel('users');
      const carol: any = model.users.find(u => u.username === 'carol');
      carol.guiRole = 'viewer';
      const carolRow = $$('#users-table tbody tr').find(r => r.children[0].textContent === 'carol')!;
      buttonByText(carolRow, 'Edit').click();
      await flush();
      expect($('#editUserTitle').textContent).toBe('Edit User: carol');
      const form = $<HTMLFormElement>('#editUserForm');
      const role = form.querySelector('[name=guiRole]') as HTMLSelectElement;
      const gui = form.querySelector('[name=guiEnabled]') as HTMLInputElement;
      expect(gui.checked).toBe(false);
      expect(role.disabled).toBe(true);
      gui.checked = true;
      gui.dispatchEvent(new Event('change', { bubbles: true }));
      expect(role.disabled).toBe(false);
      gui.checked = false;
      gui.dispatchEvent(new Event('change', { bubbles: true }));
      await submit(form);
      expect(lastCall('update-user')![1].guiRole).toBe('viewer');
      carol.guiRole = undefined;
    });

    test('the Edit User tabs hold every field, show one panel at a time and reset when reopened', async () => {
      await openPanel('users');
      const edit = () => buttonByText($$('#users-table tbody tr').find(r => r.children[0].textContent === 'carol')!, 'Edit').click();
      edit();
      await flush();
      const form = $<HTMLFormElement>('#editUserForm');
      const shown = () => Array.from(form.querySelectorAll<HTMLElement>('[role=tabpanel]')).filter(p => !p.hidden).map(p => p.id);
      expect(shown()).toEqual(['userPanel-signin']);
      for (const tab of $$('#editUserForm [role=tab]')) {
        tab.click();
        expect(shown()).toEqual([tab.getAttribute('aria-controls')]);
        expect(tab.getAttribute('aria-selected')).toBe('true');
        expect($$('#editUserForm [role=tab]').filter(t => t.tabIndex === 0)).toEqual([tab]);
      }
      for (const name of ['password', 'passwordEnabled', 'publicKey', 'guiEnabled', 'guiRole', 'mustChangePassword', 'portalEnabled',
        'authSource', 'allowedIps', 'quotaMb', 'uploadLimitKBps', 'downloadLimitKBps', 'totpEnabled']) {
        expect(form.querySelectorAll(`[role=tabpanel] [name=${name}]`).length).toBe(1);
      }
      // a field on a tab that is not showing is still saved
      $<HTMLElement>('#userTab-signin').click();
      setField(form, 'quotaMb', '25');
      await submit(form);
      expect(lastCall('update-user')![1].quotaMb).toBe('25');
      $<HTMLElement>('#userTab-limits').click();
      edit();
      await flush();
      expect(shown()).toEqual(['userPanel-signin']);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect($('#editUserModal').classList.contains('active')).toBe(false);
    });

    test('Escape does not skip the first-run wizard', () => {
      $('#setupWizard').classList.add('active');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect($('#setupWizard').classList.contains('active')).toBe(true);
      $('#setupWizard').classList.remove('active');
    });

    test('dialogs and fields have names for screen readers', () => {
      for (const modal of $$('.modal')) {
        expect(modal.getAttribute('role')).toBe('dialog');
        expect(document.getElementById(modal.getAttribute('aria-labelledby')!)!.textContent).toBeTruthy();
      }
      expect($<HTMLInputElement>('#editUserForm [name=quotaMb]').labels![0].textContent).toContain('Storage quota');
    });

    test("a virtual path's own buttons do not submit (and close) the Edit User dialog", async () => {
      await openPanel('users');
      const carolRow = $$('#users-table tbody tr').find(r => r.children[0].textContent === 'carol')!;
      buttonByText(carolRow, 'Edit').click();
      await flush();
      const before = calls('update-user').length;
      for (const b of $$('#virtualPathsList button')) expect(b.getAttribute('type')).toBe('button');
      buttonByText($('#virtualPathsList'), 'Edit').click();
      await flush();
      expect(calls('update-user').length).toBe(before);
      expect($('#editUserModal').classList.contains('active')).toBe(true);
      expect($('#virtualPathModal').classList.contains('active')).toBe(true);
      buttonByText($('#virtualPathForm'), 'Cancel').click();
      $<HTMLElement>('#editUserModal .close-btn').click();
    });

    test('the activity log can be filtered by text and to failures only', async () => {
      model.activities.splice(0, model.activities.length,
        { id: 11, listenerId: 1, username: 'carol', action: 'UPLOAD', path: '/report.pdf', success: true, timestamp: nowSql() } as any,
        { id: 12, listenerId: 1, username: 'dave', action: 'LOGIN_FAILED', path: '/', success: false, timestamp: nowSql() } as any,
        { id: 13, listenerId: 2, username: 'carol', action: 'DELETE', path: '/old.txt', success: true, timestamp: nowSql() } as any);
      await openPanel('activity');
      const visible = () => $$('#full-activity-log .activity-item').filter(i => i.style.display !== 'none');
      expect(visible()).toHaveLength(3);
      const box = $<HTMLInputElement>('#activityFilter');
      const failures = $<HTMLInputElement>('#activityFailuresOnly');
      const filter = (text: string) => { box.value = text; box.dispatchEvent(new Event('input', { bubbles: true })); };
      filter('carol');
      expect(visible()).toHaveLength(2);
      filter('carol report');
      expect(visible().map(i => i.textContent)).toEqual([expect.stringContaining('/report.pdf')]);
      filter('');
      failures.checked = true;
      failures.dispatchEvent(new Event('change', { bubbles: true }));
      expect(visible().map(i => i.textContent)).toEqual([expect.stringContaining('LOGIN_FAILED')]);
      filter('nothing-matches-this');
      expect(visible()).toHaveLength(0);
      expect($('#full-activity-log').textContent).toContain('No entries match the filter');
      failures.checked = false;
      filter('');
      expect(visible()).toHaveLength(3);
      expect($('#full-activity-log .filter-empty')).toBeNull();
    });
  });

  describe('single sign-on card', () => {
    test('shows the redirect URI to register, and saves; the secret only when typed', async () => {
      await openPanel('security');
      await flush();
      expect(($('#oidcRedirect') as HTMLInputElement).value).toBe('http://localhost:3000/auth/oidc/callback');
      const form = $('#oidcForm') as HTMLFormElement;
      const f = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
      f('enabled').checked = true;
      f('issuer').value = 'https://login.microsoftonline.com/t/v2.0';
      f('clientId').value = 'app-id';
      f('stripDomain').checked = true;
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      const [sent] = lastCall('set-oidc-settings')!;
      expect(sent).toMatchObject({ enabled: true, issuer: 'https://login.microsoftonline.com/t/v2.0', clientId: 'app-id', stripDomain: true, gui: true, portal: true });
      expect(sent).not.toHaveProperty('clientSecret');
      f('clientSecret').value = 'Typed-Secret';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect(lastCall('set-oidc-settings')![0].clientSecret).toBe('Typed-Secret');
      expect(f('clientSecret').placeholder).toMatch(/saved/);
    });

    test('a refused save says why', async () => {
      await openPanel('security');
      await flush();
      const form = $('#oidcForm') as HTMLFormElement;
      (form.elements.namedItem('enabled') as HTMLInputElement).checked = true;
      (form.elements.namedItem('issuer') as HTMLInputElement).value = '';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect((window.alert as jest.Mock).mock.calls.at(-1)[0]).toMatch(/Failed to save: Enter the issuer/);
    });
  });

  describe('email notifications card', () => {
    test('shows the saved settings and the last result; a saved password is never shown', async () => {
      await openPanel('webhooks');
      await flush();
      const form = $('#emailForm') as HTMLFormElement;
      expect((form.elements.namedItem('host') as HTMLInputElement).value).toBe('smtp.example.com');
      expect((form.elements.namedItem('password') as HTMLInputElement).value).toBe('');
      expect((form.elements.namedItem('password') as HTMLInputElement).placeholder).toMatch(/saved/);
      expect(($('#em-alert') as HTMLInputElement).checked).toBe(true);
      expect(($('#em-upload') as HTMLInputElement).checked).toBe(false);
      expect($('#emailLastResult').textContent).toContain('535 Authentication failed');
    });

    test('save keeps the password unless a new one is typed', async () => {
      await openPanel('webhooks');
      await flush();
      const form = $('#emailForm') as HTMLFormElement;
      (form.elements.namedItem('enabled') as HTMLInputElement).checked = true;
      ($('#em-upload') as HTMLInputElement).checked = true;
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      const [sent] = lastCall('set-email-settings')!;
      expect(sent).toMatchObject({ enabled: true, host: 'smtp.example.com', port: 587, events: ['alert', 'upload'] });
      expect(sent).not.toHaveProperty('password');
      (form.elements.namedItem('password') as HTMLInputElement).value = 'New-Smtp-Pass';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect(lastCall('set-email-settings')![0].password).toBe('New-Smtp-Pass');
    });

    test('send test email reports success or the reason', async () => {
      await openPanel('webhooks');
      await flush();
      $('#emailTestBtn').click();
      await flush();
      expect($('#emailTestResult').textContent).toContain('Sent');
      (($('#emailForm') as HTMLFormElement).elements.namedItem('host') as HTMLInputElement).value = 'bad.example.com';
      $('#emailTestBtn').click();
      await flush();
      expect($('#emailTestResult').textContent).toContain('ECONNREFUSED');
    });
  });

  describe('Let\'s Encrypt card', () => {
    test('loads the settings, saves them, and gets a certificate on request', async () => {
      await openPanel('security');
      await flush();
      expect($('#acmeStatus').textContent).toContain('Not set up');
      const form = $('#acmeForm') as HTMLFormElement;
      expect((form.elements.namedItem('httpPort') as HTMLInputElement).value).toBe('80');
      (form.elements.namedItem('enabled') as HTMLInputElement).checked = true;
      (form.elements.namedItem('domains') as HTMLInputElement).value = `files.example.com, ${XSS}`;
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect(window.alert).toHaveBeenLastCalledWith(expect.stringContaining('terms of service')); // not accepted yet
      (form.elements.namedItem('agreeTos') as HTMLInputElement).checked = true;
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect(lastCall('set-acme')![0]).toMatchObject({ enabled: true, agreeTos: true, directory: 'production', httpPort: 80 });

      $('#acmeIssueBtn').click();
      await flush();
      expect(calls('issue-acme-certificate')).toHaveLength(1);
      expect($('#acmeStatus').textContent).toContain('Valid');
      expect($('#acmeStatus').textContent).toContain('files.example.com');
      expect((window as any).__pwned).toBeUndefined();
      expect($('#acmeStatus').innerHTML).not.toContain('<img');
    });

    test('a failure shows the reason from the CA', async () => {
      model.acme.status = { state: 'error', lastError: 'Validation of files.example.com failed: connection refused', lastAttemptAt: new Date().toISOString(), notAfter: '2027-03-01T00:00:00.000Z' };
      await openPanel('dashboard');
      await openPanel('security');
      await flush();
      expect($('#acmeStatus').textContent).toContain('connection refused');
      expect($('#acmeStatus').textContent).toContain('The current certificate is valid until');
    });
  });

  describe('user groups', () => {
    const groupRows = () => [...document.querySelectorAll('#groups-table tr')];

    test('the users panel lists groups and each user\'s groups', async () => {
      await openPanel('users');
      expect($('#groups-table').textContent).toContain('No groups yet');
      expect($('#users-table thead').textContent).toContain('Groups');
    });

    test('creating a group sends members, listeners with permissions, and folders', async () => {
      await openPanel('users');
      $('#groups-card button.btn-primary').click();
      await flush();
      expect($('#groupModal').classList.contains('active') || ($('#groupModal') as HTMLElement).style.display === 'block').toBe(true);
      expect($('#groupModalTitle').textContent).toBe('Add Group');
      ($('#groupName') as HTMLInputElement).value = `Team ${XSS}`;
      ($('#groupDescription') as HTMLInputElement).value = 'Shared folder users';
      ($('#groupMembers input[value="carol"]') as HTMLInputElement).checked = true;
      const sftpRow = $('#groupListeners .group-listener[data-listener-id="1"]');
      (sftpRow.querySelector('.gl-enabled') as HTMLInputElement).checked = true;
      (sftpRow.querySelector('.gl-perm[data-perm="canDelete"]') as HTMLInputElement).checked = false;
      $('#groupAddFolderBtn').click();
      const row = $('#groupFolders .group-folder');
      (row.querySelector('.gf-virtual') as HTMLInputElement).value = '/shared';
      (row.querySelector('.gf-local') as HTMLInputElement).value = '/srv/shared';
      (row.querySelector('.gf-flag[data-flag="canWrite"]') as HTMLInputElement).checked = false;
      $('#groupForm').dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();

      const [sent] = lastCall('create-group')!;
      expect(sent).toMatchObject({
        name: `Team ${XSS}`, description: 'Shared folder users', members: ['carol'],
        listeners: [{ listenerId: 1, permissions: { canRead: true, canDelete: false, canRename: true } }],
        folders: [{ virtualPath: '/shared', localPath: '/srv/shared', canRead: true, canWrite: false, canAppend: false, canDelete: false, applyToSubdirs: true }],
      });
      expect(sent.listeners).toHaveLength(1); // unticked listeners are not sent
      expect((window as any).__pwned).toBeUndefined();
      expect(groupRows()).toHaveLength(1);
      expect(groupRows()[0].textContent).toContain(`Team ${XSS}`); // shown as text
      const carolRow = [...document.querySelectorAll('#users-table tbody tr')].find(tr => tr.textContent!.includes('carol'))!;
      expect(carolRow.querySelector('.user-groups')!.textContent).toBe(`Team ${XSS}`);
    });

    test('editing fills the form from the saved group and keeps folder ids', async () => {
      await openPanel('users');
      (groupRows()[0].querySelector('.btn-primary') as HTMLElement).click();
      await flush();
      expect($('#groupModalTitle').textContent).toContain('Edit Group: Team');
      expect(($('#groupMembers input[value="carol"]') as HTMLInputElement).checked).toBe(true);
      expect(($('#groupListeners .group-listener[data-listener-id="1"] .gl-perm[data-perm="canDelete"]') as HTMLInputElement).checked).toBe(false);
      expect(($('#groupListeners .group-listener[data-listener-id="2"] .gl-enabled') as HTMLInputElement).checked).toBe(false);
      ($('#groupDescription') as HTMLInputElement).value = 'changed';
      $('#groupFolders .gf-remove').click(); // remove the folder
      $('#groupForm').dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      const [id, sent] = lastCall('update-group')!;
      expect(id).toBe(1);
      expect(sent).toMatchObject({ description: 'changed', folders: [] });
    });

    test('a refused save keeps the form open with the reason', async () => {
      await openPanel('users');
      $('#groups-card button.btn-primary').click();
      await flush();
      ($('#groupName') as HTMLInputElement).value = `team ${XSS}`;
      $('#groupForm').dispatchEvent(new Event('submit', { cancelable: true }));
      await flush();
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('already exists'));
    });

    test('delete asks first', async () => {
      await openPanel('users');
      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      (groupRows()[0].querySelector('.btn-danger') as HTMLElement).click();
      await flush();
      expect(calls('delete-group')).toHaveLength(0);
      (groupRows()[0].querySelector('.btn-danger') as HTMLElement).click();
      await flush();
      expect(lastCall('delete-group')).toEqual([1]);
      expect($('#groups-table').textContent).toContain('No groups yet');
    });
  });

  describe('logout', () => {
    test('asks for confirmation before logging out', async () => {
      (window.confirm as jest.Mock).mockReturnValueOnce(false);
      buttonByText(document.body, 'Logout').click();
      await flush();
      expect(calls('logout')).toHaveLength(0);

      buttonByText(document.body, 'Logout').click();
      await flush();
      expect(calls('logout')).toHaveLength(1);
    });

    test('stops the background refreshes, which would only fail once the session has ended', async () => {
      await openPanel('dashboard');
      await openPanel('sessions');
      ipcRenderer.invoke.mockClear();
      jest.advanceTimersByTime(6000);
      await flush();
      expect(calls('get-all-listener-statuses').length + calls('get-active-sessions').length).toBeGreaterThan(0);

      buttonByText(document.body, 'Logout').click();
      await flush();
      ipcRenderer.invoke.mockClear();
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(ipcRenderer.invoke.mock.calls.map(([c]) => c)).toEqual([]);
    });
  });
});
