#!/usr/bin/env node
/**
 * SFTP performance benchmarks: throughput, latency under load, metadata rate.
 *
 *   npm run build
 *   node tools/bench/bench.js                      # every scenario against dist/
 *   node tools/bench/bench.js --only stat,download --seconds 10
 *   node tools/bench/bench.js --build /path/to/other/dist   # compare builds
 *
 * The server runs in a child process (so client crypto does not share its CPU)
 * on a temporary folder, with a fresh database and keys. Numbers depend on the
 * machine and the disk cache: compare builds on the same machine, run twice.
 *
 * Scenarios
 *   download   one 64-request pipelined download (like OpenSSH's sftp), MB/s
 *   upload     one pipelined upload, MB/s
 *   parallel   three downloads at once, combined MB/s, plus STAT round-trip
 *              times of a second client meanwhile (does a busy server stall?)
 *   stat       STATs per second with 32 in flight, activity logging on
 *   small      4 KB uploads one after another: files, p50 / p99 / max latency
 *   list       listings per second of a 2,000-entry folder
 *
 * Options: --build <dir> (default dist), --seconds <n> (default 5),
 * --size-mb <n> (download/upload file, default 256), --only <a,b>,
 * --checksums (keep upload checksums on), --quota <bytes> (give the user a quota).
 */
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client, utils } = require('ssh2');

const SCENARIOS = ['download', 'upload', 'parallel', 'stat', 'small', 'list'];

// ── data and server ────────────────────────────────────────────────────

/**
 * An Ed25519 key pair that ssh2 can read back. ssh2's generateKeyPairSync drops
 * the leading zero byte of a public key that starts with one (about 1 key in
 * 256), writing a 31-byte key that parseKey then rejects as malformed.
 */
function generateEd25519() {
  for (;;) {
    const key = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(key.private) instanceof Error) && !(utils.parseKey(key.public) instanceof Error)) return key;
  }
}

/** A temporary folder with the files the scenarios use, and a client key. */
function prepareData(dir, sizeMb) {
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'many'), { recursive: true });
  const big = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(path.join(root, 'big.bin'), 'w');
  for (let i = 0; i < sizeMb; i++) { crypto.randomFillSync(big); fs.writeSync(fd, big); }
  fs.closeSync(fd);
  fs.writeFileSync(path.join(root, 'small.txt'), 'hi\n');
  // /data/d<k>/f<n>: the names stat() asks for (n % 100 === k)
  for (let n = 0; n < 1000; n++) {
    const d = path.join(root, 'data', `d${n % 100}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `f${n}`), 'x');
  }
  for (let n = 0; n < 2000; n++) fs.writeFileSync(path.join(root, 'many', `e${n}.txt`), 'e');
  const key = generateEd25519();
  fs.writeFileSync(path.join(dir, 'userkey'), key.private);
  fs.writeFileSync(path.join(dir, 'userkey.pub'), key.public);
  return { root, privateKey: key.private, publicKey: key.public };
}

/**
 * Start an SFTPServer for user "bench" (public key) over `root`. `modules`
 * gives the server's DatabaseManager and SFTPServer (a build's, or src's).
 */
async function startServer({ DatabaseManager, SFTPServer }, { dir, root, publicKey, port, checksums, quota }) {
  const db = new DatabaseManager(path.join(dir, 'bench.db'));
  await db.init();
  if (!checksums) db.setSetting('checksumUploads', 'false');
  db.createUser({ username: 'bench', password: 'unused-Pw-1', passwordEnabled: false, publicKey: publicKey.trim(), guiEnabled: false, quotaBytes: quota || undefined });
  const user = db.getUser('bench');
  const id = db.createListener({ name: 'bench', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true });
  db.addVirtualPath({ userId: user.id, virtualPath: '/', localPath: root,
    canRead: true, canWrite: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true, applyToSubdirs: true });
  db.subscribeUserToListener(user.id, id);
  const server = new SFTPServer(db.getListener(id), db);
  server.on('activity', a => db.logActivity(a)); // as the app does: every request is logged
  await server.start();
  return { stop: async () => { await server.stop(); db.close(); } };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    }).on('error', reject);
  });
}

// ── clients ────────────────────────────────────────────────────────────

function connect(port, privateKey) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => c.sftp((err, sftp) => err ? reject(err) : resolve({ c, sftp })));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port, username: 'bench', privateKey, readyTimeout: 30000 });
  });
}

const ms = since => Number(process.hrtime.bigint() - since) / 1e6;
const quantiles = times => {
  const sorted = [...times].sort((a, b) => a - b);
  const q = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : NaN;
  return { n: sorted.length, p50: q(0.5), p99: q(0.99), max: sorted[sorted.length - 1] ?? NaN };
};
const fmt = n => (Number.isFinite(n) ? (n >= 100 ? n.toFixed(0) : n.toFixed(1)) : '-');

async function download(t, local) {
  const { c, sftp } = await connect(t.port, t.privateKey);
  const size = (await new Promise((res, rej) => sftp.stat('/big.bin', (e, s) => e ? rej(e) : res(s)))).size;
  const start = process.hrtime.bigint();
  await new Promise((res, rej) => sftp.fastGet('/big.bin', local, { concurrency: 64, chunkSize: 32768 }, e => e ? rej(e) : res()));
  const seconds = ms(start) / 1000;
  c.end();
  fs.rmSync(local, { force: true });
  return size / 1048576 / seconds;
}

/** Repeated STATs of a small file from a second client: round-trip times. */
async function probe(t, seconds) {
  const { c, sftp } = await connect(t.port, t.privateKey);
  const times = [];
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const s = process.hrtime.bigint();
    await new Promise((res, rej) => sftp.stat('/small.txt', e => e ? rej(e) : res()));
    times.push(ms(s));
    await new Promise(r => setTimeout(r, 5));
  }
  c.end();
  return quantiles(times);
}

const scenarios = {
  async download(t) {
    return `${fmt(await download(t, path.join(t.dir, 'dl-0.bin')))} MB/s`;
  },

  async upload(t) {
    const { c, sftp } = await connect(t.port, t.privateKey);
    const local = path.join(t.root, 'big.bin');
    const size = fs.statSync(local).size;
    const start = process.hrtime.bigint();
    await new Promise((res, rej) => sftp.fastPut(local, '/uploaded.bin', { concurrency: 64, chunkSize: 32768 }, e => e ? rej(e) : res()));
    const seconds = ms(start) / 1000;
    c.end();
    fs.rmSync(path.join(t.root, 'uploaded.bin'), { force: true });
    return `${fmt(size / 1048576 / seconds)} MB/s`;
  },

  async parallel(t) {
    const watching = probe(t, t.seconds);
    const start = process.hrtime.bigint();
    await Promise.all([1, 2, 3].map(i => download(t, path.join(t.dir, `dl-${i}.bin`))));
    const seconds = ms(start) / 1000;
    const size = fs.statSync(path.join(t.root, 'big.bin')).size;
    const q = await watching;
    return `${fmt(3 * size / 1048576 / seconds)} MB/s combined; STAT meanwhile p50 ${fmt(q.p50)} ms, p99 ${fmt(q.p99)} ms, max ${fmt(q.max)} ms`;
  },

  async stat(t) {
    const { c, sftp } = await connect(t.port, t.privateKey);
    let done = 0;
    let inflight = 0;
    const start = Date.now();
    const end = start + t.seconds * 1000;
    await new Promise((resolve, reject) => {
      const pump = () => {
        while (inflight < 32 && Date.now() < end) {
          inflight++;
          sftp.stat(`/data/d${done % 100}/f${done % 1000}`, e => {
            if (e) return reject(e);
            inflight--; done++; pump();
          });
        }
        if (inflight === 0) resolve();
      };
      pump();
    });
    c.end();
    return `${fmt(done / ((Date.now() - start) / 1000))} STAT/s`;
  },

  async small(t) {
    const { c, sftp } = await connect(t.port, t.privateKey);
    await new Promise(res => sftp.mkdir('/up', () => res()));
    const body = Buffer.alloc(4096, 1);
    const times = [];
    const end = Date.now() + t.seconds * 1000;
    for (let i = 0; Date.now() < end; i++) {
      const s = process.hrtime.bigint();
      await new Promise((res, rej) => sftp.writeFile(`/up/s${i}.bin`, body, e => e ? rej(e) : res()));
      times.push(ms(s));
    }
    c.end();
    fs.rmSync(path.join(t.root, 'up'), { recursive: true, force: true });
    const q = quantiles(times);
    return `${q.n} files; p50 ${fmt(q.p50)} ms, p99 ${fmt(q.p99)} ms, max ${fmt(q.max)} ms`;
  },

  async list(t) {
    const { c, sftp } = await connect(t.port, t.privateKey);
    let n = 0;
    let entries = 0;
    const start = Date.now();
    const end = start + t.seconds * 1000;
    while (Date.now() < end) {
      const list = await new Promise((res, rej) => sftp.readdir('/many', (e, l) => e ? rej(e) : res(l)));
      n++;
      entries = list.length;
    }
    c.end();
    return `${fmt(n / ((Date.now() - start) / 1000))} listings/s of ${entries} entries`;
  },
};

/** Run the chosen scenarios against a running server; returns { name: result }. */
async function runScenarios(t, only = SCENARIOS) {
  const results = {};
  for (const name of only) results[name] = await scenarios[name](t);
  return results;
}

// ── command line ───────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { build: path.join(__dirname, '..', '..', 'dist'), seconds: 5, sizeMb: 256, only: SCENARIOS, checksums: false, quota: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--build') opts.build = path.resolve(next());
    else if (a === '--seconds') opts.seconds = Number(next());
    else if (a === '--size-mb') opts.sizeMb = Number(next());
    else if (a === '--only') opts.only = next().split(',');
    else if (a === '--checksums') opts.checksums = true;
    else if (a === '--quota') opts.quota = Number(next());
    else if (a === '--serve') opts.serve = next(); // internal: run the server for the parent
    else throw new Error(`Unknown option ${a} (see the top of ${__filename})`);
  }
  const unknown = opts.only.filter(s => !SCENARIOS.includes(s));
  if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(', ')}; choose from ${SCENARIOS.join(', ')}`);
  return opts;
}

async function serve(opts) {
  const cfg = JSON.parse(opts.serve);
  process.env.SLIGHTSFTP_CERT_DIR = cfg.dir; // host key: in the temporary folder
  const modules = {
    DatabaseManager: require(path.join(opts.build, 'database.js')).DatabaseManager,
    SFTPServer: require(path.join(opts.build, 'sftp-server.js')).SFTPServer,
  };
  await startServer(modules, { ...cfg, publicKey: fs.readFileSync(path.join(cfg.dir, 'userkey.pub'), 'utf8') });
  process.stdout.write('READY\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.serve) return serve(opts);
  if (!fs.existsSync(path.join(opts.build, 'sftp-server.js'))) throw new Error(`No build in ${opts.build}: run npm run build first`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-bench-'));
  let child;
  try {
    process.stdout.write(`preparing ${opts.sizeMb} MB of test data in ${dir} ...\n`);
    const { root, privateKey } = prepareData(dir, opts.sizeMb);
    const port = await freePort();
    const cfg = JSON.stringify({ dir, root, port, checksums: opts.checksums, quota: opts.quota });
    child = spawn(process.execPath, [__filename, '--build', opts.build, '--serve', cfg], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      child.stdout.on('data', d => { if (String(d).includes('READY')) resolve(); });
      child.once('exit', code => reject(new Error(`server exited (${code})`)));
    });
    // read the test file once so the first scenario does not measure a cold disk
    fs.readFileSync(path.join(root, 'big.bin'));
    process.stdout.write(`build ${opts.build}, ${os.cpus().length} CPUs (${os.cpus()[0]?.model.trim()}), Node ${process.version}\n`);
    const t = { port, privateKey, dir, root, seconds: opts.seconds };
    for (const name of opts.only) {
      process.stdout.write(`${name.padEnd(9)} ${await scenarios[name](t)}\n`);
    }
  } finally {
    child?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch(err => { console.error(err.message || err); process.exit(1); });
}

module.exports = { SCENARIOS, prepareData, startServer, runScenarios, generateEd25519 };
