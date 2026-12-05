/**
 * tools/bench/bench.js keeps working: every scenario runs (briefly) against
 * the server in this source tree, so the benchmarks never rot unnoticed.
 */
import * as path from 'path';
import { DatabaseManager } from '../database';
import { SFTPServer } from '../sftp-server';
import { getFreePort, makeTempDir, removeDir } from './helpers/test-env';

// plain JavaScript (run with node, outside the TypeScript build)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bench = require(path.join(__dirname, '..', '..', 'tools', 'bench', 'bench.js'));

describe('benchmark client key', () => {
  test('ssh2 can always read the generated key back (ssh2 itself writes a broken key 1 time in 256)', () => {
    const { utils } = require('ssh2');
    // 1500 keys: the chance that ssh2's bug never shows up in them is under 0.3%,
    // so this would almost surely catch a regression to the plain generator
    for (let i = 0; i < 1500; i++) {
      const key = bench.generateEd25519();
      expect(utils.parseKey(key.private)).not.toBeInstanceOf(Error);
      expect(utils.parseKey(key.public)).not.toBeInstanceOf(Error);
    }
  });
});

describe('benchmark scripts', () => {
  let dir: string;
  let stop: () => Promise<void>;
  let target: any;

  beforeAll(async () => {
    dir = makeTempDir('bench');
    const data = bench.prepareData(dir, 1);
    const port = await getFreePort();
    ({ stop } = await bench.startServer({ DatabaseManager, SFTPServer }, { dir, root: data.root, publicKey: data.publicKey, port }));
    target = { port, privateKey: data.privateKey, dir, root: data.root, seconds: 0.3 };
  }, 60000);

  afterAll(async () => {
    await stop?.();
    removeDir(dir);
  });

  test('every scenario runs and reports a result', async () => {
    const results = await bench.runScenarios(target);
    expect(Object.keys(results)).toEqual(bench.SCENARIOS);
    expect(results.download).toMatch(/^\d+(\.\d)? MB\/s$/);
    expect(results.upload).toMatch(/MB\/s$/);
    expect(results.parallel).toMatch(/MB\/s combined; STAT meanwhile p50 [\d.]+ ms/);
    expect(results.stat).toMatch(/^\d+(\.\d)? STAT\/s$/);
    expect(results.small).toMatch(/^\d+ files; p50 [\d.]+ ms/);
    expect(results.list).toMatch(/listings\/s of 2000 entries$/);
  }, 60000);
});
