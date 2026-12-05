#!/usr/bin/env node
/**
 * End-to-end check of the Windows service on a real Windows machine (run in CI on
 * windows-latest, as administrator):
 *
 *   npm run build && node tools/fetch-winsw.js && node tools/service-smoke.js
 *
 * Installs the service with the real WinSW wrapper, running dist/web-only.js under
 * Electron's binary in Node mode (as the installed app does), then checks that
 * the web GUI answers, the service survives a restart, a stop shuts the server down
 * gracefully, and uninstalling removes it. Uses a throwaway configuration folder.
 */
'use strict';
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { WindowsService } = require(path.join(ROOT, 'dist', 'windows-service.js'));

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

const status = url => new Promise(resolve => {
  http.get(url, res => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0));
});

async function waitFor(what, check, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This check needs Windows');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-svc-'));
  const configDir = path.join(base, 'config');
  const logDir = path.join(base, 'logs');
  fs.mkdirSync(configDir, { recursive: true });
  const port = await freePort();
  const healthz = `http://127.0.0.1:${port}/healthz`;
  const electron = require('electron'); // path of electron.exe from the electron package

  const service = new WindowsService({
    wrapperSource: path.join(ROOT, 'resources', 'winsw', 'WinSW.exe'),
    serviceDir: path.join(configDir, 'service'),
  });
  const step = msg => console.log(`• ${msg}`);
  const showLogs = () => {
    for (const f of fs.existsSync(logDir) ? fs.readdirSync(logDir) : []) {
      console.log(`--- ${f} ---\n${fs.readFileSync(path.join(logDir, f), 'utf8').slice(-4000)}`);
    }
  };

  try {
    step(`status before install: ${await service.status()}`);
    await service.install({
      executable: electron,
      script: path.join(ROOT, 'dist', 'web-only.js'),
      configDir,
      logDir,
      webPort: port,
      runAsNode: true,
      stopTimeoutSec: 20,
    });
    step(`installed; status: ${await service.status()}`);
    await waitFor('the web GUI', async () => (await status(healthz)) === 200);
    step('web GUI answers /healthz');
    if (!fs.existsSync(path.join(configDir, 'config.db'))) throw new Error('config.db was not created in the configuration folder');
    if (!fs.existsSync(path.join(logDir, 'combined.log'))) throw new Error('combined.log was not written to the log folder');

    await service.restart();
    await waitFor('the web GUI after a restart', async () => (await status(healthz)) === 200);
    step('restarted');

    await service.stop();
    if ((await service.status()) !== 'stopped') throw new Error('service did not stop');
    await waitFor('the web GUI to go away', async () => (await status(healthz)) === 0, 30_000);
    const log = fs.readFileSync(path.join(logDir, 'combined.log'), 'utf8');
    if (!/Shutting down|shutdown/i.test(log)) throw new Error('no graceful shutdown in the log (the service was killed?)');
    step('stopped gracefully');

    await service.uninstall();
    const after = await service.status();
    if (after !== 'not-installed') throw new Error(`service still present after uninstall: ${after}`);
    step('uninstalled');
    console.log('Windows service smoke test passed');
  } catch (err) {
    showLogs();
    await service.uninstall().catch(() => undefined);
    throw err;
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

main().catch(err => { console.error(err.stack || err.message); process.exit(1); });
