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
    if (withBinding) fs.writeFileSync(path.join(unpacked, BINDING), Buffer.alloc(64, 1));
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
});
