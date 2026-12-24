#!/usr/bin/env node
/**
 * Checks a published release the way a user meets it, without signing in anywhere:
 * the installers download, the Docker image can be pulled (and `latest` is this
 * version, for both processor types), and the Homebrew tap offers it with the right
 * checksums. The release workflow runs it last; it also works by hand:
 *
 *   node tools/check-published.js <version>
 *
 * GH_TOKEN, when set, is only used for api.github.com (its limit for anonymous
 * requests is shared by everyone on the same build machine).
 */
'use strict';
const { parseChecksums } = require('./package-manifests.js');

const REPO = 'slightlabs/slightsftp';
const TAP = 'slightlabs/homebrew-slightsftp';
const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';

async function get(fetch, url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res;
}

const download = (version, file) => `https://github.com/${REPO}/releases/download/v${version}/${file}`;
const checksums = async (fetch, version) => parseChecksums(await (await get(fetch, download(version, 'SHA256SUMS'))).text());

async function installers(fetch, version) {
  const files = Object.keys(await checksums(fetch, version));
  for (const kind of ['-setup.msi', '-x64.dmg', '-arm64.dmg', '.AppImage', '.deb']) {
    if (!files.some(f => f.endsWith(kind))) throw new Error(`SHA256SUMS lists no ${kind}`);
  }
  for (const f of files) await get(fetch, download(version, f), { method: 'HEAD' });
  return `${files.length} installers can be downloaded`;
}

async function docker(fetch, version) {
  const auth = await fetch(`https://ghcr.io/token?scope=repository:${REPO}:pull`, { signal: AbortSignal.timeout(30_000) });
  const { token } = auth.ok ? await auth.json() : {};
  if (!token) throw new Error('the image cannot be pulled without signing in: is the package still private?');
  const digests = [];
  for (const tag of [version, 'latest']) {
    const res = await get(fetch, `https://ghcr.io/v2/${REPO}/manifests/${tag}`, { headers: { authorization: `Bearer ${token}`, accept: INDEX } });
    const archs = ((await res.json()).manifests || []).map(m => m.platform?.architecture);
    for (const arch of ['amd64', 'arm64']) if (!archs.includes(arch)) throw new Error(`${tag} has no image for ${arch}`);
    digests.push(res.headers.get('docker-content-digest'));
  }
  if (!digests[0] || digests[0] !== digests[1]) throw new Error(`latest is not ${version}`);
  return 'the image can be pulled without signing in, and latest is this version';
}

async function homebrew(fetch, version, token) {
  const headers = { accept: 'application/vnd.github.raw+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const cask = await (await get(fetch, `https://api.github.com/repos/${TAP}/contents/Casks/slightsftp.rb`, { headers })).text();
  const offered = (cask.match(/^\s*version "([^"]+)"/m) || [])[1];
  if (offered !== version) throw new Error(`the tap offers ${offered || 'no version'} (is HOMEBREW_TAP_TOKEN set and still valid? see docs/RELEASE.md)`);
  const sums = await checksums(fetch, version);
  for (const arch of ['arm64', 'x64']) {
    const sum = sums[`SLightSFTP-${version}-${arch}.dmg`];
    if (!sum || !cask.includes(`"${sum}"`)) throw new Error(`the tap's checksum for ${arch} is not that of the release`);
  }
  return 'the tap offers this version with the right checksums';
}

const CHECKS = { Installers: installers, 'Docker image': docker, Homebrew: homebrew };

/** Runs every check, each up to `tries` times (what was just published can take a moment to show). */
async function checkPublished(version, { fetch = globalThis.fetch, token, tries = 4, waitMs = 20_000 } = {}) {
  return Promise.all(Object.entries(CHECKS).map(async ([name, check]) => {
    for (let n = 1; ; n++) {
      try {
        return { name, ok: true, message: await check(fetch, version, token) };
      } catch (err) {
        if (n >= tries) return { name, ok: false, message: err.message };
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
  }));
}

module.exports = { checkPublished };

if (require.main === module) {
  const version = process.argv[2];
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
    console.error('Usage: node tools/check-published.js <version>');
    process.exit(2);
  }
  checkPublished(version, { token: process.env.GH_TOKEN }).then(results => {
    for (const r of results) {
      console.log(`${r.ok ? 'ok    ' : 'FAILED'} ${r.name}: ${r.message}`);
      if (!r.ok && process.env.GITHUB_ACTIONS) console.log(`::error title=${r.name} of ${version}::${r.message}`);
    }
    process.exit(results.every(r => r.ok) ? 0 : 1);
  });
}
