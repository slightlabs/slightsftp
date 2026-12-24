/**
 * tools/check-packaged-native.js — fails a release when a packaged app lacks
 * ssh2's native crypto module.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { check, BINDING } = require('../../tools/check-packaged-native.js');

describe('check-packaged-native', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-pkgcheck-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app = (rel: string, withBinding: boolean) => {
    const unpacked = path.join(dir, rel, 'app.asar.unpacked');
    fs.mkdirSync(path.join(unpacked, path.dirname(BINDING)), { recursive: true });
    // (a Mac module starts with its type and processor, here Apple Silicon)
    const content = rel.startsWith('mac-arm64') ? Buffer.concat([Buffer.from('cffaedfe0c000001', 'hex'), Buffer.alloc(56)]) : Buffer.alloc(64, 1);
    if (withBinding) fs.writeFileSync(path.join(unpacked, BINDING), content);
  };

  test('passes when every packaged app has the binding (Linux, Windows and macOS layouts)', () => {
    app('linux-unpacked/resources', true);
    app('win-unpacked/resources', true);
    app('mac-arm64/SLightSFTP.app/Contents/Resources', true);
    const result = check(dir);
    expect(result.ok).toBe(true);
    expect(result.lines).toHaveLength(3);
    expect(result.lines.every((l: string) => l.startsWith('ok'))).toBe(true);
  });

  test('fails when one package lacks it', () => {
    app('linux-unpacked/resources', true);
    app('win-unpacked/resources', false);
    const result = check(dir);
    expect(result.ok).toBe(false);
    expect(result.lines.find((l: string) => l.startsWith('MISSING'))).toContain('win-unpacked');
  });

  test('fails when the binding is an empty file', () => {
    app('linux-unpacked/resources', false);
    fs.writeFileSync(path.join(dir, 'linux-unpacked/resources/app.asar.unpacked', BINDING), '');
    expect(check(dir).ok).toBe(false);
  });

  test('fails when there is no packaged app at all', () => {
    const result = check(dir);
    expect(result.ok).toBe(false);
    expect(result.lines[0]).toMatch(/No packaged app/);
  });

  test('a Mac package with a module for the other processor fails', () => {
    const release = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-native-mac-'));
    // the first eight bytes of a 64-bit Mach-O file: magic, processor type
    const machO = (cpu: number) => { const b = Buffer.alloc(64); b.writeUInt32LE(0xfeedfacf, 0); b.writeUInt32LE(cpu, 4); return b; };
    const X64 = 0x01000007;
    const ARM64 = 0x0100000c;
    const put = (folder: string, content: Buffer) => {
      const file = path.join(release, folder, 'SLightSFTP.app/Contents/Resources/app.asar.unpacked', BINDING);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    try {
      put('mac', machO(X64));
      put('mac-arm64', machO(ARM64));
      expect(check(release).ok).toBe(true);
      put('mac-arm64', machO(X64)); // built for the machine it was built on
      const { ok, lines } = check(release);
      expect(ok).toBe(false);
      expect(lines.join('\n')).toMatch(/^WRONG .*mac-arm64.*for x64, not arm64/m);
    } finally {
      fs.rmSync(release, { recursive: true, force: true });
    }
  });
});
