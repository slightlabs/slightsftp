/**
 * Webhooks, email notifications and cloud storage connections.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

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
