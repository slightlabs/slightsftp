/** vendor/mv replaces the unmaintained 'mv' package under ftp-srv's logger (bunyan). */
import fs = require('fs'); // the module object itself, so rename can be mocked
import * as path from 'path';
import { makeTempDir, removeDir } from './helpers/test-env';

const mv: (from: string, to: string, cb: (err: Error | null) => void) => void = require('mv');

describe('vendored mv', () => {
  let dir: string;
  beforeEach(() => { dir = makeTempDir('mv'); });
  afterEach(() => { jest.restoreAllMocks(); removeDir(dir); });
  const move = () => new Promise<void>((ok, fail) => mv(path.join(dir, 'a'), path.join(dir, 'b'), e => (e ? fail(e) : ok())));

  test('is the one installed everywhere', () => {
    expect(require('mv/package.json').version).toMatch(/-slightsftp\./);
    const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
    expect(Object.keys(lock.packages).filter(p => p.endsWith('node_modules/mv'))).toEqual(['node_modules/mv']);
  });

  test('moves a file', async () => {
    fs.writeFileSync(path.join(dir, 'a'), 'x');
    await move();
    expect(fs.readdirSync(dir)).toEqual(['b']);
  });

  test('copies when the target is on another disk', async () => {
    fs.writeFileSync(path.join(dir, 'a'), 'x');
    jest.spyOn(fs, 'rename').mockImplementation(((_a: string, _b: string, cb: (e: Error) => void) =>
      cb(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))) as never);
    await move();
    expect(fs.readdirSync(dir)).toEqual(['b']);
    expect(fs.readFileSync(path.join(dir, 'b'), 'utf8')).toBe('x');
  });

  test('reports a missing file', async () => {
    await expect(move()).rejects.toThrow(/ENOENT/);
  });
});
