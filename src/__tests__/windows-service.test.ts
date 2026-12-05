/**
 * windows-service.ts — the WinSW configuration and the install / status /
 * uninstall logic, with the wrapper's command line faked (the real wrapper is
 * exercised on a Windows runner by tools/service-smoke.js in CI).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CommandRunner, SERVICE_ID, WindowsService, WRAPPER_NAME, buildServiceConfig, quoteArg,
} from '../windows-service';
import { controlPipePath } from '../control-pipe';

const base = {
  executable: 'C:\\Program Files\\SLightSFTP\\SLightSFTP.exe',
  script: 'C:\\Program Files\\SLightSFTP\\resources\\app.asar\\dist\\web-only.js',
  configDir: 'C:\\Program Files\\SLightSFTP\\config',
  logDir: 'C:\\Program Files\\SLightSFTP\\logs',
  webPort: 3000,
  runAsNode: true,
};

describe('buildServiceConfig', () => {
  const xml = buildServiceConfig(base);
  const env = (name: string) => xml.match(new RegExp(`<env name="${name}" value="([^"]*)"/>`))?.[1];

  test('runs the app binary in Node mode on dist/web-only.js, in the configuration folder', () => {
    expect(xml).toContain(`<id>${SERVICE_ID}</id>`);
    expect(xml).toContain('<executable>C:\\Program Files\\SLightSFTP\\SLightSFTP.exe</executable>');
    expect(xml).toContain('<arguments>&quot;C:\\Program Files\\SLightSFTP\\resources\\app.asar\\dist\\web-only.js&quot;</arguments>');
    expect(xml).toContain('<workingdirectory>C:\\Program Files\\SLightSFTP\\config</workingdirectory>');
    expect(env('ELECTRON_RUN_AS_NODE')).toBe('1');
    expect(env('WEB_PORT')).toBe('3000');
    expect(env('SLIGHTSFTP_CERT_DIR')).toBe(base.configDir);
    expect(env('SLIGHTSFTP_LOG_DIR')).toBe(base.logDir);
    expect(env('SLIGHTSFTP_NO_UPDATE_CHECK')).toBe('1');
  });

  test('stops by asking the server over its control pipe (web-only.js --stop)', () => {
    expect(xml).toContain('<stopexecutable>C:\\Program Files\\SLightSFTP\\SLightSFTP.exe</stopexecutable>');
    expect(xml).toContain('<stoparguments>&quot;C:\\Program Files\\SLightSFTP\\resources\\app.asar\\dist\\web-only.js&quot; --stop</stoparguments>');
    expect(env('SLIGHTSFTP_CONTROL_PIPE')).toBe(controlPipePath(base.configDir, 'win32'));
    expect(env('SLIGHTSFTP_CONTROL_PIPE')).toMatch(/^\\\\\.\\pipe\\slightsftp-[0-9a-f]{16}$/);
  });

  test('starts with Windows, restarts after a crash and stops gracefully', () => {
    expect(xml).toContain('<startmode>Automatic</startmode>');
    expect(xml).toMatch(/<onfailure action="restart"/);
    expect(xml).toContain('<stoptimeout>30 sec</stoptimeout>');
    // transfers get the stop timeout minus a margin to finish
    expect(env('SHUTDOWN_GRACE_MS')).toBe('25000');
    expect(buildServiceConfig({ ...base, stopTimeoutSec: 60 })).toContain('value="55000"');
  });

  test('node.exe (no Electron) does not get ELECTRON_RUN_AS_NODE', () => {
    expect(buildServiceConfig({ ...base, runAsNode: false })).not.toContain('ELECTRON_RUN_AS_NODE');
  });

  test('escapes XML in paths and rejects a bad port', () => {
    const odd = buildServiceConfig({ ...base, configDir: 'C:\\A & B\\<cfg>' });
    expect(odd).toContain('<workingdirectory>C:\\A &amp; B\\&lt;cfg&gt;</workingdirectory>');
    expect(odd).not.toMatch(/A & B/);
    expect(() => buildServiceConfig({ ...base, webPort: 0 })).toThrow(/port/);
    expect(() => buildServiceConfig({ ...base, webPort: 70000 })).toThrow(/port/);
  });
});

describe('quoteArg (Windows command-line rules)', () => {
  test.each([
    ['C:\\app\\web-only.js', 'C:\\app\\web-only.js'],
    ['C:\\Program Files\\x.js', '"C:\\Program Files\\x.js"'],
    ['C:\\dir with space\\', '"C:\\dir with space\\\\"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['', '""'],
  ])('%s', (input, expected) => expect(quoteArg(input)).toBe(expected));
});

describe('WindowsService', () => {
  let dir: string;
  let wrapper: string;
  let calls: string[];
  let state: string;
  let pendingPolls = 0;
  let fail: string | null;

  const run: CommandRunner = async (file, args) => {
    const cmd = args[0];
    calls.push(cmd);
    expect(file).toBe(path.join(dir, 'service', `${WRAPPER_NAME}.exe`));
    if (cmd === fail) return { code: 1, stdout: '', stderr: `2026-12-05 ERROR - Failed to ${cmd} the service: Access is denied.` };
    if (cmd === 'status') {
      if (pendingPolls > 0) { pendingPolls--; return { code: 0, stdout: 'Active (stop pending)\r\n', stderr: '' }; }
      return { code: 0, stdout: `${state}\r\n`, stderr: '' };
    }
    if (cmd === 'install') state = 'Stopped';
    if (cmd === 'start' || cmd === 'restart') state = 'Started';
    if (cmd === 'stop') state = 'Stopped';
    if (cmd === 'uninstall') state = 'NonExistent';
    return { code: 0, stdout: '', stderr: '' };
  };

  const service = (platform: NodeJS.Platform = 'win32') =>
    new WindowsService({ wrapperSource: wrapper, serviceDir: path.join(dir, 'service'), platform, run, pollMs: 1, stopWaitMs: 200 });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-winsvc-'));
    wrapper = path.join(dir, 'WinSW.exe');
    fs.writeFileSync(wrapper, 'MZ fake wrapper');
    calls = [];
    state = 'NonExistent';
    fail = null;
    pendingPolls = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('is unsupported off Windows, or without the shipped wrapper', async () => {
    expect(await service('linux').status()).toBe('unsupported');
    await expect(service('darwin').install({ ...base, logDir: path.join(dir, 'logs') })).rejects.toThrow(/only available/);
    fs.rmSync(wrapper);
    expect(await service().status()).toBe('unsupported');
    expect(calls).toEqual([]);
  });

  test('not installed until the wrapper copy exists', async () => {
    expect(await service().status()).toBe('not-installed');
    expect(calls).toEqual([]);
  });

  test('install writes the wrapper and its XML side by side, installs and starts', async () => {
    const svc = service();
    await svc.install({ ...base, logDir: path.join(dir, 'logs') });
    expect(fs.readFileSync(svc.wrapperPath, 'utf8')).toBe('MZ fake wrapper');
    expect(fs.readFileSync(svc.configPath, 'utf8')).toContain(`<id>${SERVICE_ID}</id>`);
    expect(fs.existsSync(path.join(dir, 'logs'))).toBe(true);
    expect(calls).toEqual(['install', 'start']);
    expect(await svc.status()).toBe('running');
  });

  test('installing again (e.g. a new port) stops and replaces the old service', async () => {
    const svc = service();
    await svc.install({ ...base, logDir: path.join(dir, 'logs') });
    calls = [];
    await svc.install({ ...base, webPort: 8080, logDir: path.join(dir, 'logs') });
    expect(calls).toEqual(['status', 'stop', 'status', 'uninstall', 'install', 'start']);
    expect(fs.readFileSync(svc.configPath, 'utf8')).toContain('<env name="WEB_PORT" value="8080"/>');
  });

  test('stop, start, restart and status', async () => {
    const svc = service();
    await svc.install({ ...base, logDir: path.join(dir, 'logs') });
    await svc.stop();
    expect(await svc.status()).toBe('stopped');
    await svc.start();
    expect(await svc.status()).toBe('running');
    await svc.restart();
    expect(await svc.status()).toBe('running');
    expect(calls.slice(-2)).toEqual(['restart', 'status']);
  });

  test('uninstall stops a running service first; uninstalling twice is harmless', async () => {
    const svc = service();
    await svc.install({ ...base, logDir: path.join(dir, 'logs') });
    calls = [];
    await svc.uninstall();
    expect(calls).toEqual(['status', 'stop', 'status', 'uninstall']);
    calls = [];
    await svc.uninstall();
    expect(calls).toEqual(['status']);
  });

  test('stop waits while Windows reports "stop pending" (the ports are not free yet)', async () => {
    const svc = service();
    await svc.install({ ...base, logDir: path.join(dir, 'logs') });
    calls = [];
    pendingPolls = 3;
    await svc.stop();
    expect(calls).toEqual(['stop', 'status', 'status', 'status', 'status']);
    // a service that never stops is reported, not waited on forever
    await svc.start();
    pendingPolls = 1e9;
    await expect(svc.stop()).rejects.toThrow(/did not stop in time/);
  });

  test('a failing wrapper command reports its last line', async () => {
    fail = 'install';
    await expect(service().install({ ...base, logDir: path.join(dir, 'logs') }))
      .rejects.toThrow('Service install failed: 2026-12-05 ERROR - Failed to install the service: Access is denied.');
  });

  test('an unknown status is an error, not a guess', async () => {
    const svc = new WindowsService({
      wrapperSource: wrapper, serviceDir: path.join(dir, 'service'), platform: 'win32',
      run: async () => ({ code: 0, stdout: 'Something odd', stderr: '' }),
    });
    fs.mkdirSync(path.join(dir, 'service'));
    fs.writeFileSync(svc.wrapperPath, '');
    await expect(svc.status()).rejects.toThrow(/Unexpected service status: Something odd/);
  });
});
