#!/usr/bin/env node
/**
 * Run the CI "Test" job's checks locally before pushing:
 *
 *   npm run ci:local            lockfile, native ssh2, audit, type-check, unit tests
 *   npm run ci:local -- --e2e   ... and the browser/Electron end-to-end suite
 *   npm run ci:local -- --ts7   ... and a type-check with TypeScript 7 (downloaded)
 *   npm run ci:local -- --quick skip the unit tests
 *
 * The lockfile check runs `npm ci --ignore-scripts` in a temporary copy, so the
 * working node_modules is not touched; it fails like CI does when package.json
 * and package-lock.json disagree.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const args = new Set(process.argv.slice(2));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const results = [];

function step(name, cmd, cmdArgs, opts = {}) {
  process.stdout.write(`\n▶ ${name}\n`);
  const started = Date.now();
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', ...opts });
  const ok = r.status === 0;
  results.push({ name, ok, seconds: Math.round((Date.now() - started) / 1000) });
  if (!ok) process.stdout.write(`✗ ${name} failed (exit ${r.status ?? r.signal})\n`);
  return ok;
}

// 1. package-lock.json matches package.json (npm ci refuses otherwise)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-ci-'));
try {
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, f), path.join(tmp, f));
  // file: dependencies (vendor/ip)
  fs.cpSync(path.join(root, 'vendor'), path.join(tmp, 'vendor'), { recursive: true });
  step('Lockfile in sync (npm ci --ignore-scripts in a temporary copy)', npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: tmp });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 2. the same checks as .github/workflows/ci.yml
step('ssh2 native crypto binding built', process.execPath, ['-e', "require('ssh2/lib/protocol/crypto/build/Release/sshcrypto.node'); console.log('ssh2 native crypto binding OK')"]);
step('Audit production dependencies (high)', npm, ['audit', '--omit=dev', '--audit-level=high']);
step('Type-check', npx, ['tsc', '--noEmit']);
step('Type-check tools', npx, ['tsc', '-p', 'tools', '--noEmit']);
if (args.has('--ts7')) step('Type-check with TypeScript 7', npx, ['-y', '-p', 'typescript@7', 'tsc', '--noEmit']);
if (!args.has('--quick')) step('Unit tests', npm, ['test', '--', '--runInBand', '--forceExit']);
if (args.has('--e2e')) {
  const e2e = process.platform === 'linux' && !process.env.DISPLAY ? ['xvfb-run', ['-a', npm, 'run', 'test:e2e']] : [npm, ['run', 'test:e2e']];
  step('End-to-end (web GUI + Electron)', e2e[0], e2e[1]);
}

process.stdout.write('\nSummary\n');
for (const r of results) process.stdout.write(`  ${r.ok ? '✓' : '✗'} ${r.name} (${r.seconds}s)\n`);
process.exit(results.every(r => r.ok) ? 0 : 1);
