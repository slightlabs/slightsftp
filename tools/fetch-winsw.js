#!/usr/bin/env node
/**
 * Download the WinSW service wrapper shipped in the Windows installer
 * (resources/winsw/WinSW.exe, used by src/windows-service.ts).
 *
 *   node tools/fetch-winsw.js          (run by `npm run dist:win`)
 *
 * The version and SHA-256 are pinned; a download that does not match is refused.
 * WinSW is MIT licensed: https://github.com/winsw/winsw
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');

const VERSION = 'v2.14.2';
const ASSET = 'WinSW.NET462.exe'; // .NET Framework 4.6.2, part of Windows 10 1607 and later
const SHA256 = '362b15af2f8914e56f79b47f464b3ed3b51e11c7aba13a3d33cb536e7e0cdb69';
const DOWNLOAD_URL = `https://github.com/winsw/winsw/releases/download/${VERSION}/${ASSET}`;
const DEST_DIR = path.join(__dirname, '..', 'resources', 'winsw');
const DEST = path.join(DEST_DIR, 'WinSW.exe');
// Its licences go with it into the installer. Check them again when changing VERSION.
const LICENSES = path.join(__dirname, '..', 'packaging', 'winsw', 'LICENSES.txt');
const copyLicenses = () => fs.copyFileSync(LICENSES, path.join(DEST_DIR, 'LICENSES.txt'));

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'slightsftp-build' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(get(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`GET ${url}: HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  if (fs.existsSync(DEST) && sha256(fs.readFileSync(DEST)) === SHA256) {
    copyLicenses();
    console.log(`WinSW ${VERSION} already present: ${path.relative(process.cwd(), DEST)}`);
    return;
  }
  const body = await get(DOWNLOAD_URL);
  const digest = sha256(body);
  if (digest !== SHA256) throw new Error(`WinSW download does not match the pinned SHA-256 (got ${digest})`);
  fs.mkdirSync(DEST_DIR, { recursive: true });
  fs.writeFileSync(DEST, body);
  copyLicenses();
  fs.writeFileSync(path.join(DEST_DIR, 'VERSION.txt'), `WinSW ${VERSION} (${ASSET})\nsha256 ${SHA256}\n${DOWNLOAD_URL}\nMIT License — https://github.com/winsw/winsw/blob/master/LICENSE.txt\n`);
  console.log(`Downloaded WinSW ${VERSION} to ${path.relative(process.cwd(), DEST)}`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
