/**
 * The admin REST API (/api/...): thin routes over the admin service
 * (admin-service.ts), which the desktop app uses too, so the rules and the
 * audit trail live there. Sign-in, sign-out and password changes stay in
 * web-server.ts with the sessions; every route here runs after requireAuth.
 */
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import express, { Request, Response } from 'express';
import logger from './logger';
import { shareUrl } from './shares';
import { BackupPassphraseError } from './backup';
import { sendCloudFile } from './cloud-storage';
import { callbackUrl } from './oidc';
import { Actor, AdminService } from './admin-service';
import { BadRequestError, NotFoundError, ServiceError, errorMessage } from './service-errors';
import './express-types';

/** What the routes need to know about the web server they run in. */
export interface AdminApiHost {
  isHttps(): boolean;
  port(): number;
}

/** The signed-in user making this (already authenticated) request. */
function actorOf(req: Request): Actor {
  const session = req.session!;
  return { username: session.username, channel: 'web', sessionId: session.viaToken ? undefined : req.cookies?.sessionId };
}

/**
 * A route over the admin service: the handler's result is sent as JSON
 * (unless it answered itself), a ServiceError with its status, anything else
 * with `errorStatus`.
 */
function run(handler: (req: Request, actor: Actor, res: Response) => unknown, status = 200, errorStatus = 400) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await handler(req, actorOf(req), res);
      if (!res.headersSent) res.status(status).json(result);
    } catch (error) {
      if (errorStatus >= 500 && !(error instanceof ServiceError)) logger.error(`${req.method} ${req.path} failed:`, error);
      if (res.headersSent) return;
      const code = error instanceof ServiceError ? error.status : errorStatus;
      res.status(code).json({ error: errorMessage(error), ...(error instanceof ServiceError ? error.extra : {}) });
    }
  };
}

const id = (req: Request, name = 'id') => parseInt(req.params[name]);

export function registerAdminApi(api: express.Application, admin: AdminService, server: AdminApiHost): void {
  // Brute-force protection
  api.get('/api/security/bans', run(() => admin.listBans()));
  api.delete('/api/security/bans/:ip', run((req, actor) => admin.unban(actor, req.params.ip)));
  api.get('/api/security/settings', run(() => admin.guardSettings()));
  api.put('/api/security/settings', run((req, actor) => admin.saveGuardSettings(actor, req.body)));

  // Directory (LDAP / Active Directory) sign-in
  api.get('/api/ldap', run(() => admin.ldapSettings()));
  api.put('/api/ldap', run((req, actor) => admin.saveLdapSettings(actor, req.body)));
  api.post('/api/ldap/test', run((req, actor) => admin.testLdap(actor, req.body?.username || undefined)));

  // Cloud storage connections (S3 / Azure Blob) for cloud virtual paths
  api.get('/api/storage', run(() => admin.storageConnections()));
  api.post('/api/storage', run((req, actor) => admin.createStorage(actor, req.body), 201));
  api.put('/api/storage/:id', run((req, actor) => admin.updateStorage(actor, id(req), req.body)));
  api.delete('/api/storage/:id', run((req, actor) => admin.deleteStorage(actor, id(req))));
  api.post('/api/storage/test', run((req, actor) => {
    const { id: connectionId, ...input } = req.body || {};
    return admin.testStorage(actor, input, connectionId);
  }));

  // Version and deployment (prefills the GitHub forms in Help & feedback)
  api.get('/api/app-info', run(() => admin.appInfo()));

  // Update notifications
  api.get('/api/update', run(req => admin.checkForUpdate(req.query.force === '1')));

  // Configuration backup (GET plain; POST with an optional passphrase, kept out of URLs)
  const sendBackup = (req: Request, res: Response, actor: Actor, passphrase?: string) => {
    const bundle = admin.exportBackup(actor, passphrase);
    admin.audit(actor, 'BACKUP_DOWNLOADED', passphrase ? 'configuration backup (encrypted)' : 'configuration backup');
    res.attachment(`slightsftp-backup-${bundle.createdAt.slice(0, 10)}.json`);
    res.json(bundle);
  };
  api.get('/api/backup', run((req, actor, res) => sendBackup(req, res, actor)));
  api.post('/api/backup', run((req, actor, res) => sendBackup(req, res, actor, typeof req.body?.passphrase === 'string' ? req.body.passphrase : '')));
  api.post('/api/backup/restore', run(async (req, actor) => {
    // body: the bundle itself, or { bundle, passphrase } for an encrypted one
    const wrapped = req.body && typeof req.body.bundle === 'object' && req.body.bundle !== null;
    try {
      return await admin.restoreBackup(actor, wrapped ? req.body.bundle : req.body, wrapped ? req.body.passphrase : undefined);
    } catch (error) {
      if (error instanceof BackupPassphraseError) throw new ServiceError(errorMessage(error), 400, { passphraseRequired: true });
      throw error;
    }
  }));

  // Scheduled backups to a folder on the server
  api.get('/api/backup/schedule', run(() => admin.backupSchedule()));
  api.put('/api/backup/schedule', run((req, actor) => admin.saveBackupSchedule(actor, req.body)));
  api.post('/api/backup/schedule/run', run((req, actor) => {
    try {
      return admin.runBackupNow(actor);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(`Backup failed: ${errorMessage(error)}`, 500);
    }
  }));

  // Recycle bin
  api.get('/api/trash', run(() => admin.trash()));
  api.put('/api/trash/settings', run((req, actor) => admin.saveTrashSettings(actor, req.body)));
  api.post('/api/trash/:id/restore', run((req, actor) => admin.restoreTrashItem(actor, id(req))));
  api.delete('/api/trash/:id', run((req, actor) => admin.purgeTrashItem(actor, id(req))));
  api.delete('/api/trash', run((req, actor) => admin.emptyTrash(actor)));

  // Audit export (syslog forwarding, upload checksums)
  api.get('/api/audit/settings', run(() => admin.auditSettings()));
  api.put('/api/audit/settings', run((req, actor) => admin.saveAuditSettings(actor, req.body)));
  api.post('/api/audit/test-syslog', run((req, actor) => admin.testSyslog(actor)));

  // ── single sign-on (OpenID Connect) ──
  api.get('/api/oidc', run(req => {
    const settings = admin.oidcSettings();
    return { ...settings, redirectUri: callbackUrl(settings, req) };
  }));
  api.put('/api/oidc', run((req, actor) => {
    const saved = admin.saveOidcSettings(actor, req.body);
    return { ...saved, redirectUri: callbackUrl(saved, req) };
  }));

  // ── email notifications ──
  api.get('/api/email', run((req, actor) => admin.emailSettings(actor)));
  api.put('/api/email', run((req, actor) => admin.saveEmailSettings(actor, req.body)));
  api.post('/api/email/test', run((req, actor) => admin.testEmail(actor, req.body)));

  // ── Let's Encrypt certificates ──
  api.get('/api/acme', run(() => admin.acme()));
  api.put('/api/acme', run((req, actor) => admin.saveAcme(actor, req.body)));
  api.post('/api/acme/issue', run((req, actor) => admin.issueAcmeCertificate(actor)));

  // ── user groups ──
  api.get('/api/groups', run(() => admin.groups()));
  api.get('/api/groups/memberships', run(() => admin.groupMemberships()));
  api.get('/api/groups/:id', run(req => admin.group(id(req))));
  api.post('/api/groups', run((req, actor) => admin.createGroup(actor, req.body), 201));
  api.put('/api/groups/:id', run((req, actor) => admin.updateGroup(actor, id(req), req.body)));
  api.delete('/api/groups/:id', run((req, actor) => admin.deleteGroup(actor, id(req))));

  // ── webhooks (read-only users see only each URL's host) ──
  api.get('/api/webhooks', run((req, actor) => admin.webhooks(actor)));
  api.post('/api/webhooks', run((req, actor) => admin.createWebhook(actor, req.body), 201));
  api.put('/api/webhooks/:id', run((req, actor) => admin.updateWebhook(actor, id(req), req.body)));
  api.delete('/api/webhooks/:id', run((req, actor) => admin.deleteWebhook(actor, id(req))));
  api.post('/api/webhooks/:id/test', run((req, actor) => admin.testWebhook(actor, id(req))));

  // ── automatic actions ──
  api.get('/api/automations', run(() => admin.automations()));
  api.post('/api/automations', run((req, actor) => admin.createAutomation(actor, req.body), 201));
  api.post('/api/automations/preview', run((req, actor) => admin.previewAutomation(actor, req.body)));
  api.put('/api/automations/:id', run((req, actor) => admin.updateAutomation(actor, id(req), req.body)));
  api.delete('/api/automations/:id', run((req, actor) => admin.deleteAutomation(actor, id(req))));
  api.post('/api/automations/:id/run', run((req, actor) => admin.runAutomation(actor, id(req))));

  // Share links (admins see and can revoke everyone's)
  api.get('/api/shares', run((req, actor) => admin.shares(actor, token => shareUrl(req, token))));
  api.delete('/api/shares/:id', run((req, actor) => admin.revokeShare(actor, id(req))));

  api.get('/api/server-identity', run(() => admin.serverIdentity()));

  // Personal access tokens (for the signed-in user)
  api.get('/api/tokens', run((req, actor) => admin.apiTokens(actor)));
  api.post('/api/tokens', run((req, actor) => admin.createApiToken(actor, req.body?.name, req.body?.expiresInDays), 201));
  api.delete('/api/tokens/:id', run((req, actor) => admin.revokeApiToken(actor, id(req))));

  // Two-factor sign-in for the signed-in admin
  api.post('/api/2fa/setup', run((req, actor) => admin.beginTotpSetup(actor)));
  api.post('/api/2fa/enable', run((req, actor) => {
    const recoveryCodes = admin.enableTotp(actor, req.body?.code);
    if (!recoveryCodes) throw new BadRequestError('That code is not valid. Check the time on your phone and try again.');
    return { success: true, recoveryCodes };
  }));
  api.post('/api/2fa/disable', run((req, actor) => {
    if (!admin.disableTotp(actor, req.body?.code, req.ip)) throw new BadRequestError('Invalid two-factor code');
    return { success: true };
  }));

  api.post('/api/2fa/recovery-codes', run((req, actor) => {
    const recoveryCodes = admin.renewRecoveryCodes(actor, req.body?.code, req.ip);
    if (!recoveryCodes) throw new BadRequestError('Invalid two-factor code');
    return { recoveryCodes };
  }));

  // The signed-in user
  api.get('/api/user', run((req, actor) => {
    const { id: _id, ...user } = admin.currentUser(actor);
    return user;
  }));

  // Listeners
  api.get('/api/listeners', run(() => admin.listeners()));
  api.post('/api/listeners', run((req, actor) => admin.createListener(actor, req.body)));
  api.put('/api/listeners/:id', run(async (req, actor) => { await admin.updateListener(actor, id(req), req.body); return { success: true }; }));
  api.delete('/api/listeners/:id', run(async (req, actor) => { await admin.deleteListener(actor, id(req)); return { success: true }; }));
  api.post('/api/listeners/:id/start', run(async (req, actor) => { await admin.startListener(actor, id(req)); return { success: true }; }));
  api.post('/api/listeners/:id/stop', run(async (req, actor) => { await admin.stopListener(actor, id(req)); return { success: true }; }));
  api.post('/api/listeners/:id/restart', run(async (req, actor) => { await admin.restartListener(actor, id(req)); return { success: true }; }));

  // Listener statuses, with this web GUI as a special listener
  api.get('/api/listener-statuses', run(() => [
    ...admin.listenerStatuses(),
    {
      listener: { id: -1, name: 'Web GUI Server', protocol: server.isHttps() ? 'HTTPS' : 'HTTP', port: server.port(), bindingIp: '0.0.0.0', enabled: true, maxConnections: 100 },
      running: true,
    },
  ]));
  api.get('/api/listeners/:id', run(req => admin.listener(id(req))));

  // Users
  api.get('/api/users', run(() => admin.users()));
  api.get('/api/users/:username', run(req => admin.user(req.params.username)));
  api.get('/api/users/:username/usage', run(req => admin.userUsage(req.params.username)));
  api.post('/api/users', run(async (req, actor) => {
    const { id: userId, user } = await admin.createUser(actor, req.body);
    return { ...user, id: userId };
  }));
  api.put('/api/users/:username', run(async (req, actor) => {
    const { listeners, virtualPaths, permissions, ...input } = req.body || {};
    await admin.updateUser(actor, req.params.username, input, { listeners, virtualPaths, permissions });
    return { success: true };
  }));
  api.delete('/api/users/:username', run(async (req, actor) => { await admin.deleteUser(actor, req.params.username); return { success: true }; }));

  // Subscriptions and virtual paths
  api.get('/api/users/:username/subscriptions', run(req => admin.subscriptions(req.params.username)));
  api.post('/api/users/:username/subscriptions', run((req, actor) => admin.subscribe(actor, req.params.username, req.body?.listenerId)));
  api.delete('/api/users/:username/subscriptions/:listenerId', run((req, actor) => admin.unsubscribe(actor, req.params.username, id(req, 'listenerId'))));
  api.get('/api/users/:username/virtual-paths', run(req => admin.userVirtualPaths(req.params.username)));
  api.post('/api/users/:username/virtual-paths', run((req, actor) => admin.addVirtualPath(actor, req.params.username, req.body)));
  api.delete('/api/users/:username/virtual-paths/:id', run((req, actor) => admin.deleteVirtualPath(actor, req.params.username, id(req))));

  // Lookups by user id (used by the GUI "Edit User" dialog)
  api.get('/api/users/id/:userId/listeners', run(req => admin.userListeners(id(req, 'userId'))));
  api.get('/api/users/id/:userId/virtual-paths', run(req => admin.virtualPaths(id(req, 'userId'))));
  api.get('/api/users/id/:userId/permissions/:listenerId', run(req => admin.permission(id(req, 'userId'), id(req, 'listenerId'))));

  // Activity log (clearing it is itself logged)
  api.get('/api/activity', run(req => {
    const requested = parseInt(String(req.query.limit ?? '100'), 10);
    return admin.findActivities(req.query, Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 100);
  }));
  api.get('/api/activity/export', run(async (req, actor, res) => {
    const csv = admin.exportActivities(actor, req.query); // a filter that is not valid is answered as an error
    res.type('text/csv').set('Content-Disposition', `attachment; filename="activity-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    await pipeline(Readable.from(csv), res);
  }));
  api.delete('/api/activity', run((req, actor) => ({ success: true, ...admin.clearActivities(actor, req.body?.beforeDate || undefined) })));
  api.get('/api/activity/count', run(() => ({ count: admin.activityCount() })));
  api.get('/api/activity/old-stats', run(req => ({ count: admin.oldActivityCount(req.query.retentionDays ? parseInt(String(req.query.retentionDays)) : undefined) })));
  api.post('/api/activity/cleanup', run((req, actor) => ({ success: true, ...admin.cleanupOldActivities(actor) })));

  // Settings (secrets such as the LDAP bind password are never returned)
  api.get('/api/settings', run(() => admin.settings()));
  api.get('/api/settings/:key', run(req => ({ key: req.params.key, value: admin.setting(req.params.key) ?? null })));
  api.put('/api/settings/:key', run((req, actor) => admin.setSetting(actor, req.params.key, req.body?.value)));

  // Active SFTP / FTP sessions
  api.get('/api/sessions', run(() => admin.activeSessions()));
  api.delete('/api/sessions/:sessionId', run((req, actor) => {
    if (!admin.disconnectSession(actor, req.params.sessionId)) throw new NotFoundError('Session not found');
    return { success: true };
  }));

  // Users' files
  api.get('/api/files/browse', run(req => admin.browse(req.query.username as string, (req.query.path as string) || '/'), 200, 500));
  api.get('/api/files/download', run(async (req, actor, res) => {
    const username = req.query.username as string;
    const filePath = req.query.path as string;
    const target = await admin.downloadTarget(actor, username, filePath);
    admin.audit(actor, 'FILE_DOWNLOAD', `${username}:${filePath}`);
    if (target.kind === 'cloud') await sendCloudFile(res, target.backend, target.key, target.entry, null);
    else await new Promise<void>((resolve, reject) => res.download(target.localPath, target.name, err => (err ? reject(err) : resolve())));
  }, 200, 500));
}
