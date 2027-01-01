/**
 * package-manifests.test.ts — the winget and Homebrew manifests the release
 * workflow attaches (tools/package-manifests.js).
 */
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { manifests, parseChecksums } = require('../../tools/package-manifests.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const SUMS = [
  `${'a'.repeat(64)}  SLightSFTP-2.0.0-setup.msi`,
  `${'b'.repeat(64)}  SLightSFTP-2.0.0-arm64.dmg`,
  `${'c'.repeat(64)}  SLightSFTP-2.0.0-x64.dmg`,
  `${'d'.repeat(64)}  slightsftp_2.0.0_amd64.deb`,
].join('\n');

describe('package manifests', () => {
  const files: Record<string, string> = manifests('2.0.0', parseChecksums(SUMS));
  const winget = (kind: string) => yaml.load(files[`winget/manifests/s/SLightLabs/SLightSFTP/2.0.0/SLightLabs.SLightSFTP${kind}.yaml`]);

  test('winget: three manifests of one package and version, valid YAML', () => {
    for (const kind of ['', '.installer', '.locale.en-US']) {
      expect(winget(kind)).toMatchObject({ PackageIdentifier: 'SLightLabs.SLightSFTP', PackageVersion: '2.0.0', ManifestVersion: '1.28.0' });
      const schema = { '': 'version', '.installer': 'installer', '.locale.en-US': 'defaultLocale' }[kind];
      expect(files[`winget/manifests/s/SLightLabs/SLightSFTP/2.0.0/SLightLabs.SLightSFTP${kind}.yaml`])
        .toContain(`$schema=https://aka.ms/winget-manifest.${schema}.1.28.0.schema.json\n`);
    }
    expect(winget('.locale.en-US')).toMatchObject({ License: 'MIT', PackageName: 'SLightSFTP' });
  });

  test('winget: links a privacy policy that the website has', () => {
    const { PrivacyUrl } = winget('.locale.en-US');
    expect(PrivacyUrl).toBe('https://slightsftp.download/privacy.html');
    expect(fs.readFileSync(path.join(process.cwd(), 'docs/privacy.html'), 'utf8')).toContain(`<link rel="canonical" href="${PrivacyUrl}">`);
  });

  test('winget: the case-sensitive path winget-pkgs expects, and the id the release job updates', () => {
    expect(Object.keys(files).filter(f => f.startsWith('winget/')).every(f => f.startsWith('winget/manifests/s/SLightLabs/SLightSFTP/2.0.0/SLightLabs.SLightSFTP'))).toBe(true);
    const wf = fs.readFileSync(path.join(process.cwd(), '.github/workflows/release.yml'), 'utf8');
    expect(wf).toContain('wingetcreate.exe update SLightLabs.SLightSFTP');
  });

  test('winget installer: the release MSI and its checksum', () => {
    expect(winget('.installer').Installers).toEqual([{
      Architecture: 'x64',
      InstallerUrl: 'https://github.com/slightlabs/slightsftp/releases/download/v2.0.0/SLightSFTP-2.0.0-setup.msi',
      InstallerSha256: 'A'.repeat(64),
    }]);
  });

  test('Homebrew cask: both Mac builds with their checksums', () => {
    const cask = files['homebrew/Casks/slightsftp.rb'];
    expect(cask).toContain('version "2.0.0"');
    expect(cask).toContain(`arm:   "${'b'.repeat(64)}"`);
    expect(cask).toContain(`intel: "${'c'.repeat(64)}"`);
    expect(cask).toContain('SLightSFTP-#{version}-#{arch}.dmg');
    // unsigned app: tell people how to get past Gatekeeper
    expect(cask).toContain('xattr -dr com.apple.quarantine /Applications/SLightSFTP.app');
    expect(cask.trim().endsWith('end')).toBe(true);
  });

  test('a release that cannot update a package manager says so in a warning', () => {
    // a mere notice went unseen: the tap stayed on 1.16.6 for three releases
    const wf = yaml.load(fs.readFileSync(path.join(process.cwd(), '.github/workflows/release.yml'), 'utf8'));
    for (const [job, secret] of [['winget', 'WINGET_TOKEN'], ['homebrew', 'HOMEBREW_TAP_TOKEN']]) {
      const script = wf.jobs[job].steps.map((s: { run?: string }) => s.run || '').join('\n');
      expect(script).toMatch(new RegExp(`::warning title=[^:]+::${secret} is not set`));
    }
  });

  test('the artifact names match what electron-builder produces', () => {
    const build = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).build;
    expect(build.productName).toBe('SLightSFTP');
    expect(build.msi.artifactName).toBe('${productName}-${version}-setup.${ext}');
    expect(build.mac.artifactName).toBe('${productName}-${version}-${arch}.${ext}');
  });

  test('a missing installer checksum fails instead of writing a broken manifest', () => {
    expect(() => manifests('2.0.0', parseChecksums(SUMS.split('\n').slice(1).join('\n')))).toThrow(/No checksum for SLightSFTP-2.0.0-setup.msi/);
    expect(() => manifests('latest', parseChecksums(SUMS))).toThrow(/Not a release version/);
  });

  test('the release workflow attaches them', () => {
    const wf = fs.readFileSync(path.join(process.cwd(), '.github/workflows/release.yml'), 'utf8');
    expect(wf).toContain('node tools/package-manifests.js "$VERSION" SHA256SUMS package-manifests');
    expect(wf).toContain('package-manifests.zip');
  });
});
