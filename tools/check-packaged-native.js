#!/usr/bin/env node
/**
 * Check that every packaged app under release/ ships ssh2's native crypto module.
 *
 *   npm run dist:linux -- --publish never
 *   node tools/check-packaged-native.js [releaseDir]
 *
 * ssh2 quietly falls back to pure-JS crypto (about half the SFTP throughput) when
 * its binding fails to compile, and electron-builder carries on packaging. Run this
 * after a build so such a package fails the workflow instead of being published.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const BINDING = path.join('node_modules', 'ssh2', 'lib', 'protocol', 'crypto', 'build', 'Release', 'sshcrypto.node');

/** Every app.asar.unpacked folder below dir (linux-unpacked, win-unpacked, mac*.app, ...). */
function findUnpacked(dir, depth = 0, found = []) {
  if (depth > 6 || !fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === 'app.asar.unpacked') found.push(full);
    else if (entry.name !== 'node_modules') findUnpacked(full, depth + 1, found);
  }
  return found;
}

function check(releaseDir) {
  const unpacked = findUnpacked(releaseDir);
  if (unpacked.length === 0) return { ok: false, lines: [`No packaged app (app.asar.unpacked) found under ${releaseDir}`] };
  const lines = [];
  let ok = true;
  for (const dir of unpacked) {
    const binding = path.join(dir, BINDING);
    const size = fs.existsSync(binding) ? fs.statSync(binding).size : 0;
    if (size > 0) lines.push(`ok       ${path.relative(releaseDir, binding)} (${size} bytes)`);
    else { ok = false; lines.push(`MISSING  ${path.relative(releaseDir, binding)}`); }
  }
  return { ok, lines };
}

module.exports = { check, findUnpacked, BINDING };

if (require.main === module) {
  const releaseDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'release'));
  const { ok, lines } = check(releaseDir);
  for (const line of lines) console.log(line);
  if (!ok) {
    console.error('ssh2 native crypto module missing from a package: the native build failed (see the npm ci / electron-builder output).');
    process.exit(1);
  }
}
