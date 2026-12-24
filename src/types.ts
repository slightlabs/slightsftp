/** 'admin': full administration; 'viewer': read-only dashboard */
export type GuiRole = 'admin' | 'viewer';

export interface User {
  id?: number;
  username: string;
  password?: string;
  passwordEnabled: boolean;
  publicKey?: string;
  guiEnabled: boolean;
  /** what a GUI user may do: full administration, or look without changing anything */
  guiRole?: GuiRole;
  /** user must pick a new password at their next GUI / portal login */
  mustChangePassword?: boolean;
  /** may sign in to the browser file portal at /files */
  portalEnabled?: boolean;
  /** comma-separated addresses / CIDR ranges this user may sign in from (empty = anywhere) */
  allowedIps?: string | null;
  /** two-factor (TOTP) sign-in for the GUIs and the file portal */
  totpEnabled?: boolean;
  totpSecret?: string | null;
  /** secret being set up, until the first code is confirmed */
  totpPendingSecret?: string | null;
  /** storage limit in bytes across the user's folders (null = unlimited) */
  quotaBytes?: number | null;
  /** speed limits in KB/s across all sessions (null = unlimited) */
  uploadLimitKBps?: number | null;
  downloadLimitKBps?: number | null;
  /** where the password is checked: "local" (default) or "ldap" */
  authSource?: 'local' | 'ldap';
  /** turned off by an administrator: no way of signing in works (see account-status.ts) */
  disabled?: boolean;
  /** when the account stops working (ISO time, null = never) */
  expiresAt?: string | null;
  /** SHA-256 of the unused two-factor recovery codes */
  recoveryCodes?: string[];
  createdAt?: string;
}

export interface VirtualPath {
  id?: number;
  userId: number;
  virtualPath: string;
  localPath: string;
  canRead?: boolean;
  canWrite?: boolean;
  canAppend?: boolean;
  canDelete?: boolean;
  canList?: boolean;
  canCreateDir?: boolean;
  canRename?: boolean;
  applyToSubdirs?: boolean;
  /** set on a user's effective folders when the folder comes from one of their groups */
  groupId?: number;
  groupName?: string;
}

/** A set of users who share listener access, permissions and folders. */
export interface UserGroup {
  id?: number;
  name: string;
  description?: string | null;
  /** members must use two-factor sign-in for the web GUI and the file portal */
  requireTwoFactor?: boolean;
  createdAt?: string;
  /** filled in by listings */
  memberCount?: number;
}

/** A folder every member of a group gets (same permission flags as a user's virtual path). */
export type GroupVirtualPath = Omit<VirtualPath, 'userId' | 'groupId' | 'groupName'> & { groupId: number };

/** Listener-level permissions a group gives its members (merged with the user's own). */
export type GroupPermission = Omit<Permission, 'userId' | 'id'> & { groupId: number };

export interface Permission {
  id?: number;
  userId: number;
  listenerId: number;
  canRead: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canAppend: boolean;
  canDelete: boolean;
  canList: boolean;
  canCreateDir: boolean;
  canRename: boolean;
}

export interface Listener {
  id?: number;
  name: string;
  protocol: 'FTP' | 'SFTP' | 'HTTP' | 'HTTPS';
  bindingIp: string;
  port: number;
  enabled: boolean;
  maxConnections?: number;
  /** FTP only: explicit TLS (AUTH TLS). 'optional' allows plain FTP, 'required' refuses it. */
  tlsMode?: FtpTlsMode;
  createdAt?: string;
}

export type FtpTlsMode = 'none' | 'optional' | 'required';

export interface UserListener {
  id?: number;
  userId: number;
  listenerId: number;
}

export interface ServerActivity {
  id?: number;
  listenerId: number | null;
  username: string;
  action: string;
  path: string;
  timestamp?: string;
  success: boolean;
  /** size of a completed transfer, when known */
  bytes?: number | null;
  /** SHA-256 of an uploaded file (hex) */
  checksum?: string | null;
}

export type ShareType = 'download' | 'upload';

export interface Share {
  id?: number;
  /** unguessable URL token (/s/<token>) */
  token: string;
  owner: string;
  type: ShareType;
  /** virtual path of the shared file or folder, in the owner's namespace */
  virtualPath: string;
  passwordHash?: string | null;
  expiresAt?: string | null;
  maxDownloads?: number | null;
  downloadCount?: number;
  revoked?: boolean;
  createdAt?: string;
}

export type WebhookEvent = 'upload' | 'download' | 'delete' | 'login' | 'login_failed' | 'share';

export interface Webhook {
  id?: number;
  name: string;
  url: string;
  events: WebhookEvent[];
  format: 'json' | 'slack';
  /** only fire for this user (null = everyone) */
  usernameFilter?: string | null;
  /** only fire for paths at or below this virtual path */
  pathPrefix?: string | null;
  /** HMAC-SHA256 signing secret (X-SLightSFTP-Signature) */
  secret?: string | null;
  enabled: boolean;
  lastStatus?: string | null;
  lastDeliveredAt?: string | null;
  createdAt?: string;
}

/** A rule for automatic actions (automations.ts). Paths are virtual: as the user it applies to sees them. */
export interface Automation {
  id?: number;
  name: string;
  enabled: boolean;
  /** "upload": for each file once it has been uploaded; "schedule": for old files, every few hours */
  trigger: 'upload' | 'schedule';
  action: 'move' | 'copy' | 'delete';
  /** only for this user's files (null = every user's) */
  usernameFilter?: string | null;
  /** only for files at or below this folder */
  folder?: string | null;
  /** only for file names like this, e.g. "*.csv, *.txt" */
  filePattern?: string | null;
  /** move / copy: the folder files go to; may contain {year}, {month}, {day} and {user} */
  targetFolder?: string | null;
  /** when the target folder has a file of that name: give the new one another name, or replace it */
  onConflict: 'rename' | 'replace';
  /** schedule: only files untouched for this many days */
  olderThanDays?: number | null;
  /** schedule: run this often */
  intervalHours?: number | null;
  lastRunAt?: string | null;
  lastResult?: string | null;
  createdAt?: string;
}

export type StorageType = 's3' | 'azure';

/** A cloud bucket / container that virtual paths can point at (cloud://<id>/<prefix>). */
export interface StorageConnection {
  id?: number;
  name: string;
  type: StorageType;
  /**
   * s3: bucket, region, endpoint?, accessKeyId, secretAccessKey, forcePathStyle?
   * azure: container, connectionString | (accountName, accountKey, endpoint?)
   */
  config: Record<string, unknown>;
  createdAt?: string;
}
