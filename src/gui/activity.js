/**
 * Activity log panel and the dashboard's activity chart.
 * A plain script sharing its globals with ../renderer.js, which loads last (see index.html).
 */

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
  
  await loadActivityEntries();

  // Update activity count
  const count = await ipcRenderer.invoke('get-activity-count');
  document.getElementById('activityCount').textContent = count;
  
  // Update retention display
  const settings = await ipcRenderer.invoke('get-all-settings');
  document.getElementById('logRetentionDisplay').textContent = settings.logRetentionDays || '30';
}

/** What the filter fields ask for. Days are the reader's own. */
function activityFilters() {
  const value = id => document.getElementById(id).value.trim();
  const moment = (day, time) => (day ? new Date(`${day}T${time}`).toISOString() : '');
  return {
    text: value('activityFilter'),
    user: value('activityUser'),
    action: value('activityAction'),
    from: moment(value('activityFrom'), '00:00:00'),
    to: moment(value('activityTo'), '23:59:59.999'),
    failed: document.getElementById('activityFailuresOnly').checked,
  };
}

let activityRequest = 0;
async function loadActivityEntries() {
  const request = ++activityRequest;
  const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 200, activityFilters());
  if (request === activityRequest) displayActivities('full-activity-log', activities); // an answer overtaken by a newer one is dropped
}

let activityFilterTimer;
function activityFiltersChanged() {
  filterActivityLog(); // at once, on what is loaded; the whole log follows
  clearTimeout(activityFilterTimer);
  activityFilterTimer = setTimeout(() => loadActivityEntries().catch(err => alert(errorText(err))), 300);
}

async function copyActivityLog() {
  try {
    const statuses = await ipcRenderer.invoke('get-all-listener-statuses');
    const tempCache = {};
    statuses.forEach(s => {
      tempCache[s.listener.id] = s.listener.name;
    });
    
    const activities = await ipcRenderer.invoke('get-recent-activities', undefined, 10000, activityFilters());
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

/** Every entry that matches the filters, as a CSV file. */
async function saveActivityLog() {
  try {
    const result = await ipcRenderer.invoke('export-activity-log', activityFilters());
    if (result.started || result.cancelled) return; // the browser shows its download itself
    if (result.success) alert('Activity log saved successfully!');
    else alert('Failed to save activity log: ' + result.error);
  } catch (err) {
    alert('Failed to save activity log: ' + errorText(err));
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
  
  const filtered = elementId === 'full-activity-log' && Object.values(activityFilters()).some(Boolean);
  document.getElementById(elementId).innerHTML = html || `<div class="empty-state">${filtered ? 'No entries match the filter' : 'No activity yet'}</div>`;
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
