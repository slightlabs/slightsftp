/**
 * @jest-environment jsdom
 *
 * web-shim-contract.test.ts — the browser build of the GUI runs the same
 * renderer.js as Electron, with `ipcRenderer` replaced by a fetch-based shim
 * injected by WebServer. This executes that real injected shim and checks that
 * every channel the GUI uses is mapped, with the Electron argument order, to the
 * correct REST call.
 */
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const SRC = path.join(__dirname, '..');
const fetchMock = jest.fn();

function guiChannels(): string[] {
  const used = new Set<string>();
  for (const file of ['renderer.js', 'login.html']) {
    const src = fs.readFileSync(path.join(SRC, file), 'utf8');
    for (const m of src.matchAll(/ipcRenderer\.invoke\(\s*'([a-z-]+)'/g)) used.add(m[1]);
  }
  return [...used].sort();
}

beforeAll(() => {
  // Build the shim exactly as the server injects it into index.html
  // (injectWebAPI is pure; call it off the prototype since jsdom can't host a ws server)
  const { WebServer } = require('../web-server');
  const injected: string = WebServer.prototype['injectWebAPI'].call(
    {}, '<html><head></head><body><script src="renderer.js"></script></body></html>', true
  );
  const shim = injected.match(/<script>([\s\S]*?)<\/script>/)![1];

  (window as any).fetch = fetchMock;
  (window as any).prompt = jest.fn(() => ' /srv/picked ');
  (URL as any).createObjectURL = jest.fn(() => 'blob:fake');
  (URL as any).revokeObjectURL = jest.fn();
  (window as any).WebSocket = jest.fn(() => ({}));

  const script = document.createElement('script');
  script.textContent = shim;
  document.head.appendChild(script);
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ count: 7, value: 'v', files: [] }) }));
});

const ipc = () => (window as any).ipcRenderer;
const lastFetch = () => {
  const [url, init = {}] = fetchMock.mock.calls.at(-1)!;
  return { url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined };
};

describe('Web GUI IPC shim (WebServer.injectWebAPI)', () => {
  test('maps every channel used by renderer.js / login.html', async () => {
    const unmapped: string[] = [];
    for (const channel of guiChannels()) {
      try {
        // interactive channels (file pickers) never settle here; still pending = mapped
        await Promise.race([ipc().invoke(channel, 1, {}, [], [], []), new Promise(r => setTimeout(r, 200))]);
      } catch (err: any) {
        if (/Unknown IPC channel/.test(err.message)) unmapped.push(channel);
      }
    }
    expect(unmapped).toEqual([]);
  });

  test('the browser script never calls the server-side logger (it does not exist in the page)', () => {
    const { WebServer } = require('../web-server');
    const injected: string = WebServer.prototype['injectWebAPI'].call(
      {}, '<html><head></head><body><script src="renderer.js"></script></body></html>', true
    );
    expect(injected).toContain('window.ipcRenderer = {');
    expect(injected).toContain('WebSocket');
    expect(injected).not.toMatch(/\blogger\./);
  });

  test('an ended sign-in (401 from the API) leaves the page instead of failing every call', async () => {
    const navigation = jest.spyOn(console, 'error').mockImplementation(() => undefined); // jsdom: "navigation not implemented"
    try {
      fetchMock.mockImplementation(async () => ({ ok: false, status: 401, json: async () => ({ error: 'Authentication required' }) }));
      const outcome = await Promise.race([
        ipc().invoke('get-all-users').then(() => 'resolved', () => 'rejected'),
        new Promise(r => setTimeout(() => r('pending'), 200)),
      ]);
      expect(outcome).toBe('pending');

      // a wrong password on the login page is an ordinary answer, not an ended session
      const login = await ipc().invoke('authenticate-user', 'admin', 'wrong');
      expect(login).toMatchObject({ success: false, error: 'Authentication required' });
    } finally {
      navigation.mockRestore();
    }
  });

  test('a 401 for an API call made with a URL object also leaves the page', async () => {
    const navigation = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      fetchMock.mockImplementation(async () => ({ ok: false, status: 401, json: async () => ({}) }));
      const outcome = await Promise.race([
        window.fetch(new URL('/api/users', 'http://localhost/')).then(() => 'resolved', () => 'rejected'),
        new Promise(r => setTimeout(() => r('pending'), 200)),
      ]);
      expect(outcome).toBe('pending');
    } finally {
      navigation.mockRestore();
    }
  });

  test('rejects channels that do not exist', async () => {
    await expect(ipc().invoke('format-disk')).rejects.toThrow('Unknown IPC channel: format-disk');
  });

  test.each([
    ['update-listener', [2, { name: 'L', port: 2100 }], 'PUT', '/api/listeners/2', { name: 'L', port: 2100 }],
    ['update-user', ['bob', { guiEnabled: true }, [1], [{ virtualPath: '/' }], [{ listenerId: 1 }]], 'PUT', '/api/users/bob',
      { guiEnabled: true, listeners: [1], virtualPaths: [{ virtualPath: '/' }], permissions: [{ listenerId: 1 }] }],
    ['create-listener', [{ name: 'L' }], 'POST', '/api/listeners', { name: 'L' }],
    ['delete-user', ['bob'], 'DELETE', '/api/users/bob', undefined],
    ['start-listener', [3], 'POST', '/api/listeners/3/start', undefined],
    ['disconnect-session', ['s-1'], 'DELETE', '/api/sessions/s-1', undefined],
    ['get-virtual-paths', [5], 'GET', '/api/users/id/5/virtual-paths', undefined],
    ['get-permission', [5, 2], 'GET', '/api/users/id/5/permissions/2', undefined],
    ['get-all-settings', [], 'GET', '/api/settings', undefined],
    ['set-setting', ['logRetentionDays', '90'], 'PUT', '/api/settings/logRetentionDays', { value: '90' }],
    ['clear-all-activities', [], 'DELETE', '/api/activity', {}],
    ['clear-activities-by-date', ['2026-01-01T00:00:00.000Z'], 'DELETE', '/api/activity', { beforeDate: '2026-01-01T00:00:00.000Z' }],
    ['get-old-logs-stats', [30], 'GET', '/api/activity/old-stats?retentionDays=30', undefined],
    ['cleanup-old-activities', [], 'POST', '/api/activity/cleanup', undefined],
    ['browse-files', ['bob', '/a b'], 'GET', '/api/files/browse?username=bob&path=%2Fa%20b', undefined],
  ])('%s → %s %s', async (channel, args, method, url, body) => {
    await ipc().invoke(channel, ...(args as any[]));
    expect(lastFetch()).toEqual({ url, method, body });
  });

  test('get-activity-count unwraps the count', async () => {
    await expect(ipc().invoke('get-activity-count')).resolves.toBe(7);
  });

  test('API errors are surfaced as rejected promises with the server message', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'User not found' }) });
    await expect(ipc().invoke('get-virtual-paths', 99)).rejects.toThrow('User not found');
  });

  test('download-file checks the file then triggers a browser download', async () => {
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const result = await ipc().invoke('download-file', 'bob', '/dir/report.pdf');
    expect(fetchMock.mock.calls[0]).toEqual(['/api/files/download?username=bob&path=%2Fdir%2Freport.pdf', { method: 'HEAD' }]);
    expect(click).toHaveBeenCalled();
    expect(result.success).toBe(true);
    click.mockRestore();
  });

  test('export-activity-log downloads the file from the server, with the filters that are set', async () => {
    let href = '';
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { href = this.getAttribute('href')!; });
    await expect(ipc().invoke('export-activity-log', { user: 'a&b', action: '', failed: false, from: '2026-01-01T00:00:00.000Z' })).resolves.toMatchObject({ success: true });
    expect(href).toBe('/api/activity/export?user=a%26b&from=2026-01-01T00%3A00%3A00.000Z');
    expect(fetchMock).not.toHaveBeenCalled();
    click.mockRestore();
  });

  test('get-recent-activities passes the filters on', async () => {
    await ipc().invoke('get-recent-activities', undefined, 200, { user: 'bob', failed: true, text: '' });
    expect(lastFetch().url).toBe('/api/activity?limit=200&user=bob&failed=true');
  });

  test('select-directory asks for a server-side path', async () => {
    await expect(ipc().invoke('select-directory')).resolves.toBe('/srv/picked');
  });

  test('server events keep arriving once each after the connection was lost', () => {
    jest.useFakeTimers();
    try {
      const sockets: any[] = [];
      (window as any).WebSocket = jest.fn(function (this: any) { sockets.push(this); });
      const activity = jest.fn();
      const sessions = jest.fn();
      ipc().on('activity', activity);
      ipc().on('sessions', sessions);
      expect(sockets).toHaveLength(1);
      for (let i = 0; i < 3; i++) {
        sockets.at(-1).onclose();
        jest.advanceTimersByTime(5000);
      }
      expect(sockets).toHaveLength(4);
      sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'activity', data: 1 }) });
      expect(activity.mock.calls).toEqual([[null, 1]]);
      expect(sessions).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test('web-server controls report the browser-hosted server as running and unstoppable', async () => {
    await expect(ipc().invoke('get-web-server-status')).resolves.toMatchObject({ running: true });
    await expect(ipc().invoke('stop-web-server')).resolves.toMatchObject({ success: false });
  });
});
