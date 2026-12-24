/**
 * The configuration database, part 1: opening the file, the secret box,
 * the queue of activity rows, and helpers the other parts share.
 *
 * DatabaseManager (database.ts) is built up in layers, one area per file:
 * core → schema → records → users → groups → activity → web-sessions →
 * portal-uploads → automations.
 * Callers only ever use DatabaseManager.
 */
import * as path from 'path';
import * as fs from 'fs';
import { SqliteDatabase } from '../sqlite';
import logger from '../logger';
import { ServerActivity, FtpTlsMode } from '../types';
import { hashPassword } from '../password';
import { SecretBox, isSealed } from '../secret-box';
import { SECRET_SETTINGS } from '../settings-policy';
import { errorMessage } from '../service-errors';

/** A web GUI or portal sign-in session (see sessions.ts); only the token's hash is stored. */
export interface StoredSession {
  kind: 'admin' | 'portal';
  tokenHash: string;
  username: string;
  createdAt: number;
  mustChangePassword: boolean;
  /** signed in through single sign-on, whose provider handles multi-factor sign-in */
  sso?: boolean;
}

/**
 * The schema version this build writes to PRAGMA user_version: the number of
 * entries in DatabaseManager.migrations. Add a migration (never edit a
 * released one) for every schema change.
 */
export const SCHEMA_VERSION = 6;

/** How many automatic pre-upgrade copies of config.db to keep. */
export const UPGRADE_BACKUPS_KEPT = 3;

export const PERMISSION_FLAGS = ['canRead', 'canCreate', 'canEdit', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename'] as const;
export const VPATH_FLAGS = ['canRead', 'canWrite', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename', 'applyToSubdirs'] as const;

/** Flag columns for a virtual path, with the same defaults as a user's (read / write / append / list / subfolders on). */
export function vpathFlagValues(vp: Partial<Record<typeof VPATH_FLAGS[number], boolean>>): number[] {
  const defaultsOn = new Set(['canRead', 'canWrite', 'canAppend', 'canList', 'applyToSubdirs']);
  return VPATH_FLAGS.map(f => (defaultsOn.has(f) ? vp[f] !== false : !!vp[f]) ? 1 : 0);
}

/** "/Shared/" and "/shared" name different folders; only the trailing slash is ignored. */
export function normalizeVirtual(p: string): string {
  const v = ('/' + p).replace(/\/+/g, '/');
  return v.length > 1 ? v.replace(/\/$/, '') : v;
}

/** config.db was written by a newer version of the app. */
export class DatabaseTooNewError extends Error {
  constructor(readonly found: number) {
    super(`The configuration database was written by a newer version of SLightSFTP (schema ${found}; this version understands up to ${SCHEMA_VERSION}). Install the newer version again, or restore a backup made with this one.`);
    this.name = 'DatabaseTooNewError';
  }
}

export function normalizeTlsMode(mode: unknown): FtpTlsMode {
  return mode === 'optional' || mode === 'required' ? mode : 'none';
}

export const INSERT_ACTIVITY = `
  INSERT INTO server_activities (listenerId, username, action, path, success, bytes, checksum)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;

export abstract class DbCore {
  protected conn: SqliteDatabase | null = null;
  /**
   * Activity rows not written yet. A busy SFTP session logs an entry per
   * request, and ssh2 handles every request that arrived in one network read
   * in the same event-loop turn: logActivity() queues the rows and they are
   * inserted together, in one transaction, at the end of that turn. Any other
   * use of the database writes them first (see the db accessor), so reads
   * always include them.
   */
  protected pendingActivities: unknown[][] = [];
  protected activityFlush: NodeJS.Immediate | null = null;

  /** The open database, with queued activity rows written first. */
  protected get db(): SqliteDatabase | null {
    if (this.pendingActivities.length) this.flushActivities();
    return this.conn;
  }

  protected set db(value: SqliteDatabase | null) {
    // queued rows belong to the database being closed or replaced
    if (this.pendingActivities.length) this.flushActivities();
    this.conn = value;
  }
  protected dbPath: string;
  protected initialized: boolean = false;
  protected activityListeners: Array<(activity: ServerActivity) => void> = [];
  /** encrypts the secrets stored in the database (see secret-box.ts) */
  protected secrets: SecretBox | null = null;

  constructor(dbPath?: string) {
    this.dbPath = dbPath || path.join(process.cwd(), 'config.db');
  }

  /** The database file (':memory:' for an in-memory database). */
  get filePath(): string {
    return this.dbPath;
  }

  protected schemaVersion(db: SqliteDatabase = this.db!): number {
    return Number(db.exec('PRAGMA user_version')[0]?.values[0]?.[0] ?? 0);
  }

  /**
   * Before a newer version changes the schema of an existing database, keep
   * a copy next to it (config.db.v<old>-<time>.bak, the newest few), so an
   * upgrade can always be undone by reinstalling the old version.
   */
  protected backUpBeforeUpgrade(): void {
    if (!this.db || this.dbPath === ':memory:') return;
    const version = this.schemaVersion();
    const hasTables = this.db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").length > 0;
    if (!hasTables || version >= SCHEMA_VERSION) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const target = `${this.dbPath}.v${version}-${stamp}.bak`;
    fs.writeFileSync(target, this.db.serialize(), { mode: 0o600 });
    logger.warn(`Upgrading the configuration database (schema ${version} -> ${SCHEMA_VERSION}); previous version saved as ${target}`);

    const dir = path.dirname(path.resolve(this.dbPath));
    const prefix = `${path.basename(this.dbPath)}.v`;
    const copies = fs.readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith('.bak'))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of copies.slice(UPGRADE_BACKUPS_KEPT)) fs.rmSync(path.join(dir, f), { force: true });
  }

  /**
   * Open the database file (created owner-only: it holds password hashes and
   * secrets). Files written by older versions with sql.js are plain SQLite
   * databases and open as they are.
   */
  protected open(): SqliteDatabase {
    if (this.dbPath === ':memory:') return new SqliteDatabase(':memory:');
    fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    fs.closeSync(fs.openSync(this.dbPath, 'a', 0o600));
    if (process.platform !== 'win32') {
      // databases created by older versions were world-readable; SQLite gives
      // its -wal / -shm files the database file's permissions
      for (const file of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        try { if (fs.existsSync(file)) fs.chmodSync(file, 0o600); } catch { /* not our file to change */ }
      }
    }
    return new SqliteDatabase(this.dbPath);
  }

  /** Make sure everything is on disk (call before exiting). */
  flush(): void {
    this.db?.run('PRAGMA wal_checkpoint(PASSIVE)');
  }

  /** The master key holder, e.g. for configuration backups. */
  get secretBox(): SecretBox {
    if (!this.secrets) throw new Error('Database not initialized');
    return this.secrets;
  }

  /** Use a different master key (a restored backup's); the caller re-opens the data. */
  useSecretBox(box: SecretBox): void {
    this.secrets = box;
  }

  protected seal(value: string | null | undefined): string | null | undefined {
    return this.secrets ? this.secrets.seal(value) : value;
  }

  /**
   * Decrypt a stored secret. With a missing or different master key the
   * sealed value is returned unchanged, so it fails like a wrong secret
   * would (TOTP codes and webhook signatures don't verify) instead of
   * breaking every query that reads the row.
   */
  protected unseal(value: string | null | undefined, what: string): string | null | undefined {
    if (!this.secrets || !isSealed(value)) return value;
    try {
      return this.secrets.open(value);
    } catch (err) {
      logger.error(`Cannot read ${what}: ${errorMessage(err)}`);
      return value;
    }
  }

  /** Encrypt secrets written in plaintext by older versions (or restored from their backups). */
  protected sealStoredSecrets(): void {
    if (!this.db || !this.secrets) return;
    const reseal = (table: string, key: string, column: string) => {
      const rows = this.db!.exec(`SELECT ${key}, ${column} FROM ${table} WHERE ${column} IS NOT NULL AND ${column} != '' AND ${column} NOT LIKE 'enc:v1:%'`);
      for (const [id, value] of rows.length ? rows[0].values : []) {
        this.db!.run(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`, [this.secrets!.seal(String(value)), id]);
      }
    };
    reseal('users', 'id', 'totpSecret');
    reseal('users', 'id', 'totpPendingSecret');
    reseal('webhooks', 'id', 'secret');
    reseal('storage_connections', 'id', 'config');
    for (const key of SECRET_SETTINGS) {
      const rows = this.db.exec(`SELECT value FROM settings WHERE key = ? AND value != '' AND value NOT LIKE 'enc:v1:%'`, [key]);
      if (rows.length && rows[0].values.length) {
        this.db.run('UPDATE settings SET value = ? WHERE key = ?', [this.secrets.seal(String(rows[0].values[0][0])), key]);
      }
    }
  }

  protected requireDb(): SqliteDatabase {
    if (!this.db) throw new Error('Database not initialized');
    return this.db;
  }

  protected hashPassword(password: string): string {
    return hashPassword(password);
  }

  /** Write queued activity rows (one transaction for the lot). */
  protected flushActivities(): void {
    if (this.activityFlush) {
      clearImmediate(this.activityFlush);
      this.activityFlush = null;
    }
    const rows = this.pendingActivities;
    this.pendingActivities = [];
    const conn = this.conn;
    if (!conn || rows.length === 0) return;
    if (conn.inTransaction) {
      // never join a caller's transaction: its rollback would take these rows
      // with it. Statements are synchronous, so it ends within this turn and
      // the scheduled flush writes them right after.
      this.pendingActivities = rows.concat(this.pendingActivities);
      if (!this.activityFlush) this.activityFlush = setImmediate(() => this.flushActivities());
      return;
    }
    const insertAll = () => { for (const row of rows) conn.run(INSERT_ACTIVITY, row); };
    try {
      conn.transaction(insertAll);
    } catch (err) {
      logger.error(`Could not save ${rows.length} activity entries:`, err);
    }
  }
}
