/**
 * Automatic actions: rules that move, copy or delete files.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

let automationRules = [];

/** "Delete files under /incoming named *.log, untouched for 30 days (user ann), every 24 hours" */
function describeAutomationRule(r) {
  const what = { move: 'Move', copy: 'Copy', delete: 'Delete' }[r.action] || r.action;
  const which = `${r.trigger === 'upload' ? 'uploaded files' : 'files'}${r.folder && r.folder !== '/' ? ` in ${r.folder}` : ''}${r.filePattern ? ` named ${r.filePattern}` : ''}`;
  const to = r.targetFolder ? ` to ${r.targetFolder}` : '';
  const age = r.trigger === 'schedule' ? `, not changed for ${r.olderThanDays} day${r.olderThanDays === 1 ? '' : 's'}` : '';
  const who = `; ${r.usernameFilter ? `user ${r.usernameFilter}` : 'every user'}`;
  const when = r.trigger === 'schedule' ? `; every ${r.intervalHours === 1 ? 'hour' : `${r.intervalHours} hours`}` : '';
  return `${what} ${which}${age}${to}${who}${when}`;
}

async function loadAutomations() {
  automationRules = await ipcRenderer.invoke('get-automations');
  const tbody = document.getElementById('automations-table');
  if (!automationRules.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No automatic actions yet</td></tr>';
    return;
  }
  const small = text => `<div class="muted" style="font-size: 11px;">${escapeHtml(text)}</div>`;
  tbody.innerHTML = automationRules.map(r => `
    <tr>
      <td><strong>${escapeHtml(r.name)}</strong></td>
      <td style="overflow-wrap: anywhere;">${escapeHtml(describeAutomationRule(r))}</td>
      <td style="overflow-wrap: anywhere;">${r.lastRunAt ? `<span${String(r.lastResult).startsWith('failed') ? ' style="color: var(--danger);"' : ''}>${escapeHtml(r.lastResult)}</span>${small(new Date(r.lastRunAt).toLocaleString())}` : '—'}${r.nextRunAt ? small(`next: ${new Date(r.nextRunAt).toLocaleString()}`) : ''}</td>
      <td><input type="checkbox" aria-label="Enabled" ${r.enabled ? 'checked' : ''} onchange="toggleAutomation(${Number(r.id)}, this.checked)"></td>
      <td style="white-space: nowrap;">
        ${r.trigger === 'schedule' ? `<button class="btn" onclick="runAutomation(${Number(r.id)}, this)">Run now</button>` : ''}
        <button class="btn" onclick="showAutomationModal(${Number(r.id)})">Edit</button>
        <button class="btn btn-danger" onclick="deleteAutomation(${Number(r.id)})">Delete</button>
      </td>
    </tr>
  `).join('');
}

function updateAutomationFields() {
  const f = document.getElementById('automationForm').elements;
  const [trigger, action] = f.namedItem('kind').value.split(':');
  const scheduled = trigger === 'schedule';
  document.getElementById('automationTargetFields').style.display = action === 'delete' ? 'none' : '';
  document.getElementById('automationScheduleFields').style.display = scheduled ? '' : 'none';
  document.getElementById('automationPreviewBtn').style.display = scheduled ? '' : 'none';
  document.getElementById('automationFolderLabel').textContent = scheduled ? 'In folder' : 'Only in folder (optional)';
  f.namedItem('folder').required = scheduled;
  f.namedItem('targetFolder').required = action !== 'delete';
  f.namedItem('olderThanDays').required = scheduled;
  f.namedItem('intervalHours').required = scheduled;
  document.getElementById('automationResult').textContent = '';
}

function showAutomationModal(id) {
  const form = document.getElementById('automationForm');
  form.reset();
  const rule = id ? automationRules.find(r => r.id === id) : null;
  document.getElementById('automationModalTitle').textContent = rule ? 'Edit Automatic Action' : 'Add Automatic Action';
  const f = form.elements;
  f.namedItem('id').value = rule ? rule.id : '';
  if (rule) {
    f.namedItem('kind').value = `${rule.trigger}:${rule.action}`;
    for (const field of ['name', 'usernameFilter', 'folder', 'filePattern', 'targetFolder', 'onConflict']) f.namedItem(field).value = rule[field] || '';
    if (rule.trigger === 'schedule') {
      f.namedItem('olderThanDays').value = String(rule.olderThanDays);
      f.namedItem('intervalHours').value = String(rule.intervalHours);
    }
  }
  updateAutomationFields();
  showModal('automationModal');
  // suggestions only: the form works without them
  ipcRenderer.invoke('get-all-users').then(users => {
    document.getElementById('automationUsers').innerHTML = users.map(u => `<option value="${escapeHtml(u.username)}"></option>`).join('');
  }).catch(() => undefined);
}

function readAutomationForm() {
  const f = document.getElementById('automationForm').elements;
  const [trigger, action] = f.namedItem('kind').value.split(':');
  const rule = { trigger, action };
  for (const field of ['name', 'usernameFilter', 'folder', 'filePattern', 'onConflict']) rule[field] = f.namedItem(field).value.trim();
  if (action !== 'delete') rule.targetFolder = f.namedItem('targetFolder').value.trim();
  if (trigger === 'schedule') {
    rule.olderThanDays = f.namedItem('olderThanDays').value;
    rule.intervalHours = f.namedItem('intervalHours').value;
  }
  return rule;
}

function showAutomationError(message) {
  const out = document.getElementById('automationResult');
  out.style.color = 'var(--danger)';
  out.textContent = `✗ ${message}`;
}

/** What a scheduled rule, as it is in the form, would do now. */
async function previewAutomation() {
  const out = document.getElementById('automationResult');
  const btn = document.getElementById('automationPreviewBtn');
  const rule = readAutomationForm();
  if (!rule.name) delete rule.name;
  btn.disabled = true;
  out.style.color = 'var(--muted)';
  out.textContent = 'Looking…';
  try {
    const p = await ipcRenderer.invoke('preview-automation', rule);
    out.style.color = '';
    const verb = rule.action === 'delete' ? 'deleted' : 'moved';
    if (!p.files) {
      out.textContent = 'Nothing would be ' + verb + ' now.';
      return;
    }
    const more = p.files - p.list.length;
    out.innerHTML = `<strong>${p.files} file${p.files === 1 ? '' : 's'} (${formatBytes(p.bytes)}) would be ${verb} now:</strong>
      <ul style="max-height: 180px; overflow: auto; margin: 6px 0; padding-left: 20px; overflow-wrap: anywhere;">${p.list.map(x =>
        `<li>${escapeHtml(x.path)} <span class="muted">(${escapeHtml(x.username)}, ${new Date(x.modified).toLocaleDateString()})</span></li>`).join('')}</ul>
      ${more ? `<div class="muted">and ${more} more</div>` : ''}`;
  } catch (err) {
    showAutomationError(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function toggleAutomation(id, enabled) {
  try {
    await ipcRenderer.invoke('update-automation', id, { enabled });
  } catch (err) {
    alert(`Failed to update: ${err.message}`);
  }
  loadAutomations();
}

async function runAutomation(id, btn) {
  const rule = automationRules.find(r => r.id === id);
  if (!confirm(`Run "${rule.name}" now?\n\n${describeAutomationRule(rule)}`)) return;
  btn.disabled = true;
  try {
    const result = await ipcRenderer.invoke('run-automation', id);
    alert(`"${rule.name}": ${result.message}`);
  } catch (err) {
    alert(`Failed to run: ${err.message}`);
  }
  loadAutomations();
}

async function deleteAutomation(id) {
  if (!confirm('Delete this automatic action? Files are not touched.')) return;
  try {
    await ipcRenderer.invoke('delete-automation', id);
  } catch (err) {
    alert(`Failed to delete: ${err.message}`);
  }
  loadAutomations();
}

document.getElementById('automationForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = Number(document.getElementById('automationForm').elements.namedItem('id').value);
  const rule = readAutomationForm();
  try {
    if (id) await ipcRenderer.invoke('update-automation', id, rule);
    else await ipcRenderer.invoke('create-automation', rule);
    closeModal('automationModal');
    loadAutomations();
  } catch (err) {
    showAutomationError(err.message);
  }
});
