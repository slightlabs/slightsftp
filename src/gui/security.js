/**
 * Recycle bin and Security panels: protocol and two-factor policy, backups, sign-in and certificate
 * services, API tokens, audit log forwarding, banned addresses.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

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
