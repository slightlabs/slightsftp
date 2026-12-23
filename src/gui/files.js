/**
 * File browser panel.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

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
