import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import logger from './logger';
import { loadX509 } from './x509';

/**
 * Server certificate used by HTTPS (web GUI) and FTPS listeners.
 *
 * By default a self-signed certificate is generated once and stored next to
 * config.db as `server.crt` / `server.key`. Users can supply their own
 * certificate through the `tlsCertPath` / `tlsKeyPath` settings.
 */
export interface ServerCertificate {
  key: string;
  cert: string;
  fingerprint256: string;
  subject: string;
  validTo: string;
  selfSigned: boolean;
}

export const CERT_FILE = 'server.crt';
export const KEY_FILE = 'server.key';

// SLIGHTSFTP_CERT_DIR overrides the default (working directory) for headless setups and tests
let certificateDir = process.env.SLIGHTSFTP_CERT_DIR || process.cwd();
let cached: ServerCertificate | null = null;
let pending: Promise<ServerCertificate> | null = null;

/** Where the generated certificate lives (the app's config directory). */
export function setCertificateDir(dir: string): void {
  certificateDir = dir;
  cached = null;
  pending = null;
  hostKeyCache.clear();
}

export function getCertificateDir(): string {
  return certificateDir;
}

function describe(key: string, cert: string, selfSigned: boolean): ServerCertificate {
  const x509 = new crypto.X509Certificate(cert);
  // fail early on a key that does not belong to the certificate
  if (!x509.checkPrivateKey(crypto.createPrivateKey(key))) {
    throw new Error('The TLS private key does not match the certificate');
  }
  return { key, cert, fingerprint256: x509.fingerprint256, subject: x509.subject, validTo: x509.validTo, selfSigned };
}

export async function generateSelfSigned(hostnames: string[] = []): Promise<{ key: string; cert: string }> {
  const x509 = loadX509();
  const names = Array.from(new Set(['localhost', os.hostname(), ...hostnames].filter(Boolean)));
  const notAfter = new Date();
  notAfter.setDate(notAfter.getDate() + 825); // max lifetime browsers accept

  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
  const keys = await crypto.webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair;
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, and never shortened
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial.toString('hex'),
    name: 'CN=SLightSFTP, O=SLightSFTP',
    notAfter,
    signingAlgorithm: algorithm,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension([
        ...names.map(value => ({ type: 'dns', value })),
        { type: 'ip', value: '127.0.0.1' },
        { type: 'ip', value: '::1' },
      ]),
    ],
  });
  const key = crypto.KeyObject.from(keys.privateKey as any).export({ type: 'pkcs8', format: 'pem' }) as string;
  return { key, cert: `${cert.toString('pem')}\n` };
}

/**
 * Load the configured certificate, or create (once) and reuse a self-signed one.
 * `custom` paths win when both are given.
 */
export async function getServerCertificate(custom?: { certPath?: string; keyPath?: string }): Promise<ServerCertificate> {
  if (custom?.certPath && custom?.keyPath) {
    return describe(fs.readFileSync(custom.keyPath, 'utf8'), fs.readFileSync(custom.certPath, 'utf8'), false);
  }
  if (cached) return cached;
  if (pending) return pending;

  pending = (async () => {
    const certPath = path.join(certificateDir, CERT_FILE);
    const keyPath = path.join(certificateDir, KEY_FILE);
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      cached = describe(fs.readFileSync(keyPath, 'utf8'), fs.readFileSync(certPath, 'utf8'), true);
      return cached;
    }

    const { key, cert } = await generateSelfSigned();
    fs.mkdirSync(certificateDir, { recursive: true });
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
    fs.writeFileSync(certPath, cert);
    logger.info(`Generated self-signed TLS certificate in ${certificateDir}`);
    cached = describe(key, cert, true);
    return cached;
  })();

  try {
    return await pending;
  } finally {
    pending = null;
  }
}

export const SSH_HOST_KEY_FILE = 'ssh_host_rsa_key';
export const SSH_ED25519_KEY_FILE = 'ssh_host_ed25519_key';
const hostKeyCache = new Map<string, Buffer>();

/**
 * The SFTP server's RSA host key, created once in the certificate directory and
 * shared by every SFTP listener so the server identity never changes.
 */
export function loadOrCreateHostKey(dir: string = certificateDir): Buffer {
  const file = path.join(dir, SSH_HOST_KEY_FILE);
  const cachedKey = hostKeyCache.get(file);
  if (cachedKey) return cachedKey;

  let pem: string | null = null;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (pem === null) {
    pem = crypto.generateKeyPairSync('rsa', {
      modulusLength: 3072,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
    }).privateKey;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, pem, { mode: 0o600 });
    logger.info(`Generated SFTP host key ${file}`);
    // a new server has no clients that know it yet: give it both kinds of key
    loadOrCreateEd25519Key(dir);
  }

  const key = Buffer.from(pem);
  hostKeyCache.set(file, key);
  return key;
}

/**
 * A new Ed25519 key in OpenSSH format. ssh2 1.x drops a leading zero byte of the
 * public key, so about one key in 256 cannot be read back: try again then.
 */
function newEd25519Key(): string {
  const { utils } = require('ssh2') as { utils: { generateKeyPairSync(type: 'ed25519'): { private: string }; parseKey(key: string): unknown } };
  for (let tries = 0; tries < 20; tries++) {
    const key = utils.generateKeyPairSync('ed25519').private;
    if (!(utils.parseKey(key) instanceof Error)) return key;
  }
  throw new Error('Could not create an Ed25519 host key');
}

/** Whether this is a key as ssh2 1.x got it wrong (see newEd25519Key). No client can ever have connected with it. */
function isBrokenEd25519Key(key: Buffer): boolean {
  const parsed: unknown = require('ssh2').utils.parseKey(key);
  return parsed instanceof Error && /Malformed OpenSSH private key/.test(parsed.message);
}

/** The Ed25519 host key, created on first use. */
function loadOrCreateEd25519Key(dir: string): Buffer {
  const file = path.join(dir, SSH_ED25519_KEY_FILE);
  const cachedKey = hostKeyCache.get(file);
  if (cachedKey) return cachedKey;
  let key: Buffer | null = null;
  try {
    key = fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (key && isBrokenEd25519Key(key)) {
    fs.renameSync(file, `${file}.broken`);
    logger.warn(`The SFTP host key ${file} cannot be read; it was renamed to ${SSH_ED25519_KEY_FILE}.broken and a new one is created`);
    key = null;
  }
  if (!key) {
    key = Buffer.from(newEd25519Key());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
    logger.info(`Generated SFTP host key ${file}`);
  }
  hostKeyCache.set(file, key);
  return key;
}

/**
 * The host keys SFTP listeners show, by the setting `sshHostKeys`:
 *   rsa   only the RSA key
 *   both  an Ed25519 key too; the client picks
 * Not set: both on a server installed with 1.20 or later. A server that only
 * has its RSA key stays with that until an administrator changes the setting:
 * most clients prefer Ed25519 when it is offered, and one that has the RSA
 * fingerprint pinned (scripts, some libraries) would then refuse to connect.
 */
export function sshHostKeys(db: { getSetting?(key: string): string | undefined }, dir: string = certificateDir): Buffer[] {
  const rsa = loadOrCreateHostKey(dir);
  const setting = db.getSetting?.('sshHostKeys');
  const both = setting === 'both' || (setting !== 'rsa' && fs.existsSync(path.join(dir, SSH_ED25519_KEY_FILE)));
  return both ? [loadOrCreateEd25519Key(dir), rsa] : [rsa];
}

function fingerprintOf(privateKey: Buffer): { type: string; fingerprint: string } {
  const parsed = require('ssh2').utils.parseKey(privateKey);
  const publicSsh: Buffer = parsed.getPublicSSH();
  return { type: parsed.type, fingerprint: 'SHA256:' + crypto.createHash('sha256').update(publicSsh).digest('base64').replace(/=+$/, '') };
}

/** Type and fingerprint of every host key the SFTP listeners show. */
export function sshHostKeyInfo(db: { getSetting?(key: string): string | undefined }, dir: string = certificateDir): Array<{ type: string; fingerprint: string }> {
  return sshHostKeys(db, dir).map(fingerprintOf);
}

/** SHA-256 fingerprint of the RSA host key in OpenSSH notation ("SHA256:..."). */
export function hostKeyFingerprint(dir: string = certificateDir): string {
  return fingerprintOf(loadOrCreateHostKey(dir)).fingerprint;
}
