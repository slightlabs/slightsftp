// Desktop: the preload bridge (window.api); browser GUI: the REST shim
// injected by web-server.ts. Pages never get Node.js access.
const ipcRenderer = (window.api && window.api.desktop) ? window.api : (window.ipcRenderer || require('electron').ipcRenderer);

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

    const status = await ipcRenderer.invoke('get-web-server-status');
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
    document.getElementById('webServerBind').value = (await ipcRenderer.invoke('get-setting', 'webBindAddress')) || '';
    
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


// Recycle bin
async function loadTrash() {
  const { settings, items } = await ipcRenderer.invoke('get-trash');
  const f = document.getElementById('trashSettingsForm').elements;
  f.namedItem('enabled').checked = settings.enabled;
  f.namedItem('retentionDays').value = settings.retentionDays;
  document.getElementById('trash-table').innerHTML = items.length ? items.map(item => `
    <tr>
      <td>${escapeHtml(item.username)}</td>
      <td>${escapeHtml(item.virtualPath)}</td>
      <td>${formatBytes(item.size)}</td>
      <td>${new Date(item.deletedAt).toLocaleString()}</td>
      <td>
        <button class="btn btn-success" onclick="restoreTrashItem(${Number(item.id)})">Restore</button>
        <button class="btn btn-danger" onclick="purgeTrashItem(${Number(item.id)})">Delete forever</button>
      </td>
    </tr>`).join('') : '<tr><td colspan="5" class="empty-state">The recycle bin is empty</td></tr>';
}

async function restoreTrashItem(id) {
  try { await ipcRenderer.invoke('restore-trash-item', id); } catch (err) { alert(`Failed to restore: ${errorText(err)}`); }
  loadTrash();
}

async function purgeTrashItem(id) {
  if (!confirm('Delete this file permanently?')) return;
  try { await ipcRenderer.invoke('purge-trash-item', id); } catch (err) { alert(errorText(err)); }
  loadTrash();
}

async function emptyTrash() {
  if (!confirm('Permanently delete everything in the recycle bin?')) return;
  const result = await ipcRenderer.invoke('empty-trash');
  alert(`Deleted ${result.count} item(s).`);
  loadTrash();
}

document.getElementById('trashSettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await ipcRenderer.invoke('set-trash-settings', { enabled: f.namedItem('enabled').checked, retentionDays: parseInt(f.namedItem('retentionDays').value) });
  } catch (err) {
    alert(`Failed to save: ${errorText(err)}`);
  }
  loadTrash();
});

// Protocol security (SSH algorithm profile, minimum TLS version)
async function loadCryptoPolicy() {
  const settings = await ipcRenderer.invoke('get-all-settings');
  document.getElementById('sshAlgorithms').value = settings.sshAlgorithms === 'compatible' ? 'compatible' : 'modern';
  document.getElementById('tlsMinVersion').value = settings.tlsMinVersion === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2';
  document.getElementById('requireTwoFactor').value = settings.requireTwoFactor || 'off';
  const keys = hostKeyList(await ipcRenderer.invoke('get-server-identity').catch(() => null));
  document.getElementById('sshHostKeys').value = settings.sshHostKeys || (keys.length > 1 ? 'both' : 'rsa');
  document.getElementById('sshHostKeyList').textContent = keys.map(k => (k.name ? `${k.name}: ` : '') + k.fingerprint).join('  ·  ');
}

document.getElementById('cryptoPolicyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await ipcRenderer.invoke('set-setting', 'sshAlgorithms', document.getElementById('sshAlgorithms').value);
    await ipcRenderer.invoke('set-setting', 'sshHostKeys', document.getElementById('sshHostKeys').value);
    await ipcRenderer.invoke('set-setting', 'tlsMinVersion', document.getElementById('tlsMinVersion').value);
    alert('Saved. Restart the listeners (and the web GUI) to apply.');
  } catch (err) {
    alert(`Failed to save: ${errorText(err)}`);
  }
  loadCryptoPolicy();
});

document.getElementById('twoFactorPolicyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await ipcRenderer.invoke('set-setting', 'requireTwoFactor', document.getElementById('requireTwoFactor').value);
    alert('Two-factor requirement saved.');
  } catch (err) {
    alert(`Failed to save: ${errorText(err)}`);
  }
  loadCryptoPolicy();
});

// Scheduled backups
async function loadBackupSchedule() {
  const s = await ipcRenderer.invoke('get-backup-schedule');
  const f = document.getElementById('backupScheduleForm').elements;
  f.namedItem('enabled').checked = s.enabled;
  f.namedItem('intervalHours').value = s.intervalHours;
  f.namedItem('keep').value = s.keep;
  f.namedItem('directory').value = s.directory;
  f.namedItem('passphrase').value = '';
  f.namedItem('passphrase').placeholder = s.hasPassphrase ? 'Unchanged (set)' : 'None: backups are not encrypted';
  f.namedItem('clearPassphrase').checked = false;
  document.getElementById('backupScheduleStatus').textContent = s.lastRunAt
    ? `Last run ${new Date(s.lastRunAt).toLocaleString()}: ${s.lastResult}`
    : 'No scheduled backup has run yet.';
}

document.getElementById('backupScheduleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const input = {
    enabled: f.namedItem('enabled').checked,
    intervalHours: parseInt(f.namedItem('intervalHours').value, 10),
    keep: parseInt(f.namedItem('keep').value, 10),
    directory: f.namedItem('directory').value.trim(),
  };
  if (f.namedItem('clearPassphrase').checked) input.passphrase = null;
  else if (f.namedItem('passphrase').value) input.passphrase = f.namedItem('passphrase').value;
  try {
    await ipcRenderer.invoke('set-backup-schedule', input);
    alert('Backup schedule saved.');
  } catch (err) {
    alert(`Failed to save the schedule: ${errorText(err)}`);
  }
  loadBackupSchedule();
});

async function runBackupNow() {
  try {
    const result = await ipcRenderer.invoke('run-backup-now');
    alert(`Backup written to ${result.file}${result.encrypted ? ' (encrypted)' : ''}`);
  } catch (err) {
    alert(`Backup failed: ${errorText(err)}`);
  }
  loadBackupSchedule();
}

// Security (brute-force protection)
async function loadSecurity() {
  loadAcme();
  loadOidc();
  loadAuditSettings();
  loadBackupSchedule();
  loadCryptoPolicy();
  loadLdapSettings();
  loadApiTokens();
  const [settings, bans] = await Promise.all([
    ipcRenderer.invoke('get-security-settings'),
    ipcRenderer.invoke('get-ip-bans')
  ]);
  const fields = document.getElementById('securitySettingsForm').elements;
  fields.namedItem('enabled').checked = settings.enabled;
  fields.namedItem('maxFailures').value = settings.maxFailures;
  fields.namedItem('windowMinutes').value = settings.windowMinutes;
  fields.namedItem('banMinutes').value = settings.banMinutes;
  fields.namedItem('allowlist').value = settings.allowlist;

  const tbody = document.getElementById('bans-table');
  tbody.innerHTML = bans.length ? bans.map(b => `
    <tr>
      <td><code>${escapeHtml(b.ip)}</code></td>
      <td>${escapeHtml(b.reason)}</td>
      <td>${new Date(b.bannedAt).toLocaleString()}</td>
      <td>${new Date(b.expiresAt).toLocaleString()}</td>
      <td><button class="btn" onclick="unbanIp(${jsArg(b.ip)})">Unban</button></td>
    </tr>
  `).join('') : '<tr><td colspan="5" class="empty-state">No banned addresses</td></tr>';
}

// ── Single sign-on ──
async function loadOidc() {
  const form = document.getElementById('oidcForm');
  if (!form) return;
  const s = await ipcRenderer.invoke('get-oidc-settings');
  const f = form.elements;
  f.namedItem('enabled').checked = !!s.enabled;
  f.namedItem('issuer').value = s.issuer || '';
  f.namedItem('clientId').value = s.clientId || '';
  f.namedItem('clientSecret').value = '';
  f.namedItem('clientSecret').placeholder = s.hasClientSecret ? 'saved (leave empty to keep)' : 'none (public client with PKCE)';
  const claim = f.namedItem('usernameClaim');
  if (![...claim.options].some(o => o.value === s.usernameClaim)) claim.add(new Option(s.usernameClaim, s.usernameClaim));
  claim.value = s.usernameClaim;
  f.namedItem('publicUrl').value = s.publicUrl || '';
  f.namedItem('stripDomain').checked = !!s.stripDomain;
  if (f.namedItem('domains')) f.namedItem('domains').value = (s.domains || []).join(', ');
  f.namedItem('gui').checked = !!s.gui;
  f.namedItem('portal').checked = !!s.portal;
  f.namedItem('buttonLabel').value = s.buttonLabel || '';
  document.getElementById('oidcRedirect').value = s.redirectUri || '';
}

document.getElementById('oidcForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const data = {
    enabled: f.namedItem('enabled').checked,
    issuer: f.namedItem('issuer').value.trim(),
    clientId: f.namedItem('clientId').value.trim(),
    usernameClaim: f.namedItem('usernameClaim').value,
    publicUrl: f.namedItem('publicUrl').value.trim(),
    stripDomain: f.namedItem('stripDomain').checked,
    domains: f.namedItem('domains') ? f.namedItem('domains').value.split(/[\s,;]+/).filter(Boolean) : undefined,
    gui: f.namedItem('gui').checked,
    portal: f.namedItem('portal').checked,
    buttonLabel: f.namedItem('buttonLabel').value.trim(),
  };
  if (f.namedItem('clientSecret').value) data.clientSecret = f.namedItem('clientSecret').value;
  try {
    await ipcRenderer.invoke('set-oidc-settings', data);
    alert('Single sign-on settings saved.');
    loadOidc();
  } catch (err) {
    alert(`Failed to save: ${err.message}`);
  }
});

// ── Let's Encrypt ──
function renderAcmeStatus(status) {
  const box = document.getElementById('acmeStatus');
  if (!box) return;
  const when = d => (d ? new Date(d).toLocaleString() : '');
  const names = escapeHtml((status.domains || []).join(', '));
  if (status.state === 'valid') {
    box.innerHTML = `<span class="status running">Valid</span> Certificate for ${names}, valid until ${escapeHtml(when(status.notAfter))}. It renews by itself 30 days before then.`;
  } else if (status.state === 'pending') {
    box.innerHTML = `<span class="status">Getting a certificate…</span> for ${names} (started ${escapeHtml(when(status.lastAttemptAt))})`;
  } else if (status.state === 'error') {
    box.innerHTML = `<span class="status stopped">Failed</span> ${escapeHtml(status.lastError || '')} <small>(${escapeHtml(when(status.lastAttemptAt))}; it is tried again twice a day)</small>`
      + (status.notAfter ? `<br>The current certificate is valid until ${escapeHtml(when(status.notAfter))}.` : '');
  } else {
    box.innerHTML = '<span class="muted">Not set up: the listeners use the self-signed certificate (or the one you configured).</span>';
  }
}

async function loadAcme() {
  const form = document.getElementById('acmeForm');
  if (!form) return;
  const { settings, status } = await ipcRenderer.invoke('get-acme');
  form.elements.namedItem('enabled').checked = !!settings.enabled;
  form.elements.namedItem('agreeTos').checked = !!settings.agreeTos;
  form.elements.namedItem('domains').value = (settings.domains || []).join(', ');
  form.elements.namedItem('email').value = settings.email || '';
  const dir = form.elements.namedItem('directory');
  if (![...dir.options].some(o => o.value === settings.directory)) dir.add(new Option(settings.directory, settings.directory));
  dir.value = settings.directory;
  form.elements.namedItem('httpPort').value = String(settings.httpPort);
  renderAcmeStatus(status);
}

function readAcmeForm() {
  const form = document.getElementById('acmeForm');
  return {
    enabled: form.elements.namedItem('enabled').checked,
    agreeTos: form.elements.namedItem('agreeTos').checked,
    domains: form.elements.namedItem('domains').value,
    email: form.elements.namedItem('email').value.trim(),
    directory: form.elements.namedItem('directory').value,
    httpPort: Number(form.elements.namedItem('httpPort').value),
  };
}

document.getElementById('acmeForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const result = await ipcRenderer.invoke('set-acme', readAcmeForm());
    renderAcmeStatus(result.status);
    alert(result.settings.enabled ? 'Saved. A certificate is requested now if one is needed; watch the status above.' : 'Saved.');
  } catch (err) {
    alert(`Failed to save: ${err.message}`);
  }
});

async function issueAcmeCertificate() {
  const btn = document.getElementById('acmeIssueBtn');
  btn.disabled = true;
  renderAcmeStatus({ state: 'pending', domains: readAcmeForm().domains.split(/[\s,]+/).filter(Boolean), lastAttemptAt: new Date().toISOString() });
  try {
    const result = await ipcRenderer.invoke('issue-acme-certificate');
    renderAcmeStatus(result.status);
  } catch (err) {
    alert(`Could not get a certificate: ${err.message}`);
    loadAcme();
  } finally {
    btn.disabled = false;
  }
}

async function loadLdapSettings() {
  const ldap = await ipcRenderer.invoke('get-ldap-settings');
  const f = document.getElementById('ldapForm').elements;
  f.namedItem('enabled').checked = ldap.enabled;
  f.namedItem('url').value = ldap.url;
  f.namedItem('baseDn').value = ldap.baseDn;
  f.namedItem('bindDn').value = ldap.bindDn;
  f.namedItem('bindPassword').value = '';
  f.namedItem('bindPassword').placeholder = ldap.hasBindPassword ? 'unchanged' : '';
  f.namedItem('userFilter').value = ldap.userFilter;
  f.namedItem('tlsVerify').checked = ldap.tlsVerify;
  f.namedItem('startTls').checked = !!ldap.startTls;
}

function ldapFormValues() {
  const f = document.getElementById('ldapForm').elements;
  return {
    enabled: f.namedItem('enabled').checked,
    url: f.namedItem('url').value.trim(),
    baseDn: f.namedItem('baseDn').value.trim(),
    bindDn: f.namedItem('bindDn').value.trim(),
    bindPassword: f.namedItem('bindPassword').value,
    userFilter: f.namedItem('userFilter').value.trim(),
    tlsVerify: f.namedItem('tlsVerify').checked,
    startTls: f.namedItem('startTls').checked
  };
}

document.getElementById('ldapForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await ipcRenderer.invoke('set-ldap-settings', ldapFormValues());
    alert('Directory settings saved.');
  } catch (err) {
    alert(`Failed to save directory settings: ${errorText(err)}`);
  }
  loadLdapSettings();
});

async function testLdapConnection() {
  const username = prompt('Optionally enter a user name to look up (leave empty to just connect):') || '';
  const out = document.getElementById('ldapTestResult');
  out.textContent = 'Testing…';
  const result = await ipcRenderer.invoke('test-ldap', username.trim());
  out.textContent = `${result.ok ? '✅' : '❌'} ${result.message}`;
}

function backupPassphrase() {
  const field = document.getElementById('backupPassphrase');
  return field ? field.value : '';
}

async function exportBackup() {
  const passphrase = backupPassphrase();
  if (!passphrase && !confirm('Download the backup WITHOUT encryption? Anyone with the file gets password hashes and the server keys.')) return;
  try {
    const result = await ipcRenderer.invoke('export-backup', passphrase);
    if (result.path) alert(`Backup saved to ${result.path}${result.encrypted ? ' (encrypted)' : ''}`);
  } catch (err) {
    alert(`Backup failed: ${errorText(err)}`);
  }
}

async function importBackup() {
  if (!confirm('Restoring replaces ALL users, listeners and settings with the backup. Listeners restart. Continue?')) return;
  try {
    const result = await ipcRenderer.invoke('import-backup', backupPassphrase());
    if (result.cancelled) return;
    alert(`Restored ${result.users} user(s) and ${result.listeners} listener(s).`);
    loadDashboard();
  } catch (err) {
    const text = errorText(err);
    alert(`Restore failed: ${text}${/passphrase/i.test(text) ? '\n\nEnter the passphrase in the "Backup passphrase" field and try again.' : ''}`);
  }
}

async function loadApiTokens() {
  const tokens = await ipcRenderer.invoke('get-api-tokens');
  const fmt = (d) => (d ? new Date(d).toLocaleString() : '—');
  document.getElementById('api-tokens-table').innerHTML = tokens.length ? tokens.map(t => `
    <tr>
      <td>${escapeHtml(t.name)}</td>
      <td><code>${escapeHtml(t.hint)}…</code></td>
      <td>${fmt(t.createdAt)}</td>
      <td>${fmt(t.lastUsedAt)}</td>
      <td>${t.expiresAt ? fmt(t.expiresAt) : 'Never'}</td>
      <td><button class="btn btn-danger" onclick="revokeApiToken(${Number(t.id)})">Revoke</button></td>
    </tr>`).join('') : '<tr><td colspan="6" class="empty-state">No tokens</td></tr>';
}

async function revokeApiToken(id) {
  if (!confirm('Revoke this token? Scripts using it will stop working.')) return;
  try { await ipcRenderer.invoke('revoke-api-token', id); } catch (err) { alert(errorText(err)); }
  loadApiTokens();
}

document.getElementById('apiTokenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    const created = await ipcRenderer.invoke('create-api-token', f.namedItem('name').value.trim(), f.namedItem('expiresInDays').value);
    document.getElementById('newApiTokenValue').textContent = created.token;
    document.getElementById('newApiToken').style.display = 'block';
    e.target.reset();
  } catch (err) {
    alert(`Failed to create token: ${errorText(err)}`);
  }
  loadApiTokens();
});

async function loadAuditSettings() {
  const audit = await ipcRenderer.invoke('get-audit-settings');
  const f = document.getElementById('auditSettingsForm').elements;
  f.namedItem('checksumUploads').checked = audit.checksumUploads;
  f.namedItem('syslogEnabled').checked = audit.syslog.enabled;
  f.namedItem('syslogHost').value = audit.syslog.host;
  f.namedItem('syslogPort').value = audit.syslog.port;
  f.namedItem('syslogProtocol').value = audit.syslog.protocol;
  f.namedItem('syslogFacility').value = audit.syslog.facility;
}

document.getElementById('auditSettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await ipcRenderer.invoke('set-audit-settings', {
      checksumUploads: f.namedItem('checksumUploads').checked,
      syslog: {
        enabled: f.namedItem('syslogEnabled').checked,
        host: f.namedItem('syslogHost').value.trim(),
        port: parseInt(f.namedItem('syslogPort').value),
        protocol: f.namedItem('syslogProtocol').value,
        facility: parseInt(f.namedItem('syslogFacility').value)
      }
    });
    alert('Audit settings saved.');
  } catch (err) {
    alert(`Failed to save audit settings: ${errorText(err)}`);
  }
  loadAuditSettings();
});

async function testSyslog() {
  const result = await ipcRenderer.invoke('test-syslog');
  alert(result.ok ? 'Test message sent.' : `Could not send: ${result.error}`);
}

async function unbanIp(ip) {
  try {
    await ipcRenderer.invoke('unban-ip', ip);
  } catch (err) {
    alert(`Failed to unban: ${err.message}`);
  }
  loadSecurity();
}

document.getElementById('securitySettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fields = e.target.elements;
  try {
    await ipcRenderer.invoke('set-security-settings', {
      enabled: fields.namedItem('enabled').checked,
      maxFailures: parseInt(fields.namedItem('maxFailures').value),
      windowMinutes: parseInt(fields.namedItem('windowMinutes').value),
      banMinutes: parseInt(fields.namedItem('banMinutes').value),
      allowlist: fields.namedItem('allowlist').value
    });
    alert('Security settings saved.');
  } catch (err) {
    alert(`Failed to save settings: ${err.message}`);
  }
  loadSecurity();
});

// Webhooks
const WEBHOOK_EVENT_LABELS = { upload: 'Upload', download: 'Download', delete: 'Delete', login: 'Sign-in', login_failed: 'Failed sign-in', share: 'Share links' };

async function loadWebhooks() {
  loadEmailSettings();
  const hooks = await ipcRenderer.invoke('get-webhooks');
  const tbody = document.getElementById('webhooks-table');
  if (!hooks.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No webhooks yet</td></tr>';
    return;
  }
  tbody.innerHTML = hooks.map(h => `
    <tr>
      <td><strong>${escapeHtml(h.name)}</strong><div class="muted" style="font-size: 11px; word-break: break-all;">${escapeHtml(h.url)}</div></td>
      <td>${h.events.map(e => escapeHtml(WEBHOOK_EVENT_LABELS[e] || e)).join(', ')}</td>
      <td>${[h.usernameFilter ? 'user ' + escapeHtml(h.usernameFilter) : '', h.pathPrefix ? 'under ' + escapeHtml(h.pathPrefix) : ''].filter(Boolean).join(', ') || 'all'}</td>
      <td>${h.lastStatus ? `${escapeHtml(h.lastStatus)}<div class="muted" style="font-size: 11px;">${new Date(h.lastDeliveredAt).toLocaleString()}</div>` : '—'}</td>
      <td><input type="checkbox" ${h.enabled ? 'checked' : ''} onchange="toggleWebhook(${Number(h.id)}, this.checked)"></td>
      <td>
        <button class="btn" onclick="testWebhook(${Number(h.id)})">Test</button>
        <button class="btn btn-danger" onclick="deleteWebhook(${Number(h.id)})">Delete</button>
      </td>
    </tr>
  `).join('');
}

// ── Email notifications ──
async function loadEmailSettings() {
  const form = document.getElementById('emailForm');
  if (!form) return;
  const s = await ipcRenderer.invoke('get-email-settings');
  const f = form.elements;
  f.namedItem('enabled').checked = !!s.enabled;
  f.namedItem('host').value = s.host || '';
  f.namedItem('port').value = String(s.port);
  f.namedItem('security').value = s.security;
  f.namedItem('username').value = s.username || '';
  f.namedItem('password').value = '';
  f.namedItem('password').placeholder = s.hasPassword ? 'saved (leave empty to keep)' : '';
  f.namedItem('verifyTls').checked = s.verifyTls !== false;
  f.namedItem('from').value = s.from || '';
  f.namedItem('to').value = (s.to || []).join(', ');
  form.querySelectorAll('input[name="events"]').forEach(c => { c.checked = (s.events || []).includes(c.value); });
  f.namedItem('usernameFilter').value = s.usernameFilter || '';
  f.namedItem('pathPrefix').value = s.pathPrefix || '';
  f.namedItem('batchSeconds').value = String(s.batchSeconds);
  const last = document.getElementById('emailLastResult');
  last.textContent = s.lastResult ? `Last email: ${s.lastResult}` : '';
  last.style.color = s.lastResult && s.lastResult.startsWith('failed') ? 'var(--danger)' : 'var(--muted)';
}

function readEmailForm() {
  const f = document.getElementById('emailForm').elements;
  const data = {
    enabled: f.namedItem('enabled').checked,
    host: f.namedItem('host').value.trim(),
    port: Number(f.namedItem('port').value),
    security: f.namedItem('security').value,
    username: f.namedItem('username').value.trim(),
    verifyTls: f.namedItem('verifyTls').checked,
    from: f.namedItem('from').value.trim(),
    to: f.namedItem('to').value,
    events: [...document.querySelectorAll('#emailForm input[name="events"]:checked')].map(c => c.value),
    usernameFilter: f.namedItem('usernameFilter').value.trim(),
    pathPrefix: f.namedItem('pathPrefix').value.trim(),
    batchSeconds: Number(f.namedItem('batchSeconds').value),
  };
  const password = f.namedItem('password').value;
  if (password) data.password = password; // empty: keep the saved one
  return data;
}

document.getElementById('emailForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await ipcRenderer.invoke('set-email-settings', readEmailForm());
    alert('Email settings saved.');
    loadEmailSettings();
  } catch (err) {
    alert(`Failed to save: ${err.message}`);
  }
});

async function testEmail() {
  const out = document.getElementById('emailTestResult');
  const btn = document.getElementById('emailTestBtn');
  btn.disabled = true;
  out.textContent = 'Sending…';
  out.style.color = 'var(--muted)';
  try {
    await ipcRenderer.invoke('test-email', readEmailForm());
    out.textContent = '✓ Sent. Check the inbox.';
    out.style.color = 'var(--ok)';
  } catch (err) {
    out.textContent = `✗ ${err.message}`;
    out.style.color = 'var(--danger)';
  } finally {
    btn.disabled = false;
  }
}

function showAddWebhookModal() {
  showModal('addWebhookModal');
}

async function toggleWebhook(id, enabled) {
  try {
    await ipcRenderer.invoke('update-webhook', id, { enabled });
  } catch (err) {
    alert(`Failed to update webhook: ${err.message}`);
  }
  loadWebhooks();
}

async function testWebhook(id) {
  try {
    const result = await ipcRenderer.invoke('test-webhook', id);
    alert(result.ok ? `Test event delivered (HTTP ${result.status}).` : `Test event failed: ${result.error}`);
  } catch (err) {
    alert(`Failed to test webhook: ${err.message}`);
  }
  loadWebhooks();
}

async function deleteWebhook(id) {
  if (!confirm('Delete this webhook?')) return;
  try {
    await ipcRenderer.invoke('delete-webhook', id);
  } catch (err) {
    alert(`Failed to delete webhook: ${err.message}`);
  }
  loadWebhooks();
}

document.getElementById('addWebhookForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(/** @type {HTMLFormElement} */ (e.target));
  const data = {
    name: formData.get('name'),
    url: formData.get('url'),
    events: formData.getAll('events'),
    usernameFilter: formData.get('usernameFilter') || '',
    pathPrefix: formData.get('pathPrefix') || '',
    format: formData.get('format'),
    secret: formData.get('secret') || ''
  };
  try {
    await ipcRenderer.invoke('create-webhook', data);
    closeModal('addWebhookModal');
    e.target.reset();
    loadWebhooks();
  } catch (err) {
    alert(`Failed to create webhook: ${err.message}`);
  }
});

// Cloud storage connections
let storageConnections = [];
const STORAGE_TYPE_LABELS = { s3: 'S3', azure: 'Azure Blob' };

function storageLocation(conn) {
  const c = conn.config || {};
  if (conn.type === 's3') return `${c.bucket}${c.endpoint ? ' @ ' + c.endpoint : c.region ? ' (' + c.region + ')' : ''}`;
  return `${c.container}${c.accountName ? ' @ ' + c.accountName : ''}`;
}

async function loadStorage() {
  storageConnections = await ipcRenderer.invoke('get-storage-connections');
  const tbody = document.getElementById('storage-table');
  if (!tbody) return storageConnections;
  if (!storageConnections.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No cloud storage yet</td></tr>';
    return storageConnections;
  }
  tbody.innerHTML = storageConnections.map(c => `
    <tr>
      <td><strong>${escapeHtml(c.name)}</strong></td>
      <td>${escapeHtml(STORAGE_TYPE_LABELS[c.type] || c.type)}</td>
      <td style="word-break: break-all;">${escapeHtml(storageLocation(c))}</td>
      <td>${c.usedBy && c.usedBy.length ? c.usedBy.map(escapeHtml).join('<br>') : '<span class="muted">not used</span>'}</td>
      <td style="white-space: nowrap;">
        <button class="btn" onclick="testStorage(${Number(c.id)})">Test</button>
        <button class="btn" onclick="showStorageModal(${Number(c.id)})">Edit</button>
        <button class="btn btn-danger" onclick="deleteStorage(${Number(c.id)})">Delete</button>
      </td>
    </tr>
  `).join('');
  return storageConnections;
}

function updateStorageTypeFields() {
  const type = document.getElementById('storageType').value;
  document.getElementById('storage-s3-fields').style.display = type === 's3' ? '' : 'none';
  document.getElementById('storage-azure-fields').style.display = type === 'azure' ? '' : 'none';
}

function showStorageModal(id) {
  const form = document.getElementById('storageForm');
  form.reset();
  const conn = id ? storageConnections.find(c => c.id === id) : null;
  document.getElementById('storageModalTitle').textContent = conn ? 'Edit Cloud Storage' : 'Add Cloud Storage';
  document.getElementById('storageTestResult').textContent = '';
  form.elements.id.value = conn ? conn.id : '';
  form.elements.type.disabled = !!conn;
  if (conn) {
    form.elements.name.value = conn.name;
    form.elements.type.value = conn.type;
    const c = conn.config || {};
    const fields = conn.type === 's3' ? ['bucket', 'region', 'endpoint', 'accessKeyId'] : ['container', 'accountName'];
    for (const field of fields) form.elements[field].value = c[field] || '';
    form.elements.forcePathStyle.checked = !!c.forcePathStyle;
    // secrets are never sent back; leaving them empty keeps the saved ones
    form.elements.secretAccessKey.placeholder = c.hasSecretAccessKey ? '•••••• (saved — leave empty to keep)' : '';
    form.elements.connectionString.placeholder = c.hasConnectionString ? '•••••• (saved — leave empty to keep)' : 'DefaultEndpointsProtocol=https;AccountName=...';
    form.elements.accountKey.placeholder = c.hasAccountKey ? '•••••• (saved — leave empty to keep)' : '';
  } else {
    form.elements.secretAccessKey.placeholder = '';
    form.elements.connectionString.placeholder = 'DefaultEndpointsProtocol=https;AccountName=...';
    form.elements.accountKey.placeholder = '';
  }
  updateStorageTypeFields();
  showModal('storageModal');
}

function storageFormData() {
  const form = document.getElementById('storageForm');
  const f = form.elements;
  const type = f.type.value;
  const config = type === 's3'
    ? { bucket: f.bucket.value, region: f.region.value, endpoint: f.endpoint.value, accessKeyId: f.accessKeyId.value, secretAccessKey: f.secretAccessKey.value, forcePathStyle: f.forcePathStyle.checked }
    : { container: f.container.value, connectionString: f.connectionString.value, accountName: f.accountName.value, accountKey: f.accountKey.value };
  return { id: f.id.value ? Number(f.id.value) : null, input: { name: f.name.value, type, config } };
}

async function testStorageForm() {
  const out = document.getElementById('storageTestResult');
  out.style.color = 'var(--muted)';
  out.textContent = 'Testing…';
  const { id, input } = storageFormData();
  try {
    const result = await ipcRenderer.invoke('test-storage-connection', input, id);
    out.style.color = result.ok ? 'var(--ok)' : 'var(--danger)';
    out.textContent = result.ok ? `✓ ${result.message}` : `✗ ${result.message}`;
  } catch (err) {
    out.style.color = 'var(--danger)';
    out.textContent = `✗ ${err.message}`;
  }
}

async function testStorage(id) {
  const conn = storageConnections.find(c => c.id === id);
  try {
    const result = await ipcRenderer.invoke('test-storage-connection', { name: conn.name }, id);
    alert(result.ok ? `"${conn.name}": ${result.message}` : `"${conn.name}" failed: ${result.message}`);
  } catch (err) {
    alert(`Test failed: ${err.message}`);
  }
}

async function deleteStorage(id) {
  if (!confirm('Delete this cloud storage connection? Files in the bucket are not touched.')) return;
  try {
    await ipcRenderer.invoke('delete-storage-connection', id);
  } catch (err) {
    alert(`Failed to delete: ${err.message}`);
  }
  loadStorage();
}

document.getElementById('storageForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { id, input } = storageFormData();
  try {
    if (id) await ipcRenderer.invoke('update-storage-connection', id, input);
    else await ipcRenderer.invoke('create-storage-connection', input);
    closeModal('storageModal');
    loadStorage();
  } catch (err) {
    const out = document.getElementById('storageTestResult');
    out.style.color = 'var(--danger)';
    out.textContent = `✗ ${err.message}`;
  }
});

/** "cloud://3/team/docs" -> { id: 3, prefix: "team/docs" } */
function parseCloudLocation(localPath) {
  const m = /^cloud:\/\/(\d+)(?:\/(.*))?$/.exec(localPath || '');
  return m ? { id: Number(m[1]), prefix: m[2] || '' } : null;
}

function describeLocalPath(localPath) {
  const cloud = parseCloudLocation(localPath);
  if (!cloud) return localPath;
  const conn = storageConnections.find(c => c.id === cloud.id);
  return `☁ ${conn ? conn.name : 'missing connection #' + cloud.id}${cloud.prefix ? ' / ' + cloud.prefix : ''}`;
}

async function fillVpStorageOptions(selected) {
  try { await loadStorage(); } catch { storageConnections = []; }
  const select = document.getElementById('vpStorage');
  select.innerHTML = '<option value="local">This computer</option>' + storageConnections.map(c =>
    `<option value="${Number(c.id)}">☁ ${escapeHtml(c.name)} (${escapeHtml(STORAGE_TYPE_LABELS[c.type] || c.type)})</option>`).join('');
  select.value = selected && storageConnections.some(c => String(c.id) === String(selected)) ? String(selected) : 'local';
  updateVpStorageFields();
}

function updateVpStorageFields() {
  const cloud = document.getElementById('vpStorage').value !== 'local';
  const input = document.getElementById('vpRealPath');
  document.getElementById('vpRealPathLabel').textContent = cloud ? 'Folder in the bucket (optional)' : 'Real Path';
  document.getElementById('vpBrowseBtn').style.display = cloud ? 'none' : '';
  input.required = !cloud;
  input.placeholder = cloud ? 'e.g. users/alice (empty = the whole bucket)'
    : (typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || '') ? 'e.g. C:\\data' : 'e.g. /srv/files');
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


// Users
// The expiry is the end of a day where the administrator is
const expiryFromDay = day => (day ? new Date(`${day}T23:59:59.999`).toISOString() : '');
function dayFromExpiry(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function accountTag(user) {
  if (user.disabled) return ' <span class="tag" title="Turned off by an administrator">Off</span>';
  if (!user.expiresAt) return '';
  const expired = Date.parse(user.expiresAt) <= Date.now();
  const day = new Date(user.expiresAt).toLocaleDateString();
  return ` <span class="tag" title="${escapeHtml(`${expired ? 'Expired' : 'Expires'} ${new Date(user.expiresAt).toLocaleString()}`)}">${expired ? 'Expired' : `Until ${escapeHtml(day)}`}</span>`;
}

async function loadUsers() {
  const users = await ipcRenderer.invoke('get-all-users');
  const memberships = await ipcRenderer.invoke('get-group-memberships').catch(() => ({}));
  loadGroups();

  const tbody = document.querySelector('#users-table tbody');
  tbody.innerHTML = users.map(user => `
    <tr>
      <td>${escapeHtml(user.username)}${user.portalEnabled ? ' <span class="tag" title="Can use the web file portal">Web files</span>' : ''}${user.allowedIps ? ` <span class="tag" title="${escapeHtml('Only from: ' + user.allowedIps)}">IP limited</span>` : ''}${accountTag(user)}</td>
      <td>${user.passwordEnabled ? '✓' : '✗'}</td>
      <td>${user.publicKey ? '✓' : '✗'}</td>
      <td>${user.guiEnabled ? (user.guiRole === 'viewer' ? '✓ read-only' : '✓') : '✗'}</td>
      <td class="user-groups">${escapeHtml((memberships[user.username] || []).join(', '))}</td>
      <td>
        <button class="btn btn-primary" onclick="editUser(${jsArg(user.username)})">Edit</button>
        ${user.username !== 'admin' ? `<button class="btn btn-danger" onclick="deleteUser(${jsArg(user.username)})">Delete</button>` : ''}
      </td>
    </tr>
  `).join('');
}

// ── Groups ──
const GROUP_PERMISSIONS = [
  ['canRead', 'Read'], ['canCreate', 'Create'], ['canEdit', 'Edit'], ['canAppend', 'Append'],
  ['canDelete', 'Delete'], ['canList', 'List'], ['canCreateDir', 'Make folders'], ['canRename', 'Rename'],
];
const GROUP_FOLDER_FLAGS = [
  ['canRead', 'Read', true], ['canWrite', 'Write', true], ['canDelete', 'Delete', false],
  ['canList', 'List', true], ['canCreateDir', 'Make folders', false], ['canRename', 'Rename', false],
  ['applyToSubdirs', 'Subfolders', true],
];

async function loadGroups() {
  const tbody = document.getElementById('groups-table');
  if (!tbody) return;
  const list = await ipcRenderer.invoke('get-groups');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-state">No groups yet</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(g => `
    <tr>
      <td>${escapeHtml(g.name)}</td>
      <td>${escapeHtml(g.description || '')}</td>
      <td>${Number(g.memberCount) || 0}</td>
      <td>
        <button class="btn btn-primary" onclick="showGroupModal(${Number(g.id)})">Edit</button>
        <button class="btn btn-danger" onclick="deleteGroup(${Number(g.id)}, ${jsArg(g.name)})">Delete</button>
      </td>
    </tr>`).join('');
}

function groupFolderRow(folder = {}) {
  const row = document.createElement('div');
  row.className = 'group-folder';
  row.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 8px;';
  if (folder.id !== undefined) row.dataset.id = String(folder.id);
  row.innerHTML = `
    <input type="text" class="gf-virtual" placeholder="/shared" style="width: 140px;" value="${escapeHtml(folder.virtualPath || '')}" aria-label="Virtual path">
    <input type="text" class="gf-local" placeholder="Local folder" style="flex: 1; min-width: 180px;" value="${escapeHtml(folder.localPath || '')}" aria-label="Local folder">
    ${GROUP_FOLDER_FLAGS.map(([key, label, on]) => `
      <label style="font-weight: normal;"><input type="checkbox" class="gf-flag" data-flag="${key}" ${(folder[key] ?? on) ? 'checked' : ''}> ${label}</label>`).join('')}
    <button type="button" class="btn btn-danger gf-remove" onclick="this.parentElement.remove()">Remove</button>`;
  return row;
}

function addGroupFolderRow(folder) {
  document.getElementById('groupFolders').appendChild(groupFolderRow(folder));
}

async function showGroupModal(id) {
  const [users, listeners, group] = await Promise.all([
    ipcRenderer.invoke('get-all-users'),
    ipcRenderer.invoke('get-all-listeners'),
    id ? ipcRenderer.invoke('get-group', id) : Promise.resolve(null),
  ]);
  const form = document.getElementById('groupForm');
  form.reset();
  form.elements.namedItem('id').value = group ? String(group.id) : '';
  form.elements.namedItem('name').value = group ? group.name : '';
  form.elements.namedItem('description').value = group?.description || '';
  form.elements.namedItem('requireTwoFactor').checked = !!group?.requireTwoFactor;
  document.getElementById('groupModalTitle').textContent = group ? `Edit Group: ${group.name}` : 'Add Group';

  const members = new Set(group?.members || []);
  document.getElementById('groupMembers').innerHTML = users.length
    ? users.map((u, i) => `
      <div class="checkbox-group"><input type="checkbox" class="group-member" id="gm-${i}" value="${escapeHtml(u.username)}" ${members.has(u.username) ? 'checked' : ''}><label for="gm-${i}">${escapeHtml(u.username)}</label></div>`).join('')
    : '<p class="empty-state">No users yet</p>';

  const access = new Map((group?.listeners || []).map(l => [l.listenerId, l.permissions]));
  document.getElementById('groupListeners').innerHTML = listeners.length
    ? listeners.map(l => {
      const perms = access.get(l.id);
      return `
      <div class="group-listener" data-listener-id="${Number(l.id)}" style="margin-bottom: 8px;">
        <label><input type="checkbox" class="gl-enabled" ${perms ? 'checked' : ''}> ${escapeHtml(l.name)} (${escapeHtml(l.protocol)} :${Number(l.port)})</label>
        <div class="permissions-grid" style="margin-left: 22px;">
          ${GROUP_PERMISSIONS.map(([key, label]) => `
            <label style="font-weight: normal;"><input type="checkbox" class="gl-perm" data-perm="${key}" ${!perms || perms[key] ? 'checked' : ''}> ${label}</label>`).join('')}
        </div>
      </div>`;
    }).join('')
    : '<p class="empty-state">No listeners yet</p>';

  const folders = document.getElementById('groupFolders');
  folders.innerHTML = '';
  for (const f of group?.folders || []) folders.appendChild(groupFolderRow(f));
  showModal('groupModal');
}

function readGroupForm() {
  const form = document.getElementById('groupForm');
  return {
    name: form.elements.namedItem('name').value.trim(),
    description: form.elements.namedItem('description').value.trim() || null,
    requireTwoFactor: form.elements.namedItem('requireTwoFactor').checked,
    members: [...document.querySelectorAll('#groupMembers .group-member:checked')].map(c => c.value),
    listeners: [...document.querySelectorAll('#groupListeners .group-listener')]
      .filter(div => div.querySelector('.gl-enabled').checked)
      .map(div => ({
        listenerId: Number(div.dataset.listenerId),
        permissions: Object.fromEntries([...div.querySelectorAll('.gl-perm')].map(c => [c.dataset.perm, c.checked])),
      })),
    folders: [...document.querySelectorAll('#groupFolders .group-folder')].map(row => {
      /** @type {Record<string, any>} */
      const folder = {
        virtualPath: row.querySelector('.gf-virtual').value.trim(),
        localPath: row.querySelector('.gf-local').value.trim(),
        ...Object.fromEntries([...row.querySelectorAll('.gf-flag')].map(c => [c.dataset.flag, c.checked])),
      };
      folder.canAppend = folder.canWrite;
      if (row.dataset.id) folder.id = Number(row.dataset.id);
      return folder;
    }),
  };
}

async function deleteGroup(id, name) {
  if (!confirm(`Delete the group "${name}"? Its members keep their own access.`)) return;
  try {
    await ipcRenderer.invoke('delete-group', id);
  } catch (err) {
    alert(`Failed to delete group: ${err.message}`);
  }
  loadUsers();
}

document.getElementById('groupForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = e.target.elements.namedItem('id').value;
  try {
    const data = readGroupForm();
    if (id) await ipcRenderer.invoke('update-group', Number(id), data);
    else await ipcRenderer.invoke('create-group', data);
    closeModal('groupModal');
    loadUsers();
  } catch (err) {
    alert(`Failed to save group: ${err.message}`);
  }
});

async function editUser(username) {
  const user = await ipcRenderer.invoke('get-user', username);
  const listeners = await ipcRenderer.invoke('get-all-listeners');
  const userListeners = await ipcRenderer.invoke('get-user-listeners', user.id);
  const virtualPaths = await ipcRenderer.invoke('get-virtual-paths', user.id);
  
  currentEditingUser = user;
  currentUserVirtualPaths = virtualPaths;
  const title = document.getElementById('editUserTitle');
  if (title) title.textContent = `Edit User: ${username}`;
  
  const fields = document.getElementById('editUserForm').elements;
  fields.namedItem('username').value = username;
  fields.namedItem('password').value = '';
  fields.namedItem('passwordEnabled').checked = user.passwordEnabled;
  fields.namedItem('publicKey').value = user.publicKey || '';
  fields.namedItem('guiEnabled').checked = user.guiEnabled;
  fields.namedItem('guiRole').value = user.guiRole === 'viewer' ? 'viewer' : 'admin';
  syncGuiRoleField();
  fields.namedItem('mustChangePassword').checked = !!user.mustChangePassword;
  fields.namedItem('portalEnabled').checked = !!user.portalEnabled;
  fields.namedItem('allowedIps').value = user.allowedIps || '';
  fields.namedItem('authSource').value = user.authSource || 'local';
  fields.namedItem('disabled').checked = !!user.disabled;
  fields.namedItem('expiresOn').value = dayFromExpiry(user.expiresAt);
  fields.namedItem('quotaMb').value = user.quotaBytes ? Math.round(user.quotaBytes / 1048576 * 100) / 100 : '';
  fields.namedItem('uploadLimitKBps').value = user.uploadLimitKBps || '';
  fields.namedItem('downloadLimitKBps').value = user.downloadLimitKBps || '';
  const usageLabel = document.querySelector('#editUserForm .quota-usage');
  usageLabel.textContent = 'Checking usage…';
  ipcRenderer.invoke('get-user-usage', username)
    .then(u => { usageLabel.textContent = `Currently using ${formatBytes(u.usedBytes)}${u.quotaBytes ? ` of ${formatBytes(u.quotaBytes)}` : ''}`; })
    .catch(() => { usageLabel.textContent = ''; });
  // 2FA can only be reset by an admin, never switched on for someone
  fields.namedItem('totpEnabled').checked = !!user.totpEnabled;
  fields.namedItem('totpEnabled').disabled = !user.totpEnabled;
  
  // Populate listeners with permissions
  let listenersHtml = '';
  for (const listener of listeners) {
    const isSubscribed = userListeners.includes(listener.id);
    const permission = await ipcRenderer.invoke('get-permission', user.id, listener.id);
    
    listenersHtml += `
      <div class="access-listener${isSubscribed ? ' on' : ''}">
        <div class="checkbox-group" style="margin-bottom: 10px;">
          <input type="checkbox" id="listener-${listener.id}" value="${listener.id}" ${isSubscribed ? 'checked' : ''} onchange="toggleListenerPermissions(${listener.id})">
          <label for="listener-${listener.id}" style="font-weight: 600;">${escapeHtml(listener.name)} (${escapeHtml(listener.protocol)}:${escapeHtml(listener.port)})</label>
        </div>
        <div id="permissions-${listener.id}" style="display: ${isSubscribed ? 'block' : 'none'}; margin-left: 25px;">
          <div class="muted" style="font-weight: 500; margin-bottom: 8px;">Permissions:</div>
          <div class="permissions-grid">
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canRead" ${permission?.canRead !== false ? 'checked' : ''}>
              <label for="perm-${listener.id}-canRead">Read Files</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canCreate" ${permission?.canCreate ? 'checked' : ''}>
              <label for="perm-${listener.id}-canCreate">Create Files</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canEdit" ${permission?.canEdit ? 'checked' : ''}>
              <label for="perm-${listener.id}-canEdit">Edit Files</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canAppend" ${permission?.canAppend ? 'checked' : ''}>
              <label for="perm-${listener.id}-canAppend">Append to Files</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canDelete" ${permission?.canDelete ? 'checked' : ''}>
              <label for="perm-${listener.id}-canDelete">Delete Files</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canList" ${permission?.canList !== false ? 'checked' : ''}>
              <label for="perm-${listener.id}-canList">List Directories</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canCreateDir" ${permission?.canCreateDir ? 'checked' : ''}>
              <label for="perm-${listener.id}-canCreateDir">Create Directories</label>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="perm-${listener.id}-canRename" ${permission?.canRename ? 'checked' : ''}>
              <label for="perm-${listener.id}-canRename">Rename Files</label>
            </div>
          </div>
          <div style="margin-top: 10px;">
            <button type="button" class="btn btn-small" onclick="setAllPermissions(${listener.id}, true)">Select All</button>
            <button type="button" class="btn btn-small" onclick="setAllPermissions(${listener.id}, false)">Clear All</button>
            <button type="button" class="btn btn-small" onclick="setReadOnlyPermissions(${listener.id})">Read Only</button>
          </div>
        </div>
      </div>
    `;
  }
  
  document.getElementById('userListenersCheckboxes').innerHTML = listenersHtml;
  
  // Display virtual paths
  renderVirtualPaths();
  
  selectTab(document.getElementById('userTab-signin'));
  showModal('editUserModal');
}

function toggleListenerPermissions(listenerId) {
  const checkbox = document.getElementById(`listener-${listenerId}`);
  const permissionsDiv = document.getElementById(`permissions-${listenerId}`);
  permissionsDiv.style.display = checkbox.checked ? 'block' : 'none';
  permissionsDiv.parentElement.classList.toggle('on', checkbox.checked);
}

function setAllPermissions(listenerId, value) {
  const permissions = ['canRead', 'canCreate', 'canEdit', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename'];
  permissions.forEach(perm => {
    document.getElementById(`perm-${listenerId}-${perm}`).checked = value;
  });
}

function setReadOnlyPermissions(listenerId) {
  const permissions = ['canRead', 'canCreate', 'canEdit', 'canAppend', 'canDelete', 'canList', 'canCreateDir', 'canRename'];
  permissions.forEach(perm => {
    document.getElementById(`perm-${listenerId}-${perm}`).checked = (perm === 'canList' || perm === 'canRead');
  });
}

function renderVirtualPaths() {
  const html = currentUserVirtualPaths.map((vp, index) => `
    <div class="virtual-path-item">
      <div>
        <strong>${escapeHtml(vp.virtualPath)}</strong> → ${escapeHtml(describeLocalPath(vp.localPath))}
        <div class="muted" style="font-size: 0.85em; margin-top: 5px;">
          Permissions: ${[
            vp.canRead ? 'Read' : null,
            vp.canWrite ? 'Write' : null,
            vp.canAppend ? 'Append' : null,
            vp.canList ? 'List' : null,
            vp.canDelete ? 'Delete' : null,
            vp.canCreateDir ? 'CreateDir' : null,
            vp.canRename ? 'Rename' : null
          ].filter(Boolean).join(', ') || 'None'}
          ${vp.applyToSubdirs === false ? '· this folder only (not subfolders)' : '· includes subfolders'}
        </div>
      </div>
      <div>
        <button type="button" class="btn" onclick="editVirtualPath(${index})">Edit</button>
        <button type="button" class="btn btn-danger" onclick="removeVirtualPath(${index})">Remove</button>
      </div>
    </div>
  `).join('');
  
  document.getElementById('virtualPathsList').innerHTML = html || '<p>No virtual paths configured</p>';
}

function addVirtualPath() {
  document.getElementById('virtualPathModalTitle').textContent = 'Add Virtual Path';
  document.getElementById('vpIndex').value = '-1';
  document.getElementById('vpVirtualPath').value = '';
  document.getElementById('vpRealPath').value = '';
  fillVpStorageOptions('local');
  document.getElementById('vpCanRead').checked = true;
  document.getElementById('vpCanWrite').checked = true;
  document.getElementById('vpCanAppend').checked = true;
  document.getElementById('vpCanDelete').checked = false;
  document.getElementById('vpCanList').checked = true;
  document.getElementById('vpCanCreateDir').checked = false;
  document.getElementById('vpCanRename').checked = false;
  document.getElementById('vpApplyToSubdirs').checked = true;
  showModal('virtualPathModal');
}

function editVirtualPath(index) {
  const vp = currentUserVirtualPaths[index];
  document.getElementById('virtualPathModalTitle').textContent = 'Edit Virtual Path';
  document.getElementById('vpIndex').value = index;
  document.getElementById('vpVirtualPath').value = vp.virtualPath;
  const cloudLocation = parseCloudLocation(vp.localPath);
  document.getElementById('vpRealPath').value = cloudLocation ? cloudLocation.prefix : vp.localPath;
  fillVpStorageOptions(cloudLocation ? cloudLocation.id : 'local');
  document.getElementById('vpCanRead').checked = vp.canRead !== false;
  document.getElementById('vpCanWrite').checked = vp.canWrite !== false;
  document.getElementById('vpCanAppend').checked = vp.canAppend !== false;
  document.getElementById('vpCanDelete').checked = vp.canDelete || false;
  document.getElementById('vpCanList').checked = vp.canList !== false;
  document.getElementById('vpCanCreateDir').checked = vp.canCreateDir || false;
  document.getElementById('vpCanRename').checked = vp.canRename || false;
  document.getElementById('vpApplyToSubdirs').checked = vp.applyToSubdirs !== false;
  showModal('virtualPathModal');
}

async function browseFolderForVirtualPath() {
  const result = await ipcRenderer.invoke('select-directory');
  if (result) {
    document.getElementById('vpRealPath').value = result;
  }
}

function removeVirtualPath(index) {
  currentUserVirtualPaths.splice(index, 1);
  renderVirtualPaths();
}

async function deleteUser(username) {
  if (!confirm(`Are you sure you want to delete user "${username}"?`)) return;
  
  try {
    await ipcRenderer.invoke('delete-user', username);
    loadUsers();
  } catch (err) {
    alert(`Failed to delete user: ${err.message}`);
  }
}

// Activity Chart Functions
function initializeActivityChart() {
  // Initialize with zeros
  activityChartData = Array(CHART_DATA_POINTS).fill(null).map(() => ({ success: 0, error: 0, timestamp: Date.now() }));
  
  // Draw initial empty chart
  drawActivityChart();
  
  // Start update interval
  if (activityChartInterval) clearInterval(activityChartInterval);
  activityChartInterval = setInterval(updateActivityChart, CHART_UPDATE_INTERVAL);
}

async function updateActivityChart() {
  try {
    // Count the entries logged since the previous poll by their ids. Timestamps only
    // have whole-second precision, so a "last second" window by time missed most of them.
    const recent = await ipcRenderer.invoke('get-recent-activities', undefined, 500);
    const maxId = recent.reduce((m, a) => Math.max(m, a.id || 0), 0);
    // First poll, or the log was cleared and ids started again: nothing to count yet.
    const baseline = lastChartActivityId === null || maxId < lastChartActivityId;
    const fresh = baseline ? [] : recent.filter(a => (a.id || 0) > lastChartActivityId);
    lastChartActivityId = maxId;

    // Count successes and errors
    const successCount = fresh.filter(a => a.success).length;
    const errorCount = fresh.filter(a => !a.success).length;

    // Add new data point
    activityChartData.push({ success: successCount, error: errorCount, timestamp: Date.now() });
    
    // Remove old data point
    if (activityChartData.length > CHART_DATA_POINTS) {
      activityChartData.shift();
    }
    
    // Redraw chart
    drawActivityChart();
  } catch (err) {
    console.error('Error updating activity chart:', err);
  }
}

function drawActivityChart() {
  const canvas = document.getElementById('activityChart');
  if (!canvas) return;
  
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  
  // Set canvas size to match display size
  canvas.width = rect.width * window.devicePixelRatio;
  canvas.height = rect.height * window.devicePixelRatio;
  ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
  
  const width = rect.width;
  const height = rect.height;
  const padding = 5;
  const chartWidth = width - padding * 2;
  const chartHeight = height - padding * 2;
  
  ctx.clearRect(0, 0, width, height);
  const theme = getComputedStyle(document.documentElement);
  const color = (name, fallback) => theme.getPropertyValue(name).trim() || fallback;
  const okColor = color('--ok', '#1f8a4c');
  const errorColor = color('--danger', '#c93a3a');
  
  // Find max value for scaling
  let maxValue = 10; // Minimum scale
  activityChartData.forEach(point => {
    const total = point.success + point.error;
    if (total > maxValue) maxValue = total;
  });
  
  // Update max value display
  const maxDisplay = document.getElementById('chartMaxValue');
  if (maxDisplay) {
    maxDisplay.textContent = `${maxValue} events/s`;
  }
  
  // Draw grid lines
  ctx.strokeStyle = color('--border', '#e2e5ec');
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padding + (chartHeight / 4) * i;
    ctx.beginPath();
    ctx.moveTo(padding, y);
    ctx.lineTo(width - padding, y);
    ctx.stroke();
  }
  
  if (activityChartData.length < 2) return;
  
  const pointWidth = chartWidth / (CHART_DATA_POINTS - 1);
  
  // Draw error area (stacked on top)
  ctx.beginPath();
  activityChartData.forEach((point, i) => {
    const x = padding + (i * pointWidth);
    const successHeight = (point.success / maxValue) * chartHeight;
    const errorHeight = (point.error / maxValue) * chartHeight;
    const totalHeight = successHeight + errorHeight;
    const y = padding + chartHeight - totalHeight;
    
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  });
  
  // Complete the error area
  for (let i = activityChartData.length - 1; i >= 0; i--) {
    const x = padding + (i * pointWidth);
    const successHeight = (activityChartData[i].success / maxValue) * chartHeight;
    const y = padding + chartHeight - successHeight;
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.globalAlpha = 0.25;
  ctx.fillStyle = errorColor;
  ctx.fill();
  ctx.globalAlpha = 1;
  
  // Draw error line
  ctx.beginPath();
  activityChartData.forEach((point, i) => {
    const x = padding + (i * pointWidth);
    const successHeight = (point.success / maxValue) * chartHeight;
    const errorHeight = (point.error / maxValue) * chartHeight;
    const totalHeight = successHeight + errorHeight;
    const y = padding + chartHeight - totalHeight;
    
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  });
  ctx.strokeStyle = errorColor;
  ctx.lineWidth = 2;
  ctx.stroke();
  
  // Draw success area
  ctx.beginPath();
  activityChartData.forEach((point, i) => {
    const x = padding + (i * pointWidth);
    const successHeight = (point.success / maxValue) * chartHeight;
    const y = padding + chartHeight - successHeight;
    
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  });
  
  // Complete the success area
  ctx.lineTo(padding + chartWidth, padding + chartHeight);
  ctx.lineTo(padding, padding + chartHeight);
  ctx.closePath();
  ctx.globalAlpha = 0.25;
  ctx.fillStyle = okColor;
  ctx.fill();
  ctx.globalAlpha = 1;
  
  // Draw success line
  ctx.beginPath();
  activityChartData.forEach((point, i) => {
    const x = padding + (i * pointWidth);
    const successHeight = (point.success / maxValue) * chartHeight;
    const y = padding + chartHeight - successHeight;
    
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  });
  ctx.strokeStyle = okColor;
  ctx.lineWidth = 2;
  ctx.stroke();
}

// Activity Log
let listenerNamesCache = {};

async function loadActivityLog() {
  // Load listener names for mapping
  const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
  listenerNamesCache = {};
  statuses.forEach(s => {
    if (s && s.listener && s.listener.id) {
      listenerNamesCache[s.listener.id] = s.listener.name;
    }
  });
  
  const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 200);
  displayActivities('full-activity-log', activities);
  
  // Update activity count
  const count = await ipcRenderer.invoke('get-activity-count');
  document.getElementById('activityCount').textContent = count;
  
  // Update retention display
  const settings = await ipcRenderer.invoke('get-all-settings');
  document.getElementById('logRetentionDisplay').textContent = settings.logRetentionDays || '30';
}

async function copyActivityLog() {
  try {
    const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
    const tempCache = {};
    statuses.forEach(s => {
      tempCache[s.listener.id] = s.listener.name;
    });
    
    const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 10000);
    const logText = activities.map(a => {
      const date = new Date(a.timestamp + 'Z');
      const timestamp = date.toLocaleString('en-US', {
        month: '2-digit',
        day: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      });
      
      let listenerName = 'Admin GUI';
      if (a.listenerId !== null && tempCache[a.listenerId]) {
        listenerName = tempCache[a.listenerId];
      }
      
      return `[${timestamp}] [${listenerName}] ${a.username}: ${a.action} ${a.path}`;
    }).join('\n');
    
    await navigator.clipboard.writeText(logText);
    alert('Activity log copied to clipboard!');
  } catch (err) {
    alert('Failed to copy activity log: ' + err.message);
  }
}

async function saveActivityLog() {
  try {
    const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
    const tempCache = {};
    statuses.forEach(s => {
      tempCache[s.listener.id] = s.listener.name;
    });
    
    const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 10000);
    
    // Create CSV content
    const csvHeader = 'Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256\n';
    const csvRows = activities.map(a => {
      const date = new Date(a.timestamp + 'Z');
      const timestamp = date.toLocaleString('en-US', {
        month: '2-digit',
        day: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      });
      
      let listenerName = 'Admin GUI';
      if (a.listenerId !== null && tempCache[a.listenerId]) {
        listenerName = tempCache[a.listenerId];
      }
      
      // Escape CSV values
      const escapeCSV = (val) => `"${String(val).replace(/"/g, '""')}"`;
      
      return `${escapeCSV(timestamp)},${escapeCSV(listenerName)},${escapeCSV(a.username)},${escapeCSV(a.action)},${escapeCSV(a.path)},${a.success},${a.bytes ?? ''},${a.checksum ?? ''}`;
    }).join('\n');
    
    const csvContent = csvHeader + csvRows;
    
    // Use Electron's dialog to save file
    const result = await ipcRenderer.invoke('save-activity-log', csvContent);
    
    if (result.success) {
      alert('Activity log saved successfully!');
    } else if (result.cancelled) {
      // User cancelled, do nothing
    } else {
      alert('Failed to save activity log: ' + result.error);
    }
  } catch (err) {
    alert('Failed to save activity log: ' + err.message);
  }
}

function displayActivities(elementId, activities) {
  const html = activities.map(a => {
    // Parse UTC timestamp and convert to local time
    const date = new Date(a.timestamp + 'Z'); // Add 'Z' to ensure it's treated as UTC
    const timestamp = date.toLocaleString('en-US', {
      month: '2-digit',
      day: '2-digit', 
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    });
    const cssClass = a.success ? 'activity-success' : 'activity-error';
    
    // Get friendly name for listener
    let listenerName = 'Admin GUI';
    if (a.listenerId !== null && a.listenerId !== undefined) {
      // Try to get from cache, fallback to listener ID if not found
      listenerName = listenerNamesCache[a.listenerId] || `Listener ${a.listenerId}`;
    }
    
    const size = a.bytes ? ` (${formatBytes(a.bytes)})` : '';
    const sum = a.checksum ? ` <span title="SHA-256 ${escapeHtml(a.checksum)}" class="muted">sha256:${escapeHtml(a.checksum.slice(0, 12))}…</span>` : '';
    return `<div class="activity-item ${cssClass}" data-success="${a.success ? '1' : '0'}">[${timestamp}] [${escapeHtml(listenerName)}] ${escapeHtml(a.username)}: ${escapeHtml(a.action)} ${escapeHtml(a.path)}${size}${sum}</div>`;
  }).join('');
  
  document.getElementById(elementId).innerHTML = html || '<div class="empty-state">No activity yet</div>';
  if (elementId === 'full-activity-log') filterActivityLog();
}

/** Show only the activity entries matching the filter box (and "Failures only"). */
function filterActivityLog() {
  const box = document.getElementById('activityFilter');
  const failuresOnly = document.getElementById('activityFailuresOnly');
  const log = document.getElementById('full-activity-log');
  if (!box || !log) return;
  const words = box.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  const items = log.querySelectorAll('.activity-item');
  items.forEach(item => {
    const text = item.textContent.toLowerCase();
    const match = words.every(w => text.includes(w)) && (!failuresOnly || !failuresOnly.checked || item.dataset.success === '0');
    item.style.display = match ? '' : 'none';
    if (match) shown++;
  });
  let note = log.querySelector('.filter-empty');
  if (items.length && shown === 0) {
    if (!note) {
      note = document.createElement('div');
      note.className = 'empty-state filter-empty';
      note.textContent = 'No entries match the filter';
      log.appendChild(note);
    }
  } else if (note) {
    note.remove();
  }
}

/** The GUI role only matters for users with GUI access. */
function syncGuiRoleField() {
  const form = document.getElementById('editUserForm');
  if (!form) return;
  const gui = form.elements.namedItem('guiEnabled');
  const role = form.elements.namedItem('guiRole');
  if (gui && role) role.disabled = !gui.checked;
}

function showClearActivityModal() {
  // Set default to 30 days ago
  const date = new Date();
  date.setDate(date.getDate() - 30);
  // the field is in local time
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  document.getElementById('clearBeforeDate').value = date.toISOString().slice(0, 16);
  showModal('clearActivityModal');
}

async function clearAllActivities() {
  if (!confirm('Are you sure you want to delete ALL activity logs? This cannot be undone.')) return;
  
  try {
    const result = await ipcRenderer.invoke('clear-all-activities');
    alert(`Deleted ${result.count} activity log entries.`);
    loadActivityLog();
  } catch (err) {
    alert(`Failed to clear activities: ${err.message}`);
  }
}

async function showLogSettingsModal() {
  const settings = await ipcRenderer.invoke('get-all-settings');
  document.getElementById('logRetentionDays').value = settings.logRetentionDays || '30';
  
  // Check for old logs
  const stats = await ipcRenderer.invoke('get-old-logs-stats', parseInt(settings.logRetentionDays || '30'));
  document.getElementById('oldLogsStatus').innerHTML = 
    `Found <strong>${stats.count}</strong> log(s) older than ${settings.logRetentionDays || '30'} days` +
    (stats.count > 0 ? ' (they are cleaned up automatically within a day, or now with Cleanup Now)' : '');
  
  showModal('logSettingsModal');
}

async function cleanupOldLogsNow() {
  if (!confirm('Clean up old logs now based on current retention settings?')) return;
  
  try {
    const result = await ipcRenderer.invoke('cleanup-old-activities');
    alert(`Deleted ${result.count} old activity log entries.`);
    closeModal('logSettingsModal');
    loadActivityLog();
  } catch (err) {
    alert(`Failed to cleanup old logs: ${err.message}`);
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

document.getElementById('addUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(/** @type {HTMLFormElement} */ (e.target));
  const data = {
    username: formData.get('username'),
    password: formData.get('password') || undefined,
    passwordEnabled: formData.get('passwordEnabled') === 'on',
    publicKey: formData.get('publicKey') || undefined,
    guiEnabled: formData.get('guiEnabled') === 'on',
    // read the field itself: it is disabled (left out of FormData) while GUI access is off
    guiRole: e.target.elements.namedItem('guiRole').value === 'viewer' ? 'viewer' : 'admin',
    mustChangePassword: formData.get('mustChangePassword') === 'on',
    portalEnabled: formData.get('portalEnabled') === 'on',
    allowedIps: (formData.get('allowedIps') || '').trim(),
    authSource: formData.get('authSource') || 'local',
    disabled: formData.get('disabled') === 'on',
    expiresAt: expiryFromDay(formData.get('expiresOn')),
    quotaMb: (formData.get('quotaMb') || '').trim(),
    uploadLimitKBps: (formData.get('uploadLimitKBps') || '').trim(),
    downloadLimitKBps: (formData.get('downloadLimitKBps') || '').trim()
  };
  
  try {
    await ipcRenderer.invoke('create-user', data);
    closeModal('addUserModal');
    e.target.reset();
    loadUsers();
  } catch (err) {
    alert(`Failed to create user: ${err.message}`);
  }
});

function virtualPathTarget() {
  const storage = document.getElementById('vpStorage').value;
  const value = document.getElementById('vpRealPath').value.trim();
  if (storage === 'local') return value;
  const prefix = value.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').join('/');
  return `cloud://${Number(storage)}${prefix ? '/' + prefix : ''}`;
}

document.getElementById('virtualPathForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const index = parseInt(document.getElementById('vpIndex').value);
  const vp = {
    virtualPath: document.getElementById('vpVirtualPath').value,
    localPath: virtualPathTarget(),
    userId: currentEditingUser.id,
    canRead: document.getElementById('vpCanRead').checked,
    canWrite: document.getElementById('vpCanWrite').checked,
    canAppend: document.getElementById('vpCanAppend').checked,
    canDelete: document.getElementById('vpCanDelete').checked,
    canList: document.getElementById('vpCanList').checked,
    canCreateDir: document.getElementById('vpCanCreateDir').checked,
    canRename: document.getElementById('vpCanRename').checked,
    applyToSubdirs: document.getElementById('vpApplyToSubdirs').checked
  };
  
  if (index === -1) {
    currentUserVirtualPaths.push(vp);
  } else {
    currentUserVirtualPaths[index] = { ...currentUserVirtualPaths[index], ...vp };
  }
  
  renderVirtualPaths();
  closeModal('virtualPathModal');
});

document.getElementById('editUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(/** @type {HTMLFormElement} */ (e.target));
  const username = formData.get('username');
  
  const data = {
    password: formData.get('password') || undefined,
    passwordEnabled: formData.get('passwordEnabled') === 'on',
    publicKey: formData.get('publicKey') || '', // empty removes the keys (undefined would keep them)
    guiEnabled: formData.get('guiEnabled') === 'on',
    // read the field itself: it is disabled (left out of FormData) while GUI access is off
    guiRole: e.target.elements.namedItem('guiRole').value === 'viewer' ? 'viewer' : 'admin',
    mustChangePassword: formData.get('mustChangePassword') === 'on',
    portalEnabled: formData.get('portalEnabled') === 'on',
    allowedIps: (formData.get('allowedIps') || '').trim(),
    authSource: formData.get('authSource') || 'local',
    disabled: formData.get('disabled') === 'on',
    expiresAt: expiryFromDay(formData.get('expiresOn')),
    quotaMb: (formData.get('quotaMb') || '').trim(),
    uploadLimitKBps: (formData.get('uploadLimitKBps') || '').trim(),
    downloadLimitKBps: (formData.get('downloadLimitKBps') || '').trim()
  };
  
  // the day was not touched: keep the exact time (set through the API, or in another time zone)
  if (currentEditingUser && formData.get('expiresOn') === dayFromExpiry(currentEditingUser.expiresAt)) delete data.expiresAt;

  if (currentEditingUser && currentEditingUser.totpEnabled && !e.target.elements.namedItem('totpEnabled').checked) {
    data.totpEnabled = false;
  }

  // Get selected listeners and their permissions
  const listeners = await ipcRenderer.invoke('get-all-listeners');
  const selectedListeners = [];
  const permissions = [];
  
  for (const listener of listeners) {
    const checkbox = document.getElementById(`listener-${listener.id}`);
    if (checkbox && checkbox.checked) {
      selectedListeners.push(listener.id);
      
      // Get permissions for this listener
      const permission = {
        userId: currentEditingUser.id,
        listenerId: listener.id,
        canRead: document.getElementById(`perm-${listener.id}-canRead`)?.checked ?? true,
        canCreate: document.getElementById(`perm-${listener.id}-canCreate`)?.checked || false,
        canEdit: document.getElementById(`perm-${listener.id}-canEdit`)?.checked || false,
        canAppend: document.getElementById(`perm-${listener.id}-canAppend`)?.checked || false,
        canDelete: document.getElementById(`perm-${listener.id}-canDelete`)?.checked || false,
        canList: document.getElementById(`perm-${listener.id}-canList`)?.checked ?? true,
        canCreateDir: document.getElementById(`perm-${listener.id}-canCreateDir`)?.checked || false,
        canRename: document.getElementById(`perm-${listener.id}-canRename`)?.checked || false
      };
      permissions.push(permission);
    }
  }
  
  try {
    await ipcRenderer.invoke('update-user', username, data, selectedListeners, currentUserVirtualPaths, permissions);
    closeModal('editUserModal');
    loadUsers();
  } catch (err) {
    alert(`Failed to update user: ${err.message}`);
  }
});

document.getElementById('clearActivityForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const beforeDate = document.getElementById('clearBeforeDate').value;
  
  if (!confirm(`Delete all logs before ${new Date(beforeDate).toLocaleString()}? This cannot be undone.`)) return;
  
  try {
    const result = await ipcRenderer.invoke('clear-activities-by-date', new Date(beforeDate).toISOString());
    alert(`Deleted ${result.count} activity log entries.`);
    closeModal('clearActivityModal');
    loadActivityLog();
  } catch (err) {
    alert(`Failed to clear activities: ${err.message}`);
  }
});

document.getElementById('logSettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const retentionDays = document.getElementById('logRetentionDays').value;
  
  try {
    await ipcRenderer.invoke('set-setting', 'logRetentionDays', retentionDays);
    alert(`Log retention period updated to ${retentionDays} days.`);
    closeModal('logSettingsModal');
    loadActivityLog();
  } catch (err) {
    alert(`Failed to save settings: ${err.message}`);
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

// File Browser
async function loadFileBrowser() {
  const users = await ipcRenderer.invoke('get-all-users');
  const select = document.getElementById('fileBrowserUser');
  select.innerHTML = '<option value="">Select a user...</option>' +
    users.map(u => `<option value="${escapeHtml(u.username)}">${escapeHtml(u.username)}</option>`).join('');
  
  // Reset state
  currentFileBrowserUser = null;
  currentFileBrowserPath = '/';
  document.getElementById('fileBrowserContent').style.display = 'none';
  document.getElementById('fileBrowserEmpty').style.display = 'block';
}

async function loadUserFiles() {
  const username = document.getElementById('fileBrowserUser').value;
  if (!username) {
    document.getElementById('fileBrowserContent').style.display = 'none';
    document.getElementById('fileBrowserEmpty').style.display = 'block';
    return;
  }
  
  currentFileBrowserUser = username;
  currentFileBrowserPath = '/';
  await browsePath('/');
}

async function browsePath(path) {
  try {
    currentFileBrowserPath = path;
    const result = await ipcRenderer.invoke('browse-files', currentFileBrowserUser, path);
    
    document.getElementById('fileBrowserContent').style.display = 'block';
    document.getElementById('fileBrowserEmpty').style.display = 'none';
    
    renderBreadcrumb(path);
    renderFileList(result.files);
  } catch (err) {
    alert(`Failed to browse path: ${err.message}`);
  }
}

function renderBreadcrumb(path) {
  const parts = path.split('/').filter(p => p);
  let html = `<span class="breadcrumb-item" onclick="browsePath(${jsArg('/')})">Root</span>`;
  
  let currentPath = '';
  for (const part of parts) {
    currentPath += '/' + part;
    const pathForClick = currentPath; // Capture for onclick
    html += '<span class="breadcrumb-separator">/</span>';
    html += `<span class="breadcrumb-item" onclick="browsePath(${jsArg(pathForClick)})">${escapeHtml(part)}</span>`;
  }
  
  document.getElementById('fileBreadcrumb').innerHTML = html;
}

function renderFileList(files) {
  if (files.length === 0) {
    document.getElementById('fileList').innerHTML = '<div class="empty-state">No files in this directory</div>';
    return;
  }
  
  const html = files.map(file => {
    const isDirectory = file.type === 'directory' || file.isDirectory;
    const icon = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${isDirectory
      ? 'M3 6a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z'
      : 'M6 3h8l5 5v13H6zM14 3v5h5'}"/></svg>`;
    const size = isDirectory ? '' : formatBytes(file.size);
    const date = new Date(file.modified || file.mtime).toLocaleString();
    
    return `
      <div class="file-item">
        <div class="file-icon">${icon}</div>
        <div class="file-info">
          <div class="file-name">${escapeHtml(file.name)}</div>
          <div class="file-meta">${size} ${size ? '•' : ''} ${date}</div>
        </div>
        <div class="file-actions">
          ${isDirectory ? 
            `<button class="btn btn-primary" onclick="browsePath(${jsArg(currentFileBrowserPath === '/' ? '/' + file.name : currentFileBrowserPath + '/' + file.name)})">Open</button>` :
            `<button class="btn btn-success" onclick="downloadFile(${jsArg(file.name)})">Download</button>`
          }
        </div>
      </div>
    `;
  }).join('');
  
  document.getElementById('fileList').innerHTML = html;
}

async function downloadFile(filename) {
  try {
    const filePath = currentFileBrowserPath === '/' ? '/' + filename : currentFileBrowserPath + '/' + filename;
    const result = await ipcRenderer.invoke('download-file', currentFileBrowserUser, filePath);
    if (result.success) {
      alert(`File downloaded to: ${result.savedPath}`);
    }
  } catch (err) {
    alert(`Failed to download file: ${err.message}`);
  }
}

function formatBytes(bytes) {
  if (!(bytes > 0)) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.max(Math.floor(Math.log(bytes) / Math.log(k)), 0), sizes.length - 1);
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// Initial load
loadDashboard();
