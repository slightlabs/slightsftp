/**
 * Configuration backup / restore: one JSON file with the configuration
 * database plus the SFTP host key and TLS certificate, so a restored server
 * keeps its identity. The master key that encrypts the stored secrets goes
 * with it (unless it comes from SLIGHTSFTP_MASTER_KEY, which the operator
 * manages), so the bundle restores on a new machine.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { CERT_FILE, KEY_FILE, SSH_ED25519_KEY_FILE, SSH_HOST_KEY_FILE, getCertificateDir, setCertificateDir } from './tls';
import { SECRET_KEY_FILE, SecretBox } from './secret-box';
import { ACCOUNT_KEY_FILE, ACME_CERT_FILE, ACME_KEY_FILE } from './acme';

export const BACKUP_FORMAT = 'slightsftp-backup';
export const ENCRYPTED_BACKUP_FORMAT = 'slightsftp-backup-encrypted';

/** The backup is encrypted and no (or the wrong) passphrase was given. */
export class BackupPassphraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupPassphraseError';
  }
}

export interface EncryptedBackup {
  format: typeof ENCRYPTED_BACKUP_FORMAT;
  version: 1;
  createdAt: string;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string; // base64 ciphertext of the JSON BackupBundle
}

// scrypt cost for backup passphrases (OWASP: N=2^17, r=8, p=1)
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
const MIN_PASSPHRASE = 8;

function backupKey(passphrase: string, kdf: EncryptedBackup['kdf']): Buffer {
  const { N, r, p } = kdf;
  if (![N, r, p].every(Number.isInteger) || N > 2 ** 20 || r > 32 || p > 16) {
    throw new Error('This is not a SLightSFTP configuration backup');
  }
  return crypto.scryptSync(passphrase, Buffer.from(kdf.salt, 'base64'), 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
}

/** Encrypt a bundle with a passphrase (AES-256-GCM, key from scrypt). */
export function encryptBackup(bundle: BackupBundle, passphrase: string): EncryptedBackup {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new BackupPassphraseError(`Choose a backup passphrase of at least ${MIN_PASSPHRASE} characters`);
  }
  const kdf = { name: 'scrypt' as const, ...SCRYPT, salt: crypto.randomBytes(16).toString('base64') };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey(passphrase, kdf), iv);
  // the header is authenticated too: changing the KDF parameters breaks decryption
  cipher.setAAD(Buffer.from(ENCRYPTED_BACKUP_FORMAT));
  const data = Buffer.concat([cipher.update(JSON.stringify(bundle), 'utf8'), cipher.final()]);
  return {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: 1,
    createdAt: bundle.createdAt,
    kdf,
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function isEncryptedBackup(value: unknown): value is EncryptedBackup {
  return !!value && (value as { format?: unknown }).format === ENCRYPTED_BACKUP_FORMAT;
}

export function decryptBackup(encrypted: EncryptedBackup, passphrase: string | undefined): BackupBundle {
  if (!passphrase) throw new BackupPassphraseError('This backup is encrypted: enter its passphrase');
  if (encrypted.cipher !== 'aes-256-gcm' || encrypted.kdf?.name !== 'scrypt') {
    throw new Error('This is not a SLightSFTP configuration backup');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey(passphrase, encrypted.kdf), Buffer.from(encrypted.iv, 'base64'));
    decipher.setAAD(Buffer.from(ENCRYPTED_BACKUP_FORMAT));
    decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(encrypted.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (err) {
    if (err instanceof BackupPassphraseError) throw err;
    throw new BackupPassphraseError('Wrong passphrase for this backup');
  }
}

/** A backup for download: encrypted when a passphrase is given. */
export function exportBackup(db: DatabaseManager, appVersion: string, passphrase?: string): BackupBundle | EncryptedBackup {
  const bundle = createBackup(db, appVersion);
  return passphrase ? encryptBackup(bundle, passphrase) : bundle;
}

export interface BackupBundle {
  format: typeof BACKUP_FORMAT;
  version: number;
  appVersion: string;
  createdAt: string;
  database: string; // base64 SQLite
  files: Record<string, string>; // base64, keyed by file name
}

const KEY_FILES = [SSH_HOST_KEY_FILE, SSH_ED25519_KEY_FILE, CERT_FILE, KEY_FILE, ACCOUNT_KEY_FILE, ACME_CERT_FILE, ACME_KEY_FILE];

export function createBackup(db: DatabaseManager, appVersion: string): BackupBundle {
  const dir = getCertificateDir();
  const files: Record<string, string> = {};
  for (const name of KEY_FILES) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) files[name] = fs.readFileSync(p).toString('base64');
  }
  const box = db.secretBox;
  if (box.source === 'file') files[SECRET_KEY_FILE] = Buffer.from(box.exportKey()).toString('base64');
  return {
    format: BACKUP_FORMAT,
    version: 1,
    appVersion,
    createdAt: new Date().toISOString(),
    database: db.exportBytes().toString('base64'),
    files,
  };
}

/** Restore a bundle into the running server; returns a short summary. */
export async function restoreBackup(db: DatabaseManager, input: unknown, passphrase?: string): Promise<{ users: number; listeners: number; restoredFiles: string[] }> {
  const bundle = (isEncryptedBackup(input) ? decryptBackup(input, passphrase) : input) as Partial<BackupBundle> | null;
  if (!bundle || bundle.format !== BACKUP_FORMAT || typeof bundle.database !== 'string') {
    throw new Error('This is not a SLightSFTP configuration backup');
  }
  const database = Buffer.from(bundle.database, 'base64');
  const restoredFiles: string[] = [];
  const key = bundle.files?.[SECRET_KEY_FILE];
  const box = db.secretBox;
  if (typeof key === 'string' && box.source === 'file' && box.keyFile) {
    // The backup's master key belongs to the backup's database: it replaces the current
    // one only once that database has been checked and is in place. (Before it is opened:
    // restoring re-seals any plaintext secrets with it.) Written first, so that only
    // a rename is left to do then.
    const keyFile = box.keyFile;
    const restored = SecretBox.fromKey(Buffer.from(Buffer.from(key, 'base64').toString('utf8').trim(), 'base64'));
    const staged = `${keyFile}.new`;
    try {
      fs.writeFileSync(staged, restored.exportKey(), { mode: 0o600 });
      await db.restoreFrom(database, () => {
        fs.renameSync(staged, keyFile);
        db.useSecretBox(SecretBox.forDatabase(path.join(path.dirname(keyFile), 'config.db')));
      });
    } finally {
      fs.rmSync(staged, { force: true });
    }
    restoredFiles.push(SECRET_KEY_FILE);
  } else {
    await db.restoreFrom(database);
  }

  const dir = getCertificateDir();
  for (const name of KEY_FILES) {
    const content = bundle.files?.[name];
    if (typeof content !== 'string') continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(content, 'base64'), { mode: name === CERT_FILE || name === ACME_CERT_FILE ? 0o644 : 0o600 });
    restoredFiles.push(name);
  }
  // the backup's server had no Ed25519 key: showing this one's would change the restored identity
  if (restoredFiles.includes(SSH_HOST_KEY_FILE) && !restoredFiles.includes(SSH_ED25519_KEY_FILE)) {
    fs.rmSync(path.join(dir, SSH_ED25519_KEY_FILE), { force: true });
  }

  // a Let's Encrypt certificate restored on another machine: point the settings at this one's folder
  if (restoredFiles.includes(ACME_CERT_FILE) && restoredFiles.includes(ACME_KEY_FILE)
    && path.basename(db.getSetting('tlsCertPath') || '') === ACME_CERT_FILE) {
    db.setSetting('tlsCertPath', path.join(dir, ACME_CERT_FILE));
    db.setSetting('tlsKeyPath', path.join(dir, ACME_KEY_FILE));
  }
  setCertificateDir(dir); // drop cached keys / certificates so the restored ones are used
  return { users: db.getAllUsers().length, listeners: db.getAllListeners().length, restoredFiles };
}
