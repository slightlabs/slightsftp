/**
 * control-pipe.ts — the local stop channel the Windows service uses (a Unix
 * socket here; a named pipe on Windows). The full round trip with the real
 * server (web-only.js --stop) is in e2e/headless-stop.spec.ts.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { controlPipePath, listenForStop, requestStop } from '../control-pipe';

describe('controlPipePath', () => {
  test('a named pipe on Windows, a socket in the temp folder elsewhere, one per configuration folder', () => {
    const win = controlPipePath('C:\\Program Files\\SLightSFTP\\config', 'win32');
    expect(win).toMatch(/^\\\\\.\\pipe\\slightsftp-[0-9a-f]{16}$/);
    expect(controlPipePath('C:\\Program Files\\SLightSFTP\\config', 'win32')).toBe(win);
    expect(controlPipePath('C:\\Other\\config', 'win32')).not.toBe(win);
    const unix = controlPipePath('/var/lib/slightsftp', 'linux');
    expect(path.dirname(unix)).toBe(os.tmpdir());
    expect(unix).toMatch(/slightsftp-[0-9a-f]{16}\.sock$/);
  });
});

describe('listenForStop / requestStop', () => {
  let pipe: string;
  let server: net.Server | undefined;
  beforeEach(() => { pipe = path.join(os.tmpdir(), `slightsftp-test-${process.pid}-${Math.random().toString(36).slice(2)}.sock`); });
  afterEach(async () => {
    await new Promise<void>(r => (server ? server.close(() => r()) : r()));
    server = undefined;
    fs.rmSync(pipe, { force: true });
  });

  test('a stop request is acknowledged and runs onStop once', async () => {
    const onStop = jest.fn();
    server = await listenForStop(pipe, onStop);
    expect(await requestStop(pipe)).toBe(true);
    expect(await requestStop(pipe)).toBe(true); // a repeated request is harmless
    await new Promise(r => setImmediate(r));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test('anything else is ignored and the connection dropped', async () => {
    const onStop = jest.fn();
    server = await listenForStop(pipe, onStop);
    const reply = await new Promise<string>(resolve => {
      const s = net.connect(pipe, () => s.write('x'.repeat(100)));
      let got = '';
      s.on('data', d => { got += d; });
      s.on('close', () => resolve(got));
      s.on('error', () => resolve(got));
    });
    expect(reply).toBe('');
    expect(onStop).not.toHaveBeenCalled();
  });

  test('no server: requestStop reports false instead of hanging', async () => {
    expect(await requestStop(pipe, 1000)).toBe(false);
  });

  test('a stale socket file from a crashed run does not block listening', async () => {
    fs.writeFileSync(pipe, '');
    server = await listenForStop(pipe, jest.fn());
    expect(await requestStop(pipe)).toBe(true);
  });
});
