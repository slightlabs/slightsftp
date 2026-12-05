/**
 * A local "please stop" channel for the headless server.
 *
 * The Windows service needs a graceful stop that does not depend on console
 * signals (the app's Electron binary has no console, so Ctrl+C may never reach
 * it). The server listens on a named pipe (a Unix socket elsewhere) given by
 * SLIGHTSFTP_CONTROL_PIPE; the service's stop command runs `web-only.js --stop`,
 * which connects and asks it to shut down. The pipe only accepts connections
 * from the same machine; its name is derived from the configuration folder.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

export const CONTROL_PIPE_ENV = 'SLIGHTSFTP_CONTROL_PIPE';
const STOP = 'stop\n';
const OK = 'ok\n';

/** The pipe name for a configuration folder: one server per folder. */
export function controlPipePath(configDir: string, platform: NodeJS.Platform = process.platform): string {
  const id = crypto.createHash('sha256').update(path.resolve(configDir).toLowerCase()).digest('hex').slice(0, 16);
  return platform === 'win32' ? `\\\\.\\pipe\\slightsftp-${id}` : path.join(os.tmpdir(), `slightsftp-${id}.sock`);
}

/** Listen for stop requests; `onStop` runs once, on the first one. */
export function listenForStop(pipePath: string, onStop: () => void): Promise<net.Server> {
  let stopped = false;
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy());
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk;
      if (buf.length > 64) { socket.destroy(); return; }
      if (buf === STOP) {
        socket.end(OK);
        if (!stopped) { stopped = true; setImmediate(onStop); }
      }
    });
    socket.on('error', () => undefined);
  });
  // a stale socket file from a crashed run would block listen() on Unix
  if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
    try { fs.unlinkSync(pipePath); } catch { /* listen reports it */ }
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

/** Ask the server listening on `pipePath` to stop; true when it acknowledged. */
export function requestStop(pipePath: string, timeoutMs = 5000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(pipePath);
    let reply = '';
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on('connect', () => socket.write(STOP));
    socket.on('data', chunk => { reply += chunk; if (reply === OK) done(true); });
    socket.on('error', () => done(false));
    socket.on('end', () => done(reply === OK));
  });
}
