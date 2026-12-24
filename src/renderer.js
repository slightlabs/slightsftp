// Desktop: the preload bridge (window.api); browser GUI: the REST shim
// injected by web-server.ts. Pages never get Node.js access.
const ipcRenderer = (window.api && window.api.desktop) ? window.api : (window.ipcRenderer || window.require('electron').ipcRenderer);

let currentEditingUser = null;
let currentUserVirtualPaths = [];
let currentFileBrowserUser = null;
let currentFileBrowserPath = '/';
let authenticatedUser = null;
let sessionsRefreshInterval = null;
let dashboardRefreshInterval = null;

// Activity chart data (15 minutes of data, one point per 1 second = 900 data points)
let activityChartData = [];
let lastChartActivityId = null; // newest activity id already counted in the chart
let activityChartInterval = null;
const CHART_DATA_POINTS = 900; // 15 minutes at 1 second intervals
const CHART_UPDATE_INTERVAL = 1000; // 1 second

// Escape untrusted text (usernames, file names, paths from FTP/SFTP clients) before
// it goes into innerHTML: injected markup would run as script in the admin GUI.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// "FTP", "FTPS (TLS required)", "SFTP", ...
function protocolLabel(listener) {
  if (listener.protocol !== 'FTP' || !listener.tlsMode || listener.tlsMode === 'none') return listener.protocol;
  return listener.tlsMode === 'required' ? 'FTPS (TLS required)' : 'FTP / FTPS (TLS optional)';
}

// Encode a value as a JS literal for use inside an inline onclick="..." attribute
function jsArg(value) {
  return escapeHtml(JSON.stringify(value));
}

/** Read-only GUI users: say so up front (the server refuses their changes). */
function showReadOnlyBanner(readOnly) {
  let banner = document.getElementById('readOnlyBanner');
  if (!readOnly) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'readOnlyBanner';
    banner.setAttribute('role', 'status');
    banner.style.cssText = 'background:var(--warn-soft);color:var(--warn);padding:8px 16px;text-align:center;';
    banner.textContent = 'Read-only account: you can look around, but changes, file downloads and backups are not available.';
    document.body.prepend(banner);
  }
}

// Load authenticated user on startup
async function loadAuthenticatedUser() {
  try {
    console.log('Loading authenticated user...');
    authenticatedUser = await ipcRenderer.invoke('get-authenticated-user');
    console.log('Authenticated user:', authenticatedUser);
    
    const userElement = document.getElementById('currentUser');
    if (userElement) {
      if (authenticatedUser) {
        userElement.textContent = authenticatedUser.username;
        showReadOnlyBanner(authenticatedUser.guiRole === 'viewer');
      } else {
        userElement.textContent = 'Unknown';
      }
    } else {
      console.error('currentUser element not found');
    }
  } catch (error) {
    console.error('Error loading authenticated user:', error);
    const userElement = document.getElementById('currentUser');
    if (userElement) {
      userElement.textContent = 'Error';
    }
  }
}

// Electron wraps errors thrown by IPC handlers: "Error invoking remote method 'x': Error: message"
function errorText(err) {
  return String(err && err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/** The SFTP host keys to show: named by kind when there are several. */
function hostKeyList(identity) {
  const keys = identity?.sshHostKeys || [];
  if (keys.length > 1) return keys.map(k => ({ name: k.type === 'ssh-ed25519' ? 'Ed25519' : k.type === 'ssh-rsa' ? 'RSA' : k.type, fingerprint: k.fingerprint }));
  const only = keys[0]?.fingerprint || identity?.sshHostKeyFingerprint;
  return only ? [{ name: '', fingerprint: only }] : [];
}

// Two-factor sign-in for the signed-in user
async function showTwoFactorModal() {
  const me = await ipcRenderer.invoke('get-authenticated-user');
  document.getElementById('twoFactorOff').style.display = me && me.totpEnabled ? 'none' : 'block';
  document.getElementById('twoFactorOn').style.display = me && me.totpEnabled ? 'block' : 'none';
  document.getElementById('twoFactorSetup').style.display = 'none';
  document.getElementById('twoFactorCodes').style.display = 'none';
  document.getElementById('twoFactorDisableCode').value = '';
  if (me && me.totpEnabled) {
    const left = Number(me.recoveryCodesLeft) || 0;
    document.getElementById('twoFactorCodesLeft').textContent = left
      ? `${left} recovery code${left === 1 ? '' : 's'} left.`
      : 'You have no recovery codes. Create some, so that losing your phone does not lock you out.';
    const off = document.getElementById('twoFactorOffBtn');
    off.disabled = !!me.twoFactorRequired;
    off.title = me.twoFactorRequired ? 'Your administrator requires two-factor sign-in' : '';
  }
  showModal('twoFactorModal');
}

async function beginTwoFactorSetup() {
  try {
    const setup = await ipcRenderer.invoke('totp-setup');
    // the SVG is generated by the server's QR encoder (trusted markup)
    document.getElementById('twoFactorQr').innerHTML = setup.qrSvg;
    document.getElementById('twoFactorSecret').textContent = setup.secret;
    document.getElementById('twoFactorCode').value = '';
    document.getElementById('twoFactorOff').style.display = 'none';
    document.getElementById('twoFactorSetup').style.display = 'block';
  } catch (err) {
    alert(`Could not start setup: ${errorText(err)}`);
  }
}

function showRecoveryCodes(codes) {
  for (const id of ['twoFactorOff', 'twoFactorSetup', 'twoFactorOn']) document.getElementById(id).style.display = 'none';
  document.getElementById('twoFactorCodeList').textContent = codes.join('\n');
  document.getElementById('twoFactorCodes').style.display = 'block';
}

async function copyRecoveryCodes() {
  try {
    await navigator.clipboard.writeText(document.getElementById('twoFactorCodeList').textContent);
    alert('Copied.');
  } catch {
    alert('Could not copy: select the codes and copy them by hand.');
  }
}

async function renewRecoveryCodes() {
  try {
    const { recoveryCodes } = await ipcRenderer.invoke('totp-recovery-codes', document.getElementById('twoFactorDisableCode').value.trim());
    showRecoveryCodes(recoveryCodes);
  } catch (err) {
    alert(errorText(err));
  }
}

async function confirmTwoFactorSetup() {
  try {
    const { recoveryCodes } = await ipcRenderer.invoke('totp-enable', document.getElementById('twoFactorCode').value.trim());
    alert('Two-factor sign-in is now on. You will need a code from your app next time you sign in.');
    showRecoveryCodes(recoveryCodes || []);
  } catch (err) {
    alert(errorText(err));
  }
}

async function disableTwoFactor() {
  try {
    await ipcRenderer.invoke('totp-disable', document.getElementById('twoFactorDisableCode').value.trim());
    alert('Two-factor sign-in is now off.');
    closeModal('twoFactorModal');
  } catch (err) {
    alert(errorText(err));
  }
}

// Help & feedback: the project's GitHub issue forms, with version and setup filled in
async function showHelpModal() {
  showModal('helpModal');
  try {
    const info = await ipcRenderer.invoke('get-app-info');
    const about = `${info.version} (${info.deployment}, ${info.system})`;
    // parameter names are the field ids in .github/ISSUE_TEMPLATE/*.yml
    prefillForm('helpBug', { version: about, deployment: info.deployment });
    prefillForm('helpQuestion', { version: about });
    document.getElementById('helpInfo').textContent = `Bug reports and questions start with your version filled in: ${about}.`;
  } catch (err) {
    console.error('Could not read the version:', err); // the plain forms still work
  }
}

function prefillForm(linkId, fields) {
  const link = document.getElementById(linkId);
  const url = new URL(link.href);
  for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value);
  link.href = url.href;
}

// Browser GUI: plain links. Desktop app: its windows open nothing themselves, the system browser does.
document.getElementById('helpModal').addEventListener('click', (e) => {
  const link = /** @type {HTMLAnchorElement | null} */ (/** @type {Element} */ (e.target).closest('a[href]'));
  if (!link || isWebGuiMode()) return;
  e.preventDefault();
  ipcRenderer.invoke('open-external', link.href).catch(err => alert(`Could not open the browser: ${errorText(err)}`));
});

// Update notification banner
async function checkForUpdates() {
  try {
    const info = await ipcRenderer.invoke('check-for-update');
    if (!info || !info.updateAvailable || !info.url) return;
    document.getElementById('updateVersion').textContent = info.latestVersion;
    document.getElementById('updateCurrent').textContent = info.currentVersion;
    const link = document.getElementById('updateLink');
    link.href = info.url;
    link.onclick = (e) => {
      e.preventDefault();
      // desktop: open in the system browser; web: a normal new tab
      ipcRenderer.invoke('open-external', info.url).catch(() => window.open(info.url, '_blank', 'noopener'));
    };
    document.getElementById('updateBanner').style.display = 'block';
  } catch (err) {
    console.error('Update check failed:', err);
  }
}

// First-run setup wizard: shown once, when the admin is the only user
async function maybeShowSetupWizard() {
  try {
    const done = await ipcRenderer.invoke('get-setting', 'setupComplete');
    if (done === 'true') return;
    const users = await ipcRenderer.invoke('get-all-users');
    if (users.length > 1) return;
    showModal('setupWizard');
  } catch (err) {
    console.error('Setup wizard check failed:', err);
  }
}

async function pickSetupFolder() {
  const folder = await ipcRenderer.invoke('select-directory');
  if (folder) document.getElementById('setupFolder').value = folder;
}

async function skipSetup() {
  await ipcRenderer.invoke('set-setting', 'setupComplete', 'true');
  closeModal('setupWizard');
}

async function runSetup() {
  const folder = document.getElementById('setupFolder').value.trim();
  const username = document.getElementById('setupUser').value.trim();
  const password = document.getElementById('setupPassword').value;
  const write = document.getElementById('setupWrite').checked;
  if (!folder) return alert('Choose the folder to share.');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) return alert('Use letters, digits, dots, dashes or underscores for the username.');
  if (password.length < 8) return alert('The password needs at least 8 characters.');

  try {
    const findSftp = async () => (await ipcRenderer.invoke('get-all-listener-statuses'))
      .find(s => s.listener.protocol === 'SFTP' && s.listener.id > 0);
    let sftp = await findSftp();
    if (!sftp) {
      // e.g. a fresh headless install: create the default SFTP listener
      await ipcRenderer.invoke('create-listener', { name: 'SFTP', protocol: 'SFTP', bindingIp: '0.0.0.0', port: 2222, enabled: true, tlsMode: 'none' });
      sftp = await findSftp();
    }

    await ipcRenderer.invoke('create-user', {
      username, password, passwordEnabled: true, guiEnabled: false,
      portalEnabled: document.getElementById('setupPortal').checked
    });
    const user = await ipcRenderer.invoke('get-user', username);
    await ipcRenderer.invoke('update-user', username, {}, [sftp.listener.id], [{
      virtualPath: '/', localPath: folder, userId: user.id,
      canRead: true, canList: true, canWrite: write, canAppend: write,
      canDelete: write, canCreateDir: write, canRename: write, applyToSubdirs: true
    }], [{
      userId: user.id, listenerId: sftp.listener.id, canRead: true, canList: true,
      canCreate: write, canEdit: write, canAppend: write, canDelete: write, canCreateDir: write, canRename: write
    }]);
    if (!(await findSftp()).running) await ipcRenderer.invoke('start-listener', sftp.listener.id);

    const identity = await ipcRenderer.invoke('get-server-identity').catch(() => ({}));
    const host = (typeof location !== 'undefined' && location.hostname && location.protocol.startsWith('http')) ? location.hostname : 'this-computer';
    document.getElementById('setupDoneUser').textContent = username;
    document.getElementById('setupConnect').textContent =
      `sftp -P ${sftp.listener.port} ${username}@${host}\n\nor in FileZilla / WinSCP:\n  Host: ${host}   Port: ${sftp.listener.port}   Protocol: SFTP`;
    document.getElementById('setupFingerprint').textContent = hostKeyList(identity).map(k => k.fingerprint + (k.name ? ` (${k.name})` : '')).join(', ');
    // the file portal, when it was switched on and the address is known (web GUI)
    const portalLine = document.getElementById('setupPortalLine');
    if (portalLine) {
      const portalUrl = (typeof location !== 'undefined' && location.protocol.startsWith('http')) ? `${location.origin}/files` : '';
      portalLine.style.display = document.getElementById('setupPortal').checked && portalUrl ? 'block' : 'none';
      const link = document.getElementById('setupPortalUrl');
      link.textContent = portalUrl;
      link.href = portalUrl || '#';
    }
    document.getElementById('setupStep1').style.display = 'none';
    document.getElementById('setupStep2').style.display = 'block';
    await ipcRenderer.invoke('set-setting', 'setupComplete', 'true');
  } catch (err) {
    alert(`Setup failed: ${errorText(err)}`);
  }
}

function finishSetup() {
  closeModal('setupWizard');
  loadDashboard();
}

// Theme: system → dark → light
function toggleTheme() {
  const order = [undefined, 'dark', 'light'];
  const current = document.documentElement.dataset.theme;
  const next = order[(order.indexOf(current) + 1) % order.length];
  if (next) document.documentElement.dataset.theme = next;
  else delete document.documentElement.dataset.theme;
  try {
    if (next) localStorage.setItem('slightsftp-theme', next);
    else localStorage.removeItem('slightsftp-theme');
  } catch (e) { /* storage unavailable */ }
  const btn = document.getElementById('themeBtn');
  if (btn) btn.title = `Theme: ${next || 'follow system'}`;
  drawActivityChart(); // it is painted in the theme's colours
}

// Logout function
async function logout() {
  const confirmed = confirm('Are you sure you want to logout?');
  if (confirmed) {
    // stop polling first: once the session ends, a refresh would only fail
    [dashboardRefreshInterval, sessionsRefreshInterval, activityChartInterval].forEach(t => t && clearInterval(t));
    dashboardRefreshInterval = sessionsRefreshInterval = activityChartInterval = null;
    try {
      await ipcRenderer.invoke('logout');
    } catch (error) {
      console.error('Error during logout:', error);
    }
  }
}

/**
 * Make the text next to a checkbox toggle it, as users expect, for every
 * ".checkbox-group" (including ones rendered later) whose label has no "for".
 */
function enableCheckboxLabels(root) {
  root.addEventListener('click', (e) => {
    const label = e.target.closest && e.target.closest('.checkbox-group label');
    if (!label || label.htmlFor || label.querySelector('input')) return;
    const input = label.parentElement.querySelector('input[type="checkbox"], input[type="radio"]');
    if (input && !input.disabled) {
      input.click();
      e.preventDefault();
    }
  });
}

/** Jump links ("Brute-force protection · LDAP · …") above the long Security panel. */
function buildPanelNav(panelId) {
  const panel = document.getElementById(panelId);
  if (!panel || panel.querySelector('.panel-nav')) return;
  const headings = Array.from(panel.querySelectorAll(':scope > .card h2'));
  if (headings.length < 3) return;
  const nav = document.createElement('nav');
  nav.className = 'panel-nav';
  nav.setAttribute('aria-label', 'Sections');
  headings.forEach((h, i) => {
    const card = h.closest('.card');
    if (!card.id) card.id = `${panelId}-section-${i + 1}`;
    const link = document.createElement('a');
    link.href = `#${card.id}`;
    link.textContent = h.textContent.trim();
    link.addEventListener('click', (e) => {
      e.preventDefault();
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    nav.appendChild(link);
  });
  panel.insertBefore(nav, panel.firstChild);
}

// Initialize on page load
/** Whether a host name is this machine (an unencrypted page from here is not on the network). */
function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
}

/** Warn when the web GUI is used over plain HTTP from another machine. */
function showHttpWarning() {
  const banner = document.getElementById('httpWarning');
  if (!banner) return;
  banner.hidden = !(isWebGuiMode() && window.location.protocol === 'http:' && !isLoopbackHost(window.location.hostname));
}

window.addEventListener('DOMContentLoaded', () => {
  linkFormLabels(document);
  enableCheckboxLabels(document);
  setUpModals();
  setUpTabs('editUserForm');
  showHttpWarning();
  buildPanelNav('security');
  const guiBox = document.querySelector('#editUserForm [name="guiEnabled"]');
  if (guiBox) guiBox.addEventListener('change', syncGuiRoleField);
  loadAuthenticatedUser();
  maybeShowSetupWizard();
  checkForUpdates();
  initializeActivityChart();
  loadDashboard();
  
  // Set up WebSocket event listeners for real-time updates
  if (typeof ipcRenderer !== 'undefined' && ipcRenderer.on) {
    // Listen for activity updates
    ipcRenderer.on('activity', (event, activity) => {
      console.log('Received activity update:', activity);
      
      // Refresh dashboard to show new activity
      const currentPanel = document.querySelector('.panel.active');
      if (currentPanel && currentPanel.id === 'dashboard') {
        loadDashboard();
      }
      
      // Refresh activity log if on that tab
      if (currentPanel && currentPanel.id === 'activity') {
        loadActivityLog();
      }
    });
    
    // Listen for listener status changes
    ipcRenderer.on('listener-started', (event, listenerId) => {
      console.log('Listener started:', listenerId);
      const currentPanel = document.querySelector('.panel.active');
      if (currentPanel && (currentPanel.id === 'dashboard' || currentPanel.id === 'listeners')) {
        loadDashboard();
        loadListeners();
      }
    });
    
    ipcRenderer.on('listener-stopped', (event, listenerId) => {
      console.log('Listener stopped:', listenerId);
      const currentPanel = document.querySelector('.panel.active');
      if (currentPanel && (currentPanel.id === 'dashboard' || currentPanel.id === 'listeners')) {
        loadDashboard();
        loadListeners();
      }
    });
  }
});

// Navigation
document.querySelectorAll('.sidebar-item').forEach(item => {
  item.addEventListener('click', () => {
    const panelId = item.dataset.panel;
    
    // Update sidebar
    document.querySelectorAll('.sidebar-item').forEach(i => {
      i.classList.remove('active');
      i.removeAttribute('aria-current');
    });
    item.classList.add('active');
    item.setAttribute('aria-current', 'page');
    const heading = document.getElementById('panelTitle');
    if (heading) heading.textContent = item.textContent.trim();
    
    // Update panels
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    document.getElementById(panelId).classList.add('active');
    
    // Load panel data
    loadPanelData(panelId);
  });
});

function loadPanelData(panelId) {
  switch(panelId) {
    case 'dashboard':
      loadDashboard();
      // Auto-refresh dashboard every 5 seconds
      if (dashboardRefreshInterval) clearInterval(dashboardRefreshInterval);
      dashboardRefreshInterval = setInterval(loadDashboard, 5000);
      break;
    case 'listeners':
      loadListeners();
      if (dashboardRefreshInterval) clearInterval(dashboardRefreshInterval);
      break;
    case 'sessions':
      loadActiveSessions();
      break;
    case 'users':
      loadUsers();
      break;
    case 'files':
      loadFileBrowser();
      break;
    case 'activity':
      loadActivityLog();
      break;
    case 'shares':
      loadShares();
      break;
    case 'automations':
      loadAutomations();
      break;
    case 'webhooks':
      loadWebhooks();
      break;
    case 'storage':
      loadStorage();
      break;
    case 'security':
      loadSecurity();
      break;
    case 'trash':
      loadTrash();
      break;
  }
}

// Dashboard
async function loadDashboard() {
  const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
  const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 200);
  const allUsers = await ipcRenderer.invoke('get-all-users');
  const activeSessions = await ipcRenderer.invoke('get-active-sessions');
  
  // Filter activities to only show past 1 hour
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recentActivities = activities.filter(a => {
    const activityTime = new Date(a.timestamp + 'Z');
    return activityTime >= oneHourAgo;
  });
  
  const running = statuses.filter(s => s.running).length;
  const total = statuses.length;
  
  // Update system statistics
  document.getElementById('totalUsersCount').textContent = allUsers.length;
  document.getElementById('activeSessionsCount').textContent = activeSessions.length;
  
  // Calculate unique active users from sessions
  const uniqueActiveUsers = new Set(activeSessions.map(s => s.username)).size;
  document.getElementById('activeUsersCount').textContent = String(uniqueActiveUsers);
  
  document.getElementById('server-overview').innerHTML = `
    <div class="stat"><div class="stat-value">${total}</div> <div class="stat-label">Total Listeners</div></div>
    <div class="stat stat-ok"><div class="stat-value">${running}</div> <div class="stat-label">Running</div></div>
    <div class="stat"><div class="stat-value">${total - running}</div> <div class="stat-label">Stopped</div></div>
  `;
  
  const activeListeners = statuses.filter(s => s.running);
  const activeListenersHtml = activeListeners.length > 0
    ? activeListeners.map(s => `
        <div class="listener-card">
          <h3>${escapeHtml(s.listener.name)}</h3>
          <div class="listener-info">
            <div><strong>Protocol:</strong> ${escapeHtml(s.listener.protocol)}</div>
            <div><strong>Address:</strong> ${escapeHtml(s.listener.bindingIp)}:${escapeHtml(s.listener.port)}</div>
            <div><span class="status-indicator status-running"></span>Running</div>
          </div>
        </div>
      `).join('')
    : '<div class="empty-state">No active listeners</div>';
  
  document.getElementById('active-listeners').innerHTML = activeListenersHtml;
  
  displayActivities('dashboard-activity', recentActivities);
  renderLiveTransfers(activeSessions);
}

async function editWebGUIListener(id) {
  try {
    // A browser is served by this very server: it cannot restart it, and the port is
    // set where the server is started
    const inBrowser = isWebGuiMode();
    document.getElementById('webServerPortGroup').style.display = inBrowser ? 'none' : '';
    document.getElementById('webServerRestartNote').style.display = inBrowser ? 'none' : '';
    document.getElementById('webServerBrowserNote').style.display = inBrowser ? '' : 'none';

    // read everything before the dialog opens: a late answer would overwrite what is typed
    const [status, bindAddress] = await Promise.all([
      ipcRenderer.invoke('get-web-server-status'),
      ipcRenderer.invoke('get-setting', 'webBindAddress'),
    ]);
    const currentPort = status.port || 3000;
    
    // Get the port input element
    const portInput = document.getElementById('webServerPort');
    
    // Reset the input to ensure it's editable
    portInput.removeAttribute('readonly');
    portInput.removeAttribute('disabled');
    portInput.value = '';
    
    // Show the modal first
    document.getElementById('editWebPortModal').classList.add('active');
    
    // Set the current port in the form
    portInput.value = currentPort;
    document.getElementById('webServerHttps').checked = !!status.https;
    document.getElementById('webServerBind').value = bindAddress || '';
    
    // Focus and select the text after a short delay to ensure modal is visible
    setTimeout(() => {
      portInput.removeAttribute('readonly');
      portInput.removeAttribute('disabled');
      portInput.focus();
      portInput.select();
    }, 100);
  } catch (err) {
    alert(`Error opening port editor: ${err.message}`);
  }
}

// Listeners
let serverIdentity = null;

// ── Windows service (desktop app on Windows) ──────────────────────────────
const isWebGuiMode = () => !(window.api && window.api.desktop) && typeof require === 'undefined';

async function loadWebdavCard() {
  const box = document.getElementById('webdavEnabled');
  if (!box) return;
  const settings = await ipcRenderer.invoke('get-all-settings').catch(() => ({}));
  box.checked = settings.webdavEnabled === 'true';
}

async function setWebdav(enabled) {
  try {
    await ipcRenderer.invoke('set-setting', 'webdavEnabled', enabled ? 'true' : 'false');
  } catch (err) {
    alert(`Failed to change WebDAV: ${err.message}`);
    loadWebdavCard();
  }
}

async function loadServiceCard() {
  const card = document.getElementById('windows-service-card');
  if (!card) return;
  if (isWebGuiMode()) { card.hidden = true; return; }
  let s;
  try {
    s = await ipcRenderer.invoke('get-service-status');
  } catch {
    card.hidden = true;
    return;
  }
  if (!s || s.state === 'unsupported') { card.hidden = true; return; }
  card.hidden = false;
  const installed = s.state === 'running' || s.state === 'stopped';
  const running = s.state === 'running';
  card.innerHTML = installed ? `
    <h2>Windows service</h2>
    <div class="listener-info" id="serviceStatus">
      <div><span class="status-indicator ${running ? 'status-running' : 'status-stopped'}"></span>${running ? 'Running' : 'Stopped'} — starts with Windows, also when nobody is signed in</div>
      ${s.url ? `<div><strong>Web GUI:</strong> <a href="${escapeHtml(s.url)}" target="_blank" >${escapeHtml(s.url)}</a></div>` : `<div><strong>Web GUI port:</strong> ${escapeHtml(s.webPort)}</div>`}
    </div>
    <div class="note note-info">
      The service runs the listeners, the web GUI and scheduled backups, so the listeners below show as stopped in this app.
      Users, passwords and folders you change here apply to new sessions straight away; <strong>restart the service</strong> after changing listeners or server settings.
    </div>
    <div class="listener-actions">
      ${running
        ? `<button class="btn btn-warning" id="serviceRestartBtn" onclick="serviceAction('restart-service')">Restart service</button>
           <button class="btn btn-danger" id="serviceStopBtn" onclick="serviceAction('stop-service')">Stop service</button>`
        : `<button class="btn btn-success" id="serviceStartBtn" onclick="serviceAction('start-service')">Start service</button>`}
      <button class="btn" id="serviceRemoveBtn" onclick="uninstallService()">Remove service</button>
    </div>` : `
    <h2>Windows service</h2>
    <p style="margin-bottom: 10px;">Keep the server running when you sign out of Windows or close this app, and start it with Windows.
    The service runs the same listeners, users and settings, plus the web GUI on the port below.</p>
    <div class="form-group" style="max-width: 260px;">
      <label for="servicePort">Web GUI port for the service</label>
      <input type="number" id="servicePort" min="1" max="65535" value="${escapeHtml(s.webPort)}">
    </div>
    <div class="listener-actions">
      <button class="btn btn-primary" id="serviceInstallBtn" onclick="installService()">Install and start service</button>
    </div>`;
  if (s.error) card.insertAdjacentHTML('beforeend', `<p class="error-text">${escapeHtml(s.error)}</p>`);
}

async function installService() {
  const port = parseInt(document.getElementById('servicePort').value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    alert('Enter a port between 1 and 65535');
    return;
  }
  if (!confirm(`Install SLightSFTP as a Windows service?\n\nThe listeners move from this app to the service, and the web GUI runs on port ${port}. Transfers in progress may be interrupted.`)) return;
  const btn = document.getElementById('serviceInstallBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
  try {
    await ipcRenderer.invoke('install-service', port);
  } catch (err) {
    alert(`Could not install the service: ${err.message}`);
  }
  await loadListeners();
}

async function uninstallService() {
  if (!confirm('Remove the Windows service?\n\nThe server stops running in the background; this app runs the listeners again while it is open.')) return;
  try {
    await ipcRenderer.invoke('uninstall-service');
  } catch (err) {
    alert(`Could not remove the service: ${err.message}`);
  }
  await loadListeners();
}

async function serviceAction(channel) {
  if (channel === 'stop-service' && !confirm('Stop the Windows service? SFTP / FTP users are disconnected until it is started again.')) return;
  try {
    await ipcRenderer.invoke(channel);
  } catch (err) {
    alert(err.message);
  }
  await loadListeners();
}

async function loadListeners() {
  loadServiceCard();
  loadWebdavCard();
  const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
  if (!serverIdentity) {
    serverIdentity = await ipcRenderer.invoke('get-server-identity').catch(() => null);
  }
  const normalizedStatuses = Array.isArray(statuses) ? [...statuses] : [];

  // Backward-compatible fallback: if backend omits Web GUI status, show it in stopped state.
  const hasWebGuiStatus = normalizedStatuses.some(s => s?.listener?.id === -1);
  if (!hasWebGuiStatus) {
    normalizedStatuses.push({
      listener: {
        id: -1,
        name: 'Web GUI Server',
        protocol: 'HTTP',
        bindingIp: '0.0.0.0',
        port: 3000,
        enabled: true,
        maxConnections: 100
      },
      running: false
    });
  }
  
  // Check if we're in web mode
  const isWebMode = !(window.api && window.api.desktop) && typeof require === 'undefined';
  
  const listenersHtml = normalizedStatuses.map(s => {
    const isWebGUI = s.listener.id === -1;
    
    // Determine what buttons to show for Web GUI Server
    let webGuiButtons = '';
    if (isWebGUI) {
      if (isWebMode) {
        // In web mode: No stop button, just edit port
        webGuiButtons = `<button class="btn btn-warning" onclick="editWebGUIListener(${s.listener.id})">Edit</button>`;
      } else {
        // In Electron mode: Show start/stop buttons
        webGuiButtons = s.running 
          ? `<button class="btn btn-danger" onclick="stopWebGUIServer()">Stop</button>
             <button class="btn btn-warning" onclick="editWebGUIListener(${s.listener.id})">Edit</button>`
          : `<button class="btn btn-success" onclick="startWebGUIServer()">Start</button>
             <button class="btn btn-warning" onclick="editWebGUIListener(${s.listener.id})">Edit</button>`;
      }
    }
    
    const securityNote = isWebGUI ? `
      ${s.listener.protocol === 'HTTPS' ? `
      <div class="note note-ok">
        <strong>HTTPS enabled.</strong> Connections are encrypted. With the generated self-signed certificate browsers show a warning the first time; install your own certificate to avoid it.
      </div>` : `
      <div class="note note-warn">
        <strong>Security Note:</strong> The web server uses HTTP, so passwords travel unencrypted. Turn on HTTPS with <em>Edit → Use HTTPS</em>.
      </div>`}
      <div class="note">
        <p style="margin: 0 0 6px 0;"><strong>About Web GUI:</strong></p>
        <ul style="margin: 0; padding-left: 18px;">
          <li>Allows remote management through a web browser</li>
          <li>Only users with GUI access enabled can login</li>
          <li>All actions are logged to the activity log</li>
          <li>Sign-ins last 24 hours (the file portal: 12 hours)</li>
        </ul>
      </div>
    ` : '';
    
    return `
      <div class="listener-card">
        <h3>${escapeHtml(s.listener.name)}</h3>
        <div class="listener-info">
          <div><strong>Protocol:</strong> ${escapeHtml(protocolLabel(s.listener))}</div>
          <div><strong>Address:</strong> ${escapeHtml(s.listener.bindingIp)}:${escapeHtml(s.listener.port)}</div>
          ${!isWebGUI ? `<div><strong>Enabled:</strong> ${s.listener.enabled ? 'Yes' : 'No'}</div>` : ''}
          ${s.listener.protocol === 'SFTP' ? hostKeyList(serverIdentity).map(k => `<div title="Give this to users so their SFTP client can verify the server"><strong>Host key${k.name ? ` (${escapeHtml(k.name)})` : ''}:</strong> <code style="font-size: 11px;">${escapeHtml(k.fingerprint)}</code></div>`).join('') : ''}
          <div>
            <span class="status-indicator ${s.running ? 'status-running' : 'status-stopped'}"></span>
            ${s.running ? 'Running' : 'Stopped'}
          </div>
          ${isWebGUI && s.running ? (() => {
            const url = `${s.listener.protocol === 'HTTPS' ? 'https' : 'http'}://localhost:${s.listener.port}`;
            return `<div><strong>URL:</strong> <a href="${escapeHtml(url)}" target="_blank" >${escapeHtml(url)}</a></div>`;
          })() : ''}
        </div>
        ${securityNote}
        <div class="listener-actions">
          ${isWebGUI ? webGuiButtons : `
            ${s.running 
              ? `<button class="btn btn-danger" onclick="stopListener(${s.listener.id})">Stop</button>`
              : `<button class="btn btn-success" onclick="startListener(${s.listener.id})">Start</button>`
            }
            <button class="btn btn-warning" onclick="editListener(${s.listener.id})">Edit</button>
            <button class="btn btn-danger" onclick="deleteListener(${s.listener.id})">Delete</button>
          `}
        </div>
      </div>
    `;
  }).join('');
  
  document.getElementById('listeners-list').innerHTML = listenersHtml || '<div class="empty-state">No listeners configured</div>';
}

async function startWebGUIServer() {
  try {
    const result = await ipcRenderer.invoke('start-web-server');
    if (result.success) {
      alert(`Web server started successfully on port ${result.port}!\n\nYou can now access the web GUI at ${result.url || `http://localhost:${result.port}`}`);
      loadListeners();
    } else {
      alert(`Failed to start web server: ${result.error}`);
    }
  } catch (err) {
    alert(`Error starting web server: ${err.message}`);
  }
}

async function stopWebGUIServer() {
  if (!confirm('Are you sure you want to stop the web server? All active web sessions will be disconnected.')) {
    return;
  }
  
  try {
    const result = await ipcRenderer.invoke('stop-web-server');
    if (result.success) {
      alert('Web server stopped successfully.');
      loadListeners();
    } else {
      alert(`Failed to stop web server: ${result.error}`);
    }
  } catch (err) {
    alert(`Error stopping web server: ${err.message}`);
  }
}

async function startListener(id) {
  try {
    await ipcRenderer.invoke('start-listener', id);
    loadListeners();
    loadDashboard();
  } catch (err) {
    alert(`Failed to start listener: ${err.message}`);
  }
}

async function stopListener(id) {
  try {
    await ipcRenderer.invoke('stop-listener', id);
    loadListeners();
    loadDashboard();
  } catch (err) {
    alert(`Failed to stop listener: ${err.message}`);
  }
}

async function deleteListener(id) {
  if (!confirm('Are you sure you want to delete this listener?')) return;
  
  try {
    await ipcRenderer.invoke('delete-listener', id);
    loadListeners();
    loadDashboard();
  } catch (err) {
    alert(`Failed to delete listener: ${err.message}`);
  }
}

async function editListener(id) {
  try {
    const listener = await ipcRenderer.invoke('get-listener', id);
    // Use elements.namedItem: form.id / form.name are the form's own attributes,
    // not the inputs called "id" / "name"
    const fields = document.getElementById('editListenerForm').elements;
    fields.namedItem('id').value = listener.id;
    fields.namedItem('name').value = listener.name;
    fields.namedItem('protocol').value = listener.protocol;
    fields.namedItem('bindingIp').value = listener.bindingIp;
    fields.namedItem('port').value = listener.port;
    fields.namedItem('enabled').checked = listener.enabled;
    fields.namedItem('tlsMode').value = listener.tlsMode || 'none';
    // Encryption choice only applies to FTP listeners (SFTP is always encrypted)
    fields.namedItem('tlsMode').closest('[data-ftp-only]').style.display = listener.protocol === 'FTP' ? '' : 'none';
    
    showModal('editListenerModal');
  } catch (err) {
    alert(`Failed to load listener: ${err.message}`);
  }
}

// Shared links
async function loadShares() {
  const shares = await ipcRenderer.invoke('get-shares');
  const tbody = document.getElementById('shares-table');
  if (!shares.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No shared links yet</td></tr>';
    return;
  }
  tbody.innerHTML = shares.map(sh => `
    <tr>
      <td>${escapeHtml(sh.owner)}</td>
      <td>${escapeHtml(sh.virtualPath)}${sh.hasPassword ? ' 🔒' : ''}</td>
      <td>${sh.type === 'upload' ? 'Upload' : 'Download'}</td>
      <td>${escapeHtml(sh.status)}</td>
      <td>${sh.type === 'upload' ? '—' : `${sh.downloadCount}${sh.maxDownloads ? ' / ' + sh.maxDownloads : ''}`}</td>
      <td>${sh.expiresAt ? new Date(sh.expiresAt).toLocaleString() : 'Never'}</td>
      <td>${sh.status === 'active' ? `<button class="btn btn-danger" onclick="revokeShare(${Number(sh.id)})">Revoke</button>` : ''}</td>
    </tr>
  `).join('');
}

async function revokeShare(id) {
  if (!confirm('Revoke this link? Anyone using it will lose access immediately.')) return;
  try {
    await ipcRenderer.invoke('revoke-share', id);
    loadShares();
  } catch (err) {
    alert(`Failed to revoke link: ${err.message}`);
  }
}

// Active Sessions
async function loadActiveSessions() {
  console.log('Loading active sessions...');
  const sessions = await ipcRenderer.invoke('get-active-sessions');
  console.log('Active sessions:', sessions);
  
  const tbody = document.getElementById('sessions-table');
  
  if (sessions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state">No active sessions</td></tr>';
  } else {
    tbody.innerHTML = sessions.map(session => {
      const connectedAt = new Date(session.connectedAt);
      const duration = formatDuration(Date.now() - connectedAt.getTime());
      
      return `
        <tr>
          <td><strong>${escapeHtml(session.username)}</strong></td>
          <td>${escapeHtml(session.protocol)}</td>
          <td>${escapeHtml(session.listenerName)}</td>
          <td>${escapeHtml(session.ipAddress)}</td>
          <td>${connectedAt.toLocaleString()}</td>
          <td>${duration}</td>
          <td>${renderSessionTransfers(session)}</td>
          <td>
            <button class="btn btn-danger" onclick="disconnectSession(${jsArg(session.sessionId)}, ${jsArg(session.username)})">
              Disconnect
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }
  
  // Auto-refresh every 5 seconds
  if (sessionsRefreshInterval) {
    clearInterval(sessionsRefreshInterval);
  }
  sessionsRefreshInterval = setInterval(() => {
    const activePanel = document.querySelector('.panel.active');
    if (activePanel && activePanel.id === 'sessions') {
      loadActiveSessions();
    }
  }, 5000);
}

async function disconnectSession(sessionId, username) {
  if (!confirm(`Are you sure you want to disconnect user "${username}"?`)) return;
  
  try {
    const success = await ipcRenderer.invoke('disconnect-session', sessionId);
    if (success) {
      alert(`User "${username}" has been disconnected.`);
      loadActiveSessions();
    } else {
      alert('Failed to disconnect session. It may have already disconnected.');
    }
  } catch (err) {
    alert(`Failed to disconnect session: ${err.message}`);
  }
}

function formatRate(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond || 0)}/s`;
}

// "↑ 1.2 MB ↓ 300 KB" plus any transfer in progress
function renderSessionTransfers(session) {
  const totals = `↑ ${formatBytes(session.uploadedBytes || 0)} ↓ ${formatBytes(session.downloadedBytes || 0)}`;
  const live = (session.transfers || []).map(t =>
    `<div class="live-transfer">${t.direction === 'upload' ? '↑' : '↓'} ${escapeHtml(t.path)} — ${formatBytes(t.bytes)} at ${formatRate(t.bytesPerSecond)}</div>`
  ).join('');
  return totals + live;
}

function renderLiveTransfers(sessions) {
  const rows = [];
  for (const session of sessions) {
    for (const t of session.transfers || []) {
      rows.push(`<div class="live-transfer">
        ${t.direction === 'upload' ? '↑' : '↓'} <strong>${escapeHtml(session.username)}</strong> ${escapeHtml(t.path)}
        <span class="muted">— ${formatBytes(t.bytes)} at ${formatRate(t.bytesPerSecond)} (${escapeHtml(session.protocol)})</span>
      </div>`);
    }
  }
  document.getElementById('live-transfers').innerHTML = rows.join('') || '<div class="empty-state">No transfers in progress</div>';
}

function formatDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  
  if (hours > 0) {
    return `${hours}h ${minutes % 60}m`;
  } else if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  } else {
    return `${seconds}s`;
  }
}

// Modals
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';
/** What had the focus before each open dialog, to go back to it afterwards. */
const modalOpeners = new Map();

/** The parts of a dialog the keyboard can reach right now (not disabled, not on a hidden tab). */
function focusableIn(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter(el =>
    !el.disabled && el.type !== 'hidden' && el.tabIndex >= 0 && !el.closest('[hidden]') && el.getClientRects().length > 0);
}

function showModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal.classList.contains('active')) modalOpeners.set(modalId, document.activeElement);
  modal.classList.add('active');
  const items = focusableIn(modal);
  const first = items.find(el => /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) || items[0];
  if (first) first.focus();
}

function closeModal(modalId) {
  document.getElementById(modalId).classList.remove('active');
  const opener = modalOpeners.get(modalId);
  modalOpeners.delete(modalId);
  if (opener && opener.isConnected && opener.focus) opener.focus();
}

/** Dialogs announce themselves to screen readers, keep the Tab key inside, and close with Escape. */
function setUpModals() {
  document.querySelectorAll('.modal').forEach(modal => {
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const heading = modal.querySelector('.modal-header h2');
    if (heading) {
      if (!heading.id) heading.id = `${modal.id}-title`;
      modal.setAttribute('aria-labelledby', heading.id);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    const open = Array.from(document.querySelectorAll('.modal.active')).pop(); // the topmost one
    if (!open) return;
    if (e.key === 'Escape') {
      // skipping the first-run wizard is remembered, so that takes a click
      if (open.id !== 'setupWizard') closeModal(open.id);
      return;
    }
    const items = focusableIn(open);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const inside = open.contains(document.activeElement);
    if (e.shiftKey ? (!inside || document.activeElement === first) : (!inside || document.activeElement === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  });
  // A field the browser wants corrected must be visible: open its tab, or the fold it is in.
  document.addEventListener('invalid', (e) => {
    const field = /** @type {HTMLElement} */ (e.target);
    const panel = /** @type {HTMLElement} */ (field.closest('[role="tabpanel"]'));
    if (panel && panel.hidden && !panel.parentElement.querySelector('[role="tabpanel"]:not([hidden]) :invalid')) {
      selectTab(document.getElementById(panel.getAttribute('aria-labelledby')));
    }
    const fold = field.closest('details');
    if (fold) fold.open = true;
  }, true);
}

/** Show one tab of a form and hide the others. */
function selectTab(tab) {
  tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]').forEach(t => {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !selected;
  });
}

/** Tabs open on a click, or with the arrow keys. */
function setUpTabs(rootId) {
  const tabs = /** @type {HTMLElement[]} */ (Array.from(document.querySelectorAll(`#${rootId} [role="tab"]`)));
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      const next = tabs[(to + tabs.length) % tabs.length];
      selectTab(next);
      next.focus();
    });
  });
}

/** Tie each label to the field next to it, for screen readers and so a click on it reaches the field. */
function linkFormLabels(root) {
  let n = 0;
  root.querySelectorAll('.form-group > label').forEach(label => {
    if (label.htmlFor || label.querySelector('input, select, textarea')) return;
    const fields = label.parentElement.querySelectorAll('input:not([type="hidden"]), select, textarea');
    if (fields.length !== 1) return;
    if (!fields[0].id) fields[0].id = `field-${++n}`;
    label.htmlFor = fields[0].id;
  });
}

function showAddListenerModal() {
  showModal('addListenerModal');
}

function showAddUserModal() {
  showModal('addUserModal');
}

// Encryption choice only applies to FTP listeners (SFTP is always encrypted)
document.querySelector('#addListenerForm [name=protocol]').addEventListener('change', (e) => {
  document.querySelector('#addListenerForm [data-ftp-only]').style.display = e.target.value === 'FTP' ? '' : 'none';
});

// Form submissions
document.getElementById('addListenerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(/** @type {HTMLFormElement} */ (e.target));
  const data = {
    name: formData.get('name'),
    protocol: formData.get('protocol'),
    bindingIp: formData.get('bindingIp'),
    port: parseInt(formData.get('port')),
    enabled: formData.get('enabled') === 'on',
    tlsMode: formData.get('protocol') === 'FTP' ? (formData.get('tlsMode') || 'none') : 'none'
  };
  
  try {
    await ipcRenderer.invoke('create-listener', data);
    closeModal('addListenerModal');
    e.target.reset();
    loadListeners();
    loadDashboard();
  } catch (err) {
    alert(`Failed to create listener: ${err.message}`);
  }
});

document.getElementById('editListenerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(/** @type {HTMLFormElement} */ (e.target));
  const id = parseInt(formData.get('id'));
  const updates = {
    name: formData.get('name'),
    bindingIp: formData.get('bindingIp'),
    port: parseInt(formData.get('port')),
    enabled: formData.get('enabled') === 'on',
    tlsMode: formData.get('tlsMode') || 'none'
  };
  
  try {
    await ipcRenderer.invoke('update-listener', id, updates);
    closeModal('editListenerModal');
    loadListeners();
    loadDashboard();
  } catch (err) {
    alert(`Failed to update listener: ${err.message}`);
  }
});

document.getElementById('editWebPortForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const newPort = parseInt(document.getElementById('webServerPort').value);
  
  if (isNaN(newPort) || newPort < 1 || newPort > 65535) {
    alert('Invalid port number. Please enter a number between 1 and 65535.');
    return;
  }
  
  try {
    await ipcRenderer.invoke('set-setting', 'webHttps', document.getElementById('webServerHttps').checked ? 'true' : 'false');
    await ipcRenderer.invoke('set-setting', 'webBindAddress', document.getElementById('webServerBind').value.trim());
    if (isWebGuiMode()) {
      alert('Saved. Restart the server to apply the change.');
      closeModal('editWebPortModal');
      return;
    }
    const status = await ipcRenderer.invoke('get-web-server-status');
    
    // If web server is running, stop it first
    if (status.running) {
      const stopResult = await ipcRenderer.invoke('stop-web-server');
      if (!stopResult.success) {
        alert(`Failed to stop web server: ${stopResult.error}`);
        closeModal('editWebPortModal');
        return;
      }
    }
    
    // Start web server on new port
    const startResult = await ipcRenderer.invoke('start-web-server', newPort);
    if (startResult.success) {
      alert(`Web server ${status.running ? 'restarted' : 'started'} successfully on port ${newPort}!\n\nYou can now access the web GUI at ${startResult.url || `http://localhost:${newPort}`}`);
      closeModal('editWebPortModal');
      loadDashboard();
      loadListeners();
    } else {
      alert(`Failed to start web server on port ${newPort}: ${startResult.error}`);
      closeModal('editWebPortModal');
    }
  } catch (err) {
    alert(`Error changing web server port: ${err.message}`);
    closeModal('editWebPortModal');
  }
});

// Listen for activity updates
ipcRenderer.on('activity-update', () => {
  const activePanel = document.querySelector('.panel.active').id;
  if (activePanel === 'dashboard') {
    loadDashboard();
  } else if (activePanel === 'activity') {
    loadActivityLog();
  }
});

function formatBytes(bytes) {
  if (!(bytes > 0)) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.max(Math.floor(Math.log(bytes) / Math.log(k)), 0), sizes.length - 1);
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// Initial load
loadDashboard();
