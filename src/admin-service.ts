/**
 * Every administrative action, once.
 *
 * The desktop app (IPC handlers in main.ts) and the web GUI / REST API
 * (routes in web-server.ts) are thin adapters over this service: they turn a
 * call or a request into a method call and the result (or a ServiceError)
 * into their own reply. The rules live here only: input clean-up, who may do
 * what, side effects (sessions ended, listeners restarted, caches dropped)
 * and the audit trail, so the two front ends cannot drift apart.
 *
 * Audit actions are named once; entries made through the web GUI carry a
 * WEB_ prefix (WEB_USER_CREATED), those from the desktop app none
 * (USER_CREATED), as before.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { ServerManager } from './server-manager';
import { Automation, Listener, Permission, User, VirtualPath, Webhook } from './types';
import { describeShare } from './shares';
import { TOO_MANY_ATTEMPTS, cleanAllowedIps, getLoginGuard, saveGuardSettings } from './login-guard';
import { AutomationEngine, AutomationInput, describeAutomation, validateAutomation } from './automations';
import { WebhookDispatcher, WebhookInput, describeWebhook, validateWebhookInput } from './webhooks';
import { beginTotpSetup, confirmTotpSetup, disableTotp, publicUser, renewRecoveryCodes, twoFactorRequired } from './two-factor';
import { accountActive, cleanExpiry } from './account-status';
import { activityCsv, activityFilter, describeFilter } from './activity-export';
import { cleanAuthorizedKeys } from './authorized-keys';
import { SyslogForwarder, formatSyslog, readSyslogSettings, saveSyslogSettings } from './syslog';
import { checksumsEnabled } from './checksum';
import { getQuotaManager, quotaFromMegabytes } from './quota';
import { limitFromForm } from './bandwidth';
import { TrashItem, purgeItem, recycleSettings, restoreItem, saveRecycleSettings } from './recycle-bin';
import { createApiToken } from './api-tokens';
import { exportBackup, restoreBackup } from './backup';
import { BackupScheduleInput, readBackupSchedule, runBackup, saveBackupSchedule } from './backup-schedule';
import { appInfo } from './app-info';
import { checkForUpdate } from './update-check';
import { publicLdapSettings, readLdapSettings, saveLdapSettings, testLdap } from './ldap-auth';
import { CloudBackend, CloudEntry, ConnectionInput, cloudTarget, deleteConnection, listConnectionsForAdmin, saveConnection, testConnectionInput } from './cloud-storage';
import { publicSettings, SECRET_SETTINGS, validateSetting } from './settings-policy';
import { assertAdminRemains, guiRoleFrom, isReadOnly, READ_ONLY_ERROR } from './gui-roles';
import { resolveUserPathAsync, statListedEntry } from './path-utils';
import { hostKeyFingerprint, sshHostKeyInfo } from './tls';
import * as groups from './groups';
import { AcmeManager, describeAcme, saveAcmeSettings } from './acme';
import { EmailNotifier, publicSmtpSettings, saveSmtpSettings } from './email-notify';
import { publicOidcSettings, saveOidcSettings } from './oidc';
import { BadRequestError, ConflictError, ForbiddenError, GoneError, NotFoundError, ServiceError, UnavailableError, UpstreamError, errorCode, errorMessage } from './service-errors';

/** Who is asking, and through which front end. */
export interface Actor {
  username: string;
  channel: 'web' | 'desktop';
  /** the web GUI session making the request: kept when the change ends the user's other sign-ins */
  sessionId?: string;
}

export interface AuditEntry {
  listenerId: number | null;
  username: string;
  action: string;
  path: string;
  success: boolean;
  bytes?: number;
  checksum?: string;
  timestamp: string;
}

export interface AdminServiceDeps {
  db: DatabaseManager;
  serverManager: ServerManager;
  appVersion: string;
  /** record an audit entry (the web GUI also pushes it to live dashboards) */
  audit: (entry: AuditEntry) => void;
  /** End every sign-in of a user (web GUI and file portal), keeping one web GUI session. */
  endSignIns: (username: string, keepSessionId?: string) => void;
  /** End a user's web GUI sessions only (GUI access revoked), keeping one. */
  endGuiSessions: (username: string, keepSessionId?: string) => void;
  /** An API token was revoked: drop live connections opened with it. */
  tokenRevoked?: () => void;
  /** A setting changed (the web GUI re-reads trustProxy). */
  settingChanged?: (key: string) => void;
  webhooks?: WebhookDispatcher;
  automations?: AutomationEngine;
  syslog?: SyslogForwarder;
  acme?: AcmeManager;
  email?: EmailNotifier;
}

/** Fields of the create / edit user forms. */
export interface UserInput {
  username?: string;
  password?: string;
  passwordEnabled?: boolean;
  publicKey?: string;
  guiEnabled?: boolean;
  guiRole?: unknown;
  mustChangePassword?: boolean;
  portalEnabled?: boolean;
  allowedIps?: string;
  quotaMb?: unknown;
  uploadLimitKBps?: unknown;
  downloadLimitKBps?: unknown;
  authSource?: unknown;
  /** true turns the account off */
  disabled?: boolean;
  /** a time, or the last day the account works; empty = never expires */
  expiresAt?: unknown;
  /** only `false` is honoured: an admin may turn off a user's two-factor sign-in, never turn it on */
  totpEnabled?: unknown;
}

/** The Edit User dialog sends the user's whole access along. */
export interface UserAccess {
  listeners: number[];
  virtualPaths: VirtualPath[];
  permissions?: Permission[];
}

/** Fields of the listener form (the protocol is set once, when it is created). */
export type ListenerInput = Pick<Listener, 'name' | 'protocol' | 'bindingIp' | 'port' | 'enabled' | 'tlsMode'>;

export interface FileEntry {
  name: string;
  type: 'directory' | 'file';
  size: number;
  modified: Date;
}

export type DownloadTarget =
  | { kind: 'local'; localPath: string; name: string }
  | { kind: 'cloud'; backend: CloudBackend; key: string; entry: CloudEntry; name: string };

const entries = (count: number) => `${count} entr${count === 1 ? 'y' : 'ies'}`;

/** "https://hooks.slack.com/services/T0/B0/xyz" → "https://hooks.slack.com/…" */
export function redactUrl(url: unknown): string {
  try {
    return `${new URL(String(url)).origin}/…`;
  } catch {
    return '…';
  }
}

export class AdminService {
  private readonly db: DatabaseManager;

  constructor(private readonly deps: AdminServiceDeps) {
    this.db = deps.db;
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  /** Record an audit entry for this actor (WEB_ prefix for the web GUI). */
  audit(actor: Actor, action: string, detail: string, success = true, listenerId?: number | null): void {
    this.deps.audit({
      listenerId: listenerId || null, // not tied to a listener (0 would violate the foreign key)
      username: actor.username,
      action: actor.channel === 'web' ? `WEB_${action}` : action,
      path: detail,
      success,
      timestamp: new Date().toISOString(),
    });
  }

  /** Is this actor a read-only GUI user? */
  isViewer(actor: Actor): boolean {
    return isReadOnly(this.db.getUser(actor.username));
  }

  /** Changes need an administrator (the front ends check too; this is the last line). */
  private requireAdmin(actor: Actor): void {
    if (this.isViewer(actor)) throw new ForbiddenError(READ_ONLY_ERROR);
  }

  /** Run a change; if it fails, record `${action}_FAILED` and rethrow. */
  private async attempt<T>(actor: Actor, action: string, change: () => T | Promise<T>): Promise<T> {
    try {
      return await change();
    } catch (err) {
      this.audit(actor, `${action}_FAILED`, errorMessage(err), false);
      throw err;
    }
  }

  /**
   * Run a change to users' sign-in or access; the SFTP / FTP sessions of users
   * it changes are disconnected (ServerManager.applyAccessChange).
   */
  private accessChange<T>(usernames: string[] | 'all', change: () => T): T {
    const manager: Partial<Pick<ServerManager, 'applyAccessChange'>> | undefined = this.deps.serverManager;
    return typeof manager?.applyAccessChange === 'function' ? manager.applyAccessChange(usernames, change) : change();
  }

  private userOr404(username: string): User {
    const user = this.db.getUser(username);
    if (!user || !user.id) throw new NotFoundError('User not found');
    return user;
  }

  // ── brute-force protection ────────────────────────────────────────────────

  listBans() { return getLoginGuard(this.db).listBans(); }

  unban(actor: Actor, ip: string) {
    this.requireAdmin(actor);
    getLoginGuard(this.db).unban(ip);
    this.audit(actor, 'IP_UNBANNED', ip);
    return { success: true };
  }

  guardSettings() { return getLoginGuard(this.db).settings(); }

  saveGuardSettings(actor: Actor, input: Parameters<typeof saveGuardSettings>[1]) {
    this.requireAdmin(actor);
    saveGuardSettings(this.db, input || {});
    this.audit(actor, 'SECURITY_SETTINGS_UPDATED', 'brute-force protection');
    return getLoginGuard(this.db).settings();
  }

  // ── directory (LDAP / Active Directory) sign-in ───────────────────────────

  ldapSettings() { return publicLdapSettings(this.db); }

  saveLdapSettings(actor: Actor, input: Parameters<typeof saveLdapSettings>[1]) {
    this.requireAdmin(actor);
    saveLdapSettings(this.db, input || {});
    this.audit(actor, 'LDAP_SETTINGS_UPDATED', 'directory sign-in');
    return publicLdapSettings(this.db);
  }

  testLdap(actor: Actor, username?: string) {
    this.requireAdmin(actor);
    return testLdap(readLdapSettings(this.db), username || undefined);
  }

  // ── cloud storage connections ─────────────────────────────────────────────

  storageConnections() { return listConnectionsForAdmin(this.db); }

  createStorage(actor: Actor, input: ConnectionInput) {
    this.requireAdmin(actor);
    const conn = saveConnection(this.db, input || {});
    this.audit(actor, 'STORAGE_CREATED', conn.name);
    return conn;
  }

  updateStorage(actor: Actor, id: number, input: ConnectionInput) {
    this.requireAdmin(actor);
    let conn;
    try {
      conn = saveConnection(this.db, input || {}, id);
    } catch (err) {
      if (errorMessage(err) === 'Connection not found') throw new NotFoundError(errorMessage(err));
      throw err;
    }
    this.audit(actor, 'STORAGE_UPDATED', conn.name);
    return conn;
  }

  deleteStorage(actor: Actor, id: number) {
    this.requireAdmin(actor);
    let conn;
    try {
      conn = deleteConnection(this.db, id);
    } catch (err) {
      // still used by a virtual path
      if (errorMessage(err) === 'Connection not found') throw new NotFoundError(errorMessage(err));
      throw new ConflictError(errorMessage(err));
    }
    this.audit(actor, 'STORAGE_DELETED', conn.name);
    return { success: true };
  }

  testStorage(actor: Actor, input: ConnectionInput, id?: number) {
    this.requireAdmin(actor);
    return testConnectionInput(this.db, input || {}, id);
  }

  /** Version and deployment, for the Help & feedback dialog. */
  appInfo() {
    return appInfo(this.deps.appVersion);
  }

  // ── update notifications ──────────────────────────────────────────────────

  checkForUpdate(force = false) {
    return checkForUpdate(this.db, this.deps.appVersion, { force });
  }

  // ── configuration backup ──────────────────────────────────────────────────

  /** The configuration (encrypted with a passphrase when given). The caller records where it went. */
  exportBackup(actor: Actor, passphrase?: string) {
    this.requireAdmin(actor); // backups hold password hashes and keys
    return exportBackup(this.db, this.deps.appVersion, typeof passphrase === 'string' && passphrase ? passphrase : undefined);
  }

  /** Replace the configuration; the listeners stop meanwhile and start again after. */
  async restoreBackup(actor: Actor, bundle: unknown, passphrase?: string, source?: string) {
    this.requireAdmin(actor);
    const manager = this.deps.serverManager;
    await manager.stopAllListeners();
    try {
      const summary = await restoreBackup(this.db, bundle, typeof passphrase === 'string' ? passphrase : undefined);
      getQuotaManager(this.db).invalidate();
      this.audit(actor, 'BACKUP_RESTORED', source ? `${source}: ${summary.users} users, ${summary.listeners} listeners` : `${summary.users} users, ${summary.listeners} listeners`);
      return { success: true, ...summary };
    } finally {
      await manager.startAllEnabledListeners().catch(() => undefined);
    }
  }

  backupSchedule() { return readBackupSchedule(this.db); }

  saveBackupSchedule(actor: Actor, input: BackupScheduleInput) {
    this.requireAdmin(actor);
    const schedule = saveBackupSchedule(this.db, input || {});
    this.audit(actor, 'BACKUP_SCHEDULE_CHANGED', schedule.enabled ? `every ${schedule.intervalHours} h, keep ${schedule.keep}` : 'off');
    return schedule;
  }

  runBackupNow(actor: Actor) {
    this.requireAdmin(actor);
    return { success: true, ...runBackup(this.db, this.deps.appVersion), schedule: readBackupSchedule(this.db) };
  }

  // ── recycle bin ───────────────────────────────────────────────────────────

  trash() {
    const view = ({ trashPath: _hidden, ...rest }: TrashItem) => rest;
    return { settings: recycleSettings(this.db), items: this.db.listTrashItems().map(view) };
  }

  saveTrashSettings(actor: Actor, input: Parameters<typeof saveRecycleSettings>[1]) {
    this.requireAdmin(actor);
    saveRecycleSettings(this.db, input || {});
    const settings = recycleSettings(this.db);
    this.audit(actor, 'TRASH_SETTINGS_CHANGED', settings.enabled ? `keep ${settings.retentionDays} days` : 'off');
    return settings;
  }

  restoreTrashItem(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const item = this.db.getTrashItem(id);
    if (!item) throw new NotFoundError('Not in the recycle bin');
    try {
      restoreItem(this.db, item);
    } catch (err) {
      throw new GoneError(errorMessage(err));
    }
    getQuotaManager(this.db).invalidate(item.username);
    this.audit(actor, 'TRASH_RESTORED', `${item.username}:${item.virtualPath}`);
    return { success: true };
  }

  purgeTrashItem(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const item = this.db.getTrashItem(id);
    if (!item) throw new NotFoundError('Not in the recycle bin');
    purgeItem(this.db, item);
    this.audit(actor, 'TRASH_PURGED', `${item.username}:${item.virtualPath}`);
    return { success: true };
  }

  emptyTrash(actor: Actor) {
    this.requireAdmin(actor);
    const items = this.db.listTrashItems();
    items.forEach(item => purgeItem(this.db, item));
    this.audit(actor, 'TRASH_EMPTIED', `${items.length} item(s)`);
    return { success: true, count: items.length };
  }

  // ── audit export ──────────────────────────────────────────────────────────

  auditSettings() { return { syslog: readSyslogSettings(this.db), checksumUploads: checksumsEnabled(this.db) }; }

  saveAuditSettings(actor: Actor, input: { syslog?: Parameters<typeof saveSyslogSettings>[1]; checksumUploads?: unknown } | undefined) {
    this.requireAdmin(actor);
    if (input?.syslog) saveSyslogSettings(this.db, input.syslog);
    if (input?.checksumUploads !== undefined) this.db.setSetting('checksumUploads', input.checksumUploads ? 'true' : 'false');
    this.audit(actor, 'AUDIT_SETTINGS_UPDATED', 'audit export');
    return this.auditSettings();
  }

  async testSyslog(actor: Actor): Promise<{ ok: boolean; error?: string }> {
    this.requireAdmin(actor);
    const forwarder = this.deps.syslog ?? new SyslogForwarder(this.db);
    try {
      await forwarder.send(formatSyslog({ listenerId: null, username: actor.username, action: 'SYSLOG_TEST', path: '/', success: true, timestamp: new Date().toISOString() }, readSyslogSettings(this.db).facility));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    } finally {
      if (!this.deps.syslog) forwarder.stop();
    }
  }

  // ── single sign-on (OpenID Connect) ───────────────────────────────────────

  oidcSettings() { return publicOidcSettings(this.db); }

  saveOidcSettings(actor: Actor, input: Parameters<typeof saveOidcSettings>[1]) {
    this.requireAdmin(actor);
    const saved = saveOidcSettings(this.db, input || {});
    this.audit(actor, 'OIDC_SETTINGS_CHANGED', saved.issuer || '-');
    return saved;
  }

  // ── email notifications ───────────────────────────────────────────────────

  emailSettings(actor: Actor) {
    const settings = { ...publicSmtpSettings(this.db), lastResult: this.db.getSetting('smtpLastResult') || null };
    // recipients and the SMTP account are not for read-only viewers
    if (this.isViewer(actor)) { settings.username = settings.username ? '…' : ''; settings.to = settings.to.map(() => '…'); }
    return settings;
  }

  saveEmailSettings(actor: Actor, input: Parameters<typeof saveSmtpSettings>[1]) {
    this.requireAdmin(actor);
    const saved = saveSmtpSettings(this.db, input || {});
    this.audit(actor, 'EMAIL_SETTINGS_CHANGED', saved.host || '-');
    return saved;
  }

  async testEmail(actor: Actor, input: Parameters<EmailNotifier['test']>[0]) {
    this.requireAdmin(actor);
    const notifier = this.deps.email ?? new EmailNotifier(this.db);
    try {
      await notifier.test(input || {});
      return { ok: true };
    } catch (err) {
      throw new UpstreamError(errorMessage(err), { ok: false });
    } finally {
      if (!this.deps.email) await notifier.stop();
    }
  }

  // ── Let's Encrypt certificates ────────────────────────────────────────────

  acme() { return describeAcme(this.db); }

  saveAcme(actor: Actor, input: Parameters<typeof saveAcmeSettings>[1]) {
    this.requireAdmin(actor);
    const settings = saveAcmeSettings(this.db, input || {});
    this.audit(actor, 'ACME_SETTINGS_CHANGED', settings.domains.join(', ') || '-');
    // the process running the listeners renews; the Windows service may be that process
    if (settings.enabled && !this.deps.serverManager?.isManagedElsewhere) void this.deps.acme?.renewIfDue();
    return describeAcme(this.db);
  }

  async issueAcmeCertificate(actor: Actor) {
    this.requireAdmin(actor);
    if (this.deps.serverManager?.isManagedElsewhere) throw new UnavailableError('The Windows service manages the certificate: restart it to renew now.');
    if (!this.deps.acme) throw new UnavailableError('Certificates are managed by the process running the listeners');
    try {
      await this.deps.acme.issueNow();
    } catch (err) {
      throw new UpstreamError(errorMessage(err), describeAcme(this.db));
    }
    return describeAcme(this.db);
  }

  // ── user groups ───────────────────────────────────────────────────────────

  groups() { return groups.listGroups(this.db); }

  group(id: number) {
    const group = groups.describeGroup(this.db, id);
    if (!group) throw new NotFoundError('Group not found');
    return group;
  }

  groupMemberships() { return groups.groupNamesByUser(this.db); }

  createGroup(actor: Actor, input: unknown) {
    this.requireAdmin(actor);
    const group = this.accessChange('all', () => groups.createGroup(this.db, input || {}));
    this.audit(actor, 'GROUP_CREATED', group.name);
    return group;
  }

  updateGroup(actor: Actor, id: number, input: unknown) {
    this.requireAdmin(actor);
    if (!this.db.getGroup(id)) throw new NotFoundError('Group not found');
    const group = this.accessChange('all', () => groups.updateGroup(this.db, id, input || {}));
    this.audit(actor, 'GROUP_UPDATED', group.name);
    return group;
  }

  deleteGroup(actor: Actor, id: number) {
    this.requireAdmin(actor);
    if (!this.db.getGroup(id)) throw new NotFoundError('Group not found');
    const group = this.accessChange('all', () => groups.deleteGroup(this.db, id));
    this.audit(actor, 'GROUP_DELETED', group.name);
    return { success: true };
  }

  // ── webhooks ──────────────────────────────────────────────────────────────

  webhooks(actor: Actor) {
    const hooks = this.db.listWebhooks().map(describeWebhook);
    // a webhook URL is itself a credential (Slack / Teams): read-only users see only its host
    return this.isViewer(actor) ? hooks.map(h => ({ ...h, url: redactUrl(h.url) })) : hooks;
  }

  createWebhook(actor: Actor, input: WebhookInput) {
    this.requireAdmin(actor);
    const clean = validateWebhookInput(input || {});
    const id = this.db.createWebhook({ format: 'json', enabled: true, ...clean } as Webhook);
    this.audit(actor, 'WEBHOOK_CREATED', clean.name!);
    return describeWebhook(this.db.getWebhook(id)!);
  }

  private webhookOr404(id: number): Webhook {
    const hook = this.db.getWebhook(id);
    if (!hook) throw new NotFoundError('Webhook not found');
    return hook;
  }

  updateWebhook(actor: Actor, id: number, input: WebhookInput) {
    this.requireAdmin(actor);
    this.webhookOr404(id);
    this.db.updateWebhook(id, validateWebhookInput(input || {}, true));
    const hook = this.db.getWebhook(id)!;
    this.audit(actor, 'WEBHOOK_UPDATED', hook.name);
    return describeWebhook(hook);
  }

  deleteWebhook(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const hook = this.webhookOr404(id);
    this.db.deleteWebhook(hook.id!);
    this.audit(actor, 'WEBHOOK_DELETED', hook.name);
    return { success: true };
  }

  async testWebhook(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const hook = this.webhookOr404(id);
    const dispatcher = this.deps.webhooks ?? new WebhookDispatcher(this.db);
    try {
      return await dispatcher.test(hook, actor.username);
    } finally {
      if (!this.deps.webhooks) dispatcher.stop();
    }
  }

  // ── automatic actions ─────────────────────────────────────────────────────

  automations() {
    return this.db.listAutomations().map(describeAutomation);
  }

  private automationOr404(id: number): Automation {
    const rule = this.db.getAutomation(id);
    if (!rule) throw new NotFoundError('Automatic action not found');
    return rule;
  }

  /** A rule from the form, checked; a user it names has to exist. */
  private cleanAutomation(input: AutomationInput, existing?: Automation): Automation {
    const rule = validateAutomation(input || {}, existing);
    if (rule.usernameFilter && rule.usernameFilter !== existing?.usernameFilter && !this.db.getUser(rule.usernameFilter)) {
      throw new BadRequestError(`There is no user "${rule.usernameFilter}"`);
    }
    return rule;
  }

  createAutomation(actor: Actor, input: AutomationInput) {
    this.requireAdmin(actor);
    const rule = this.cleanAutomation(input);
    const id = this.db.createAutomation(rule);
    this.audit(actor, 'AUTOMATION_CREATED', rule.name);
    return describeAutomation(this.db.getAutomation(id)!);
  }

  updateAutomation(actor: Actor, id: number, input: AutomationInput) {
    this.requireAdmin(actor);
    const before = this.automationOr404(id);
    const rule = this.cleanAutomation(input, before);
    this.db.updateAutomation(id, rule);
    // a rule switched (back) on, or put on a schedule, does not run at once because of an old date
    if (rule.trigger !== before.trigger || (rule.enabled && !before.enabled)) this.db.restartAutomationClock(id);
    this.audit(actor, 'AUTOMATION_UPDATED', rule.name);
    return describeAutomation(this.db.getAutomation(id)!);
  }

  deleteAutomation(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const rule = this.automationOr404(id);
    this.db.deleteAutomation(id);
    // not AUTOMATION_DELETED: that is a file an action has deleted
    this.audit(actor, 'AUTOMATION_REMOVED', rule.name);
    return { success: true };
  }

  /** The files a scheduled rule (not saved yet, perhaps) would delete or move now. */
  async previewAutomation(actor: Actor, input: AutomationInput) {
    this.requireAdmin(actor);
    const rule = this.cleanAutomation({ name: 'Preview', ...input });
    return this.withAutomations(engine => engine.preview(rule));
  }

  async runAutomation(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const rule = this.automationOr404(id);
    this.audit(actor, 'AUTOMATION_STARTED', rule.name);
    return this.withAutomations(engine => engine.run(rule));
  }

  private async withAutomations<T>(use: (engine: AutomationEngine) => Promise<T>): Promise<T> {
    const engine = this.deps.automations ?? new AutomationEngine(this.db);
    try {
      return await use(engine);
    } finally {
      if (!this.deps.automations) await engine.stop();
    }
  }

  // ── share links (admins see and can revoke everyone's) ────────────────────

  shares(actor: Actor, urlFor?: (token: string) => string) {
    const viewer = this.isViewer(actor);
    // the link token grants access to the files: never shown to read-only users
    return this.db.listShares().map(share => viewer
      ? { ...describeShare({ ...share, token: '' }), token: undefined, url: undefined }
      : describeShare(share, urlFor?.(share.token)));
  }

  revokeShare(actor: Actor, id: number) {
    this.requireAdmin(actor);
    const share = this.db.getShare(id);
    if (!share) throw new NotFoundError('Link not found');
    this.db.revokeShare(share.id!);
    this.audit(actor, 'SHARE_REVOKED', `${share.owner}:${share.virtualPath}`);
    return { success: true };
  }

  /** sshHostKeyFingerprint is the RSA key's; sshHostKeys lists every key the SFTP listeners show. */
  serverIdentity() { return { sshHostKeyFingerprint: hostKeyFingerprint(), sshHostKeys: sshHostKeyInfo(this.db) }; }

  // ── the signed-in user's own sign-in (allowed for read-only users too) ────

  apiTokens(actor: Actor) { return this.db.listApiTokens(actor.username); }

  createApiToken(actor: Actor, name: unknown, expiresInDays?: unknown) {
    const { token, info } = createApiToken(this.db, actor.username, name, expiresInDays);
    this.audit(actor, 'API_TOKEN_CREATED', info.name);
    return { ...info, token };
  }

  revokeApiToken(actor: Actor, id: number) {
    const token = this.db.listApiTokens(actor.username).find(t => t.id === id);
    if (!token) throw new NotFoundError('Token not found');
    this.db.deleteApiToken(token.id);
    this.deps.tokenRevoked?.(); // a live connection opened with it ends now
    this.audit(actor, 'API_TOKEN_REVOKED', token.name);
    return { success: true };
  }

  beginTotpSetup(actor: Actor) { return beginTotpSetup(this.db, actor.username); }

  /** The recovery codes, or null when the code is wrong. Throws TotpAlreadyEnabledError when it is on already. */
  enableTotp(actor: Actor, code: unknown): string[] | null {
    const codes = confirmTotpSetup(this.db, actor.username, code);
    if (!codes) return null;
    this.audit(actor, actor.channel === 'web' ? '2FA_ENABLED' : 'GUI_2FA_ENABLED', 'Two-factor sign-in enabled');
    return codes;
  }

  /** `ip`: where the request came from; guessing codes with a stolen session counts like a failed sign-in. */
  disableTotp(actor: Actor, code: unknown, ip?: string): boolean {
    const guard = getLoginGuard(this.db);
    if (ip && guard.isBanned(ip)) throw new ServiceError(TOO_MANY_ATTEMPTS, 429);
    if (!disableTotp(this.db, actor.username, code)) {
      if (ip) guard.recordFailure(ip, 'two-factor sign-in', actor.username);
      return false;
    }
    this.audit(actor, actor.channel === 'web' ? '2FA_DISABLED' : 'GUI_2FA_DISABLED', 'Two-factor sign-in disabled');
    return true;
  }

  /** New recovery codes (the old ones stop working), or null when the code is wrong. */
  renewRecoveryCodes(actor: Actor, code: unknown, ip?: string): string[] | null {
    const guard = getLoginGuard(this.db);
    if (ip && guard.isBanned(ip)) throw new ServiceError(TOO_MANY_ATTEMPTS, 429);
    const codes = renewRecoveryCodes(this.db, actor.username, code);
    if (!codes) {
      if (ip) guard.recordFailure(ip, 'two-factor sign-in', actor.username);
      return null;
    }
    this.audit(actor, actor.channel === 'web' ? '2FA_RECOVERY_CODES' : 'GUI_2FA_RECOVERY_CODES', 'New two-factor recovery codes');
    return codes;
  }

  /** The signed-in user as the GUI shows them. */
  currentUser(actor: Actor) {
    const user = this.db.getUser(actor.username);
    return {
      username: user?.username, id: user?.id, totpEnabled: !!user?.totpEnabled, guiRole: guiRoleFrom(user?.guiRole),
      ...(user?.totpEnabled ? { recoveryCodesLeft: user.recoveryCodes?.length ?? 0, twoFactorRequired: twoFactorRequired(this.db, user) } : {}),
    };
  }

  // ── listeners ─────────────────────────────────────────────────────────────

  listeners() { return this.db.getAllListeners(); }

  listener(id: number) {
    const listener = this.db.getListener(id);
    if (!listener) throw new NotFoundError('Listener not found');
    return listener;
  }

  /** Protocol listeners with whether each is running (the front ends add their own web GUI row). */
  listenerStatuses() {
    return this.db.getAllListeners().map(listener => ({ listener, running: this.deps.serverManager.isListenerRunning(listener.id!) }));
  }

  listenerStatus(id: number) {
    return { listener: this.db.getListener(id), running: this.deps.serverManager.isListenerRunning(id) };
  }

  /** May this process start listeners (not while the Windows service runs them)? */
  private get runsListeners(): boolean {
    return !this.deps.serverManager?.isManagedElsewhere;
  }

  /** A new listener; an enabled one starts at once. */
  createListener(actor: Actor, input: ListenerInput): Promise<Listener & { id: number }> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'LISTENER_CREATE', async () => {
      const { name, protocol, bindingIp, port, enabled, tlsMode } = input || {};
      const listener: Listener = { name, protocol, bindingIp, port, enabled, tlsMode };
      const id = this.db.createListener(listener);
      this.audit(actor, 'LISTENER_CREATED', `Created ${protocol} listener '${name}' on ${bindingIp}:${port}`, true, id);
      if (enabled && this.runsListeners) await this.deps.serverManager.startListener(id);
      return { ...listener, id };
    });
  }

  /** Save a listener's settings and apply them: restart it, stop it (disabled) or start it (enabled). */
  updateListener(actor: Actor, id: number, input: Partial<ListenerInput>): Promise<void> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'LISTENER_UPDATE', async () => {
      const existing = this.listener(id);
      const { name, bindingIp, port, enabled, tlsMode } = input || {};
      this.db.updateListener(id, { name, bindingIp, port, enabled, tlsMode });
      this.audit(actor, 'LISTENER_UPDATED', `Updated listener '${existing.name}'`, true, id);
      const manager = this.deps.serverManager;
      const nowEnabled = this.db.getListener(id)?.enabled ?? enabled;
      if (manager.isListenerRunning(id)) {
        if (nowEnabled) await manager.restartListener(id);
        else await manager.stopListener(id);
      } else if (nowEnabled && this.runsListeners) {
        await manager.startListener(id);
      }
    });
  }

  deleteListener(actor: Actor, id: number): Promise<void> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'LISTENER_DELETE', async () => {
      const listener = this.listener(id);
      if (this.deps.serverManager.isListenerRunning(id)) await this.deps.serverManager.stopListener(id);
      this.db.deleteListener(id);
      this.audit(actor, 'LISTENER_DELETED', `Deleted listener '${listener.name}'`, true, id);
    });
  }

  private listenerControl(actor: Actor, id: number, action: 'START' | 'STOP' | 'RESTART', verb: string, run: () => Promise<void>): Promise<void> {
    this.requireAdmin(actor);
    return this.attempt(actor, `LISTENER_${action}`, async () => {
      const listener = this.db.getListener(id);
      await run();
      this.audit(actor, `LISTENER_${action === 'STOP' ? 'STOPPED' : `${action}ED`}`, `${verb} listener '${listener?.name ?? id}'`, true, id);
    });
  }

  startListener(actor: Actor, id: number) {
    return this.listenerControl(actor, id, 'START', 'Started', () => this.deps.serverManager.startListener(id));
  }

  stopListener(actor: Actor, id: number) {
    return this.listenerControl(actor, id, 'STOP', 'Stopped', () => this.deps.serverManager.stopListener(id));
  }

  restartListener(actor: Actor, id: number) {
    return this.listenerControl(actor, id, 'RESTART', 'Restarted', () => this.deps.serverManager.restartListener(id));
  }

  // ── users ─────────────────────────────────────────────────────────────────

  users() { return this.db.getAllUsers().map(u => publicUser(u)); }

  /** Password hashes and TOTP secrets never leave the service. */
  user(username: string) {
    const user = this.db.getUser(username);
    if (!user) throw new NotFoundError('User not found');
    return publicUser(user);
  }

  async userUsage(username: string) {
    const user = this.db.getUser(username);
    if (!user) throw new NotFoundError('User not found');
    return getQuotaManager(this.db).usage(user);
  }

  userListeners(userId: number) { return this.db.getUserListeners(userId); }

  virtualPaths(userId: number) { return this.db.getVirtualPaths(userId); }

  permission(userId: number, listenerId: number) { return this.db.getPermission(userId, listenerId) ?? null; }

  createUser(actor: Actor, input: UserInput): Promise<{ id: number; user: Omit<User, 'password'> }> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'USER_CREATE', () => {
      const i = input || {};
      const user: User = {
        username: i.username as string,
        password: i.password || '', // DatabaseManager.createUser hashes it
        passwordEnabled: i.passwordEnabled as boolean,
        publicKey: cleanAuthorizedKeys(i.publicKey),
        guiEnabled: i.guiEnabled as boolean,
        mustChangePassword: !!i.mustChangePassword,
        portalEnabled: !!i.portalEnabled,
        allowedIps: cleanAllowedIps(i.allowedIps),
        quotaBytes: quotaFromMegabytes(i.quotaMb),
        uploadLimitKBps: limitFromForm(i.uploadLimitKBps),
        downloadLimitKBps: limitFromForm(i.downloadLimitKBps),
        authSource: i.authSource === 'ldap' ? 'ldap' : 'local',
        guiRole: guiRoleFrom(i.guiRole),
        disabled: i.disabled === true,
        expiresAt: cleanExpiry(i.expiresAt),
      };
      const id = this.db.createUser(user);
      this.audit(actor, 'USER_CREATED', `Created user '${user.username}'`);
      const { password: _omit, ...safeUser } = user;
      return { id, user: safeUser };
    });
  }

  /**
   * Edit a user. A new password ends all their sign-ins, revoked GUI access
   * their GUI sessions (never the session making the change), and their SFTP /
   * FTP sessions end when their credentials or access change.
   */
  updateUser(actor: Actor, username: string, input: UserInput, access?: Partial<UserAccess>): Promise<void> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'USER_UPDATE', () => {
      const user = this.userOr404(username);
      const i = input || {};
      const updates: Partial<User> = {
        passwordEnabled: i.passwordEnabled,
        guiEnabled: i.guiEnabled,
        mustChangePassword: i.mustChangePassword,
        portalEnabled: i.portalEnabled,
      };
      if (i.password) updates.password = i.password; // DatabaseManager.updateUser hashes it
      if (i.publicKey !== undefined) updates.publicKey = cleanAuthorizedKeys(i.publicKey);
      if (i.allowedIps !== undefined) updates.allowedIps = cleanAllowedIps(i.allowedIps);
      if (i.authSource !== undefined) updates.authSource = i.authSource === 'ldap' ? 'ldap' : 'local';
      if (i.disabled !== undefined) updates.disabled = i.disabled === true;
      if (i.expiresAt !== undefined) updates.expiresAt = cleanExpiry(i.expiresAt);
      if (i.guiRole !== undefined) updates.guiRole = guiRoleFrom(i.guiRole);
      if (i.uploadLimitKBps !== undefined) updates.uploadLimitKBps = limitFromForm(i.uploadLimitKBps);
      if (i.downloadLimitKBps !== undefined) updates.downloadLimitKBps = limitFromForm(i.downloadLimitKBps);
      if (i.quotaMb !== undefined) {
        updates.quotaBytes = quotaFromMegabytes(i.quotaMb);
        getQuotaManager(this.db).invalidate(username);
      }
      // admins may reset (turn off) two-factor sign-in, never set secrets or turn it on
      if (i.totpEnabled === false) updates.totpEnabled = false;

      const defined = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined)) as Partial<User>;
      // never demote / lock out the last administrator
      assertAdminRemains(this.db, username, defined);
      this.accessChange([username], () => {
        this.db.updateUser(username, defined);
        // the Edit User dialog sends the user's subscriptions, folders and permissions too
        if (access && Array.isArray(access.listeners) && Array.isArray(access.virtualPaths)) {
          this.db.replaceUserAccess(user.id!, access.listeners, access.virtualPaths, Array.isArray(access.permissions) ? access.permissions : []);
        }
      });
      if (!accountActive({ ...user, ...defined })) this.deps.endSignIns(username);
      else if (defined.password) this.deps.endSignIns(username, actor.sessionId);
      else if (defined.guiEnabled === false) this.deps.endGuiSessions(username, actor.sessionId);
      this.audit(actor, 'USER_UPDATED', `Updated user '${username}'`);
    });
  }

  deleteUser(actor: Actor, username: string): Promise<void> {
    this.requireAdmin(actor);
    return this.attempt(actor, 'USER_DELETE', () => {
      assertAdminRemains(this.db, username, 'delete');
      this.accessChange([username], () => this.db.deleteUser(username));
      this.deps.endSignIns(username);
      this.audit(actor, 'USER_DELETED', `Deleted user '${username}'`);
    });
  }

  subscriptions(username: string) { return this.db.getUserListeners(this.userOr404(username).id!); }

  subscribe(actor: Actor, username: string, listenerId: number) {
    this.requireAdmin(actor);
    const user = this.userOr404(username);
    this.accessChange([username], () => this.db.subscribeUserToListener(user.id!, listenerId));
    this.audit(actor, 'USER_SUBSCRIBED', `${username} → listener ${listenerId}`, true, listenerId);
    return { success: true };
  }

  unsubscribe(actor: Actor, username: string, listenerId: number) {
    this.requireAdmin(actor);
    const user = this.userOr404(username);
    this.accessChange([username], () => this.db.unsubscribeUserFromListener(user.id!, listenerId));
    this.audit(actor, 'USER_UNSUBSCRIBED', `${username} → listener ${listenerId}`, true, listenerId);
    return { success: true };
  }

  userVirtualPaths(username: string) { return this.db.getVirtualPaths(this.userOr404(username).id!); }

  addVirtualPath(actor: Actor, username: string, input: Omit<VirtualPath, 'userId'>) {
    this.requireAdmin(actor);
    const user = this.userOr404(username);
    const virtualPath: VirtualPath = { ...(input || {}), userId: user.id! };
    this.accessChange([username], () => this.db.addVirtualPath(virtualPath));
    this.audit(actor, 'VIRTUAL_PATH_ADDED', `${username}:${virtualPath.virtualPath}`);
    return { success: true };
  }

  /** Only a folder of the named user. */
  deleteVirtualPath(actor: Actor, username: string, id: number) {
    this.requireAdmin(actor);
    const owner = this.db.getUser(username);
    const vp = owner ? this.db.getVirtualPaths(owner.id!).find(v => v.id === id) : undefined;
    if (!owner || !vp) throw new NotFoundError('Virtual path not found');
    this.accessChange([owner.username], () => this.db.deleteVirtualPath(id));
    this.audit(actor, 'VIRTUAL_PATH_REMOVED', `${username}:${vp.virtualPath}`);
    return { success: true };
  }

  // ── SFTP / FTP sessions ───────────────────────────────────────────────────

  activeSessions() { return this.deps.serverManager.getActiveSessions(); }

  /** false: no such session. */
  disconnectSession(actor: Actor, sessionId: string): boolean {
    this.requireAdmin(actor);
    const ended = this.deps.serverManager.disconnectSession(sessionId);
    this.audit(actor, 'SESSION_DISCONNECTED', `/sessions/${sessionId}`, ended);
    return ended;
  }

  // ── activity log ──────────────────────────────────────────────────────────

  recentActivities(listenerId?: number, limit?: number) { return this.db.getRecentActivities(listenerId, limit); }

  /** Entries that match a filter (see activity-export.ts), newest first. */
  findActivities(filter: Record<string, unknown> | undefined, limit: number) { return this.db.findActivities(activityFilter(filter), limit); }

  /** The matching entries as CSV, in pieces. Taking the log out of the server is itself logged. */
  exportActivities(actor: Actor, filter: Record<string, unknown> | undefined): AsyncGenerator<string> {
    const wanted = activityFilter(filter);
    this.audit(actor, 'ACTIVITY_LOG_EXPORTED', describeFilter(wanted));
    return activityCsv(this.db, wanted);
  }

  activityCount() { return this.db.getActivityCount(); }

  oldActivityCount(retentionDays?: number) {
    const days = Number.isFinite(retentionDays) ? retentionDays! : parseInt(this.db.getAllSettings().logRetentionDays || '30');
    return this.db.getOldLogsStats(days);
  }

  /** Clearing the log is itself logged (who, what, how much), so it leaves a trace. */
  clearActivities(actor: Actor, beforeDate?: string): { count: number } {
    this.requireAdmin(actor);
    const count = beforeDate ? this.db.clearActivitiesByDate(beforeDate) : this.db.clearAllActivities();
    this.audit(actor, 'ACTIVITY_LOG_CLEARED', `${beforeDate ? `before ${beforeDate}` : 'all'}: ${entries(count)}`);
    return { count };
  }

  cleanupOldActivities(actor: Actor): { count: number } {
    this.requireAdmin(actor);
    const count = this.db.cleanupOldActivities();
    this.audit(actor, 'ACTIVITY_LOG_CLEARED', `older than the retention period: ${entries(count)}`);
    return { count };
  }

  // ── settings (secrets such as the LDAP bind password are never returned) ─

  settings() { return publicSettings(this.db.getAllSettings()); }

  setting(key: string) { return SECRET_SETTINGS.has(key) ? undefined : this.db.getSetting(key); }

  /** Only plain GUI settings; security settings have their own validated methods. */
  setSetting(actor: Actor, key: string, value: unknown) {
    this.requireAdmin(actor);
    if (value === undefined || value === null) throw new BadRequestError('value is required');
    const problem = validateSetting(String(key), String(value));
    if (problem) throw new Error(problem);
    // turning it on without having it would shut the administrator out of this very page
    const me = this.db.getUser(actor.username);
    if (key === 'requireTwoFactor' && value !== 'off' && me && !me.totpEnabled) {
      throw new BadRequestError('Set up two-factor sign-in for your own account first (Two-factor, at the top)');
    }
    this.db.setSetting(key, String(value));
    this.deps.settingChanged?.(key);
    this.audit(actor, 'SETTING_UPDATED', `${key}=${value}`);
    return { success: true };
  }

  // ── users' files (admins browse and download them) ────────────────────────

  private async resolveFor(username: string, virtualPath: string) {
    const user = this.userOr404(username);
    const resolved = await resolveUserPathAsync(this.db.getEffectiveVirtualPaths(user.id!), virtualPath);
    if (!resolved) throw new ForbiddenError('No access to this path');
    return resolved;
  }

  /** A folder of a user's files. Entries that vanish or link out of the mapped folder are left out. */
  async browse(username: string, virtualPath: string): Promise<{ files: FileEntry[]; currentPath: string }> {
    if (!username) throw new BadRequestError('Username is required');
    const resolved = await this.resolveFor(username, virtualPath || '/');
    const localPath = resolved.localPath;

    const cloud = cloudTarget(this.db, localPath);
    if (cloud) {
      const listed = await cloud.backend.list(cloud.key).catch((err: unknown) => {
        if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return null;
        throw err;
      });
      if (!listed) throw new NotFoundError('Path not found');
      return { files: listed.map(e => ({ name: e.name, type: e.isDir ? 'directory' : 'file', size: e.size, modified: e.mtime })), currentPath: virtualPath };
    }

    const stat = await fs.promises.stat(localPath).catch(() => null);
    if (!stat) throw new NotFoundError('Path not found');
    if (!stat.isDirectory()) throw new BadRequestError('Path is not a directory');

    const root = path.resolve(resolved.virtualPath.localPath);
    const files: FileEntry[] = [];
    for (const name of await fs.promises.readdir(localPath)) {
      const fileStat = await statListedEntry(root, path.join(localPath, name));
      if (fileStat) files.push({ name, type: fileStat.isDirectory() ? 'directory' : 'file', size: fileStat.size, modified: fileStat.mtime });
    }
    return { files, currentPath: virtualPath };
  }

  /**
   * Where a user's file is, for downloading. Read-only users may not download
   * users' files. The caller records the download once it is delivered.
   */
  async downloadTarget(actor: Actor, username: string, filePath: string): Promise<DownloadTarget> {
    this.requireAdmin(actor);
    if (!username || !filePath) throw new BadRequestError('username and path are required');
    const resolved = await this.resolveFor(username, filePath);
    const cloud = cloudTarget(this.db, resolved.localPath);
    if (cloud) {
      const entry = await cloud.backend.stat(cloud.key);
      if (!entry) throw new NotFoundError('File not found');
      if (entry.isDir) throw new BadRequestError('Path is a directory');
      return { kind: 'cloud', backend: cloud.backend, key: cloud.key, entry, name: entry.name };
    }
    const stat = await fs.promises.stat(resolved.localPath).catch(() => null);
    if (!stat) throw new NotFoundError('File not found');
    if (stat.isDirectory()) throw new BadRequestError('Path is a directory');
    return { kind: 'local', localPath: resolved.localPath, name: path.basename(resolved.localPath) };
  }
}
