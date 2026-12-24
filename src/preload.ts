import { contextBridge, ipcRenderer } from 'electron';

const INVOKE_CHANNELS = [
  'authenticate-user', 'get-initial-password', 'get-authenticated-user', 'logout',
  'create-user', 'get-user', 'get-all-users', 'update-user', 'delete-user',
  'get-user-listeners', 'get-virtual-paths', 'get-permission', 'get-user-usage',
  'get-user-subscriptions', 'add-user-subscription', 'remove-user-subscription',
  'get-user-virtual-paths', 'add-user-virtual-path', 'remove-user-virtual-path',
  'create-listener', 'get-listener', 'get-all-listeners', 'update-listener', 'delete-listener',
  'start-listener', 'stop-listener', 'get-listener-status', 'get-all-listener-statuses',
  'get-active-sessions', 'disconnect-session',
  'get-activity', 'clear-activity',
  'get-recent-activities', 'get-activity-count',
  'clear-activities-by-date', 'clear-all-activities', 'cleanup-old-activities',
  'get-old-logs-stats', 'export-activity-log',
  'get-setting', 'set-setting', 'get-all-settings',
  'browse-files', 'download-file', 'select-directory',
  'start-web-server', 'stop-web-server', 'get-web-server-status',
  'get-service-status', 'install-service', 'uninstall-service', 'start-service', 'stop-service', 'restart-service',
  'set-first-login-password', 'get-server-identity', 'get-shares', 'revoke-share',
  'totp-setup', 'totp-enable', 'totp-disable', 'totp-recovery-codes', 'finish-login',
  'get-ip-bans', 'unban-ip', 'get-security-settings', 'set-security-settings',
  'get-ldap-settings', 'set-ldap-settings', 'test-ldap',
  'get-app-info', 'check-for-update', 'open-external',
  'export-backup', 'import-backup', 'get-backup-schedule', 'set-backup-schedule', 'run-backup-now',
  'get-api-tokens', 'create-api-token', 'revoke-api-token',
  'get-trash', 'set-trash-settings', 'restore-trash-item', 'purge-trash-item', 'empty-trash',
  'get-audit-settings', 'set-audit-settings', 'test-syslog',
  'get-acme', 'set-acme', 'issue-acme-certificate',
  'get-email-settings', 'set-email-settings', 'test-email',
  'get-oidc-settings', 'set-oidc-settings',
  'get-groups', 'get-group', 'get-group-memberships', 'create-group', 'update-group', 'delete-group',
  'get-automations', 'create-automation', 'update-automation', 'delete-automation', 'preview-automation', 'run-automation',
  'get-webhooks', 'create-webhook', 'update-webhook', 'delete-webhook', 'test-webhook',
  'get-storage-connections', 'create-storage-connection', 'update-storage-connection', 'delete-storage-connection', 'test-storage-connection',
];

const EVENT_CHANNELS = ['activity', 'activity-update', 'listener-started', 'listener-stopped'];

const api = {
  /** lets the pages tell the desktop app from the browser GUI */
  desktop: true,
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!INVOKE_CHANNELS.includes(channel)) {
      return Promise.reject(new Error(`Blocked IPC channel: ${channel}`));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel: string, callback: (event: null, ...args: unknown[]) => void): void {
    if (!EVENT_CHANNELS.includes(channel)) return;
    ipcRenderer.on(channel, (_e, ...args) => callback(null, ...args));
  },
  removeAllListeners(channel: string): void {
    if (EVENT_CHANNELS.includes(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  },
};

// The pages run without Node.js (contextIsolation + sandbox): this allow-listed
// bridge is all they get. (Not exposed as `ipcRenderer`: contextBridge globals
// are non-configurable, so the pages' own `const ipcRenderer` would not parse.)
contextBridge.exposeInMainWorld('api', api);
