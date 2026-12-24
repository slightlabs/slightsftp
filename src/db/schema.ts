/** The configuration database: tables and schema migrations (see db/core.ts for the layers). */
import { DbCore, SCHEMA_VERSION, DatabaseTooNewError } from './core';

export abstract class SchemaStore extends DbCore {
  protected initialize(): void {
    if (!this.db) throw new Error('Database not initialized');
    const version = this.schemaVersion();
    if (version > SCHEMA_VERSION) throw new DatabaseTooNewError(version);
    
    // Create tables
    this.db.run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password TEXT,
        passwordEnabled INTEGER NOT NULL DEFAULT 1,
        publicKey TEXT,
        guiEnabled INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS virtual_paths (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        virtualPath TEXT NOT NULL,
        localPath TEXT NOT NULL,
        canRead INTEGER NOT NULL DEFAULT 1,
        canWrite INTEGER NOT NULL DEFAULT 1,
        canAppend INTEGER NOT NULL DEFAULT 1,
        canDelete INTEGER NOT NULL DEFAULT 0,
        canList INTEGER NOT NULL DEFAULT 1,
        canCreateDir INTEGER NOT NULL DEFAULT 0,
        canRename INTEGER NOT NULL DEFAULT 0,
        applyToSubdirs INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS listeners (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        protocol TEXT NOT NULL CHECK(protocol IN ('FTP', 'SFTP')),
        bindingIp TEXT NOT NULL,
        port INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        listenerId INTEGER NOT NULL,
        canRead INTEGER NOT NULL DEFAULT 1,
        canCreate INTEGER NOT NULL DEFAULT 1,
        canEdit INTEGER NOT NULL DEFAULT 1,
        canAppend INTEGER NOT NULL DEFAULT 1,
        canDelete INTEGER NOT NULL DEFAULT 1,
        canList INTEGER NOT NULL DEFAULT 1,
        canCreateDir INTEGER NOT NULL DEFAULT 1,
        canRename INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (listenerId) REFERENCES listeners(id) ON DELETE CASCADE,
        UNIQUE(userId, listenerId)
      );

      CREATE TABLE IF NOT EXISTS user_listeners (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        listenerId INTEGER NOT NULL,
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (listenerId) REFERENCES listeners(id) ON DELETE CASCADE,
        UNIQUE(userId, listenerId)
      );

      CREATE TABLE IF NOT EXISTS server_activities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listenerId INTEGER,
        username TEXT NOT NULL,
        action TEXT NOT NULL,
        path TEXT NOT NULL,
        timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        success INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT UNIQUE NOT NULL,
        owner TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('download', 'upload')),
        virtualPath TEXT NOT NULL,
        passwordHash TEXT,
        expiresAt TEXT,
        maxDownloads INTEGER,
        downloadCount INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        events TEXT NOT NULL,
        format TEXT NOT NULL DEFAULT 'json',
        usernameFilter TEXT,
        pathPrefix TEXT,
        secret TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        lastStatus TEXT,
        lastDeliveredAt TEXT,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ip_bans (
        ip TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        bannedAt TEXT NOT NULL,
        expiresAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trash_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        virtualPath TEXT NOT NULL,
        originalPath TEXT NOT NULL,
        trashPath TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        deletedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        name TEXT NOT NULL,
        tokenHash TEXT UNIQUE NOT NULL,
        hint TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        lastUsedAt TEXT,
        expiresAt TEXT
      );

      CREATE TABLE IF NOT EXISTS storage_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        config TEXT NOT NULL,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        tokenHash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        username TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        mustChangePassword INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions(username);

      CREATE INDEX IF NOT EXISTS idx_activities_listener ON server_activities(listenerId);
      CREATE INDEX IF NOT EXISTS idx_activities_timestamp ON server_activities(timestamp);
    `);

    this.migrate(version);
    this.sealStoredSecrets();

    // Set default settings
    this.db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('logRetentionDays', '30')`);

    this.db.run('PRAGMA foreign_keys = ON');
  }

  /**
   * Schema changes, in order; entry i takes the database from version i to
   * i + 1. Each runs in its own transaction together with the version bump.
   * Released entries are never edited: add a new one.
   */
  protected readonly migrations: Array<{ name: string; up: () => void }> = [
    { name: 'columns added up to v1.7', up: () => this.addLegacyColumns() },
    { name: 'audit log keeps entries of deleted listeners; remove orphan rows', up: () => { this.keepActivityHistory(); this.removeOrphanRows(); } },
    { name: 'user groups', up: () => this.createGroupTables() },
    { name: 'account expiry and off switch, recovery codes, required two-factor sign-in', up: () => this.addAccountSecurityColumns() },
    { name: 'portal uploads that can be continued', up: () => this.addPortalUploads() },
    { name: 'automatic actions', up: () => this.addAutomations() },
  ];

  /** Add a column unless the table has it. */
  private addColumn(table: string, column: string, definition: string): void {
    const info = this.db!.exec(`PRAGMA table_info(${table})`);
    const columns = info.length ? info[0].values.map(row => row[1]) : [];
    if (!columns.includes(column)) {
      this.db!.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  protected addAccountSecurityColumns(): void {
    this.addColumn('users', 'disabled', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('users', 'expiresAt', 'TEXT');
    this.addColumn('users', 'recoveryCodes', 'TEXT');
    this.addColumn('user_groups', 'requireTwoFactor', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('web_sessions', 'sso', 'INTEGER NOT NULL DEFAULT 0');
  }

  protected addPortalUploads(): void {
    this.db!.run(`
      CREATE TABLE IF NOT EXISTS portal_uploads (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        virtualPath TEXT NOT NULL,
        localPath TEXT NOT NULL,
        tempPath TEXT NOT NULL,
        size INTEGER NOT NULL,
        lastModified INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_portal_uploads_user ON portal_uploads(username);
    `);
  }

  protected addAutomations(): void {
    this.db!.run(`
      CREATE TABLE IF NOT EXISTS automations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger TEXT NOT NULL,
        action TEXT NOT NULL,
        usernameFilter TEXT,
        folder TEXT,
        filePattern TEXT,
        targetFolder TEXT,
        onConflict TEXT NOT NULL DEFAULT 'rename',
        olderThanDays INTEGER,
        intervalHours INTEGER,
        lastRunAt TEXT,
        lastResult TEXT,
        createdAt TEXT NOT NULL
      );
    `);
  }

  /** Groups: members share the group's listeners, listener permissions and folders. */
  protected createGroupTables(): void {
    this.db!.run(`
      CREATE TABLE IF NOT EXISTS user_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT,
        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS group_members (
        groupId INTEGER NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
        userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (groupId, userId)
      );
      CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(userId);
      CREATE TABLE IF NOT EXISTS group_listeners (
        groupId INTEGER NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
        listenerId INTEGER NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
        PRIMARY KEY (groupId, listenerId)
      );
      CREATE TABLE IF NOT EXISTS group_permissions (
        groupId INTEGER NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
        listenerId INTEGER NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
        canRead INTEGER NOT NULL DEFAULT 1,
        canCreate INTEGER NOT NULL DEFAULT 1,
        canEdit INTEGER NOT NULL DEFAULT 1,
        canAppend INTEGER NOT NULL DEFAULT 1,
        canDelete INTEGER NOT NULL DEFAULT 1,
        canList INTEGER NOT NULL DEFAULT 1,
        canCreateDir INTEGER NOT NULL DEFAULT 1,
        canRename INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (groupId, listenerId)
      );
      CREATE TABLE IF NOT EXISTS group_virtual_paths (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        groupId INTEGER NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
        virtualPath TEXT NOT NULL,
        localPath TEXT NOT NULL,
        canRead INTEGER NOT NULL DEFAULT 1,
        canWrite INTEGER NOT NULL DEFAULT 1,
        canAppend INTEGER NOT NULL DEFAULT 1,
        canDelete INTEGER NOT NULL DEFAULT 0,
        canList INTEGER NOT NULL DEFAULT 1,
        canCreateDir INTEGER NOT NULL DEFAULT 0,
        canRename INTEGER NOT NULL DEFAULT 0,
        applyToSubdirs INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_group_virtual_paths_group ON group_virtual_paths(groupId);
    `);
  }

  /** Bring the database from `from` up to SCHEMA_VERSION. */
  protected migrate(from: number): void {
    if (!this.db) return;
    if (this.migrations.length !== SCHEMA_VERSION) throw new Error('SCHEMA_VERSION does not match the migrations');
    for (let v = from; v < SCHEMA_VERSION; v++) {
      this.db.transaction(() => {
        this.migrations[v].up();
        this.db!.run(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  /** Columns introduced before schema versions were tracked (idempotent: v1.7 databases have some of them). */
  protected addLegacyColumns(): void {
    this.addColumn('users', 'mustChangePassword', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('listeners', 'tlsMode', "TEXT NOT NULL DEFAULT 'none'");
    this.addColumn('users', 'portalEnabled', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('server_activities', 'bytes', 'INTEGER');
    this.addColumn('users', 'allowedIps', 'TEXT');
    this.addColumn('users', 'totpEnabled', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('users', 'totpSecret', 'TEXT');
    this.addColumn('users', 'totpPendingSecret', 'TEXT');
    this.addColumn('server_activities', 'checksum', 'TEXT');
    this.addColumn('users', 'quotaBytes', 'INTEGER');
    this.addColumn('users', 'uploadLimitKBps', 'INTEGER');
    this.addColumn('users', 'downloadLimitKBps', 'INTEGER');
    this.addColumn('users', 'authSource', "TEXT NOT NULL DEFAULT 'local'");
    // existing GUI users keep full access
    this.addColumn('users', 'guiRole', "TEXT NOT NULL DEFAULT 'admin'");
  }

  /**
   * The activity log is an audit trail: entries outlive the listener they
   * mention. Older databases declared server_activities.listenerId as a
   * foreign key with ON DELETE CASCADE (never enforced by the sql.js engine,
   * whose export() reset PRAGMA foreign_keys); rebuild the table without it,
   * the standard SQLite procedure for changing a constraint.
   */
  protected keepActivityHistory(): void {
    const fks = this.db!.exec('PRAGMA foreign_key_list(server_activities)');
    if (!fks.length) return;
    const info = this.db!.exec('PRAGMA table_info(server_activities)');
    const columns = info[0].values.map(r => `"${String(r[1])}"`).join(', ');
    this.db!.run(`
      CREATE TABLE server_activities_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        listenerId INTEGER,
        username TEXT NOT NULL,
        action TEXT NOT NULL,
        path TEXT NOT NULL,
        timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        success INTEGER NOT NULL DEFAULT 1,
        bytes INTEGER,
        checksum TEXT
      )`);
    this.db!.run(`INSERT INTO server_activities_new (${columns}) SELECT ${columns} FROM server_activities`);
    this.db!.run('DROP TABLE server_activities');
    this.db!.run('ALTER TABLE server_activities_new RENAME TO server_activities');
    this.db!.run('CREATE INDEX IF NOT EXISTS idx_activities_listener ON server_activities(listenerId)');
    this.db!.run('CREATE INDEX IF NOT EXISTS idx_activities_timestamp ON server_activities(timestamp)');
  }

  /** Rows whose user or listener is gone (left behind while foreign keys were not enforced). */
  protected removeOrphanRows(): void {
    this.db!.run('DELETE FROM virtual_paths WHERE userId NOT IN (SELECT id FROM users)');
    for (const table of ['permissions', 'user_listeners']) {
      this.db!.run(`DELETE FROM ${table} WHERE userId NOT IN (SELECT id FROM users) OR listenerId NOT IN (SELECT id FROM listeners)`);
    }
  }
}
