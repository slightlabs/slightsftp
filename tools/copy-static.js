#!/usr/bin/env node
/**
 * Copies the files the TypeScript compiler doesn't emit into dist/: the GUI
 * pages, the browser scripts and the app icon. Run by `npm run build`.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');

const FILES = [
  ['assets/icon.png', 'assets/icon.png'],
  ['assets/icon.svg', 'assets/icon.svg'],
  ['src/index.html', 'index.html'],
  ['src/login.html', 'login.html'],
  ['src/admin.html', 'admin.html'],
  ['src/portal.html', 'portal.html'],
  ['src/share.html', 'share.html'],
  ['src/renderer.js', 'renderer.js'],
  // the panels of the dashboard (src/gui/*.js)
  ...fs.readdirSync(path.join(root, 'src/gui')).filter(f => f.endsWith('.js')).map(f => [`src/gui/${f}`, `gui/${f}`]),
  ['src/web-shim.js', 'web-shim.js'],
];

for (const [from, to] of FILES) {
  const target = path.join(dist, to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(root, from), target);
}
