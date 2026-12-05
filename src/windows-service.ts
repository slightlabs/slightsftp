/**
 * Running SLightSFTP as a Windows service.
 *
 * The desktop app stops its servers when the user signs out of Windows. As a
 * service the headless server (dist/web-only.js) keeps running across sign-outs
 * and reboots. It is run by WinSW (https://github.com/winsw/winsw, MIT), a small
 * service wrapper shipped in resources/winsw: WinSW starts the app's own Electron
 * binary in Node mode (ELECTRON_RUN_AS_NODE=1) and restarts it if it crashes. To
 * stop, it runs the same script with --stop, which asks the server over a local
 * pipe to shut down gracefully (transfers in progress get the grace period); the
 * binary has no console, so Ctrl+C would not reach it.
 *
 * The service uses the desktop app's configuration folder as its working
 * directory, so it shares config.db, the master key, the SFTP host key and the
 * TLS certificate with the desktop app: users, listeners and settings are the
 * same either way. While the service runs, the desktop app does not start its own
 * listeners (they would collide on the same ports).
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CONTROL_PIPE_ENV, controlPipePath } from './control-pipe';

export const SERVICE_ID = 'SLightSFTP';
export const SERVICE_NAME = 'SLightSFTP Server';
/** Base name of the wrapper and its XML (WinSW reads <name>.xml next to <name>.exe). */
export const WRAPPER_NAME = 'slightsftp-service';

export type ServiceState = 'running' | 'stopped' | 'not-installed' | 'unsupported';

export interface ServiceConfigOptions {
  /** The program to run: the app's Electron binary (or node.exe in tests). */
  executable: string;
  /** The script it runs: dist/web-only.js (inside app.asar when packaged). */
  script: string;
  /** Working directory: the configuration folder (config.db, keys, certificates). */
  configDir: string;
  /** Where the server and WinSW write their logs. */
  logDir: string;
  /** Port of the web GUI. */
  webPort: number;
  /** Run the program as Node (true for the Electron binary). */
  runAsNode?: boolean;
  /** Seconds a stop waits for the graceful shutdown before the process is killed. */
  stopTimeoutSec?: number;
}

const xmlEscape = (s: string) => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Quote one command-line argument for a Windows program (CommandLineToArgvW rules). */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { backslashes++; continue; }
    if (ch === '"') { out += '\\'.repeat(backslashes * 2 + 1) + '"'; backslashes = 0; continue; }
    out += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  return out + '\\'.repeat(backslashes * 2) + '"';
}

/** The WinSW configuration for the service. */
export function buildServiceConfig(o: ServiceConfigOptions): string {
  if (!Number.isInteger(o.webPort) || o.webPort < 1 || o.webPort > 65535) throw new Error(`Invalid web GUI port: ${o.webPort}`);
  const env: [string, string][] = [
    ['WEB_PORT', String(o.webPort)],
    ['SLIGHTSFTP_CERT_DIR', o.configDir],
    ['SLIGHTSFTP_LOG_DIR', o.logDir],
    // the desktop app shows update notices; a service has nobody to show them to
    ['SLIGHTSFTP_NO_UPDATE_CHECK', '1'],
    // the service stop timeout below bounds the grace period for transfers
    ['SHUTDOWN_GRACE_MS', String(Math.max(1, (o.stopTimeoutSec ?? 30) - 5) * 1000)],
    // stop requests arrive over this pipe (see control-pipe.ts), not as Ctrl+C
    [CONTROL_PIPE_ENV, controlPipePath(o.configDir, 'win32')],
  ];
  if (o.runAsNode) env.unshift(['ELECTRON_RUN_AS_NODE', '1']);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!-- Written by SLightSFTP. Change the service from the app (Listeners → Windows service), not here. -->',
    '<service>',
    `  <id>${SERVICE_ID}</id>`,
    `  <name>${SERVICE_NAME}</name>`,
    '  <description>SLightSFTP SFTP / FTP server and web GUI, running in the background.</description>',
    `  <executable>${xmlEscape(o.executable)}</executable>`,
    `  <arguments>${xmlEscape(quoteArg(o.script))}</arguments>`,
    `  <workingdirectory>${xmlEscape(o.configDir)}</workingdirectory>`,
    '  <startmode>Automatic</startmode>',
    '  <delayedAutoStart>true</delayedAutoStart>',
    '  <depend>Tcpip</depend>',
    // Stopping runs `web-only.js --stop`, which asks the server over the control pipe to
    // shut down gracefully; WinSW waits up to stoptimeout before killing it.
    `  <stopexecutable>${xmlEscape(o.executable)}</stopexecutable>`,
    `  <stoparguments>${xmlEscape(quoteArg(o.script))} --stop</stoparguments>`,
    `  <stoptimeout>${o.stopTimeoutSec ?? 30} sec</stoptimeout>`,
    '  <onfailure action="restart" delay="10 sec"/>',
    '  <onfailure action="restart" delay="30 sec"/>',
    '  <onfailure action="restart" delay="60 sec"/>',
    '  <resetfailure>1 hour</resetfailure>',
    // The server writes combined.log / error.log itself, like the desktop app. WinSW's
    // own capture of the console (kept small) is for output before the logger starts.
    `  <logpath>${xmlEscape(o.logDir)}</logpath>`,
    '  <log mode="roll-by-size">',
    '    <sizeThreshold>1024</sizeThreshold>',
    '    <keepFiles>2</keepFiles>',
    '  </log>',
    ...env.map(([k, v]) => `  <env name="${k}" value="${xmlEscape(v)}"/>`),
    '</service>',
    '',
  ];
  return lines.join('\r\n');
}

/** Runs the wrapper with arguments; resolves with its output (injectable for tests). */
export type CommandRunner = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runCommand: CommandRunner = (file, args) => new Promise(resolve => {
  execFile(file, args, { windowsHide: true, timeout: 120_000 }, (err: any, stdout, stderr) => {
    const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
  });
});

export interface WindowsServiceOptions {
  /** The WinSW executable shipped with the app (resources/winsw/WinSW.exe). */
  wrapperSource: string;
  /** Folder for the wrapper copy and its XML (inside the configuration folder). */
  serviceDir: string;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  /** how long stop() waits for the process to exit (default 60 s), and how often it looks */
  stopWaitMs?: number;
  pollMs?: number;
}

export class WindowsService {
  private readonly platform: NodeJS.Platform;
  private readonly run: CommandRunner;

  constructor(private readonly options: WindowsServiceOptions) {
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? runCommand;
  }

  get supported(): boolean {
    return this.platform === 'win32' && fs.existsSync(this.options.wrapperSource);
  }

  get wrapperPath(): string { return path.join(this.options.serviceDir, `${WRAPPER_NAME}.exe`); }
  get configPath(): string { return path.join(this.options.serviceDir, `${WRAPPER_NAME}.xml`); }

  async status(): Promise<ServiceState> {
    if (!this.supported) return 'unsupported';
    if (!fs.existsSync(this.wrapperPath)) return 'not-installed';
    const r = await this.run(this.wrapperPath, ['status']);
    const out = r.stdout.trim();
    // WinSW prints "Started" (also "Active (running)" in some versions), "Stopped", or "NonExistent"
    if (/NonExistent|not installed/i.test(out)) return 'not-installed';
    // "stop pending": the process is still running (and holding its ports)
    if (/Started|running|pending/i.test(out)) return 'running';
    if (/Stopped|stop/i.test(out)) return 'stopped';
    throw new Error(`Unexpected service status: ${out || r.stderr || `exit code ${r.code}`}`);
  }

  /** Install (or reinstall with a new configuration) and start the service. */
  async install(config: ServiceConfigOptions): Promise<void> {
    if (!this.supported) throw new Error('Running as a Windows service is only available in the installed Windows app');
    const state = await this.status();
    if (state === 'running') await this.stop();
    if (state !== 'not-installed') await this.call('uninstall');
    fs.mkdirSync(this.options.serviceDir, { recursive: true });
    fs.mkdirSync(config.logDir, { recursive: true });
    // a copy of the wrapper next to its XML: the service keeps working when the app is updated
    fs.copyFileSync(this.options.wrapperSource, this.wrapperPath);
    fs.writeFileSync(this.configPath, buildServiceConfig(config));
    await this.call('install');
    await this.call('start');
  }

  async uninstall(): Promise<void> {
    const state = await this.status();
    if (state === 'unsupported' || state === 'not-installed') return;
    if (state === 'running') await this.stop();
    await this.call('uninstall');
  }

  async start(): Promise<void> { await this.call('start'); }
  /**
   * Stop, and return once Windows reports the service stopped: WinSW may return
   * while the server is still shutting down, and whoever takes over the listeners
   * (the desktop app) needs their ports free.
   */
  async stop(): Promise<void> {
    await this.call('stop');
    const deadline = Date.now() + (this.options.stopWaitMs ?? 60_000);
    for (;;) {
      const state = await this.status();
      if (state !== 'running') return;
      if (Date.now() > deadline) throw new Error('The service did not stop in time; see the service logs');
      await new Promise(r => setTimeout(r, this.options.pollMs ?? 500));
    }
  }
  async restart(): Promise<void> { await this.call('restart'); }

  private async call(command: string): Promise<void> {
    if (!this.supported) throw new Error('Running as a Windows service is only available in the installed Windows app');
    const r = await this.run(this.wrapperPath, [command]);
    if (r.code !== 0) {
      const detail = (r.stderr || r.stdout).trim().split(/\r?\n/).filter(Boolean).pop() || `exit code ${r.code}`;
      throw new Error(`Service ${command} failed: ${detail}`);
    }
  }
}
