#!/usr/bin/env node
/**
 * Write a CycloneDX SBOM of the dependencies that ship (no dev dependencies).
 *
 *   npm ci --ignore-scripts
 *   node tools/production-sbom.js > sbom.cdx.json
 *
 * `npm sbom --omit=dev` (npm 10) drops most production packages from this
 * tree, ssh2 and express among them, and a plain `npm sbom` refuses to run when
 * the build tools have versions pinned past what they ask for (package.json,
 * "overrides"). So npm gets a copy of the project without its dev dependencies.
 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const lock = require(path.join(root, 'package-lock.json'));

const shipped = new Map(); // name@version -> its lockfile entry
for (const [location, pkg] of Object.entries(lock.packages || {})) {
  if (!location || pkg.dev) continue;
  const name = pkg.name || location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
  shipped.set(`${name}@${pkg.version}`, pkg);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
delete manifest.devDependencies;
const packages = Object.fromEntries(Object.entries(lock.packages).filter(([, pkg]) => !pkg.dev));

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-sbom-'));
const copy = path.join(temp, manifest.name); // npm names the SBOM after the folder
let sbom;
try {
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify(manifest));
  // .npmrc says how the packages in vendor/ are installed
  fs.copyFileSync(path.join(root, '.npmrc'), path.join(copy, '.npmrc'));
  fs.cpSync(path.join(root, 'vendor'), path.join(copy, 'vendor'), { recursive: true });
  // Of each installed package only its package.json, for the licence, author and links
  for (const location of Object.keys(packages)) {
    const file = path.join(root, location, 'package.json');
    if (!location || !fs.existsSync(file)) continue; // the project itself; packages for other systems
    fs.mkdirSync(path.join(copy, location), { recursive: true });
    fs.copyFileSync(file, path.join(copy, location, 'package.json'));
  }
  sbom = JSON.parse(execFileSync(npm, ['sbom', '--prefix', copy, '--sbom-format', 'cyclonedx', '--sbom-type', 'application'], {
    cwd: copy, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  }));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// Download addresses and checksums are only in the lockfile
for (const c of sbom.components) {
  const { resolved = '', integrity = '' } = shipped.get(`${c.name}@${c.version}`) || {};
  if (resolved.startsWith('https:')) c.externalReferences = [{ type: 'distribution', url: resolved }, ...(c.externalReferences || [])];
  const sha512 = /^sha512-(\S+)/.exec(integrity);
  if (sha512) c.hashes = [{ alg: 'SHA-512', content: Buffer.from(sha512[1], 'base64').toString('hex') }];
}

const before = sbom.components.length;
sbom.components = sbom.components.filter(c => shipped.has(`${c.name}@${c.version}`));
const kept = new Set([sbom.metadata?.component?.['bom-ref'], ...sbom.components.map(c => c['bom-ref'])]);
sbom.dependencies = (sbom.dependencies || [])
  .filter(d => kept.has(d.ref))
  .map(d => ({ ...d, dependsOn: (d.dependsOn || []).filter(ref => kept.has(ref)) }));

const missing = [...shipped.keys()].filter(id => !sbom.components.some(c => `${c.name}@${c.version}` === id));
if (missing.length) {
  console.error(`production-sbom: ${missing.length} shipped packages are not in npm's SBOM: ${missing.slice(0, 10).join(', ')}`);
  process.exit(1);
}
console.error(`production-sbom: ${sbom.components.length} of ${before} components ship`);
process.stdout.write(JSON.stringify(sbom, null, 2) + '\n');
