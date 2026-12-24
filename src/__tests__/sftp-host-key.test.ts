/**
 * sftp-host-key.test.ts — the SFTP server identity must survive restarts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'ssh2';
import { DatabaseManager } from '../database';
import { SFTPServer } from '../sftp-server';
import { SSH_ED25519_KEY_FILE, SSH_HOST_KEY_FILE, hostKeyFingerprint, loadOrCreateHostKey, setCertificateDir, sshHostKeyInfo } from '../tls';
import { createBackup, restoreBackup } from '../backup';
import { getFreePort, makeTempDir, removeDir } from './helpers/test-env';
import * as crypto from 'crypto';

jest.setTimeout(30000);

/** Connect and return the SHA-256 fingerprint of the host key the server presents. */
function presentedFingerprint(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let fp = '';
    conn.on('error', () => resolve(fp)); // auth fails; we only want the host key
    conn.on('close', () => resolve(fp));
    conn.connect({
      host: '127.0.0.1', port, username: 'nobody', password: 'x', readyTimeout: 5000,
      hostVerifier: (key: Buffer) => {
        fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
        return true;
      },
    });
    setTimeout(() => { conn.end(); reject(new Error('timeout')); }, 8000).unref();
  });
}

describe('SFTP host key', () => {
  let dir: string;
  let db: DatabaseManager;

  beforeAll(async () => {
    dir = makeTempDir('hostkey');
    setCertificateDir(dir);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });

  afterAll(() => { db.close(); removeDir(dir); });

  test('is generated once, stored privately, and reused by every listener and restart', async () => {
    const fingerprints: string[] = [];
    for (let i = 0; i < 2; i++) {
      const port = await getFreePort();
      const server = new SFTPServer({ id: 100 + i, name: `S${i}`, protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true }, db);
      await server.start();
      fingerprints.push(await presentedFingerprint(port));
      await server.stop();
    }

    expect(fingerprints[0]).toMatch(/^SHA256:/);
    expect(fingerprints[1]).toBe(fingerprints[0]);
    expect(sshHostKeyInfo(db, dir).map(k => k.fingerprint)).toContain(fingerprints[0]);

    const file = path.join(dir, SSH_HOST_KEY_FILE);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/BEGIN RSA PRIVATE KEY/);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o077).toBe(0);
    }
  });
});

describe('Ed25519 host key', () => {
  let dir: string;
  let db: DatabaseManager;

  beforeEach(async () => {
    dir = makeTempDir('hostkey-ed');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });
  afterEach(() => { db.close(); removeDir(dir); });

  const start = async () => {
    setCertificateDir(dir);
    const port = await getFreePort();
    const server = new SFTPServer({ id: 1, name: 'S', protocol: 'SFTP', bindingIp: '127.0.0.1', port, enabled: true }, db);
    await server.start();
    return { port, stop: () => server.stop() };
  };
  /** The key a client gets that accepts only this kind. */
  const presented = (port: number, kind: string) => new Promise<string>(resolve => {
    const conn = new Client();
    let fp = '';
    conn.on('error', () => resolve(fp));
    conn.on('close', () => resolve(fp));
    conn.connect({
      host: '127.0.0.1', port, username: 'nobody', password: 'x', readyTimeout: 5000, algorithms: { serverHostKey: [kind] } as object,
      hostVerifier: (key: Buffer) => { fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, ''); return true; },
    });
  });

  test('a new server has both keys, and shows the one the client asks for', async () => {
    const s = await start();
    try {
      const info = sshHostKeyInfo(db, dir);
      expect(info.map(k => k.type)).toEqual(['ssh-ed25519', 'ssh-rsa']);
      expect(await presented(s.port, 'ssh-ed25519')).toBe(info[0].fingerprint);
      expect(await presented(s.port, 'rsa-sha2-512')).toBe(info[1].fingerprint);
      expect(info[1].fingerprint).toBe(hostKeyFingerprint(dir));
      if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, SSH_ED25519_KEY_FILE)).mode & 0o777).toBe(0o600);
    } finally { await s.stop(); }
  });

  test('a server from before keeps only its RSA key until an administrator adds the other', async () => {
    loadOrCreateHostKey(dir);
    fs.rmSync(path.join(dir, SSH_ED25519_KEY_FILE)); // as an older version left it
    setCertificateDir(dir);
    const rsa = hostKeyFingerprint(dir);
    let s = await start();
    try {
      expect(await presented(s.port, 'ssh-ed25519')).toBe('');
      expect(await presented(s.port, 'rsa-sha2-256')).toBe(rsa);
      expect(fs.existsSync(path.join(dir, SSH_ED25519_KEY_FILE))).toBe(false);
    } finally { await s.stop(); }

    db.setSetting('sshHostKeys', 'both');
    s = await start();
    let added: string;
    try {
      added = await presented(s.port, 'ssh-ed25519');
      expect(added).toMatch(/^SHA256:/);
      expect(await presented(s.port, 'rsa-sha2-256')).toBe(rsa);
    } finally { await s.stop(); }

    // taking it back, and adding it again: the same key
    db.setSetting('sshHostKeys', 'rsa');
    expect(sshHostKeyInfo(db, dir).map(k => k.fingerprint)).toEqual([rsa]);
    db.setSetting('sshHostKeys', 'both');
    expect(sshHostKeyInfo(db, dir)[0].fingerprint).toBe(added);
  });

  test('backups carry it; restoring one without it takes this server\'s away', async () => {
    setCertificateDir(dir);
    const before = sshHostKeyInfo(db, dir);
    const bundle = createBackup(db, '1.20.0');
    fs.rmSync(path.join(dir, SSH_ED25519_KEY_FILE));
    await restoreBackup(db, bundle);
    expect(sshHostKeyInfo(db, dir)).toEqual(before);

    delete bundle.files[SSH_ED25519_KEY_FILE]; // made by an older version
    await restoreBackup(db, bundle);
    expect(sshHostKeyInfo(db, dir)).toEqual([before[1]]);
  });
});

describe('Ed25519 host keys that ssh2 1.x writes wrongly (about 1 in 256)', () => {
  const { utils } = require('ssh2');
  const both = { getSetting: (key: string) => key === 'sshHostKeys' ? 'both' : undefined };
  const str = (b: Buffer | string) => { const v = Buffer.from(b as string); const n = Buffer.alloc(4); n.writeUInt32BE(v.length); return Buffer.concat([n, v]); };
  /** An OpenSSH private key file; a public key of 31 bytes is what ssh2 1.x wrote when the first byte was zero. */
  const keyFile = (publicBytes: number) => {
    const pub = crypto.randomBytes(publicBytes);
    const type = str('ssh-ed25519');
    let secret = Buffer.concat([Buffer.alloc(8, 1), type, str(pub), str(Buffer.concat([crypto.randomBytes(32), pub])), str('')]);
    for (let i = 1; secret.length % 8; i++) secret = Buffer.concat([secret, Buffer.from([i])]);
    const one = Buffer.from([0, 0, 0, 1]);
    const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), one, str(Buffer.concat([type, str(pub)])), str(secret)]);
    const label = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ');
    return `-----BEGIN ${label}-----\n${body.toString('base64').replace(/(.{70})/g, '$1\n')}\n-----END ${label}-----\n`;
  };
  let dir: string;
  beforeEach(() => { dir = makeTempDir('hostkey-ed'); });
  afterEach(() => { jest.restoreAllMocks(); removeDir(dir); });

  test('the broken form is the one ssh2 refuses', () => {
    expect(utils.parseKey(keyFile(32))).not.toBeInstanceOf(Error);
    expect(String(utils.parseKey(keyFile(31)))).toMatch(/Malformed OpenSSH private key/);
  });

  test('a new server never stores one', () => {
    const real = utils.generateKeyPairSync;
    const generate = jest.spyOn(utils, 'generateKeyPairSync')
      .mockReturnValueOnce({ private: keyFile(31) }).mockReturnValueOnce({ private: keyFile(31) }).mockImplementation(real);
    expect(sshHostKeyInfo(both, dir).map(k => k.type)).toEqual(['ssh-ed25519', 'ssh-rsa']);
    expect(generate.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(utils.parseKey(fs.readFileSync(path.join(dir, SSH_ED25519_KEY_FILE)))).not.toBeInstanceOf(Error);
  });

  test('one that is already stored is set aside and replaced, and the RSA key stays', () => {
    loadOrCreateHostKey(dir);
    const file = path.join(dir, SSH_ED25519_KEY_FILE);
    const rsa = fs.readFileSync(path.join(dir, SSH_HOST_KEY_FILE), 'utf8');
    const broken = keyFile(31);
    setCertificateDir(dir); // drop the cached keys, as a restart does
    fs.writeFileSync(file, broken);
    expect(sshHostKeyInfo(both, dir).map(k => k.type)).toEqual(['ssh-ed25519', 'ssh-rsa']);
    expect(fs.readFileSync(`${file}.broken`, 'utf8')).toBe(broken);
    expect(utils.parseKey(fs.readFileSync(file))).not.toBeInstanceOf(Error);
    expect(fs.readFileSync(path.join(dir, SSH_HOST_KEY_FILE), 'utf8')).toBe(rsa);
  });

  test('a good key is left alone', () => {
    const good = keyFile(32);
    fs.writeFileSync(path.join(dir, SSH_ED25519_KEY_FILE), good);
    sshHostKeyInfo(both, dir);
    expect(fs.readFileSync(path.join(dir, SSH_ED25519_KEY_FILE), 'utf8')).toBe(good);
    expect(fs.existsSync(path.join(dir, `${SSH_ED25519_KEY_FILE}.broken`))).toBe(false);
  });
});
