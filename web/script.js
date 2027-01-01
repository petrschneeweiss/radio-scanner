// Shared script for index.html and settings.html.
// Each page has its own init function, selected by the class on <body>.

// ===== Recordings page (index.html) =====
function initRecordingsPage() {
  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }

  function formatSize(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }



  let allFiles = [];
  let enrichedFiles = []; // Files with pre-parsed timestamps
  let periodCounts = { day: {}, week: {}, month: {} }; // Precomputed period counts
  let lastSignature = '';
  let sortCol = 'mtime';
  let sortAsc = false;
  let currentPeriod = 'all'; // 'day', 'week', 'month', 'all'
  let periodAnchor = new Date(); // Reference date for period navigation
  let displayedCount = 0;
  const BATCH_SIZE = 100;
  const MAX_DOM_ROWS = 500; // Virtual scrolling: max rows in DOM

  function parseTimestamp(name) {
    const m = name.match(/_(\d{8})_(\d{6})/);
    if (!m) return null;
    const y = m[1].slice(0, 4), mo = m[1].slice(4, 6), d = m[1].slice(6, 8);
    const hh = m[2].slice(0, 2), mm = m[2].slice(2, 4), ss = m[2].slice(4, 6);
    const dt = new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss));
    return {
      date: m[1],
      time: hh + ':' + mm + ':' + ss,
      utcSeconds: dt.getTime() / 1000,
      displayDate: dt.toLocaleDateString(undefined, { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' }),
      displayTime: dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC' }),
    };
  }

  function getWeekStart(date) {
    const d = new Date(date);
    const day = d.getDay();
    const diff = day === 0 ? 6 : day - 1; // Monday = 0
    d.setDate(d.getDate() - diff);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function precomputeMetadata(files) {
    // Parse timestamps once and enrich file objects
    enrichedFiles = files.map(f => {
      const ts = parseTimestamp(f.name);
      return { ...f, ts };
    });

    // Precompute period counts for O(1) lookup
    periodCounts = { day: {}, week: {}, month: {} };
    
    for (const f of enrichedFiles) {
      if (!f.ts) continue;
      
      const fileDate = new Date(f.ts.utcSeconds * 1000);
      
      // Day bucket: YYYYMMDD
      const dayKey = f.ts.date;
      periodCounts.day[dayKey] = (periodCounts.day[dayKey] || 0) + 1;
      
      // Week bucket: YYYYMMDD of Monday
      const weekStart = getWeekStart(fileDate);
      const weekKey = weekStart.toISOString().split('T')[0].replace(/-/g, '');
      periodCounts.week[weekKey] = (periodCounts.week[weekKey] || 0) + 1;
      
      // Month bucket: YYYYMM
      const monthKey = f.ts.date.slice(0, 6);
      periodCounts.month[monthKey] = (periodCounts.month[monthKey] || 0) + 1;
    }
  }

  function getPeriodRange(period, anchor) {
    const start = new Date(anchor);
    const end = new Date(anchor);

    if (period === 'day') {
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
    } else if (period === 'week') {
      // First day of week depends on locale (Sunday in US, Monday in Europe)
      const day = start.getDay();
      const diff = (day === 0 ? 6 : day - 1); // Monday = 0
      start.setDate(start.getDate() - diff);
      start.setHours(0, 0, 0, 0);
      end.setTime(start.getTime() + 7 * 24 * 60 * 60 * 1000 - 1);
    } else if (period === 'month') {
      start.setDate(1);
      start.setHours(0, 0, 0, 0);
      end.setMonth(end.getMonth() + 1, 0);
      end.setHours(23, 59, 59, 999);
    }

    return { start, end };
  }

  function formatPeriodLabel(period, anchor) {
    if (period === 'all') return 'All recordings';
    const { start, end } = getPeriodRange(period, anchor);
    if (period === 'day') {
      return start.toLocaleDateString(undefined, { day: 'numeric', month: 'numeric', year: 'numeric' });
    } else if (period === 'week') {
      const opts = { day: 'numeric', month: 'numeric' };
      return start.toLocaleDateString(undefined, opts) + ' – ' + end.toLocaleDateString(undefined, opts);
    } else if (period === 'month') {
      return start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    }
    return '';
  }

  function applyFilters(files) {
    const timeFrom = document.getElementById('filterTimeFrom').value;
    const timeTo = document.getElementById('filterTimeTo').value;

    let periodStart = null, periodEnd = null;
    if (currentPeriod !== 'all') {
      const range = getPeriodRange(currentPeriod, periodAnchor);
      periodStart = range.start;
      periodEnd = range.end;
    }

    return files.filter(f => {
      const ts = f.ts; // Use precomputed timestamp

      // Period filter
      if (periodStart && periodEnd && ts) {
        const fileDate = new Date(ts.utcSeconds * 1000);
        if (fileDate < periodStart || fileDate > periodEnd) return false;
      }

      // Time filters
      if (timeFrom && ts) {
        const t = ts.time;
        if (t < timeFrom) return false;
      }
      if (timeTo && ts) {
        const t = ts.time;
        if (t > timeTo) return false;
      }

      return true;
    });
  }

  function applySort(files) {
    const sorted = [...files];
    sorted.sort((a, b) => {
      let va, vb;
      switch (sortCol) {
        case 'name': va = a.name; vb = b.name; return sortAsc ? va.localeCompare(vb) : vb.localeCompare(va);
        case 'size': va = a.size; vb = b.size; break;

        case 'time': default:
          // Use precomputed timestamps
          va = a.ts ? a.ts.utcSeconds : (a.mtime || 0);
          vb = b.ts ? b.ts.utcSeconds : (b.mtime || 0);
          break;
      }
      return sortAsc ? va - vb : vb - va;
    });
    return sorted;
  }

  function renderRow(f) {
    const encoded = encodeURIComponent(f.name);
    const safeName = escapeHtml(f.name);
    const ts = f.ts;
    const timeHtml = ts ? ts.displayDate + ' ' + ts.displayTime : '';

    return '<tr>' +
      '<td class="col-check"><input type="checkbox" class="file-checkbox" data-file="' + escapeHtml(f.name) + '"></td>' +
      '<td class="col-player"><audio controls preload="metadata" src="/recordings/' + encoded + '"></audio></td>' +
      '<td class="col-size">' + formatSize(f.size) + '</td>' +
      '<td class="col-time">' + escapeHtml(timeHtml) + '</td>' +
      '<td class="col-filename"><a href="/recordings/' + encoded + '" download>' + safeName + '</a></td>' +
      '</tr>';
  }

  function attachCheckboxHandlers() {
    const selectAll = document.getElementById('selectAll');
    const checkboxes = document.querySelectorAll('.file-checkbox');

    if (selectAll && checkboxes.length > 0) {
      selectAll.addEventListener('change', () => {
        checkboxes.forEach(cb => cb.checked = selectAll.checked);
        updateDownloadButton();
      });

      checkboxes.forEach(cb => {
        cb.addEventListener('change', () => {
          const allChecked = Array.from(checkboxes).every(c => c.checked);
          selectAll.checked = allChecked;
          updateDownloadButton();
        });
      });
    }
  }

  function renderTable(files) {
    const el = document.getElementById('content');
    const countEl = document.getElementById('countInfo');

    if (files.length === 0) {
      el.innerHTML = '<p class="empty">No recordings match the current filters.</p>';
      countEl.textContent = '';
      return;
    }

    // Virtual scrolling: show only MAX_DOM_ROWS items initially
    const filesToShow = files.slice(0, Math.min(BATCH_SIZE, MAX_DOM_ROWS));
    displayedCount = filesToShow.length;

    countEl.textContent = 'Showing ' + displayedCount + ' of ' + files.length + ' recording' + (files.length === 1 ? '' : 's');

    const arrow = (col) => sortCol === col ? (sortAsc ? ' <span class="arrow">&#9650;</span>' : ' <span class="arrow">&#9660;</span>') : '';

    let html = '<table class="rec-table"><thead><tr>';
    html += '<th class="col-check"><input type="checkbox" id="selectAll" title="Select all"></th>';
    html += '<th class="col-player">Player</th>';
    html += '<th class="col-size" data-col="size">Size' + arrow('size') + '</th>';
    html += '<th class="col-time" data-col="time">Time' + arrow('time') + '</th>';
    html += '<th class="col-filename" data-col="name">Filename' + arrow('name') + '</th>';
    html += '</tr></thead><tbody>';

    for (const f of filesToShow) {
      html += renderRow(f);
    }

    html += '</tbody></table>';
    el.innerHTML = html;

    // Attach sort handlers
    el.querySelectorAll('th[data-col]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.col;
        if (sortCol === col) {
          sortAsc = !sortAsc;
        } else {
          sortCol = col;
          sortAsc = false;
        }
        renderAndStore();
      });
    });

    attachCheckboxHandlers();

    // Reset scroll position
    window.scrollTo(0, 0);
  }

  function renderAndStore() {
    const filtered = applyFilters(allFiles);
    const sorted = applySort(filtered);
    renderTable(sorted);
  }

  function updateDownloadButton() {
    const btn = document.getElementById('downloadBtn');
    const selectedInfo = document.getElementById('selectedInfo');
    const checked = document.querySelectorAll('.file-checkbox:checked').length;

    if (btn) {
      btn.disabled = checked === 0;
    }
    if (selectedInfo) {
      selectedInfo.textContent = 'Selected ' + checked + ' file' + (checked === 1 ? '' : 's');
    }
  }

  async function loadRecordings() {
    const el = document.getElementById('content');
    try {
      const res = await fetch('/api/recordings', { cache: 'no-store' });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`API returned HTTP ${res.status}${text ? `: ${text}` : ''}`);
      }
      const data = await res.json();
      const files = Array.isArray(data.files) ? data.files : [];
      const signature = files.map(f => f.name + ':' + f.size).join(',');
      if (signature === lastSignature) return;
      lastSignature = signature;
      allFiles = files;
      precomputeMetadata(files);
      renderAndStore();
    } catch (err) {
      const msg = err && err.message ? err.message : 'Unknown error loading recordings.';
      el.innerHTML = `<div class="error">Failed to load recordings: ${escapeHtml(msg)}</div>`;
    }
  }

  // Pause all audio elements except the one currently playing.
  document.addEventListener('play', (e) => {
    if (e.target.tagName !== 'AUDIO') return;
    document.querySelectorAll('audio').forEach(a => {
      if (a !== e.target) a.pause();
    });
  }, true);

  // Attach filter change handlers with debounce
  let filterDebounceTimer = null;
  function debouncedRender() {
    clearTimeout(filterDebounceTimer);
    filterDebounceTimer = setTimeout(renderAndStore, 300);
  }
  
  ['filterTimeFrom', 'filterTimeTo'].forEach(id => {
    document.getElementById(id).addEventListener('input', debouncedRender);
  });

  // Clear time buttons
  document.querySelectorAll('.clear-time').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      document.getElementById(targetId).value = '';
      renderAndStore();
    });
  });

  // Period type dropdown logic
  const periodTypeLabel = document.getElementById('periodTypeLabel');
  const periodTypeDropdown = document.getElementById('periodTypeDropdown');

  function openPeriodTypeDropdown() {
    const types = [
      { value: 'day', label: 'Day' },
      { value: 'week', label: 'Week' },
      { value: 'month', label: 'Month' },
      { value: 'all', label: 'All' }
    ];

    let html = '';
    types.forEach(t => {
      const activeClass = t.value === currentPeriod ? ' active' : '';
      html += '<div class="period-type-dropdown-item' + activeClass + '" data-value="' + t.value + '">' + t.label + '</div>';
    });

    periodTypeDropdown.innerHTML = html;
    periodTypeDropdown.classList.add('open');

    periodTypeDropdown.querySelectorAll('.period-type-dropdown-item').forEach(el => {
      el.addEventListener('click', (e) => {
        const value = e.target.closest('.period-type-dropdown-item').dataset.value;
        currentPeriod = value;
        periodAnchor = new Date();
        if (value !== 'all') {
          const range = getPeriodRange(value, periodAnchor);
          periodAnchor = range.start;
        }
        closePeriodTypeDropdown();
        updatePeriodTypeLabel();
        updatePeriodLabel();
        renderAndStore();
      });
    });
  }

  function closePeriodTypeDropdown() {
    periodTypeDropdown.classList.remove('open');
  }

  periodTypeLabel.addEventListener('click', (e) => {
    e.stopPropagation();
    if (periodTypeDropdown.classList.contains('open')) {
      closePeriodTypeDropdown();
    } else {
      openPeriodTypeDropdown();
    }
  });

  document.addEventListener('click', (e) => {
    if (!periodTypeLabel.contains(e.target) && !periodTypeDropdown.contains(e.target)) {
      closePeriodTypeDropdown();
    }
  });

  function updatePeriodTypeLabel() {
    const labels = { day: 'Day', week: 'Week', month: 'Month', all: 'All' };
    periodTypeLabel.textContent = labels[currentPeriod] + ' \u25be';
  }

  // Period dropdown logic
  const periodLabel = document.getElementById('periodLabel');
  const periodDropdown = document.getElementById('periodDropdown');

  function generatePeriodList(period, anchor) {
    const items = [];
    const seen = new Set();

    if (period === 'all') {
      // No list for 'all' mode
      return items;
    }

    // Generate 100 periods before and after (for scrolling)
    for (let i = -100; i <= 100; i++) {
      const itemAnchor = new Date(anchor);
      if (period === 'day') {
        itemAnchor.setDate(itemAnchor.getDate() + i);
      } else if (period === 'week') {
        itemAnchor.setDate(itemAnchor.getDate() + (i * 7));
      } else if (period === 'month') {
        // Use year/month arithmetic to avoid setMonth overflow
        const y = anchor.getFullYear();
        const m = anchor.getMonth() + i;
        itemAnchor.setFullYear(y + Math.floor(m / 12), m % 12, 1);
      }

      const label = formatPeriodLabel(period, itemAnchor);
      if (seen.has(label)) continue;
      seen.add(label);
      const isActive = i === 0;
      items.push({ label, anchor: new Date(itemAnchor), isActive, offset: i });
    }

    return items;
  }

  function countFilesInPeriod(period, anchor) {
    if (period === 'all') return -1;
    
    // Use precomputed counts for O(1) lookup
    if (period === 'day') {
      const key = anchor.toISOString().split('T')[0].replace(/-/g, '');
      return periodCounts.day[key] || 0;
    } else if (period === 'week') {
      const weekStart = getWeekStart(anchor);
      const key = weekStart.toISOString().split('T')[0].replace(/-/g, '');
      return periodCounts.week[key] || 0;
    } else if (period === 'month') {
      const y = anchor.getFullYear();
      const m = String(anchor.getMonth() + 1).padStart(2, '0');
      const key = `${y}${m}`;
      return periodCounts.month[key] || 0;
    }
    
    return 0;
  }

  function openPeriodDropdown() {
    const items = generatePeriodList(currentPeriod, periodAnchor);
    if (items.length === 0) return;

    // Precompute counts for all periods
    const counts = items.map(item => countFilesInPeriod(currentPeriod, item.anchor));

    let html = '';
    items.forEach((item, idx) => {
      const activeClass = item.isActive ? ' active' : '';
      const count = counts[idx];
      const zeroClass = count === 0 ? ' period-count-zero' : '';
      html += '<div class="period-dropdown-item' + activeClass + '" data-idx="' + idx + '">';
      html += '<span>' + escapeHtml(item.label) + '</span>';
      html += '<span class="period-count' + zeroClass + '" title="' + count + ' recordings">' + count + '</span>';
      html += '</div>';
    });

    periodDropdown.innerHTML = html;
    periodDropdown.classList.add('open');

    // Attach click handlers
    periodDropdown.querySelectorAll('.period-dropdown-item').forEach(el => {
      el.addEventListener('click', (e) => {
        const item = e.target.closest('.period-dropdown-item');
        const idx = parseInt(item.dataset.idx);
        const items = generatePeriodList(currentPeriod, periodAnchor);
        periodAnchor = items[idx].anchor;
        closePeriodDropdown();
        updatePeriodLabel();
        renderAndStore();
      });
    });

    // Scroll to active item
    const activeEl = periodDropdown.querySelector('.period-dropdown-item.active');
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'center' });
    }
  }

  function closePeriodDropdown() {
    periodDropdown.classList.remove('open');
  }

  periodLabel.addEventListener('click', (e) => {
    e.stopPropagation();
    if (periodDropdown.classList.contains('open')) {
      closePeriodDropdown();
    } else {
      openPeriodDropdown();
    }
  });

  // Close dropdown when clicking outside
  document.addEventListener('click', (e) => {
    if (!periodLabel.contains(e.target) && !periodDropdown.contains(e.target)) {
      closePeriodDropdown();
    }
  });

  // Lazy loading: load more on scroll
  window.addEventListener('scroll', () => {
    const scrollBottom = window.innerHeight + window.scrollY;
    const docHeight = document.documentElement.scrollHeight;

    if (scrollBottom >= docHeight - 200) {
      const filtered = applyFilters(allFiles);
      const sorted = applySort(filtered);

      if (displayedCount < sorted.length) {
        const nextBatch = sorted.slice(displayedCount, displayedCount + BATCH_SIZE);
        displayedCount += nextBatch.length;

        const tbody = document.querySelector('.rec-table tbody');
        if (tbody) {
          let html = '';
          for (const f of nextBatch) {
            html += renderRow(f);
          }
          tbody.insertAdjacentHTML('beforeend', html);

          const countEl = document.getElementById('countInfo');
          countEl.textContent = 'Showing ' + displayedCount + ' of ' + sorted.length + ' recording' + (sorted.length === 1 ? '' : 's');
          
          // Re-attach checkbox handlers for new rows
          attachCheckboxHandlers();
        }
      }
    }
  });

  function updatePeriodLabel() {
    const label = document.getElementById('periodLabel');
    label.textContent = formatPeriodLabel(currentPeriod, periodAnchor) + ' \u25be';
  }

  // Download selected files as ZIP
  async function downloadSelected() {
    const checkboxes = document.querySelectorAll('.file-checkbox:checked');
    const files = Array.from(checkboxes).map(cb => cb.dataset.file);

    if (files.length === 0) return;

    const btn = document.getElementById('downloadBtn');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Preparing...';

    try {
      const res = await fetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files })
      });

      if (!res.ok) {
        throw new Error(`Download failed: ${res.status}`);
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;

      // Extract filename from Content-Disposition header
      const disposition = res.headers.get('Content-Disposition');
      const match = disposition && disposition.match(/filename="([^"]+)"/);
      a.download = match ? match[1] : 'recordings.zip';

      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

    } catch (err) {
      alert('Download failed: ' + err.message);
    } finally {
      btn.textContent = originalText;
      updateDownloadButton();
    }
  }

  // Attach download handler
  document.getElementById('downloadBtn').addEventListener('click', downloadSelected);

  // Status bar: UTC time, recordings summary, disk usage, service state
  function formatBytes(bytes) {
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  function updateClock() {
    const el = document.getElementById('statusTime');
    if (!el) return;
    const now = new Date();
    el.textContent = now.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  }

  async function updateStatusBar() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();

      // Recordings count and total size
      const recEl = document.getElementById('statusRecordings');
      if (recEl) {
        const count = data.recordings.count;
        const size = formatBytes(data.recordings.total_size_bytes);
        recEl.textContent = count + ' recordings, ' + size;
      }

      // Disk usage
      const diskEl = document.getElementById('statusDisk');
      if (diskEl) {
        const free = formatBytes(data.disk.free_bytes);
        const total = formatBytes(data.disk.total_bytes);
        diskEl.textContent = 'Disk: ' + free + ' free of ' + total;
      }

      // Service state
      const svcEl = document.getElementById('statusService');
      if (svcEl) {
        const state = data.service.state;
        svcEl.textContent = 'Scanner: ' + state;
        svcEl.className = 'status-item ' + state;
      }
    } catch (err) {
      // Silently ignore; status bar is non-critical
    }
  }

  loadRecordings();
  updatePeriodTypeLabel();
  updatePeriodLabel();
  updateDownloadButton();
  setInterval(loadRecordings, 10000);

  // Status bar: clock ticks every second, stats refresh every 30 seconds
  updateClock();
  updateStatusBar();
  setInterval(updateClock, 1000);
  setInterval(updateStatusBar, 30000);
}

// ===== Settings page (settings.html) =====
function initSettingsPage() {
  const statusEl = document.getElementById('status');
  const form = document.getElementById('cfg-form');

  function setStatus(kind, text) {
    statusEl.className = kind;
    statusEl.textContent = text;
  }

  async function callApi(url, options = {}) {
    const res = await fetch(url, { cache: 'no-store', ...options });
    const raw = await res.text();
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch (_) {}
    if (!res.ok) {
      const detail = parsed && parsed.detail ? JSON.stringify(parsed.detail) : raw;
      throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return parsed ?? raw;
  }

  function parseNum(fd, name, asInt = false) {
    const raw = String(fd.get(name) ?? '').trim().replace(',', '.');
    return asInt ? parseInt(raw, 10) : parseFloat(raw);
  }

  function getCfg() {
    const fd = new FormData(form);
    const cfg = {
      freq_mhz: parseNum(fd, 'freq_mhz', false),
      gain: parseNum(fd, 'gain', false),
      squelch_threshold: parseNum(fd, 'squelch_threshold', true),
      mp3_bitrate: parseNum(fd, 'mp3_bitrate', true),
      filename_template: String(fd.get('filename_template') || '').trim(),
      split_min_file_time: parseNum(fd, 'split_min_file_time', false),
      split_max_file_time: parseNum(fd, 'split_max_file_time', false),
      split_max_idle_time: parseNum(fd, 'split_max_idle_time', false),
      split_tx_drop_shorter_than: parseNum(fd, 'split_tx_drop_shorter_than', false),
      retention_hours: parseNum(fd, 'retention_hours', true)
    };
    if (Number.isNaN(cfg.freq_mhz) || Number.isNaN(cfg.squelch_threshold) || cfg.squelch_threshold > 0) {
      throw new Error('Check form values (squelch must be <= 0).');
    }
    if (!cfg.retention_hours || cfg.retention_hours < 1 || cfg.retention_hours > 8760) {
      throw new Error('Retention hours must be between 1 and 8760.');
    }
    return cfg;
  }

  async function loadConfig() {
    try {
      const cfg = await callApi('/api/config');
      if (!cfg || typeof cfg !== 'object') return;
      for (const [key, val] of Object.entries(cfg)) {
        const el = form.elements.namedItem(key);
        if (el && val !== undefined && val !== null) {
          el.value = String(val);
        }
      }
    } catch (err) {
      setStatus('err', `Failed to load config: ${err.message}`);
    }
  }

  async function withBusy(btn, fn) {
    const buttons = Array.from(document.querySelectorAll('button'));
    buttons.forEach(b => b.disabled = true);
    if (btn) btn.dataset.origText = btn.textContent;
    try {
      await fn();
    } catch (err) {
      setStatus('err', err && err.message ? err.message : 'Unexpected error.');
    } finally {
      buttons.forEach(b => b.disabled = false);
    }
  }

  async function initTlsDefaults() {
    try {
      const info = await callApi('/api/tls/info');
      document.getElementById('sans').value = (info.sans || []).join('\n');
    } catch (err) {
      setStatus('err', `Failed to load TLS info: ${err.message}`);
    }
  }

  // Request is submitted to the API (202 + request_id), then we wait for
  // the result processed by the root service radio-apply.service.
  async function submitAndWait(url, body) {
    const opts = { method: 'POST' };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }
    const { request_id } = await callApi(url, opts);
    setStatus('ok', 'Request accepted, waiting for processing…');
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const st = await callApi(`/api/requests/${encodeURIComponent(request_id)}`);
      if (st.state === 'queued') continue;
      setStatus(st.state === 'ok' ? 'ok' : 'err', st.message);
      return st.state;
    }
    throw new Error('Request not processed within 2 minutes, check service status.');
  }

  // Player points to the stream only during listening.
  function setListen(on) {
    const audio = document.getElementById('listen');
    if (on) {
      audio.src = `/listen/tuning.mp3?t=${Date.now()}`;
    } else {
      audio.pause();
      audio.removeAttribute('src');
    }
    audio.load();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, () => submitAndWait('/api/config', getCfg()));
  });

  document.getElementById('tuning-start').addEventListener('click', (e) => {
    withBusy(e.currentTarget, async () => {
      const state = await submitAndWait('/api/tuning/start', getCfg());
      if (state === 'ok') setListen(true);
    });
  });

  document.getElementById('tuning-stop').addEventListener('click', (e) => {
    withBusy(e.currentTarget, async () => {
      await submitAndWait('/api/tuning/stop');
      setListen(false);
    });
  });

  document.getElementById('regen-cert').addEventListener('click', (e) => {
    withBusy(e.currentTarget, async () => {
      const sans = document.getElementById('sans').value
        .split('\n').map(s => s.trim()).filter(Boolean);
      if (sans.length === 0) throw new Error('Enter at least one SAN entry.');
      const state = await submitAndWait('/api/tls/regenerate', { sans });
      if (state === 'ok') {
        setStatus('ok', 'Certificate regenerated. Page will reload in 2 seconds…');
        setTimeout(() => location.reload(), 2000);
      }
    });
  });

  initTlsDefaults();
  loadConfig();
}

if (document.body.classList.contains('page-index')) initRecordingsPage();
if (document.body.classList.contains('page-settings')) initSettingsPage();
