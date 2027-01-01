#!/usr/bin/env node
/**
 * Writes package-manager manifests for a release: winget (Windows) and a
 * Homebrew cask (macOS), pointing at the release's installers and their
 * SHA-256 checksums. The release workflow runs it and attaches the result
 * (package-manifests.zip); docs/RELEASE.md says where each one is submitted.
 *
 *   node tools/package-manifests.js <version> <SHA256SUMS file> <output dir>
 */
'use strict';
const fs = require('fs');
const path = require('path');

const REPO = 'https://github.com/slightlabs/slightsftp';
const HOMEPAGE = 'https://slightsftp.download/';
// the winget id and its folder are case-sensitive (winget-pkgs refused a lowercase path)
const WINGET_ID = 'SLightLabs.SLightSFTP';
const SHORT = 'Free, open-source SFTP, FTPS and WebDAV server with a point-and-click GUI';
const DESCRIPTION = 'SLightSFTP is an SFTP, FTPS and WebDAV server with a desktop and browser admin GUI: '
  + 'users and groups, folder permissions, Let\'s Encrypt certificates, single sign-on with Microsoft 365 or Google, '
  + 'a browser file portal with share links, two-factor sign-in and running as a Windows service.';
const TAGS = ['sftp', 'sftp-server', 'ftp-server', 'ftps', 'webdav', 'file-transfer', 'file-sharing'];

/** { fileName: sha256 } from a `sha256sum` listing. */
function parseChecksums(text) {
  const sums = {};
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) sums[path.basename(m[2])] = m[1].toLowerCase();
  }
  return sums;
}

function need(sums, file) {
  if (!sums[file]) throw new Error(`No checksum for ${file} in SHA256SUMS`);
  return sums[file];
}

/** A YAML string in double quotes (JSON strings are valid YAML). */
const q = text => JSON.stringify(text);

// winget-pkgs refuses old schema versions (1.12 was the minimum in January 2027)
const SCHEMA = '1.28.0';
const yaml = (schema, fields) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${schema}.${SCHEMA}.schema.json\n${fields}\nManifestVersion: ${SCHEMA}\n`;

/** { relativePath: content } for every manifest of `version`. */
function manifests(version, sums) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a release version: ${version}`);
  const url = file => `${REPO}/releases/download/v${version}/${file}`;
  const msi = `SLightSFTP-${version}-setup.msi`;
  const dmgArm = `SLightSFTP-${version}-arm64.dmg`;
  const dmgIntel = `SLightSFTP-${version}-x64.dmg`;
  const dir = `winget/manifests/s/SLightLabs/SLightSFTP/${version}`;

  return {
    [`${dir}/${WINGET_ID}.yaml`]: yaml('version', [
      `PackageIdentifier: ${WINGET_ID}`,
      `PackageVersion: ${version}`,
      'DefaultLocale: en-US',
      'ManifestType: version',
    ].join('\n')),

    [`${dir}/${WINGET_ID}.installer.yaml`]: yaml('installer', [
      `PackageIdentifier: ${WINGET_ID}`,
      `PackageVersion: ${version}`,
      'MinimumOSVersion: 10.0.0.0',
      'InstallerType: wix',
      'Scope: machine',
      'InstallModes:',
      '  - interactive',
      '  - silent',
      '  - silentWithProgress',
      'UpgradeBehavior: install',
      `ReleaseDate: ${new Date().toISOString().slice(0, 10)}`,
      'Installers:',
      '  - Architecture: x64',
      `    InstallerUrl: ${url(msi)}`,
      `    InstallerSha256: ${need(sums, msi).toUpperCase()}`,
      'ManifestType: installer',
    ].join('\n')),

    [`${dir}/${WINGET_ID}.locale.en-US.yaml`]: yaml('defaultLocale', [
      `PackageIdentifier: ${WINGET_ID}`,
      `PackageVersion: ${version}`,
      'PackageLocale: en-US',
      'Publisher: SLight Labs',
      'PublisherUrl: https://github.com/slightlabs',
      `PublisherSupportUrl: ${REPO}/issues`,
      `PrivacyUrl: ${HOMEPAGE}privacy.html`, // winget policy 1.5.1
      'PackageName: SLightSFTP',
      `PackageUrl: ${HOMEPAGE}`,
      'License: MIT',
      'Copyright: Copyright (c) SLight Labs',
      `LicenseUrl: ${REPO}/blob/master/LICENSE`,
      `ShortDescription: ${q(SHORT)}`,
      `Description: ${q(DESCRIPTION)}`,
      'Moniker: slightsftp',
      'Tags:',
      ...TAGS.map(t => `  - ${t}`),
      `ReleaseNotesUrl: ${REPO}/releases/tag/v${version}`,
      'ManifestType: defaultLocale',
    ].join('\n')),

    'homebrew/Casks/slightsftp.rb': [
      'cask "slightsftp" do',
      '  arch arm: "arm64", intel: "x64"',
      '',
      `  version "${version}"`,
      `  sha256 arm:   "${need(sums, dmgArm)}",`,
      `         intel: "${need(sums, dmgIntel)}"`,
      '',
      `  url "${REPO}/releases/download/v#{version}/SLightSFTP-#{version}-#{arch}.dmg"`,
      '  name "SLightSFTP"',
      `  desc "${SHORT.replace('Free, open-source ', 'Open-source ')}"`,
      `  homepage "${HOMEPAGE}"`,
      '',
      '  livecheck do',
      '    url :url',
      '    strategy :github_latest',
      '  end',
      '',
      '  app "SLightSFTP.app"',
      '',
      '  zap trash: "~/Library/Application Support/SLightSFTP"',
      '',
      // the .dmg is not notarized yet: Gatekeeper refuses the first start
      '  caveats <<~EOS',
      '    SLightSFTP is not notarized by Apple yet. If macOS says it cannot be opened,',
      '    open it once, then click Open Anyway in System Settings > Privacy & Security,',
      '    or run:',
      '      xattr -dr com.apple.quarantine /Applications/SLightSFTP.app',
      '  EOS',
      'end',
      '',
    ].join('\n'),
  };
}

function main() {
  const [version, sumsFile, outDir] = process.argv.slice(2);
  if (!version || !sumsFile || !outDir) {
    console.error('usage: node tools/package-manifests.js <version> <SHA256SUMS> <output dir>');
    process.exit(2);
  }
  const files = manifests(version.replace(/^v/, ''), parseChecksums(fs.readFileSync(sumsFile, 'utf8')));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    console.log(rel);
  }
}

if (require.main === module) main();
module.exports = { manifests, parseChecksums };
