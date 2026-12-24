/**
 * The configuration database (SQLite through node:sqlite): users, listeners,
 * permissions, groups, settings, the activity log and the rest.
 *
 * DatabaseManager is assembled in layers, one area per file under src/db/
 * (core → schema → records → users → groups → activity → web-sessions
 * → portal-uploads → automations); this
 * file adds opening, backups and closing.
 */
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { SqliteDatabase } from './sqlite';
import logger from './logger';
import { SecretBox } from './secret-box';
import { SCHEMA_VERSION } from './db/core';
import { AutomationStore } from './db/automations';

export { SCHEMA_VERSION, DatabaseTooNewError } from './db/core';
export type { StoredSession } from './db/core';

export class DatabaseManager extends AutomationStore {
  async init(): Promise<void> {
    if (this.initialized) return;

    this.secrets = SecretBox.forDatabase(this.dbPath);
    this.db = this.open();
    try {
      this.backUpBeforeUpgrade();
      this.initialize();
    } catch (err) {
      this.db.close();
      this.db = null;
      throw err;
    }
    this.initialized = true;
  }

  /** The whole configuration database as SQLite bytes (for backups). */
  exportBytes(): Buffer {
    if (!this.db) throw new Error('Database not initialized');
    // sign-in sessions belong to this server's running state, not its configuration
    return this.db.serialize(['DELETE FROM web_sessions']);
  }

  /**
   * Replace the configuration with a backup (validated first). `onReplaced` runs once
   * the backup's database is in place, before it is opened; if it throws, the current
   * configuration is put back.
   */
  async restoreFrom(bytes: Buffer, onReplaced?: () => void): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');
    // next to the database, so the finished file can be renamed into place
    const dir = fs.mkdtempSync(path.join(this.dbPath === ':memory:' ? os.tmpdir() : path.dirname(path.resolve(this.dbPath)), '.restore-'));
    const candidate = path.join(dir, 'restore.db');
    try {
      fs.writeFileSync(candidate, bytes, { mode: 0o600 });
      let check: SqliteDatabase | null = null;
      let tooNew = false;
      try {
        check = new SqliteDatabase(candidate, { readOnly: true });
        const tables = check.exec("SELECT name FROM sqlite_master WHERE type = 'table'");
        const names = tables.length ? tables[0].values.map(r => r[0]) : [];
        if (!['users', 'listeners', 'virtual_paths'].every(t => names.includes(t))) throw new Error('missing tables');
        tooNew = this.schemaVersion(check) > SCHEMA_VERSION;
        const integrity = check.exec('PRAGMA quick_check');
        if (integrity[0]?.values[0]?.[0] !== 'ok') throw new Error('corrupt');
      } catch {
        throw new Error('This is not a SLightSFTP configuration backup');
      } finally {
        check?.close();
      }
      if (tooNew) throw new Error('This backup was made by a newer version of SLightSFTP; install that version to restore it');

      // the people signed in now stay signed in (sessions are not part of backups)
      const sessions = this.db.exec('SELECT tokenHash, kind, username, createdAt, mustChangePassword FROM web_sessions');
      const keep = sessions.length ? sessions[0].values : [];

      if (this.dbPath === ':memory:') {
        // copy the backup into the in-memory database, table by table
        this.db.close();
        this.db = new SqliteDatabase(':memory:');
        this.db.run('ATTACH DATABASE ? AS backup', [candidate]);
        const tables = this.db.exec("SELECT name, sql FROM backup.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
        for (const [name, sql] of tables.length ? tables[0].values : []) {
          this.db.run(String(sql));
          this.db.run(`INSERT INTO main."${String(name)}" SELECT * FROM backup."${String(name)}"`);
        }
        this.db.run('DETACH DATABASE backup');
        onReplaced?.();
      } else {
        // swap the file: close, replace (dropping the old journal), reopen
        this.db.close();
        this.db = null;
        const previous = `${this.dbPath}.previous`;
        for (const suffix of ['-wal', '-shm']) fs.rmSync(this.dbPath + suffix, { force: true });
        fs.renameSync(this.dbPath, previous);
        try {
          fs.renameSync(candidate, this.dbPath);
          onReplaced?.();
        } catch (err) {
          fs.renameSync(previous, this.dbPath); // carry on with the current one
          throw err;
        }
        fs.rmSync(previous, { force: true });
        this.db = this.open();
      }
      this.initialize(); // bring older backups up to the current schema
      this.db.run('DELETE FROM web_sessions');
      for (const row of keep) {
        this.db.run('INSERT OR REPLACE INTO web_sessions (tokenHash, kind, username, createdAt, mustChangePassword) VALUES (?, ?, ?, ?, ?)', row);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!this.db) this.db = this.open(); // never leave the manager without a database
    }
  }

  close(): void {
    if (this.db && this.initialized) {
      try {
        this.db.close();
        this.db = null;
        this.initialized = false;
        logger.debug('Database closed');
      } catch (err) {
        logger.error('Error closing database:', err);
        // Even if there's an error, mark as not initialized to prevent further operations
        this.db = null;
        this.initialized = false;
      }
    }
  }
}
