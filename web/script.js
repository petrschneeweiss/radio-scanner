// Script for index.html: the recordings page and the Settings window.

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
  let lastEtag = ''; // Version of the recordings list we already have
  let sortCol = 'mtime';
  let sortAsc = false;
  let currentPeriod = 'all'; // 'day', 'week', 'month', 'all'
  let periodAnchor = new Date(); // Reference date for period navigation

  // Virtual scrolling state
  let currentSorted = [];      // Currently filtered + sorted list
  let rowHeight = 38;          // Approx. row height in px (updated on render)
  let visibleStart = 0;        // Index of first rendered row
  let visibleEnd = 0;          // Index of last rendered row (exclusive)
  const OVERSCAN = 20;         // Extra rows rendered above/below viewport
  const MAX_DOM_ROWS = 500;    // Hard cap on rows kept in DOM
  const selectedFiles = new Set(); // Persistent selection by filename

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

  // Filenames carry UTC timestamps, so all period math is done in UTC.
  function getWeekStart(date) {
    const d = new Date(date);
    const day = d.getUTCDay();
    const diff = day === 0 ? 6 : day - 1; // Monday = 0
    d.setUTCDate(d.getUTCDate() - diff);
    d.setUTCHours(0, 0, 0, 0);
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
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCHours(23, 59, 59, 999);
    } else if (period === 'week') {
      // First day of week depends on locale (Sunday in US, Monday in Europe)
      const day = start.getUTCDay();
      const diff = (day === 0 ? 6 : day - 1); // Monday = 0
      start.setUTCDate(start.getUTCDate() - diff);
      start.setUTCHours(0, 0, 0, 0);
      end.setTime(start.getTime() + 7 * 24 * 60 * 60 * 1000 - 1);
    } else if (period === 'month') {
      start.setUTCDate(1);
      start.setUTCHours(0, 0, 0, 0);
      end.setUTCMonth(end.getUTCMonth() + 1, 0);
      end.setUTCHours(23, 59, 59, 999);
    }

    return { start, end };
  }

  function formatPeriodLabel(period, anchor) {
    if (period === 'all') return 'All recordings';
    const { start, end } = getPeriodRange(period, anchor);
    if (period === 'day') {
      return start.toLocaleDateString(undefined, { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });
    } else if (period === 'week') {
      const opts = { day: 'numeric', month: 'numeric', timeZone: 'UTC' };
      return start.toLocaleDateString(undefined, opts) + ' – ' + end.toLocaleDateString(undefined, opts);
    } else if (period === 'month') {
      return start.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
    }
    return '';
  }

  function applyFilters(files) {
    const timeFrom = document.getElementById('filterTimeFrom').value;
    const timeTo = document.getElementById('filterTimeTo').value;
    const nameFilter = document.getElementById('filterName').value.trim().toLowerCase();

    let periodStart = null, periodEnd = null;
    if (currentPeriod !== 'all') {
      const range = getPeriodRange(currentPeriod, periodAnchor);
      periodStart = range.start;
      periodEnd = range.end;
    }

    return files.filter(f => {
      const ts = f.ts; // Use precomputed timestamp

      // Name filter (case-insensitive substring match)
      if (nameFilter && !f.name.toLowerCase().includes(nameFilter)) return false;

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
        case 'duration': va = a.duration || 0; vb = b.duration || 0; break;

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
    const checked = selectedFiles.has(f.name) ? ' checked' : '';

    const durationSec = f.duration && f.duration > 0 ? Math.round(f.duration) + ' s' : '—';
    const durationHtml = escapeHtml(durationSec);

    return '<tr>' +
      '<td class="col-check"><input type="checkbox" class="file-checkbox" data-file="' + escapeHtml(f.name) + '"' + checked + '></td>' +
      '<td class="col-player"><audio controls controlslist="nodownload noplaybackrate" preload="none" src="/recordings/' + encoded + '"></audio></td>' +
      '<td class="col-duration">' + escapeHtml(durationHtml) + '</td>' +
      '<td class="col-time">' + escapeHtml(timeHtml) + '</td>' +
      '<td class="col-size">' + formatSize(f.size) + '</td>' +
      '<td class="col-filename"><span class="dl-link" data-file="' + escapeHtml(f.name) + '" title="' + safeName + '">' + safeName + '</span></td>' +
      '</tr>';
  }

  // Attach change handlers to the currently rendered row checkboxes.
  // Called after every window re-render. The "select all" checkbox lives in
  // <thead> and is wired once in attachSelectAllHandler() to avoid stacking
  // duplicate listeners on every scroll.
  function attachCheckboxHandlers() {
    const checkboxes = document.querySelectorAll('#recTbody .file-checkbox');
    checkboxes.forEach(cb => {
      cb.addEventListener('change', () => {
        const name = cb.dataset.file;
        if (cb.checked) {
          selectedFiles.add(name);
        } else {
          selectedFiles.delete(name);
        }
        const allChecked = Array.from(checkboxes).every(c => c.checked);
        const selectAll = document.getElementById('selectAll');
        if (selectAll) selectAll.checked = allChecked;
        updateDownloadButton();
      });
    });
  }

  // Attach click handlers to filename links. Using a <span> instead of
  // <a href> avoids the browser status line (URL preview) overlapping the
  // fixed status bar at the bottom of the page.
  function attachDownloadLinkHandlers() {
    const links = document.querySelectorAll('#recTbody .dl-link');
    links.forEach(link => {
      link.addEventListener('click', () => {
        const name = link.dataset.file;
        const a = document.createElement('a');
        a.href = '/recordings/' + encodeURIComponent(name);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      });
    });
  }

  function attachSelectAllHandler() {
    const selectAll = document.getElementById('selectAll');
    if (!selectAll) return;
    selectAll.addEventListener('change', () => {
      document.querySelectorAll('#recTbody .file-checkbox').forEach(cb => {
        cb.checked = selectAll.checked;
        const name = cb.dataset.file;
        if (selectAll.checked) {
          selectedFiles.add(name);
        } else {
          selectedFiles.delete(name);
        }
      });
      updateDownloadButton();
    });
  }

  function buildTableHeader() {
    const arrow = (col) => sortCol === col ? (sortAsc ? ' <span class="arrow">&#9650;</span>' : ' <span class="arrow">&#9660;</span>') : '';
    let html = '<table class="rec-table"><thead><tr>';
    html += '<th class="col-check"><input type="checkbox" id="selectAll" title="Select all"></th>';
    html += '<th class="col-player">Player</th>';
    html += '<th class="col-duration" data-col="duration">Duration' + arrow('duration') + '</th>';
    html += '<th class="col-time" data-col="time">Time' + arrow('time') + '</th>';
    html += '<th class="col-size" data-col="size">Size' + arrow('size') + '</th>';
    html += '<th class="col-filename" data-col="name">Filename' + arrow('name') + '</th>';
    html += '</tr></thead><tbody id="recTbody"></tbody></table>';
    return html;
  }

  function attachSortHandlers() {
    document.querySelectorAll('.rec-table th[data-col]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.col;
        if (sortCol === col) {
          sortAsc = !sortAsc;
        } else {
          sortCol = col;
          sortAsc = false;
        }
        renderAndStore(true);
      });
    });
  }

  // Compute how many rows fit in the viewport (used for spacer sizing only).
  function getTableTopOffset() {
    const table = document.querySelector('.rec-table');
    if (!table) return 0;
    return table.getBoundingClientRect().top + window.scrollY;
  }

  // A re-render replaces the rows, so the playing <audio> element is taken out
  // and put back into its new row. Done within one task, playback continues.
  function findPlayingAudio() {
    return Array.from(document.querySelectorAll('#recTbody audio')).find(a => !a.paused);
  }

  function restorePlayingAudio(playing) {
    if (!playing) return;
    const fresh = Array.from(document.querySelectorAll('#recTbody audio'))
      .find(a => a.getAttribute('src') === playing.getAttribute('src'));
    if (fresh && fresh !== playing) fresh.replaceWith(playing);
  }

  // Render only the visible window of rows, using top/bottom spacers to keep
  // the scrollbar proportional to the full list. Without `force` (scroll,
  // resize) the DOM is left alone while the viewport is well inside the
  // rendered rows.
  function renderVisibleRows(force) {
    const tbody = document.getElementById('recTbody');
    if (!tbody) return;

    const total = currentSorted.length;
    if (total === 0) return;

    // Rows currently in view (indexes relative to table body)
    const top = window.scrollY - getTableTopOffset();
    const firstInView = Math.min(total - 1, Math.max(0, Math.floor(top / rowHeight)));
    const inView = Math.ceil(window.innerHeight / rowHeight);
    const lastInView = Math.min(total, firstInView + inView);

    if (!force &&
        visibleStart <= Math.max(0, firstInView - OVERSCAN) &&
        visibleEnd >= Math.min(total, lastInView + OVERSCAN)) {
      return;
    }

    // Center the window on the viewport, so the next re-render is far away
    const margin = Math.max(OVERSCAN, Math.floor((MAX_DOM_ROWS - inView) / 2));
    let start = Math.max(0, Math.min(firstInView - margin, total - MAX_DOM_ROWS));
    let end = Math.min(total, start + MAX_DOM_ROWS);

    visibleStart = start;
    visibleEnd = end;

    const topSpacerHeight = start * rowHeight;
    const bottomSpacerHeight = (total - end) * rowHeight;

    let html = '';
    if (topSpacerHeight > 0) {
      html += '<tr class="spacer-row"><td colspan="6" style="height:' + topSpacerHeight + 'px;padding:0;border:none;"></td></tr>';
    }
    for (let i = start; i < end; i++) {
      html += renderRow(currentSorted[i]);
    }
    if (bottomSpacerHeight > 0) {
      html += '<tr class="spacer-row"><td colspan="6" style="height:' + bottomSpacerHeight + 'px;padding:0;border:none;"></td></tr>';
    }

    const playing = findPlayingAudio();
    tbody.innerHTML = html;
    restorePlayingAudio(playing);
    attachCheckboxHandlers();
    attachDownloadLinkHandlers();
    updateCountInfo();
  }

  function updateCountInfo() {
    const countEl = document.getElementById('countInfo');
    if (!countEl) return;
    const total = currentSorted.length;
    countEl.textContent = 'Showing ' + Math.min(visibleEnd, total) + ' of ' + total +
      ' recording' + (total === 1 ? '' : 's');
  }

  function renderTable(files, resetScroll) {
    const el = document.getElementById('content');

    if (files.length === 0) {
      el.innerHTML = '<p class="empty">No recordings match the current filters.</p>';
      const countEl = document.getElementById('countInfo');
      if (countEl) countEl.textContent = '';
      return;
    }

    // Automatic data refresh: keep the table and replace only the rows, so the
    // scroll position and playback are not lost.
    if (!resetScroll && document.getElementById('recTbody')) {
      renderVisibleRows(true);
      return;
    }

    // Reset scroll only on explicit user actions (filter/sort/period).
    if (resetScroll) window.scrollTo(0, 0);

    const playing = findPlayingAudio();
    el.innerHTML = buildTableHeader();
    attachSortHandlers();
    attachSelectAllHandler();

    // Measure actual row height after first paint, then render the window
    renderVisibleRows(true);
    const firstRow = document.querySelector('#recTbody tr:not(.spacer-row)');
    if (firstRow) {
      const h = firstRow.getBoundingClientRect().height;
      if (h > 0) rowHeight = h;
    }
    renderVisibleRows(true);
    restorePlayingAudio(playing);
  }

  function renderAndStore(resetScroll) {
    const filtered = applyFilters(enrichedFiles);
    currentSorted = applySort(filtered);
    renderTable(currentSorted, resetScroll);
  }

  function updateDownloadButton() {
    const btn = document.getElementById('downloadBtn');
    const selectedInfo = document.getElementById('selectedInfo');
    const count = selectedFiles.size;

    if (btn) {
      btn.disabled = count === 0;
    }
    if (selectedInfo) {
      selectedInfo.textContent = 'Selected ' + count + ' file' + (count === 1 ? '' : 's');
    }
  }

  async function loadRecordings() {
    const el = document.getElementById('content');
    try {
      const headers = lastEtag ? { 'If-None-Match': lastEtag } : {};
      const res = await fetch('/api/recordings', { cache: 'no-store', headers });
      if (res.status === 304) return; // Nothing changed
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`API returned HTTP ${res.status}${text ? `: ${text}` : ''}`);
      }
      const data = await res.json();
      const files = Array.isArray(data.files) ? data.files : [];
      allFiles = files;
      precomputeMetadata(files);
      renderAndStore(false);
      lastEtag = res.headers.get('ETag') || '';
    } catch (err) {
      lastEtag = ''; // The table gets replaced by the error, load it again next time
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
    filterDebounceTimer = setTimeout(() => renderAndStore(true), 300);
  }
  
  ['filterTimeFrom', 'filterTimeTo', 'filterName'].forEach(id => {
    document.getElementById(id).addEventListener('input', debouncedRender);
  });

  // Clear time buttons
  document.querySelectorAll('.clear-time').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      document.getElementById(targetId).value = '';
      renderAndStore(true);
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
        renderAndStore(true);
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
        itemAnchor.setUTCDate(itemAnchor.getUTCDate() + i);
      } else if (period === 'week') {
        itemAnchor.setUTCDate(itemAnchor.getUTCDate() + (i * 7));
      } else if (period === 'month') {
        // Set day 1 together with the month to avoid day-of-month overflow
        const y = anchor.getUTCFullYear();
        const m = anchor.getUTCMonth() + i;
        itemAnchor.setUTCFullYear(y, m, 1); // out-of-range month rolls over the year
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
      const y = anchor.getUTCFullYear();
      const m = String(anchor.getUTCMonth() + 1).padStart(2, '0');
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
        renderAndStore(true);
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

  // Virtual scrolling: re-render the visible window on scroll (throttled)
  let scrollRafPending = false;
  window.addEventListener('scroll', () => {
    if (scrollRafPending) return;
    scrollRafPending = true;
    requestAnimationFrame(() => {
      scrollRafPending = false;
      renderVisibleRows();
    });
  }, { passive: true });

  // Re-render on window resize (row count in viewport changes)
  window.addEventListener('resize', () => {
    if (currentSorted.length > 0) renderVisibleRows();
  });

  function updatePeriodLabel() {
    const label = document.getElementById('periodLabel');
    label.textContent = formatPeriodLabel(currentPeriod, periodAnchor) + ' \u25be';
  }

  // Download selected files as ZIP
  async function downloadSelected() {
    const files = Array.from(selectedFiles);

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

  // Status dot color: 'ok' (green), 'warn' (yellow), 'bad' (red).
  function setStatusItem(id, level, text) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'status-item ' + level;
    el.textContent = text;
  }

  // The clock shows the Raspberry Pi time, not the browser time. The offset
  // between them is refreshed with every status request.
  let clockOffsetMs = null; // null = Pi time not available
  let timeSource = '';
  let timeSynced = false;

  function updateClock() {
    if (clockOffsetMs === null) {
      setStatusItem('statusTime', 'bad', 'Time unavailable');
      return;
    }
    const now = new Date(Date.now() + clockOffsetMs);
    const text = now.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    setStatusItem('statusTime', timeSynced ? 'ok' : 'warn', text + ' (' + timeSource + ')');
  }

  async function updateStatusBar() {
    let data = null;
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (res.ok) data = await res.json();
    } catch (err) {
      // Handled below: every item turns red
    }

    // Time and NTP server
    const time = data && data.time;
    clockOffsetMs = time ? time.epoch * 1000 - Date.now() : null;
    if (time) {
      timeSynced = time.synchronized;
      timeSource = time.synchronized
        ? 'NTP: ' + (time.server || 'unknown server')
        : 'NTP not synchronized';
    }
    updateClock();

    // Recordings count and total size
    const rec = data && data.recordings;
    if (rec && rec.ok) {
      setStatusItem('statusRecordings', 'ok',
        rec.count + ' recordings, ' + formatBytes(rec.total_size_bytes));
    } else {
      setStatusItem('statusRecordings', 'bad', 'Recordings unavailable');
    }

    // Disk usage: yellow from 80 % used, red from 90 %
    const disk = data && data.disk;
    if (disk && disk.total_bytes > 0) {
      const usedPct = 100 * (disk.total_bytes - disk.free_bytes) / disk.total_bytes;
      const level = usedPct >= 90 ? 'bad' : usedPct >= 80 ? 'warn' : 'ok';
      setStatusItem('statusDisk', level,
        'Disk: ' + formatBytes(disk.free_bytes) + ' free of ' + formatBytes(disk.total_bytes));
    } else {
      setStatusItem('statusDisk', 'bad', 'Disk: unavailable');
    }

    // Service state
    const state = data && data.service ? data.service.state : 'unknown';
    setStatusItem('statusService', state === 'active' ? 'ok' : 'bad', 'Scanner: ' + state);
  }

  loadRecordings();
  updatePeriodTypeLabel();
  updatePeriodLabel();
  updateDownloadButton();
  setInterval(loadRecordings, 10000);

  // Status bar: clock ticks every second, stats refresh every 30 seconds
  updateStatusBar().then(() => setInterval(updateClock, 1000));
  setInterval(updateStatusBar, 30000);
}

// ===== Settings window =====
function initSettingsDialog() {
  const statusEl = document.getElementById('status');
  const form = document.getElementById('cfg-form');
  const dialog = document.getElementById('settingsDialog');
  const settingsBtn = document.getElementById('settingsBtn');
  const loginForm = document.getElementById('loginForm');
  const loginError = document.getElementById('loginError');
  const settingsBody = document.getElementById('settingsBody');
  const authForm = document.getElementById('authForm');
  const authEnabled = document.getElementById('authEnabled');
  let protectionEnabled = false;
  let unlockMinutes = 5;

  function setStatus(kind, text) {
    statusEl.className = kind;
    statusEl.textContent = text;
  }

  async function callApi(url, options = {}) {
    const res = await fetch(url, { cache: 'no-store', ...options });
    const raw = await res.text();
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch (_) {}
    // The session expired (e.g. the computer was asleep): ask for the password.
    if (res.status === 401) showLogin();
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
      filename_template: String(fd.get('filename_template') || '').trim(),
      split_min_file_time: parseNum(fd, 'split_min_file_time', false),
      split_max_file_time: parseNum(fd, 'split_max_file_time', false),
      split_max_idle_time: parseNum(fd, 'split_max_idle_time', false),
      split_tx_drop_shorter_than: parseNum(fd, 'split_tx_drop_shorter_than', false),
      retention_days: parseNum(fd, 'retention_days', true)
    };
    if (Number.isNaN(cfg.freq_mhz) || Number.isNaN(cfg.squelch_threshold) || cfg.squelch_threshold > 0) {
      throw new Error('Check form values (squelch must be <= 0).');
    }
    if (!cfg.retention_days || cfg.retention_days < 1 || cfg.retention_days > 365) {
      throw new Error('Retention days must be between 1 and 365.');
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
    const buttons = Array.from(settingsBody.querySelectorAll('button'));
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
      if (state === 'ok' && dialog.open) setListen(true);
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

  // ----- Password protection -----

  // Closed lock = password required, open lock = Settings is accessible.
  function showLockState(unlocked) {
    settingsBtn.classList.toggle('unlocked', unlocked);
    settingsBtn.title = unlocked ? 'Settings is unlocked' : 'Settings is locked by a password';
  }

  async function refreshLockState() {
    const state = await callApi('/api/auth/status');
    protectionEnabled = state.enabled;
    unlockMinutes = state.timeout_minutes;
    showLockState(state.unlocked);
    return state;
  }

  function showLogin() {
    showLockState(false);
    setListen(false);
    settingsBody.hidden = true;
    loginForm.hidden = false;
    loginForm.reset();
    loginError.hidden = true;
    document.getElementById('loginPassword').focus();
  }

  function updateAuthFields() {
    document.getElementById('authPasswords').hidden = !authEnabled.checked;
    document.getElementById('lockNow').hidden = !protectionEnabled;
    document.getElementById('authPasswordLabel').textContent = protectionEnabled
      ? 'New password (leave empty to keep the current one)'
      : 'Password';
  }

  function fillAuthForm() {
    authForm.reset();
    authEnabled.checked = protectionEnabled;
    document.getElementById('authTimeout').value = unlockMinutes;
    updateAuthFields();
  }

  function showSettings() {
    loginForm.hidden = true;
    settingsBody.hidden = false;
    form.reset();
    setStatus('', '');
    fillAuthForm();
    initTlsDefaults();
    loadConfig();
  }

  async function openSettings() {
    loginForm.hidden = true;
    settingsBody.hidden = true;
    dialog.showModal();
    try {
      const state = await refreshLockState();
      if (state.unlocked) showSettings();
      else showLogin();
    } catch (err) {
      settingsBody.hidden = false;
      setStatus('err', `Failed to open Settings: ${err.message}`);
    }
  }

  settingsBtn.addEventListener('click', openSettings);
  document.getElementById('settingsClose').addEventListener('click', () => dialog.close());

  // Fires for the close button and for the Escape key.
  dialog.addEventListener('close', async () => {
    setListen(false);
    loginForm.reset();
    authForm.reset(); // Do not keep typed passwords in the page
    try {
      await callApi('/api/auth/leave', { method: 'POST' });
      await refreshLockState();
    } catch (_) {
      // The lock icon is refreshed by the timer below
    }
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.hidden = true;
    const password = document.getElementById('loginPassword').value;
    try {
      await callApi('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      await refreshLockState();
      showSettings();
    } catch (err) {
      loginError.textContent = err.message.replace(/^HTTP \d+: "(.*)"$/, '$1');
      loginError.hidden = false;
      document.getElementById('loginPassword').select();
    }
  });

  authEnabled.addEventListener('change', updateAuthFields);

  authForm.addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      const enabled = authEnabled.checked;
      const password = enabled ? document.getElementById('authPassword').value : '';
      const repeat = enabled ? document.getElementById('authPasswordRepeat').value : '';
      if (password !== repeat) throw new Error('Passwords do not match.');
      if (enabled && !protectionEnabled && !password) throw new Error('Enter the password twice.');
      await callApi('/api/auth/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          password,
          password_repeat: repeat,
          timeout_minutes: parseInt(document.getElementById('authTimeout').value, 10)
        })
      });
      await refreshLockState();
      fillAuthForm();
      setStatus('ok', protectionEnabled
        ? `Settings is protected by a password. It stays unlocked for ${unlockMinutes} min after closing.`
        : 'Password protection is off.');
    });
  });

  document.getElementById('lockNow').addEventListener('click', async () => {
    try {
      await callApi('/api/auth/lock', { method: 'POST' });
      dialog.close();
    } catch (err) {
      setStatus('err', err.message);
    }
  });

  // While the window is open, keep the session alive. While it is closed, watch
  // for the session to expire, so the lock icon closes.
  setInterval(() => {
    const request = dialog.open && !settingsBody.hidden
      ? callApi('/api/auth/touch', { method: 'POST' })
      : refreshLockState();
    request.catch(() => {});
  }, 20000);

  refreshLockState().catch(() => {});
}

initRecordingsPage();
initSettingsDialog();
