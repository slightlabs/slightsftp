/**
 * Users panel: accounts, groups, permissions and virtual paths.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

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

/** The GUI role only matters for users with GUI access. */
function syncGuiRoleField() {
  const form = document.getElementById('editUserForm');
  if (!form) return;
  const gui = form.elements.namedItem('guiEnabled');
  const role = form.elements.namedItem('guiRole');
  if (gui && role) role.disabled = !gui.checked;
}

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
