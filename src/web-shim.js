// Browser stand-in for the desktop app's IPC bridge.
//
// The web GUI runs the same renderer.js and login.html as the Electron app.
// WebServer inlines this script ahead of them (see injectWebAPI in
// web-server.ts), so `ipcRenderer.invoke(channel, ...args)` becomes the
// matching REST call, with the Electron argument order. Server push events
// (activity, listener status) arrive over a WebSocket.
//
// Plain browser JavaScript: it never runs in Node.

// When the sign-in ends (logout, expiry, password changed elsewhere, user
// deleted), go back to the login page instead of failing every refresh.
(function () {
  const nativeFetch = window.fetch.bind(window);
  let leaving = false;
  window.fetch = async (input, init) => {
    const response = await nativeFetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || '';
    if (response.status === 401 && location.pathname !== '/login' && /^(\/|https?:\/\/[^/]+\/)api\//.test(url) && !/\/api\/(login|logout)\b/.test(url)) {
      if (!leaving) {
        leaving = true;
        location.href = '/login';
      }
      return new Promise(() => {}); // the page is going away; callers never see an error
    }
    return response;
  };
})();

/** One REST call: the JSON answer, or an Error with the server's message. */
async function api(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin'
  });
  const data = await response.json().catch(() => null);
  // the administrator now requires two-factor sign-in: it is set up on the sign-in page
  if (response.status === 403 && data && data.requireTwoFactorSetup && location.pathname !== '/login') location.href = '/login';
  if (!response.ok) throw new Error((data && data.error) || `Request failed: ${method} ${url}`);
  return data;
}

const enc = encodeURIComponent;

/** Offer a download of something already in the page. */
function saveBlob(blob, filename, revokeAfterMs) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), revokeAfterMs);
}

const desktopOnly = async () => { throw new Error('Manage the Windows service from the desktop app'); };

// Electron IPC channel → REST call
/** Filters that are set, as a query string. */
const activityQuery = (filter) => new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();

const channelMap = {
  // ── sign-in ──
  // desktop only: the server never sends the generated password to a browser
  'get-initial-password': async () => null,
  'authenticate-user': async (username, password, totp) => {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, totp }),
      credentials: 'same-origin'
    });
    if (!response.ok) {
      const error = await response.json();
      return { success: false, error: error.error || 'Login failed', requireTotp: !!error.requireTotp };
    }
    // no redirect here: the login page decides what comes next
    return { success: true, ...(await response.json()) };
  },
  'login': (data) => api('POST', '/api/login', data),
  'logout': async () => {
    const result = await api('POST', '/api/logout');
    // Electron closes the window on logout; in a browser go back to the login page
    window.location.href = '/login';
    return result;
  },
  'set-first-login-password': async (newPassword) => {
    const response = await fetch('/api/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword }),
      credentials: 'same-origin'
    });
    const result = await response.json().catch(() => ({}));
    return response.ok ? { ...result, success: true } : { success: false, error: result.error || 'Password change failed' };
  },
  'get-authenticated-user': () => api('GET', '/api/user'),

  // ── listeners ──
  'get-listeners': () => api('GET', '/api/listeners'),
  'get-all-listeners': () => api('GET', '/api/listeners'),
  'get-listener': (id) => api('GET', `/api/listeners/${id}`),
  'create-listener': (data) => api('POST', '/api/listeners', data),
  'update-listener': (idOrData, updates) => {
    // Electron signature is (id, updates); also accept a single object with an id
    const id = typeof idOrData === 'object' ? idOrData.id : idOrData;
    return api('PUT', `/api/listeners/${id}`, typeof idOrData === 'object' ? idOrData : updates);
  },
  'delete-listener': (id) => api('DELETE', `/api/listeners/${id}`),
  'start-listener': (id) => api('POST', `/api/listeners/${id}/start`),
  'stop-listener': (id) => api('POST', `/api/listeners/${id}/stop`),
  'restart-listener': (id) => api('POST', `/api/listeners/${id}/restart`),
  'get-all-listener-statuses': () => api('GET', '/api/listener-statuses'),
  'get-listener-status': async (id) => {
    const statuses = await api('GET', '/api/listener-statuses');
    const status = statuses.find(s => s.listener.id === id);
    return { running: !!(status && status.running), listener: status && status.listener };
  },

  // ── users ──
  'get-users': () => api('GET', '/api/users'),
  'get-all-users': () => api('GET', '/api/users'),
  'get-user': (username) => api('GET', `/api/users/${enc(username)}`),
  'get-user-usage': (username) => api('GET', `/api/users/${enc(username)}/usage`),
  'create-user': (data) => api('POST', '/api/users', data),
  'update-user': (usernameOrData, updates, listeners, virtualPaths, permissions) => {
    // Electron signature is (username, updates, listeners, virtualPaths, permissions)
    const isObject = typeof usernameOrData === 'object';
    const username = isObject ? usernameOrData.username : usernameOrData;
    return api('PUT', `/api/users/${enc(username)}`, isObject ? usernameOrData : { ...updates, listeners, virtualPaths, permissions });
  },
  'delete-user': (username) => api('DELETE', `/api/users/${enc(username)}`),
  'get-user-subscriptions': (username) => api('GET', `/api/users/${enc(username)}/subscriptions`),
  'subscribe-user': (data) => api('POST', `/api/users/${enc(data.username)}/subscriptions`, { listenerId: data.listenerId }),
  'unsubscribe-user': (data) => api('DELETE', `/api/users/${enc(data.username)}/subscriptions/${data.listenerId}`),
  'get-user-virtual-paths': (username) => api('GET', `/api/users/${enc(username)}/virtual-paths`),
  'add-virtual-path': (data) => api('POST', `/api/users/${enc(data.username)}/virtual-paths`, data.virtualPath),
  'remove-virtual-path': (data) => api('DELETE', `/api/users/${enc(data.username)}/virtual-paths/${data.index}`),
  'get-user-listeners': (userId) => api('GET', `/api/users/id/${userId}/listeners`),
  'get-virtual-paths': (userId) => api('GET', `/api/users/id/${userId}/virtual-paths`),
  'get-permission': (userId, listenerId) => api('GET', `/api/users/id/${userId}/permissions/${listenerId}`),

  // ── user groups ──
  'get-groups': () => api('GET', '/api/groups'),
  'get-group': (id) => api('GET', `/api/groups/${id}`),
  'get-group-memberships': () => api('GET', '/api/groups/memberships'),
  'create-group': (group) => api('POST', '/api/groups', group),
  'update-group': (id, group) => api('PUT', `/api/groups/${id}`, group),
  'delete-group': (id) => api('DELETE', `/api/groups/${id}`),

  // ── activity log ──
  'get-activities': (limit) => api('GET', limit ? `/api/activity?limit=${limit}` : '/api/activity'),
  'get-recent-activities': (listenerId, limit, filter) => api('GET', `/api/activity?${activityQuery({ limit, ...filter })}`),
  'clear-activities': (beforeDate) => api('DELETE', '/api/activity', { beforeDate }),
  'get-activity-count': async () => (await api('GET', '/api/activity/count')).count,
  'clear-all-activities': () => api('DELETE', '/api/activity', {}),
  'clear-activities-by-date': (beforeDate) => api('DELETE', '/api/activity', { beforeDate }),
  'get-old-logs-stats': (retentionDays) => api('GET', `/api/activity/old-stats?retentionDays=${enc(retentionDays)}`),
  'cleanup-old-activities': () => api('POST', '/api/activity/cleanup'),
  'export-activity-log': async (filter) => {
    // the server sends the file: a log of any size, not only what the page has loaded
    const link = document.createElement('a');
    link.href = `/api/activity/export?${activityQuery(filter || {})}`;
    link.download = '';
    document.body.appendChild(link);
    link.click();
    link.remove();
    return { success: true, started: true };
  },

  // ── SFTP / FTP sessions ──
  'get-active-sessions': () => api('GET', '/api/sessions'),
  'disconnect-session': (sessionId) => api('DELETE', `/api/sessions/${sessionId}`),

  // ── the web GUI itself (this page is served by it, so it is running) ──
  'get-web-server-status': async () => ({ running: true, port: window.location.port || 3000, https: window.location.protocol === 'https:' }),
  'start-web-server': async () => ({ success: true, message: 'Already running' }),
  'stop-web-server': async () => ({ success: false, error: 'Cannot stop web server from web interface' }),

  // The Windows service is managed from the desktop app only (this page may be served by it)
  'get-service-status': async () => ({ state: 'unsupported', webPort: Number(window.location.port) || 3000, url: null }),
  'install-service': desktopOnly,
  'uninstall-service': desktopOnly,
  'start-service': desktopOnly,
  'stop-service': desktopOnly,
  'restart-service': desktopOnly,

  // ── users' files ──
  'browse-files': (username, path) => api('GET', `/api/files/browse?username=${enc(username)}&path=${enc(path)}`),
  'download-file': async (username, filePath) => {
    const url = `/api/files/download?username=${enc(username)}&path=${enc(filePath)}`;
    const response = await fetch(url, { method: 'HEAD' });
    if (!response.ok) throw new Error('Failed to download file');
    const link = document.createElement('a');
    link.href = url;
    link.download = filePath.split('/').pop();
    document.body.appendChild(link);
    link.click();
    link.remove();
    return { success: true, savedPath: 'your browser downloads folder' };
  },
  'select-directory': async () => {
    // No native folder picker in a browser: ask for a server-side path instead
    const value = window.prompt('Enter the server-side folder path:');
    return value ? value.trim() : null;
  },

  // ── security ──
  'get-server-identity': () => api('GET', '/api/server-identity'),
  'get-shares': () => api('GET', '/api/shares'),
  'revoke-share': (id) => api('DELETE', `/api/shares/${id}`),
  'get-ip-bans': () => api('GET', '/api/security/bans'),
  'unban-ip': (ip) => api('DELETE', `/api/security/bans/${enc(ip)}`),
  'get-security-settings': () => api('GET', '/api/security/settings'),
  'set-security-settings': (settings) => api('PUT', '/api/security/settings', settings),
  'totp-setup': () => api('POST', '/api/2fa/setup'),
  'totp-enable': (code) => api('POST', '/api/2fa/enable', { code }),
  'totp-recovery-codes': (code) => api('POST', '/api/2fa/recovery-codes', { code }),
  // desktop only: here the session goes on as soon as two-factor sign-in is set up
  'finish-login': async () => ({ success: true }),
  'totp-disable': (code) => api('POST', '/api/2fa/disable', { code }),
  'get-api-tokens': () => api('GET', '/api/tokens'),
  'create-api-token': (name, expiresInDays) => api('POST', '/api/tokens', { name, expiresInDays }),
  'revoke-api-token': (id) => api('DELETE', `/api/tokens/${id}`),
  'get-ldap-settings': () => api('GET', '/api/ldap'),
  'set-ldap-settings': (settings) => api('PUT', '/api/ldap', settings),
  'test-ldap': (username) => api('POST', '/api/ldap/test', { username }),
  'get-oidc-settings': () => api('GET', '/api/oidc'),
  'set-oidc-settings': (settings) => api('PUT', '/api/oidc', settings),
  'get-acme': () => api('GET', '/api/acme'),
  'set-acme': (settings) => api('PUT', '/api/acme', settings),
  'issue-acme-certificate': () => api('POST', '/api/acme/issue'),

  // ── audit, notifications ──
  'get-audit-settings': () => api('GET', '/api/audit/settings'),
  'set-audit-settings': (settings) => api('PUT', '/api/audit/settings', settings),
  'test-syslog': () => api('POST', '/api/audit/test-syslog'),
  'get-email-settings': () => api('GET', '/api/email'),
  'set-email-settings': (settings) => api('PUT', '/api/email', settings),
  'test-email': (settings) => api('POST', '/api/email/test', settings),
  'get-automations': () => api('GET', '/api/automations'),
  'create-automation': (rule) => api('POST', '/api/automations', rule),
  'update-automation': (id, rule) => api('PUT', `/api/automations/${id}`, rule),
  'delete-automation': (id) => api('DELETE', `/api/automations/${id}`),
  'preview-automation': (rule) => api('POST', '/api/automations/preview', rule),
  'run-automation': (id) => api('POST', `/api/automations/${id}/run`),
  'get-webhooks': () => api('GET', '/api/webhooks'),
  'create-webhook': (hook) => api('POST', '/api/webhooks', hook),
  'update-webhook': (id, hook) => api('PUT', `/api/webhooks/${id}`, hook),
  'delete-webhook': (id) => api('DELETE', `/api/webhooks/${id}`),
  'test-webhook': (id) => api('POST', `/api/webhooks/${id}/test`),

  // ── recycle bin ──
  'get-trash': () => api('GET', '/api/trash'),
  'set-trash-settings': (settings) => api('PUT', '/api/trash/settings', settings),
  'restore-trash-item': (id) => api('POST', `/api/trash/${id}/restore`),
  'purge-trash-item': (id) => api('DELETE', `/api/trash/${id}`),
  'empty-trash': () => api('DELETE', '/api/trash'),

  // ── backup ──
  'export-backup': async (passphrase) => {
    const bundle = await api('POST', '/api/backup', { passphrase: passphrase || '' });
    saveBlob(new Blob([JSON.stringify(bundle)], { type: 'application/json' }), `slightsftp-backup-${String(bundle.createdAt || '').slice(0, 10)}.json`, 10000);
    return { success: true, encrypted: !!passphrase };
  },
  'import-backup': (passphrase) => new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return resolve({ cancelled: true });
      try {
        resolve(await api('POST', '/api/backup/restore', { bundle: JSON.parse(await file.text()), passphrase: passphrase || '' }));
      } catch (err) { reject(err); }
    };
    input.click();
  }),
  'get-backup-schedule': () => api('GET', '/api/backup/schedule'),
  'set-backup-schedule': (schedule) => api('PUT', '/api/backup/schedule', schedule),
  'run-backup-now': () => api('POST', '/api/backup/schedule/run'),

  // ── settings, storage, updates ──
  'get-all-settings': () => api('GET', '/api/settings'),
  'get-setting': async (key) => (await api('GET', `/api/settings/${enc(key)}`)).value,
  'set-setting': (key, value) => api('PUT', `/api/settings/${enc(key)}`, { value }),
  'get-storage-connections': () => api('GET', '/api/storage'),
  'create-storage-connection': (input) => api('POST', '/api/storage', input),
  'update-storage-connection': (id, input) => api('PUT', `/api/storage/${id}`, input),
  'delete-storage-connection': (id) => api('DELETE', `/api/storage/${id}`),
  'test-storage-connection': (input, id) => api('POST', '/api/storage/test', { ...input, id }),
  'get-app-info': () => api('GET', '/api/app-info'),
  'check-for-update': () => api('GET', '/api/update'),
  'open-external': async (url) => { window.open(url, '_blank', 'noopener'); return true; },
};

window.ipcRenderer = {
  async invoke(channel, ...args) {
    if (Object.prototype.hasOwnProperty.call(channelMap, channel)) {
      return channelMap[channel](...args);
    }
    throw new Error(`Unknown IPC channel: ${channel}`);
  },

  /** Server push events over a WebSocket (see connectEvents). */
  on(channel, callback) {
    if (!window.wsHandlers) window.wsHandlers = {};
    (window.wsHandlers[channel] = window.wsHandlers[channel] || []).push(callback);
    if (!window.wsConnection) connectEvents();
  }
};

/** Connect, and again 5 s after the connection is lost. The handlers stay registered. */
function connectEvents() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  window.wsConnection = new WebSocket(protocol + '//' + window.location.host);

  window.wsConnection.onmessage = (event) => {
    const message = JSON.parse(event.data);
    ((window.wsHandlers || {})[message.type] || []).forEach(handler => handler(null, message.data));
  };

  window.wsConnection.onerror = (error) => {
    console.warn('WebSocket error:', error);
  };

  window.wsConnection.onclose = () => {
    console.debug('WebSocket connection closed');
    setTimeout(connectEvents, 5000);
  };
}

// No native dialogs in a browser
if (typeof window.electron === 'undefined') {
  window.electron = {
    dialog: {
      showOpenDialog: async () => {
        alert('File browser not available in web version. Please type the path manually.');
        return { canceled: true, filePaths: [] };
      }
    }
  };
}
