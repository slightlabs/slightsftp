/**
 * The headless server's stop command (what the Windows service runs to stop it):
 * `web-only.js --stop` asks the running server over its control pipe to shut down
 * gracefully. Runs the built dist/web-only.js, as the service does.
 */
import { test, expect } from '@playwright/test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import { DIST, getFreePort, httpStatus, makeTempDir, seedAndStart, startWebOnlyServer, stopProcess } from './helpers';

test('web-only.js --stop shuts the server down gracefully over the control pipe', async () => {
  const workDir = makeTempDir('stop');
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\slightsftp-e2e-${process.pid}`
    : path.join(workDir, 'control.sock');
  const port = await getFreePort();
  process.env.SLIGHTSFTP_CONTROL_PIPE = pipe;
  const server = await startWebOnlyServer(workDir, port).finally(() => { delete process.env.SLIGHTSFTP_CONTROL_PIPE; });
  let output = '';
  server.stdout!.on('data', d => { output += d; });
  server.stderr!.on('data', d => { output += d; });
  try {
    expect(await httpStatus(`http://127.0.0.1:${port}/healthz`)).toBe(200);
    const exited = new Promise<number | null>(resolve => server.once('exit', code => resolve(code)));

    const stop = spawnSync(process.execPath, [path.join(DIST, 'web-only.js'), '--stop'], {
      env: { ...process.env, SLIGHTSFTP_CONTROL_PIPE: pipe }, encoding: 'utf8', timeout: 15_000,
    });
    expect(stop.stdout).toContain('Stop requested');
    expect(stop.status).toBe(0);

    expect(await exited).toBe(0);
    expect(output).toContain('Shutting down (service stop)');
    await expect(httpStatus(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();

    // with nothing listening, --stop says so and fails
    const again = spawnSync(process.execPath, [path.join(DIST, 'web-only.js'), '--stop'], {
      env: { ...process.env, SLIGHTSFTP_CONTROL_PIPE: pipe }, encoding: 'utf8', timeout: 15_000,
    });
    expect(again.status).toBe(1);
    expect(again.stdout).toContain('No server answered');
  } finally {
    await stopProcess(server);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('web-only.js --stop without a control pipe refuses', () => {
  const env = { ...process.env };
  delete env.SLIGHTSFTP_CONTROL_PIPE;
  const r = spawnSync(process.execPath, [path.join(DIST, 'web-only.js'), '--stop'], { env, encoding: 'utf8', timeout: 15_000 });
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('--stop needs SLIGHTSFTP_CONTROL_PIPE');
});

test('a listener that cannot start is reported, although it fails while the server starts', async () => {
  let received = '';
  const collector = net.createServer(c => c.on('data', d => { received += d; }));
  const occupied = net.createServer();
  for (const s of [collector, occupied]) await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port;
  const srv = await seedAndStart('start-alert', db => {
    const { saveSyslogSettings } = require(path.join(DIST, 'syslog.js'));
    saveSyslogSettings(db, { enabled: true, host: '127.0.0.1', port: portOf(collector), protocol: 'tcp' });
    db.createListener({ name: 'Taken port', protocol: 'SFTP', bindingIp: '127.0.0.1', port: portOf(occupied), enabled: true });
  });
  try {
    await expect.poll(() => received).toMatch(/LISTENER_START_FAILED.*Taken port/);
  } finally {
    await srv.stop();
    collector.close();
    occupied.close();
  }
});
