(() => {
  'use strict';

  const PAGE_SIZE = 200;
  const COVER_SIZE_KEY = 'comicRenamer.coverSize';

  function loadCoverSize() {
    try {
      const v = localStorage.getItem(COVER_SIZE_KEY);
      if (v === 'medium' || v === 'large' || v === 'xl') return v;
    } catch {}
    return 'large';
  }
  function saveCoverSize(v) {
    try { localStorage.setItem(COVER_SIZE_KEY, v); } catch {}
  }

  const S = {
    health: null,
    state: {
      root: '', rows: [], counts: { all: 0, ready: 0, missing: 0, conflict: 0, unchanged: 0 },
      settings: {}, canUndo: false, undoCount: 0, gcdStatus: {}, publisherMemoryCount: 0, lookupCache: {}
    },
    conflicts: [],
    visualDuplicates: { groups: [], hashedCount: 0, totalRows: 0, sensitivity: 'normal', enabled: true },
    gpuStatus: null,
    tab: (['all','ready','missing','conflict','visual','unchanged'].includes(new URLSearchParams(location.search).get('tab')) ? new URLSearchParams(location.search).get('tab') : 'all'),
    query: '',
    page: 1,
    showAll: false,
    coverSize: loadCoverSize(),
    selectedByTab: { all: new Set(), ready: new Set(), missing: new Set(), unchanged: new Set() },
    conflictSelected: new Set(),
    visualSelected: new Set(),
    busy: false,
    progress: null,
    toast: null,
    scanPath: '/comics',
    shellBuilt: false
  };

  let pollTimer = null;

  function curSelected() {
    if (!S.selectedByTab[S.tab]) S.selectedByTab[S.tab] = new Set();
    return S.selectedByTab[S.tab];
  }

  const esc = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const fmtBytes = n => {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  };

  async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
    return data;
  }

  function setToast(msg, type = 'info') {
    S.toast = msg ? { msg, type } : null;
    renderToast();
  }

  function filteredRows() {
    const q = S.query.trim().toLowerCase();
    return (S.state.rows || []).filter(r => {
      if (S.tab === 'ready' && r.status !== 'Ready') return false;
      if (S.tab === 'missing' && r.status !== 'Missing metadata') return false;
      if (S.tab === 'conflict' && r.status !== 'Conflict') return false;
      if (S.tab === 'unchanged' && r.status !== 'Unchanged') return false;
      if (q) {
        const hay = (r.name + ' ' + r.proposedName + ' ' + r.series + ' ' + r.publisher + ' ' + r.relPath).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function pruneSelection() {
    const valid = new Set((S.state.rows || []).map(r => r.id));
    for (const set of Object.values(S.selectedByTab)) {
      for (const id of [...set]) if (!valid.has(id)) set.delete(id);
    }
    const confValid = new Set((S.state.rows || []).filter(r => r.status === 'Conflict').map(r => r.id));
    for (const id of [...S.conflictSelected]) if (!confValid.has(id)) S.conflictSelected.delete(id);
  }

  async function refreshState() {
    try {
      const [h, st] = await Promise.all([api('GET', '/api/health'), api('GET', '/api/state')]);
      S.health = h;
      S.state = st;
      if (!S.scanPath || S.scanPath === '/comics') S.scanPath = st.root || h.comicsRoot || '/comics';
      pruneSelection();
      if (S.tab === 'conflict') await loadConflicts();
      await loadVisualDuplicates();
      loadGpuStatus();
      render();
      // Check if a background job is currently running
      const p = await api('GET', '/api/progress').catch(() => null);
      if (p && p.running) {
        S.busy = true;
        S.progress = p;
        render();
        startPolling(p.type || 'lookup');
      }
    } catch (e) {
      setToast(e.message, 'error');
    }
  }

  async function loadConflicts() {
    try {
      const data = await api('GET', '/api/conflicts');
      S.conflicts = data.groups || [];
    } catch (e) {
      setToast(e.message, 'error');
    }
  }

  async function loadVisualDuplicates() {
    try {
      const data = await api('GET', '/api/visual-duplicates');
      S.visualDuplicates = data || { groups: [], hashedCount: 0, totalRows: 0, sensitivity: 'normal', enabled: true };
      const live = new Set();
      for (const g of (S.visualDuplicates.groups || [])) for (const it of g.items) live.add(it.id);
      for (const id of [...S.visualSelected]) if (!live.has(id)) S.visualSelected.delete(id);
    } catch {}
  }

  async function loadGpuStatus() {
    try {
      S.gpuStatus = await api('GET', '/api/gpu-status');
    } catch {
      S.gpuStatus = null;
    }
    return S.gpuStatus;
  }

  function statusBadge(r) {
    if (r.status === 'Ready') return '<span class="badge ready">Ready</span>';
    if (r.status === 'Conflict') return '<span class="badge conflict">Conflict</span>';
    if (r.status === 'Unchanged') return '<span class="badge unchanged">Unchanged</span>';
    return '<span class="badge missing">' + esc(r.statusDetail || 'Missing') + '</span>';
  }

  // Build persistent shell once so #inpSearch and #inpPath NEVER lose focus across re-renders!
  function buildShell() {
    if (S.shellBuilt) return;
    S.shellBuilt = true;
    const app = document.getElementById('app');
    app.innerHTML = `
      <div class="shell">
        <div class="topbar">
          <div class="brand">
            <img src="/logo.png" alt="Logo">
            <h1>Comic Renamer</h1>
            <span class="pill" id="versionPill">Unraid Docker v1.3.2</span>
            <span id="gcdPillWrap"></span>
          </div>
          <div class="actions">
            <button id="btnSettings">Settings</button>
          </div>
        </div>

        <div id="gcdBanner" class="gcd-banner hidden"></div>

        <div class="toolbar">
          <div class="path-group">
            <button id="btnBrowse">Browse…</button>
            <input id="inpPath" type="text" value="${esc(S.scanPath)}" placeholder="/comics">
            <label class="check-inline"><input id="chkRecursive" type="checkbox" checked> Subfolders</label>
            <button id="btnScan" class="primary">Scan</button>
          </div>
          <div class="actions" id="toolbarActions"></div>
        </div>

        <div id="progressArea" class="progress-bar-wrap hidden"></div>
        <div id="toastArea" class="toast hidden"></div>

        <div class="tabs-bar">
          <div class="tabs" id="tabsArea"></div>
          <div class="actions">
          <div class="actions hidden" id="mainCoverSize" role="group" aria-label="Cover preview size">
            <span class="hint">Cover size</span>
            <div class="size-toggle">
              <button type="button" data-main-cover-size="medium">Medium</button>
              <button type="button" data-main-cover-size="large">Large</button>
              <button type="button" data-main-cover-size="xl">XL</button>
            </div>
          </div>
          <div class="search-box">
            <input id="inpSearch" type="text" value="" placeholder="Filter comics…" autocomplete="off" spellcheck="false">
          </div>
          </div>
        </div>

        <div class="main" id="mainContent"></div>
        <div class="footer" id="footerBar"></div>
      </div>
    `;

    document.getElementById('inpPath').oninput = e => { S.scanPath = e.target.value; };
    document.getElementById('inpSearch').oninput = e => {
      S.query = e.target.value;
      S.page = 1;
      renderMain();
      renderTabs();
    };
    document.getElementById('btnBrowse').onclick = () => openBrowseModal(S.scanPath, 'scan');
    document.getElementById('btnScan').onclick = () => doScan();
    document.getElementById('btnSettings').onclick = () => openSettingsModal();
    document.querySelectorAll('[data-main-cover-size]').forEach(btn => {
      btn.onclick = () => {
        S.coverSize = btn.dataset.mainCoverSize;
        saveCoverSize(S.coverSize);
        syncCoverSize();
      };
    });
  }

  function syncCoverSize() {
    const toggle = document.getElementById('mainCoverSize');
    if (toggle) {
      toggle.classList.toggle('hidden', S.tab === 'conflict' || S.tab === 'visual');
      toggle.querySelectorAll('[data-main-cover-size]').forEach(btn => {
        const active = btn.dataset.mainCoverSize === S.coverSize;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }
    const hoverBox = document.getElementById('hoverCover');
    if (hoverBox) hoverBox.dataset.size = S.coverSize;
  }

  function renderToast() {
    const el = document.getElementById('toastArea');
    if (!el) return;
    if (!S.toast) {
      el.className = 'toast hidden';
      el.innerHTML = '';
      return;
    }
    el.className = 'toast ' + (S.toast.type || 'info');
    el.innerHTML = `<span>${esc(S.toast.msg)}</span><button class="ghost sm" id="btnCloseToast">✕</button>`;
    const btn = document.getElementById('btnCloseToast');
    if (btn) btn.onclick = () => setToast(null);
  }

  function renderProgress() {
    const el = document.getElementById('progressArea');
    if (!el) return;
    const p = S.progress;
    if (!p || !p.running) {
      el.className = 'progress-bar-wrap hidden';
      el.innerHTML = '';
      return;
    }
    const pct = p.total ? Math.min(100, Math.round((p.current / p.total) * 100)) : 0;
    const label = p.notice || (p.type ? p.type.toUpperCase() + '...' : 'Working...');
    el.className = 'progress-bar-wrap';
    el.innerHTML = `
      <span style="min-width:190px">${esc(label)}</span>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      <span class="pill">${p.current}/${p.total || '?'}</span>
      <button id="btnCancel" class="danger sm">Cancel</button>
    `;
    const btn = document.getElementById('btnCancel');
    if (btn) btn.onclick = () => api('POST', '/api/cancel', {});
  }

  function renderHeaderAndToolbar() {
    const verPill = document.getElementById('versionPill');
    if (verPill) verPill.textContent = 'Unraid Docker v' + (S.health ? S.health.version : '1.3.2');

    const gcd = S.state.gcdStatus || {};
    const gcdPillWrap = document.getElementById('gcdPillWrap');
    if (gcdPillWrap) {
      if (gcd.connected) {
        gcdPillWrap.innerHTML = `<span class="pill green" title="Mapped into RAM with in-memory series index">Local GCD: ${(gcd.seriesCount || 0).toLocaleString()} series</span>`;
      } else if (gcd.error) {
        gcdPillWrap.innerHTML = `<span class="pill red">Local GCD Error</span>`;
      } else {
        gcdPillWrap.innerHTML = '';
      }
    }

    const gcdBanner = document.getElementById('gcdBanner');
    if (gcdBanner) {
      if (gcd.error) {
        gcdBanner.className = 'gcd-banner';
        gcdBanner.innerHTML = `
          <span><strong>Local GCD database failed to open:</strong> ${esc(gcd.error)} (${esc(gcd.dbPath || '')})</span>
          <button class="sm" id="btnGcdFix">Open Settings</button>
        `;
        document.getElementById('btnGcdFix').onclick = () => openSettingsModal();
      } else {
        gcdBanner.className = 'gcd-banner hidden';
        gcdBanner.innerHTML = '';
      }
    }

    const inpPath = document.getElementById('inpPath');
    if (inpPath && document.activeElement !== inpPath) inpPath.value = S.scanPath;
    const chkRec = document.getElementById('chkRecursive');
    if (chkRec) chkRec.checked = S.state.settings.recursive !== false;
    const btnScan = document.getElementById('btnScan');
    if (btnScan) btnScan.disabled = S.busy;
    const btnBrowse = document.getElementById('btnBrowse');
    if (btnBrowse) btnBrowse.disabled = S.busy;

    const sel = curSelected();
    const isCardTab = S.tab === 'conflict' || S.tab === 'visual';
    const selCount = S.tab === 'conflict' ? S.conflictSelected.size : S.tab === 'visual' ? S.visualSelected.size : sel.size;
    const ocrEngine = (S.state.settings && S.state.settings.coverOcrEngine) || 'cpu';
    const c = S.state.counts || { all: 0 };
    const actionsEl = document.getElementById('toolbarActions');
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button id="btnLookup" ${S.busy || !c.all ? 'disabled' : ''}>Look Up Metadata</button>
        <button id="btnOcrScan" ${S.busy || !c.all ? 'disabled' : ''} title="Scan comic covers with Barcode + OCR (${ocrEngine === 'gpu' ? 'GPU AI' : ocrEngine === 'cpu' ? 'CPU Fast' : 'Off'})">Scan Covers (OCR)</button>
        ${!isCardTab && sel.size >= 2 ? `<button id="btnBatchFix" ${S.busy ? 'disabled' : ''}>Batch Fix (${sel.size})</button>` : ''}
        ${!isCardTab && sel.size >= 1 ? `<button id="btnResetSel" ${S.busy ? 'disabled' : ''}>Reset to Filename</button>` : ''}
        <button id="btnRename" class="success" ${S.busy || isCardTab || !sel.size ? 'disabled' : ''}>Rename Selected (${isCardTab ? 0 : sel.size})</button>
        <button id="btnUndo" ${S.busy || !S.state.canUndo ? 'disabled' : ''}>Undo${S.state.undoCount ? ' (' + S.state.undoCount + ')' : ''}</button>
        <button id="btnRemoveRenamed" ${S.busy || !c.all ? 'disabled' : ''}>Remove Renamed</button>
      `;
      document.getElementById('btnLookup').onclick = () => doLookup();
    document.getElementById('btnOcrScan').onclick = () => doOcrScan();
      document.getElementById('btnRename').onclick = () => doRename();
      document.getElementById('btnUndo').onclick = () => doUndo();
      document.getElementById('btnRemoveRenamed').onclick = () => doRemoveRenamed();
      const btnBatch = document.getElementById('btnBatchFix');
      if (btnBatch) btnBatch.onclick = () => openBatchFixModal([...sel]);
      const btnReset = document.getElementById('btnResetSel');
      if (btnReset) btnReset.onclick = () => doReset([...sel]);
    }
  }

  function renderTabs() {
    const c = S.state.counts || { all: 0, ready: 0, missing: 0, conflict: 0, unchanged: 0 };
    const tabsEl = document.getElementById('tabsArea');
    if (!tabsEl) return;
    tabsEl.innerHTML = [
      ['all', 'All', c.all],
      ['ready', 'Ready', c.ready],
      ['missing', 'Missing', c.missing],
      ['conflict', 'Conflicts', c.conflict],
      ['visual', 'Visual Dupes', (S.visualDuplicates.groups || []).length],
      ['unchanged', 'Unchanged', c.unchanged]
    ].map(([k, label, cnt]) => `
      <button class="tab ${S.tab === k ? 'active' : ''}" data-tab="${k}">
        ${label} <span class="cnt">${cnt}</span>
      </button>
    `).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach(btn => {
      btn.onclick = async () => {
        S.tab = btn.dataset.tab;
        S.page = 1;
        if (S.tab === 'conflict') await loadConflicts();
        if (S.tab === 'visual') await loadVisualDuplicates();
        render();
      };
    });
  }

  function renderTable() {
    const allRows = filteredRows();
    if (!allRows.length) {
      return `<div class="empty"><h2>${S.state.rows.length ? 'No matching comics' : 'No comics scanned yet'}</h2>
        <p>${S.state.rows.length ? 'Try another tab or clear your filter.' : 'Choose a folder under /comics and click Scan to get started.'}</p></div>`;
    }
    const sel = curSelected();
    const total = allRows.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (S.page > totalPages) S.page = totalPages;
    const startIdx = S.showAll ? 0 : (S.page - 1) * PAGE_SIZE;
    const pageRows = S.showAll ? allRows : allRows.slice(startIdx, startIdx + PAGE_SIZE);
    const allPageSelected = pageRows.length > 0 && pageRows.every(r => sel.has(r.id));

    const pagerHtml = total > PAGE_SIZE ? `
      <div class="pager">
        <span>Showing ${startIdx + 1}–${startIdx + pageRows.length} of ${total.toLocaleString()} comic${total === 1 ? '' : 's'}</span>
        <div class="actions">
          ${!S.showAll ? `
            <button class="sm" id="btnPrevPage" ${S.page <= 1 ? 'disabled' : ''}>‹ Prev</button>
            <span>Page ${S.page} / ${totalPages}</span>
            <button class="sm" id="btnNextPage" ${S.page >= totalPages ? 'disabled' : ''}>Next ›</button>
          ` : ''}
          <button class="sm" id="btnToggleShowAll">${S.showAll ? 'Paginate (' + PAGE_SIZE + '/page)' : 'Show all (' + total.toLocaleString() + ')'}</button>
        </div>
      </div>
    ` : '';

    return `
      ${pagerHtml}
      <table>
        <thead>
          <tr>
            <th class="col-chk"><input type="checkbox" id="chkAll" ${allPageSelected ? 'checked' : ''} title="Select page rows"></th>
            <th class="col-cur">Current File</th>
            <th class="col-new">Proposed Name</th>
            <th class="col-stat">Status</th>
            <th class="col-src">Source</th>
            <th class="col-pub">Publisher</th>
            <th class="col-date">Date</th>
            <th class="col-act"></th>
          </tr>
        </thead>
        <tbody>
          ${pageRows.map(r => `
            <tr class="${sel.has(r.id) ? 'selected' : ''}" data-row-id="${r.id}">
              <td class="col-chk"><input type="checkbox" class="row-chk" data-id="${r.id}" ${sel.has(r.id) ? 'checked' : ''}></td>
              <td class="col-cur wrap-text cover-hover-target" data-cover-id="${r.id}" data-cover-v="${Math.round(r.mtimeMs || 0)}">
                <div class="main-cover-cell">
                  <button type="button" class="sm row-zoom-btn" data-row-zoom="${r.id}" title="View full-resolution cover" aria-label="View full-resolution cover of ${esc(r.name)}">🔍</button>
                  <div class="main-cover-name">
                    <div>${esc(r.name)}</div>
                    <div class="sub-path">${esc(r.relPath)} · ${fmtBytes(r.size)}</div>
                  </div>
                </div>
              </td>
              <td class="col-new wrap-text">
                <div>${esc(r.proposedName)}</div>
                ${r.proposedRelFolder ? '<div class="sub-path">📁 ' + esc(r.proposedRelFolder) + '</div>' : ''}
              </td>
              <td class="col-stat">${statusBadge(r)}</td>
              <td class="col-src"><span class="badge src">${esc(r.source || 'Filename')}</span></td>
              <td class="col-pub wrap-text">${esc(r.publisher || '—')}</td>
              <td class="col-date">${esc(r.date || '—')}</td>
              <td class="col-act"><button class="sm" data-edit="${r.id}">Fix</button></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function renderConflicts() {
    const q = S.query.trim().toLowerCase();
    const groups = (S.conflicts || []).filter(g => !q || g.targetPath.toLowerCase().includes(q) || g.items.some(i => i.name.toLowerCase().includes(q)));
    if (!groups.length) {
      return `<div class="empty"><h2>No conflicts</h2><p>All scanned comics have unique target filenames.</p></div>`;
    }
    return `
      <div class="conflicts-wrap">
        <div class="conflicts-sticky">
          <div>
            <strong>${groups.length} conflict group${groups.length === 1 ? '' : 's'}</strong>
            <span class="conflicts-note"> · Tap cards to select. Tap 🔍 to zoom full-res. Deleting moves duplicates to <code>_Deleted_Duplicates</code> and always keeps ≥1 copy.</span>
          </div>
          <div class="actions">
            <div class="size-toggle" title="Cover card size">
              <button data-cover-size="medium" class="${S.coverSize === 'medium' ? 'active' : ''}">Medium</button>
              <button data-cover-size="large" class="${S.coverSize === 'large' ? 'active' : ''}">Large</button>
              <button data-cover-size="xl" class="${S.coverSize === 'xl' ? 'active' : ''}">XL</button>
            </div>
            <button id="btnConfSelectDupes">Select Non-Suggested</button>
            <button id="btnConfClear">Clear (${S.conflictSelected.size})</button>
            <button id="btnConfDelete" class="danger" ${S.busy || !S.conflictSelected.size ? 'disabled' : ''}>Delete Selected (${S.conflictSelected.size})</button>
            <button id="btnConfKeepBoth" class="primary" ${S.busy || !S.conflictSelected.size ? 'disabled' : ''}>Keep Both (Selected)</button>
          </div>
        </div>
        ${groups.map((g, gIdx) => `
          <div class="conflict-group">
            <div class="conflict-head">
              <div class="conflict-target">Target: ${esc(g.proposed || g.targetPath)}</div>
              <span class="pill ${g.classification === 'variant' ? 'amber' : 'red'}">${esc(g.classificationLabel)}</span>
              ${g.items.length >= 2 ? `<button class="sm" data-compare-group="${gIdx}">🔍 Compare Side-by-Side</button>` : ''}
              <button class="sm" data-keep-group="${esc(g.conflictKey)}" ${S.busy ? 'disabled' : ''}>Keep Both</button>
            </div>
            <div class="conflict-cards size-${esc(S.coverSize)}">
              ${g.items.map(it => {
                const isSel = S.conflictSelected.has(it.id);
                const isKeep = g.suggestedKeepId === it.id;
                return `
                  <div class="conflict-card ${isSel ? 'selected' : ''} ${isKeep ? 'suggested' : ''}" data-conf-card="${it.id}">
                    <div class="cover-box" data-zoom-card="${it.id}">
                      <button class="zoom-btn" data-zoom-id="${it.id}" title="View full-resolution cover">🔍</button>
                      <img src="${esc(it.coverUrl)}" alt="Cover" loading="lazy" onerror="this.style.display='none';this.parentElement.insertAdjacentHTML('beforeend','<span>No Cover</span>')">
                    </div>
                    <div class="card-body">
                      <div class="card-top">
                        <input type="checkbox" class="conf-chk" data-conf-id="${it.id}" ${isSel ? 'checked' : ''}>
                        <div class="card-name">${esc(it.name)}</div>
                      </div>
                      <div class="card-meta">
                        <span>${esc((it.format || '').toUpperCase().replace('.', ''))}</span>
                        <span>${fmtBytes(it.size)}</span>
                        <span>${it.pageCount ? it.pageCount + ' pages' : 'Pages: —'}</span>
                      </div>
                      <div class="tag-list">
                        ${isKeep ? '<span class="tag keep">Suggested Keep</span>' : ''}
                        ${(it.tags || []).map(t => '<span class="tag">' + esc(t) + '</span>').join('')}
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  function renderVisualDuplicates() {
    const vd = S.visualDuplicates || { groups: [], hashedCount: 0, totalRows: 0, sensitivity: 'normal', enabled: true };
    const q = S.query.trim().toLowerCase();
    const groups = (vd.groups || []).filter(g => !q || g.items.some(i => i.name.toLowerCase().includes(q) || (i.series || '').toLowerCase().includes(q)));
    const sensLabel = vd.sensitivity === 'strict' ? 'Strict (≤4)' : vd.sensitivity === 'loose' ? 'Loose (≤12)' : 'Normal (≤8)';
    return `
      <div class="conflicts-wrap">
        <div class="conflicts-sticky">
          <div>
            <strong>${groups.length} visual duplicate group${groups.length === 1 ? '' : 's'}</strong>
            <span class="pill" style="margin-left:6px">${esc(sensLabel)}</span>
            <span class="conflicts-note"> · ${vd.hashedCount || 0}/${vd.totalRows || S.state.rows.length} covers hashed · Tap cards to select, 🔍 to zoom, or Compare Side-by-Side.</span>
          </div>
          <div class="actions">
            <button id="btnFindVisualDupes" class="primary" ${S.busy || !S.state.rows.length ? 'disabled' : ''}>Find Visual Dupes</button>
            <div class="size-toggle" title="Cover card size">
              <button data-cover-size="medium" class="${S.coverSize === 'medium' ? 'active' : ''}">Medium</button>
              <button data-cover-size="large" class="${S.coverSize === 'large' ? 'active' : ''}">Large</button>
              <button data-cover-size="xl" class="${S.coverSize === 'xl' ? 'active' : ''}">XL</button>
            </div>
            <button id="btnVisualSelectDupes" ${!groups.length ? 'disabled' : ''}>Select Non-Suggested</button>
            <button id="btnVisualClear" ${!S.visualSelected.size ? 'disabled' : ''}>Clear (${S.visualSelected.size})</button>
            <button id="btnVisualDelete" class="danger" ${S.busy || !S.visualSelected.size ? 'disabled' : ''}>Delete Selected (${S.visualSelected.size})</button>
          </div>
        </div>
        ${!groups.length ? `
          <div class="empty">
            <h2>${vd.hashedCount ? 'No visual duplicates found' : 'Visual Duplicate Detection'}</h2>
            <p>${vd.hashedCount
              ? 'No comics matched within the ' + esc(sensLabel) + ' dHash threshold. Try Loose sensitivity in Settings or click Find Visual Dupes to refresh.'
              : 'Click <strong>Find Visual Dupes</strong> to hash Page 1 covers (64-bit dHash) and detect duplicate comics even when their filenames are completely different.'}</p>
          </div>
        ` : groups.map((g, gIdx) => `
          <div class="conflict-group">
            <div class="conflict-head">
              <div class="conflict-target">Visual Match Cluster #${gIdx + 1} · ${g.items.length} comics</div>
              <span class="pill amber">${esc(g.similarity)}% match</span>
              ${g.items.length >= 2 ? `<button class="sm" data-compare-visual="${gIdx}">🔍 Compare Side-by-Side</button>` : ''}
            </div>
            <div class="conflict-cards size-${esc(S.coverSize)}">
              ${g.items.map(it => {
                const isSel = S.visualSelected.has(it.id);
                const isKeep = g.suggestedKeepId === it.id;
                return `
                  <div class="conflict-card ${isSel ? 'selected' : ''} ${isKeep ? 'suggested' : ''}" data-visual-card="${it.id}">
                    <div class="cover-box" data-zoom-card="${it.id}">
                      <button class="zoom-btn" data-zoom-id="${it.id}" title="View full-resolution cover">🔍</button>
                      <img src="${esc(it.coverUrl)}" alt="Cover" loading="lazy" onerror="this.style.display='none';this.parentElement.insertAdjacentHTML('beforeend','<span>No Cover</span>')">
                    </div>
                    <div class="card-body">
                      <div class="card-top">
                        <input type="checkbox" class="conf-chk" data-visual-id="${it.id}" ${isSel ? 'checked' : ''}>
                        <div class="card-name">${esc(it.name)}</div>
                      </div>
                      <div class="card-meta">
                        <span>${esc((it.format || '').toUpperCase().replace('.', ''))}</span>
                        <span>${fmtBytes(it.size)}</span>
                        <span>${it.resolution ? esc(it.resolution) : (it.pageCount ? it.pageCount + ' pages' : '—')}</span>
                      </div>
                      <div class="tag-list">
                        ${isKeep ? '<span class="tag keep">Suggested Keep</span>' : '<span class="tag">' + esc(it.similarity) + '% similar</span>'}
                        ${(it.tags || []).map(t => '<span class="tag">' + esc(t) + '</span>').join('')}
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  function renderMain() {
    const mainEl = document.getElementById('mainContent');
    if (!mainEl) return;
    syncCoverSize();
    hideHoverCover();
    const prevScroll = mainEl.scrollTop;
    mainEl.innerHTML = S.tab === 'conflict' ? renderConflicts() : S.tab === 'visual' ? renderVisualDuplicates() : renderTable();
    mainEl.scrollTop = prevScroll;
    bindMainEvents(mainEl);
  }

  function renderFooter() {
    const f = document.getElementById('footerBar');
    if (!f) return;
    const c = S.state.counts || { all: 0, ready: 0, missing: 0, conflict: 0 };
    const lc = S.state.lookupCache || {};
    f.innerHTML = `
      <span>Root: ${esc(S.state.root || (S.health && S.health.comicsRoot) || '/comics')} · ${c.all.toLocaleString()} comic(s)</span>
      <span>v${esc(S.health ? S.health.version : '1.3.2')} · Publisher memory: ${S.state.publisherMemoryCount || 0} · Lookup cache: ${lc.entries || 0} (${fmtBytes(lc.bytes || 0)})</span>
    `;
  }

  function render() {
    buildShell();
    renderHeaderAndToolbar();
    renderProgress();
    renderToast();
    renderTabs();
    renderMain();
    renderFooter();
  }

  function findConflictItemById(id) {
    const pools = S.tab === 'visual' ? [S.visualDuplicates.groups || [], S.conflicts || []] : [S.conflicts || [], S.visualDuplicates.groups || []];
    for (const pool of pools) {
      for (const g of pool) {
        const it = g.items.find(x => x.id === id);
        if (it) return { group: g, item: it };
      }
    }
    return null;
  }

  let hoverHideTimer = null;
  let hoverGeneration = 0;
  let hoverCoverId = null;

  function hideHoverCover() {
    clearTimeout(hoverHideTimer);
    hoverGeneration++;
    hoverCoverId = null;
    const box = document.getElementById('hoverCover');
    if (box) box.classList.add('hidden');
  }
  function scheduleHideHoverCover() {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(hideHoverCover, 350);
  }
  function openMainCover(id) {
    const row = S.state.rows.find(r => Number(r.id) === Number(id));
    if (!row) return;
    hideHoverCover();
    const ext = (String(row.name || '').match(/\.[^.]+$/) || [''])[0];
    openCoverLightbox({
      ...row,
      format: row.format || ext,
      fullCoverUrl: '/api/cover/' + row.id + '?size=full&v=' + Math.round(row.mtimeMs || 0)
    }, null);
  }
  {
    const box = document.getElementById('hoverCover');
    box.addEventListener('mouseenter', () => clearTimeout(hoverHideTimer));
    box.addEventListener('mouseleave', () => scheduleHideHoverCover());
    box.addEventListener('click', () => {
      if (hoverCoverId !== null) openMainCover(hoverCoverId);
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hideHoverCover(); });
  }

  function bindMainEvents(mainEl) {
    // Pagination controls
    const btnPrev = document.getElementById('btnPrevPage');
    if (btnPrev) btnPrev.onclick = () => { if (S.page > 1) { S.page--; renderMain(); mainEl.scrollTop = 0; } };
    const btnNext = document.getElementById('btnNextPage');
    if (btnNext) btnNext.onclick = () => { S.page++; renderMain(); mainEl.scrollTop = 0; };
    const btnShowAll = document.getElementById('btnToggleShowAll');
    if (btnShowAll) btnShowAll.onclick = () => { S.showAll = !S.showAll; S.page = 1; renderMain(); };

    // Table selection (tab-scoped)
    const sel = curSelected();
    const chkAll = document.getElementById('chkAll');
    if (chkAll) chkAll.onchange = e => {
      const allRows = filteredRows();
      const startIdx = S.showAll ? 0 : (S.page - 1) * PAGE_SIZE;
      const pageRows = S.showAll ? allRows : allRows.slice(startIdx, startIdx + PAGE_SIZE);
      for (const r of pageRows) {
        if (e.target.checked) sel.add(r.id);
        else sel.delete(r.id);
      }
      renderHeaderAndToolbar();
      renderMain();
    };

    mainEl.querySelectorAll('.row-chk').forEach(chk => {
      chk.onchange = e => {
        const id = Number(chk.dataset.id);
        if (e.target.checked) sel.add(id);
        else sel.delete(id);
        renderHeaderAndToolbar();
        renderMain();
      };
    });

    mainEl.querySelectorAll('[data-edit]').forEach(btn => {
      btn.onclick = () => openEditModal(Number(btn.dataset.edit));
    });

    mainEl.querySelectorAll('[data-row-zoom]').forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        openMainCover(Number(btn.dataset.rowZoom));
      };
    });

    // Fixed cover preview: stays on the right side of the viewport.
    mainEl.querySelectorAll('.cover-hover-target').forEach(el => {
      el.onmouseenter = () => {
        if (document.getElementById('modalRoot').childElementCount) return;
        clearTimeout(hoverHideTimer);
        const hoverBox = document.getElementById('hoverCover');
        const hoverImg = document.getElementById('hoverCoverImg');
        const id = Number(el.dataset.coverId);
        const v = el.dataset.coverV || '0';
        const src = '/api/cover/' + id + '?size=card&v=' + v;
        hoverCoverId = id;
        const generation = ++hoverGeneration;
        hoverBox.dataset.size = S.coverSize;
        const mainTop = mainEl.getBoundingClientRect().top;
        const top = Math.max(12, Math.min(Math.round(mainTop + 12), Math.round(window.innerHeight / 3)));
        hoverBox.style.top = top + 'px';
        hoverBox.style.maxHeight = 'calc(100vh - ' + (top + 16) + 'px)';
        hoverImg.style.maxHeight = 'calc(100vh - ' + (top + 32) + 'px)';
        hoverImg.onload = () => {
          if (generation === hoverGeneration && hoverCoverId !== null) hoverBox.classList.remove('hidden');
        };
        hoverImg.onerror = () => {
          if (generation === hoverGeneration) hoverBox.classList.add('hidden');
        };
        if (hoverImg.getAttribute('src') !== src) {
          hoverBox.classList.add('hidden');
          hoverImg.src = src;
        } else if (hoverImg.complete && hoverImg.naturalWidth > 0) {
          hoverBox.classList.remove('hidden');
        }
      };
      const row = el.closest('tr');
      if (row) {
        row.onmouseenter = () => clearTimeout(hoverHideTimer);
        row.onmouseleave = () => scheduleHideHoverCover();
      }
    });

    // Cover size toggle (Medium / Large / XL)
    mainEl.querySelectorAll('[data-cover-size]').forEach(btn => {
      btn.onclick = () => {
        S.coverSize = btn.dataset.coverSize;
        saveCoverSize(S.coverSize);
        syncCoverSize();
        renderMain();
      };
    });

    // Single-cover zoom button & double-click
    mainEl.querySelectorAll('[data-zoom-id]').forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        const found = findConflictItemById(Number(btn.dataset.zoomId));
        if (found) openCoverLightbox(found.item, found.group);
      };
    });
    mainEl.querySelectorAll('[data-zoom-card]').forEach(box => {
      box.ondblclick = e => {
        e.stopPropagation();
        const found = findConflictItemById(Number(box.dataset.zoomCard));
        if (found) openCoverLightbox(found.item, found.group);
      };
    });

    // Side-by-side compare modal
    const q = S.query.trim().toLowerCase();
    const visibleGroups = (S.conflicts || []).filter(g => !q || g.targetPath.toLowerCase().includes(q) || g.items.some(i => i.name.toLowerCase().includes(q)));
    mainEl.querySelectorAll('[data-compare-group]').forEach(btn => {
      btn.onclick = () => {
        const g = visibleGroups[Number(btn.dataset.compareGroup)];
        if (g) openCompareLightbox(g);
      };
    });

    // Conflict card tap-to-select (preserves scroll position!)
    mainEl.querySelectorAll('[data-conf-card]').forEach(card => {
      card.onclick = e => {
        if (e.target.closest('button')) return;
        const id = Number(card.dataset.confCard);
        if (S.conflictSelected.has(id)) S.conflictSelected.delete(id);
        else S.conflictSelected.add(id);
        renderMain();
      };
    });

    const btnConfSelectDupes = document.getElementById('btnConfSelectDupes');
    if (btnConfSelectDupes) btnConfSelectDupes.onclick = () => {
      S.conflictSelected.clear();
      for (const g of S.conflicts) {
        for (const it of g.items) {
          if (it.id !== g.suggestedKeepId) S.conflictSelected.add(it.id);
        }
      }
      renderMain();
    };
    const btnConfClear = document.getElementById('btnConfClear');
    if (btnConfClear) btnConfClear.onclick = () => { S.conflictSelected.clear(); renderMain(); };
    const btnConfDelete = document.getElementById('btnConfDelete');
    if (btnConfDelete) btnConfDelete.onclick = () => doDeleteConflicts();
    const btnFindVisualDupes = document.getElementById('btnFindVisualDupes');
    if (btnFindVisualDupes) btnFindVisualDupes.onclick = () => doFindVisualDuplicates();
    const btnVisualSelectDupes = document.getElementById('btnVisualSelectDupes');
    if (btnVisualSelectDupes) btnVisualSelectDupes.onclick = () => {
      S.visualSelected.clear();
      for (const g of (S.visualDuplicates.groups || [])) {
        for (const it of g.items) {
          if (it.id !== g.suggestedKeepId) S.visualSelected.add(it.id);
        }
      }
      renderMain();
    };
    const btnVisualClear = document.getElementById('btnVisualClear');
    if (btnVisualClear) btnVisualClear.onclick = () => { S.visualSelected.clear(); renderMain(); };
    const btnVisualDelete = document.getElementById('btnVisualDelete');
    if (btnVisualDelete) btnVisualDelete.onclick = () => doDeleteVisualDuplicates();

    const visibleVisualGroups = (S.visualDuplicates.groups || []).filter(g => !q || g.items.some(i => i.name.toLowerCase().includes(q) || (i.series || '').toLowerCase().includes(q)));
    mainEl.querySelectorAll('[data-compare-visual]').forEach(btn => {
      btn.onclick = () => {
        const g = visibleVisualGroups[Number(btn.dataset.compareVisual)];
        if (g) openCompareLightbox(g);
      };
    });
    mainEl.querySelectorAll('[data-visual-card]').forEach(card => {
      card.onclick = e => {
        if (e.target.closest('button')) return;
        const id = Number(card.dataset.visualCard);
        if (S.visualSelected.has(id)) S.visualSelected.delete(id);
        else S.visualSelected.add(id);
        renderMain();
      };
    });

    const btnConfKeepBoth = document.getElementById('btnConfKeepBoth');
    if (btnConfKeepBoth) btnConfKeepBoth.onclick = () => doKeepBothSelected();

    mainEl.querySelectorAll('[data-keep-group]').forEach(btn => {
      btn.onclick = async () => {
        S.busy = true; render();
        try {
          const res = await api('POST', '/api/conflicts/keep-both', { conflictKey: btn.dataset.keepGroup });
          S.state = res.state;
          pruneSelection();
          await loadConflicts();
          setToast('Updated ' + res.updated + ' file(s) to keep both copies.', 'ok');
        } catch (e) { setToast(e.message, 'error'); }
        finally { S.busy = false; render(); }
      };
    });
  }

  // Async Scan with live progress polling
  async function doScan() {
    S.busy = true;
    S.progress = { type: 'scan', running: true, current: 0, total: 0, notice: 'Starting scan...' };
    render();
    try {
      const recursive = document.getElementById('chkRecursive')?.checked !== false;
      await api('POST', '/api/scan', { path: S.scanPath, recursive, async: true });
      startPolling('scan');
    } catch (e) {
      S.busy = false;
      S.progress = null;
      render();
      setToast(e.message, 'error');
    }
  }

  async function doLookup() {
    const sel = curSelected();
    const ids = sel.size ? [...sel] : S.state.rows.filter(r => r.status === 'Missing metadata').map(r => r.id);
    const targetIds = ids.length ? ids : S.state.rows.map(r => r.id);
    if (!targetIds.length) return;
    S.busy = true;
    S.progress = { type: 'lookup', running: true, current: 0, total: targetIds.length, notice: 'Starting lookup...' };
    render();
    try {
      await api('POST', '/api/lookup', { ids: targetIds });
      startPolling('lookup');
    } catch (e) {
      S.busy = false;
      S.progress = null;
      render();
      setToast(e.message, 'error');
    }
  }

  // Async Rename with live progress polling
  async function doRename() {
    const ids = [...curSelected()];
    if (!ids.length) return;
    S.busy = true;
    S.progress = { type: 'rename', running: true, current: 0, total: ids.length, notice: 'Renaming ' + ids.length + ' comic(s)...' };
    render();
    try {
      await api('POST', '/api/rename', { ids, async: true });
      startPolling('rename');
    } catch (e) {
      S.busy = false;
      S.progress = null;
      render();
      setToast(e.message, 'error');
    }
  }

  function startPolling(jobType) {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const p = await api('GET', '/api/progress');
        S.progress = p;
        if (!p.running && p.done) {
          clearInterval(pollTimer);
          S.busy = false;
          const st = await api('GET', '/api/state');
          S.state = st;
          if (jobType === 'scan') {
            S.selectedByTab.ready = new Set(st.rows.filter(r => r.status === 'Ready').map(r => r.id));
            S.selectedByTab.all = new Set(st.rows.filter(r => r.status === 'Ready').map(r => r.id));
            S.conflictSelected.clear();
          } else {
            pruneSelection();
          }
          if (S.tab === 'conflict') await loadConflicts();
          if (S.tab === 'visual' || jobType === 'visual-duplicates') await loadVisualDuplicates();
          render();
          setToast(p.error ? p.error : (p.notice || 'Operation complete.'), p.error ? 'error' : 'ok');
        } else {
          renderProgress();
        }
      } catch (e) {
        clearInterval(pollTimer);
        S.busy = false;
        S.progress = null;
        render();
        setToast(e.message, 'error');
      }
    }, 350);
  }

  async function doUndo() {
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/undo', {});
      S.state = res.state;
      pruneSelection();
      if (S.tab === 'conflict') await loadConflicts();
      setToast('Restored ' + (res.restored ?? res.undone ?? 0) + ' comic(s).', 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doReset(ids) {
    if (!ids || !ids.length) return;
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/reset', { ids });
      S.state = res.state;
      pruneSelection();
      if (S.tab === 'conflict') await loadConflicts();
      setToast('Reset ' + ids.length + ' comic(s) to filename/embedded metadata.', 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doRemoveRenamed() {
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/remove-renamed', {});
      S.state = res.state;
      pruneSelection();
      setToast('Removed ' + res.removed + ' already-renamed comic(s) from the list.', 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doFindVisualDuplicates() {
    S.busy = true;
    S.progress = { type: 'visual-duplicates', running: true, current: 0, total: S.state.rows.length, name: '', notice: 'Hashing covers for visual duplicates...' };
    render();
    try {
      await api('POST', '/api/visual-duplicates', { async: true });
      startPolling('visual-duplicates');
    } catch (e) {
      S.busy = false;
      S.progress = null;
      setToast(e.message, 'error');
      render();
    }
  }

  async function doDeleteVisualDuplicates() {
    const ids = [...S.visualSelected];
    if (!ids.length) return;
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/visual-duplicates/delete', { ids });
      S.state = res.state;
      S.visualSelected.clear();
      pruneSelection();
      await loadVisualDuplicates();
      let msg = 'Moved ' + res.deleted + ' visual duplicate(s) to _Deleted_Duplicates.';
      if (res.protectedCount) msg += ' Kept ' + res.protectedCount + ' copy(ies) safe.';
      setToast(msg, 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doOcrScan() {
    const engine = (S.state.settings && S.state.settings.coverOcrEngine) || 'cpu';
    if (engine === 'off') {
      setToast('Cover OCR is off — open Settings → Cover Scanning to choose CPU Fast or GPU AI.', 'error');
      return;
    }
    const selIds = (S.tab !== 'conflict' && S.tab !== 'visual') ? [...curSelected()] : [];
    S.busy = true;
    S.progress = { type: 'ocr-scan', running: true, current: 0, total: selIds.length || S.state.rows.length, name: '', notice: 'Scanning covers (' + (engine === 'gpu' ? 'GPU AI' : 'CPU Fast') + ')...' };
    render();
    try {
      await api('POST', '/api/ocr-scan', { ids: selIds, async: true });
      startPolling('ocr-scan');
    } catch (e) {
      S.busy = false;
      S.progress = null;
      setToast(e.message, 'error');
      render();
    }
  }

  async function doDeleteConflicts() {
    const ids = [...S.conflictSelected];
    if (!ids.length) return;
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/conflicts/delete', { ids });
      S.state = res.state;
      S.conflictSelected.clear();
      pruneSelection();
      await loadConflicts();
      const msg = 'Moved ' + res.deleted + ' duplicate(s) to ' + res.backupFolder + (res.keptSafe ? ' (kept ' + res.keptSafe + ' copy safe).' : '.');
      setToast(msg, 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doKeepBothSelected() {
    const ids = [...S.conflictSelected];
    if (!ids.length) return;
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/conflicts/keep-both', { ids });
      S.state = res.state;
      S.conflictSelected.clear();
      pruneSelection();
      await loadConflicts();
      setToast('Resolved ' + res.resolvedGroups + ' conflict group(s) (' + res.updated + ' file(s) updated).', 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  function closeModal() { document.getElementById('modalRoot').innerHTML = ''; }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

  // Single-cover Full-Res Lightbox
  function openCoverLightbox(item, group) {
    const m = document.getElementById('modalRoot');
    const isKeep = group && group.suggestedKeepId === item.id;
    m.innerHTML = `
      <div class="modal-backdrop" id="mb">
        <div class="modal lightbox">
          <div class="modal-head">
            <h2 class="wrap-text">${esc(item.name)}</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="lightbox-img-wrap">
              <img id="lbImg" src="${esc(item.fullCoverUrl || item.coverUrl)}" alt="Full-resolution cover">
            </div>
            <div class="inline" style="justify-content:space-between;flex-wrap:wrap">
              <div class="card-meta">
                <span class="pill">${esc((item.format || '').toUpperCase().replace('.', ''))}</span>
                <span>Size: <strong>${fmtBytes(item.size)}</strong></span>
                <span>Pages: <strong>${item.pageCount || '—'}</strong></span>
                <span>Resolution: <strong id="lbRes">Loading…</strong></span>
                ${isKeep ? '<span class="tag keep">Suggested Keep</span>' : ''}
              </div>
              <div class="tag-list">${(item.tags || []).map(t => '<span class="tag">' + esc(t) + '</span>').join('')}</div>
            </div>
          </div>
          <div class="modal-foot">
            ${group && group.items.length >= 2 ? '<button id="btnOpenCompare">Compare Group Side-by-Side</button>' : ''}
            <button id="mDone" class="primary">Close</button>
          </div>
        </div>
      </div>
    `;
    (async () => {
      const badge = document.getElementById('gpuStatusBadge');
      if (!badge) return;
      const g = await loadGpuStatus();
      const b = document.getElementById('gpuStatusBadge');
      if (!b) return;
      if (!g) { b.textContent = 'Status unavailable'; return; }
      if (g.gpuAvailable && g.gpuOcrAvailable) {
        b.className = 'pill ok';
        b.textContent = 'GPU Ready: ' + g.gpuName + (g.vramMb ? ' (' + g.vramMb + ' MB)' : '');
      } else if (g.gpuAvailable) {
        b.className = 'pill amber';
        b.textContent = 'GPU Detected: ' + g.gpuName + ' (CPU mode ready)';
      } else if (g.cpuOcrAvailable) {
        b.className = 'pill amber';
        b.textContent = 'No GPU attached — CPU mode ready';
      } else {
        b.className = 'pill red';
        b.textContent = 'OCR binaries missing';
      }
    })();

    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mDone').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    const img = document.getElementById('lbImg');
    img.onload = () => {
      const r = document.getElementById('lbRes');
      if (r) r.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px';
    };
    const cmpBtn = document.getElementById('btnOpenCompare');
    if (cmpBtn) cmpBtn.onclick = () => openCompareLightbox(group);
  }

  // Full-Screen Side-by-Side Duplicate Cover Compare Lightbox
  function openCompareLightbox(group) {
    const m = document.getElementById('modalRoot');
    m.innerHTML = `
      <div class="modal-backdrop" id="mb">
        <div class="modal lightbox">
          <div class="modal-head">
            <h2 class="wrap-text">Side-by-Side Compare — ${esc(group.proposed || group.targetPath)}</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="compare-grid">
              ${group.items.map(it => {
                const isSel = S.conflictSelected.has(it.id);
                const isKeep = group.suggestedKeepId === it.id;
                return `
                  <div class="compare-pane ${isSel ? 'selected' : ''} ${isKeep ? 'suggested' : ''}" data-cmp-pane="${it.id}">
                    <div class="compare-img-wrap">
                      <img src="${esc(it.fullCoverUrl || it.coverUrl)}" data-cmp-res="res-${it.id}" alt="Cover">
                    </div>
                    <div class="card-top">
                      <input type="checkbox" class="cmp-chk" data-cmp-id="${it.id}" ${isSel ? 'checked' : ''}>
                      <div class="card-name">${esc(it.name)}</div>
                    </div>
                    <div class="card-meta">
                      <span>${esc((it.format || '').toUpperCase().replace('.', ''))}</span>
                      <span><strong>${fmtBytes(it.size)}</strong></span>
                      <span>${it.pageCount ? it.pageCount + ' pages' : 'Pages: —'}</span>
                      <span id="res-${it.id}">Loading…</span>
                    </div>
                    <div class="tag-list">
                      ${isKeep ? '<span class="tag keep">Suggested Keep</span>' : ''}
                      ${(it.tags || []).map(t => '<span class="tag">' + esc(t) + '</span>').join('')}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
          <div class="modal-foot">
            <span class="hint" style="margin-right:auto">Check duplicates to select them for deletion or Keep Both.</span>
            <button id="mDone" class="primary">Done</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('mClose').onclick = () => { closeModal(); renderMain(); };
    document.getElementById('mDone').onclick = () => { closeModal(); renderMain(); };
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') { closeModal(); renderMain(); } };
    m.querySelectorAll('img[data-cmp-res]').forEach(img => {
      img.onload = () => {
        const el = document.getElementById(img.dataset.cmpRes);
        if (el) el.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px';
      };
    });
    m.querySelectorAll('.cmp-chk').forEach(chk => {
      chk.onchange = () => {
        const id = Number(chk.dataset.cmpId);
        const pane = m.querySelector('[data-cmp-pane="' + id + '"]');
        if (chk.checked) { S.conflictSelected.add(id); if (pane) pane.classList.add('selected'); }
        else { S.conflictSelected.delete(id); if (pane) pane.classList.remove('selected'); }
      };
    });
  }

  async function openBrowseModal(startPath, mode = 'scan', onPicked) {
    let current = startPath || (S.health ? S.health.comicsRoot : '/comics');
    async function loadDir(p) {
      const data = await api('GET', '/api/browse?path=' + encodeURIComponent(p || ''));
      current = data.path;
      const m = document.getElementById('modalRoot');
      m.innerHTML = `
        <div class="modal-backdrop" id="mb">
          <div class="modal">
            <div class="modal-head">
              <h2>${mode === 'output' ? 'Choose Output Folder' : 'Browse Comics Folder'}</h2>
              <button class="ghost" id="mClose">✕</button>
            </div>
            <div class="modal-body">
              <div class="inline">
                <strong>${esc(data.path)}</strong>
                <span class="pill">${data.comicCount} comic${data.comicCount === 1 ? '' : 's'} here</span>
              </div>
              <div class="dir-list">
                ${data.parent ? '<div class="dir-item" data-dir="' + esc(data.parent) + '"><span>⬆️ .. (Parent folder)</span></div>' : ''}
                ${data.dirs.length ? data.dirs.map(d => '<div class="dir-item" data-dir="' + esc(d.path) + '"><span>📁 ' + esc(d.name) + '</span><span>›</span></div>').join('') : '<div class="dir-item"><span class="hint">No subfolders</span></div>'}
              </div>
            </div>
            <div class="modal-foot">
              <button id="mCancel">Cancel</button>
              <button id="mChoose" class="primary">${mode === 'output' ? 'Use This Folder' : 'Scan This Folder'}</button>
            </div>
          </div>
        </div>
      `;
      document.getElementById('mClose').onclick = closeModal;
      document.getElementById('mCancel').onclick = closeModal;
      document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
      document.getElementById('mChoose').onclick = () => {
        if (mode === 'output' && typeof onPicked === 'function') {
          onPicked(current);
        } else {
          S.scanPath = current;
          closeModal();
          doScan();
        }
      };
      m.querySelectorAll('[data-dir]').forEach(el => {
        el.onclick = () => loadDir(el.dataset.dir);
      });
    }
    try { await loadDir(current); } catch (e) { setToast(e.message, 'error'); }
  }

  function openSettingsModal(overrides = {}) {
    const s = Object.assign({}, S.state.settings || {}, overrides);
    const gcd = S.state.gcdStatus || {};
    const m = document.getElementById('modalRoot');
    m.innerHTML = `
      <div class="modal-backdrop" id="mb">
        <div class="modal">
          <div class="modal-head">
            <h2>Settings</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="field">
              <label>Filename / Folder Template</label>
              <input id="sTemplate" type="text" value="${esc(s.template || '')}">
              <span class="hint">Tokens: {series} {issue} {volume} {publisher} {date} {year} {title} — use / to create folders (e.g. {publisher}/{series}/...)</span>
            </div>
            <div class="field">
              <label>Output Folder (optional, must be inside /comics)</label>
              <div class="inline">
                <input id="sOutputDir" type="text" value="${esc(s.outputDir || '')}" placeholder="Leave blank to rename in place">
                <button id="btnPickOutput">Browse…</button>
              </div>
            </div>
            <div class="grid2">
              <div class="field">
                <label>Issue Padding (digits)</label>
                <input id="sPadding" type="number" min="1" max="6" value="${Number(s.padding) || 3}">
              </div>
              <div class="field">
                <label>Date Format</label>
                <select id="sDateFormat">
                  <option value="YYYY-MM-DD" ${s.dateFormat === 'YYYY-MM-DD' ? 'selected' : ''}>YYYY-MM-DD</option>
                  <option value="YYYY-MM" ${s.dateFormat === 'YYYY-MM' ? 'selected' : ''}>YYYY-MM</option>
                  <option value="YYYY" ${s.dateFormat === 'YYYY' ? 'selected' : ''}>YYYY</option>
                </select>
              </div>
            </div>
            <div class="grid2">
              <div class="field">
                <label>Date Preference</label>
                <select id="sDateSource">
                  <option value="store_date" ${s.dateSource !== 'cover_date' ? 'selected' : ''}>On-sale / Release Date</option>
                  <option value="cover_date" ${s.dateSource === 'cover_date' ? 'selected' : ''}>Cover Date</option>
                </select>
              </div>
              <div class="field">
                <label>Comic Vine API Key</label>
                <div class="inline">
                  <input id="sKey" type="text" autocomplete="off" spellcheck="false" value="${esc(s.comicVineKey || '')}" placeholder="Paste Comic Vine key">
                  <button id="btnTestKey">Test</button>
                </div>
                <span class="hint" id="keyMsg"></span>
              </div>
            </div>
            <div class="grid2">
              <div class="field">
                <label>Metron Username (optional)</label>
                <input id="sMetronUser" type="text" value="${esc(s.metronUser || '')}">
              </div>
              <div class="field">
                <label>Metron Password (optional)</label>
                <input id="sMetronPass" type="password" value="${esc(s.metronPassword || '')}">
              </div>
            </div>
            <div class="field">
              <label>Local comics.org GCD SQLite Database Path (inside /config)</label>
              <div class="inline">
                <input id="sGcdPath" type="text" value="${esc(s.gcdDbPath || '')}" placeholder="/config/gcd.db">
                ${gcd.connected ? '<button id="btnDisconnectGcd">Disconnect</button>' : ''}
              </div>
              <span class="hint">${gcd.connected ? 'Connected (RAM-mapped): ' + (gcd.seriesCount || 0).toLocaleString() + ' series, ' + (gcd.issueCount || 0).toLocaleString() + ' issues' : (gcd.error ? 'Error: ' + esc(gcd.error) : 'Drop your extracted gcd.db in /mnt/user/appdata/comic-renamer/ and enter /config/gcd.db')}</span>
            </div>
            <div class="settings-section">
              <div class="settings-section-head">
                <strong>Cover Scanning &amp; Visual Duplicates</strong>
                <span class="pill ${S.gpuStatus ? (S.gpuStatus.gpuAvailable && S.gpuStatus.gpuOcrAvailable ? 'ok' : S.gpuStatus.cpuOcrAvailable ? 'amber' : 'red') : ''}" id="gpuStatusBadge">${S.gpuStatus ? (S.gpuStatus.gpuAvailable && S.gpuStatus.gpuOcrAvailable ? 'GPU Ready: ' + esc(S.gpuStatus.gpuName) + (S.gpuStatus.vramMb ? ' (' + S.gpuStatus.vramMb + ' MB)' : '') : S.gpuStatus.gpuAvailable ? 'GPU Detected: ' + esc(S.gpuStatus.gpuName) + ' (CPU mode ready)' : S.gpuStatus.cpuOcrAvailable ? 'No GPU attached — CPU mode ready' : 'OCR binaries missing') : 'Checking GPU…'}</span>
              </div>
              <div class="grid2">
                <div class="field">
                  <label>Cover OCR Engine</label>
                  <select id="sCoverOcrEngine">
                    <option value="off" ${s.coverOcrEngine === 'off' ? 'selected' : ''}>Off</option>
                    <option value="cpu" ${!s.coverOcrEngine || s.coverOcrEngine === 'cpu' ? 'selected' : ''}>CPU Fast (Barcode + Tesseract)</option>
                    <option value="gpu" ${s.coverOcrEngine === 'gpu' ? 'selected' : ''}>GPU AI (NVIDIA CUDA + CPU fallback)</option>
                  </select>
                </div>
                <div class="field">
                  <label>GPU OCR Idle Shutdown (seconds)</label>
                  <input id="sOcrGpuIdle" type="number" min="0" max="86400" step="1" value="${esc(s.ocrGpuIdleSeconds ?? 60)}">
                  <span class="hint">Frees the graphics card this many seconds after the last GPU cover scan (default 60). 0 = right away.</span>
                </div>
                <div class="field">
                  <label>GPU Minimum Free Memory (MB)</label>
                  <input id="sOcrGpuMinFree" type="number" min="0" max="65536" step="50" value="${esc(s.ocrGpuMinFreeMb ?? 1500)}">
                  <span class="hint">If the GPU has less free memory than this, that cover is scanned on the CPU instead (default 1500).</span>
                </div>
                <div class="field">
                  <label>Visual Duplicate Sensitivity</label>
                  <select id="sVisualSensitivity">
                    <option value="strict" ${s.visualDuplicateSensitivity === 'strict' ? 'selected' : ''}>Strict (Hamming ≤ 4)</option>
                    <option value="normal" ${!s.visualDuplicateSensitivity || s.visualDuplicateSensitivity === 'normal' ? 'selected' : ''}>Normal (Hamming ≤ 8)</option>
                    <option value="loose" ${s.visualDuplicateSensitivity === 'loose' ? 'selected' : ''}>Loose (Hamming ≤ 12)</option>
                  </select>
                </div>
              </div>
              <label class="check-inline" style="margin-top:4px"><input id="sVisualEnabled" type="checkbox" ${s.visualDuplicatesEnabled !== false ? 'checked' : ''}> Enable Visual Duplicate Detection (Page 1 perceptual dHash)</label>
            </div>
            <div class="grid2">
              <label class="check-inline"><input id="sOnline" type="checkbox" ${s.online !== false ? 'checked' : ''}> Auto-lookup on scan</label>
              <label class="check-inline"><input id="sIncomplete" type="checkbox" ${s.allowIncomplete ? 'checked' : ''}> Allow renaming incomplete metadata</label>
              <label class="check-inline"><input id="sWriteXml" type="checkbox" ${s.writeComicInfo ? 'checked' : ''}> Write ComicInfo.xml into .cbz</label>
              <label class="check-inline"><input id="sRemoveEmpty" type="checkbox" ${s.removeEmptyFolders ? 'checked' : ''}> Remove empty source folders</label>
              <label class="check-inline"><input id="sCache" type="checkbox" ${s.saveLookupCache !== false ? 'checked' : ''}> Save lookup cache on disk</label>
            </div>
            <div class="inline" style="justify-content:space-between;flex-wrap:wrap;padding-top:4px;border-top:1px solid var(--border)">
              <button id="btnClearCache">Clear Lookup Cache (${(S.state.lookupCache && S.state.lookupCache.entries) || 0})</button>
              <button id="btnClearPubMem">Clear Publisher Memory (${S.state.publisherMemoryCount || 0})</button>
            </div>
          </div>
          <div class="modal-foot">
            <button id="mCancel">Cancel</button>
            <button id="mSave" class="primary">Save Settings</button>
          </div>
        </div>
      </div>
    `;

    const captureForm = () => ({
      template: document.getElementById('sTemplate').value,
      outputDir: document.getElementById('sOutputDir').value,
      padding: Number(document.getElementById('sPadding').value),
      dateFormat: document.getElementById('sDateFormat').value,
      dateSource: document.getElementById('sDateSource').value,
      online: document.getElementById('sOnline').checked,
      allowIncomplete: document.getElementById('sIncomplete').checked,
      writeComicInfo: document.getElementById('sWriteXml').checked,
      removeEmptyFolders: document.getElementById('sRemoveEmpty').checked,
      saveLookupCache: document.getElementById('sCache').checked,
      comicVineKey: document.getElementById('sKey').value,
      metronUser: document.getElementById('sMetronUser').value,
      metronPassword: document.getElementById('sMetronPass').value,
      gcdDbPath: document.getElementById('sGcdPath').value,
      coverOcrEngine: document.getElementById('sCoverOcrEngine').value,
      ocrGpuIdleSeconds: document.getElementById('sOcrGpuIdle').value === '' ? 60 : Number(document.getElementById('sOcrGpuIdle').value),
      ocrGpuMinFreeMb: document.getElementById('sOcrGpuMinFree').value === '' ? 1500 : Number(document.getElementById('sOcrGpuMinFree').value),
      visualDuplicatesEnabled: document.getElementById('sVisualEnabled').checked,
      visualDuplicateSensitivity: document.getElementById('sVisualSensitivity').value
    });

    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mCancel').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    document.getElementById('btnPickOutput').onclick = () => {
      const draft = captureForm();
      openBrowseModal(draft.outputDir || S.scanPath, 'output', picked => {
        draft.outputDir = picked;
        openSettingsModal(draft);
      });
    };
    document.getElementById('btnTestKey').onclick = async () => {
      const el = document.getElementById('keyMsg');
      el.textContent = 'Testing key...';
      try {
        const res = await api('POST', '/api/test-key', { key: document.getElementById('sKey').value });
        el.textContent = res.ok ? 'Comic Vine key is valid!' : (res.error || 'Key check failed.');
      } catch (e) { el.textContent = e.message; }
    };
    const btnDisc = document.getElementById('btnDisconnectGcd');
    if (btnDisc) btnDisc.onclick = async () => {
      const res = await api('POST', '/api/gcd/disconnect', {});
      S.state = res.state;
      closeModal();
      render();
      setToast('Disconnected local GCD database.', 'ok');
    };
    document.getElementById('btnClearCache').onclick = async () => {
      const res = await api('POST', '/api/cache/clear', {});
      S.state = res.state;
      render();
      setToast('Cleared lookup cache.', 'ok');
      closeModal();
    };
    document.getElementById('btnClearPubMem').onclick = async () => {
      const res = await api('POST', '/api/publisher-memory/clear', {});
      S.state = res.state;
      render();
      setToast('Cleared saved publisher memory.', 'ok');
      closeModal();
    };
    document.getElementById('mSave').onclick = async () => {
      try {
        const payload = captureForm();
        const res = await api('POST', '/api/settings', payload);
        S.state = res.state;
        closeModal();
        render();
        setToast('Settings saved.', 'ok');
      } catch (e) { setToast(e.message, 'error'); }
    };
  }

  function openBatchFixModal(ids) {
    const sample = S.state.rows.find(r => r.id === ids[0]);
    const m = document.getElementById('modalRoot');
    m.innerHTML = `
      <div class="modal-backdrop" id="mb">
        <div class="modal">
          <div class="modal-head">
            <h2>Batch Fix Match (${ids.length} comics)</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="field">
              <label>Search Online Series (optional)</label>
              <div class="inline">
                <input id="bfQuery" type="text" value="${esc(sample ? sample.series : '')}" placeholder="Series name to search">
                <button id="btnBfSearch">Search</button>
              </div>
              <div id="bfResults" class="match-list" style="display:none"></div>
            </div>
            <div class="grid2">
              <div class="field"><label><input type="checkbox" id="chkBfSeries"> Apply Series</label><input id="bfSeries" type="text" value="${esc(sample ? sample.series : '')}"></div>
              <div class="field"><label><input type="checkbox" id="chkBfPub"> Apply Publisher</label><input id="bfPub" type="text" value="${esc(sample ? sample.publisher : '')}"></div>
              <div class="field"><label><input type="checkbox" id="chkBfVol"> Apply Volume</label><input id="bfVol" type="text" value="${esc(sample ? sample.volume : '')}"></div>
              <div class="field"><label><input type="checkbox" id="chkBfDate"> Apply Date (YYYY-MM-DD / YYYY)</label><input id="bfDate" type="text" value=""></div>
            </div>
          </div>
          <div class="modal-foot">
            <button id="mCancel">Cancel</button>
            <button id="mApply" class="primary">Apply to ${ids.length} Comics</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mCancel').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    document.getElementById('btnBfSearch').onclick = async () => {
      const box = document.getElementById('bfResults');
      box.style.display = 'block';
      box.innerHTML = '<div class="match-item"><span class="hint">Searching…</span></div>';
      try {
        const res = await api('POST', '/api/batch-search', { ids, query: document.getElementById('bfQuery').value });
        const list = res.results || [];
        if (!list.length) {
          box.innerHTML = '<div class="match-item"><span class="hint">No series matches found.</span></div>';
          return;
        }
        box.innerHTML = list.map((it, idx) => `
          <div class="match-item" data-bidx="${idx}">
            <span class="wrap-text">${esc(it.label || it.series || '')}</span>
            <span class="badge src">${esc(it.source || '')}</span>
          </div>
        `).join('');
        box.querySelectorAll('[data-bidx]').forEach(el => {
          el.onclick = () => {
            const pick = list[Number(el.dataset.bidx)];
            if (pick.series) { document.getElementById('bfSeries').value = pick.series; document.getElementById('chkBfSeries').checked = true; }
            if (pick.publisher) { document.getElementById('bfPub').value = pick.publisher; document.getElementById('chkBfPub').checked = true; }
            if (pick.volume) { document.getElementById('bfVol').value = pick.volume; document.getElementById('chkBfVol').checked = true; }
          };
        });
      } catch (e) {
        box.innerHTML = '<div class="match-item"><span class="hint">' + esc(e.message) + '</span></div>';
      }
    };
    document.getElementById('mApply').onclick = async () => {
      const changes = {};
      if (document.getElementById('chkBfSeries').checked) changes.series = document.getElementById('bfSeries').value;
      if (document.getElementById('chkBfPub').checked) changes.publisher = document.getElementById('bfPub').value;
      if (document.getElementById('chkBfVol').checked) changes.volume = document.getElementById('bfVol').value;
      if (document.getElementById('chkBfDate').checked) changes.date = document.getElementById('bfDate').value;
      try {
        const res = await api('POST', '/api/batch-edit', { ids, changes });
        S.state = res.state;
        closeModal();
        render();
        setToast('Updated ' + ids.length + ' comic(s).', 'ok');
      } catch (e) { setToast(e.message, 'error'); }
    };
  }

  function openEditModal(id) {
    const r = S.state.rows.find(x => x.id === id);
    if (!r) return;
    const m = document.getElementById('modalRoot');
    m.innerHTML = `
      <div class="modal-backdrop" id="mb">
        <div class="modal">
          <div class="modal-head">
            <h2>Fix Metadata — ${esc(r.name)}</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="grid2">
              <div class="field"><label>Series</label><input id="eSeries" type="text" value="${esc(r.series)}"></div>
              <div class="field"><label>Issue</label><input id="eIssue" type="text" value="${esc(r.issue)}"></div>
              <div class="field"><label>Publisher</label><input id="ePublisher" type="text" value="${esc(r.publisher)}"></div>
              <div class="field"><label>Date (YYYY-MM-DD / YYYY-MM / YYYY)</label><input id="eDate" type="text" value="${esc(r.date)}"></div>
              <div class="field"><label>Volume</label><input id="eVolume" type="text" value="${esc(r.volume)}"></div>
              <div class="field"><label>Suffix (e.g. Copy 2, Variant)</label><input id="eSuffix" type="text" value="${esc(r.suffix)}"></div>
            </div>
            <div class="field">
              <label>Search Local GCD &amp; Online Sources</label>
              <div class="inline">
                <input id="eQuery" type="text" value="${esc(r.series)}" placeholder="Series search query">
                <button id="btnSearchMatches">Search</button>
                <button id="btnOcrSingle" title="Read barcode &amp; cover text from Page 1">📷 Scan Cover</button>
              </div>
              <div id="ocrStatus" class="hint" style="display:none;margin-top:4px"></div>
              <div id="matchResults" class="match-list" style="display:none"></div>
            </div>
          </div>
          <div class="modal-foot">
            <button id="mReset" style="margin-right:auto">Reset to Filename</button>
            <button id="mCancel">Cancel</button>
            <button id="mSave" class="primary">Save Metadata</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mCancel').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    document.getElementById('mReset').onclick = async () => {
      closeModal();
      await doReset([r.id]);
    };
    document.getElementById('btnSearchMatches').onclick = async () => {
      const box = document.getElementById('matchResults');
      box.style.display = 'block';
      box.innerHTML = '<div class="match-item"><span class="hint">Searching…</span></div>';
      try {
        const res = await api('POST', '/api/search', {
          id: r.id,
          query: document.getElementById('eQuery').value,
          meta: {
            series: document.getElementById('eSeries').value,
            issue: document.getElementById('eIssue').value,
            publisher: document.getElementById('ePublisher').value,
            date: document.getElementById('eDate').value
          }
        });
        const list = res.results || [];
        if (!list.length) {
          box.innerHTML = '<div class="match-item"><span class="hint">No matches found.</span></div>';
          return;
        }
        box.innerHTML = list.map((it, idx) => `
          <div class="match-item" data-midx="${idx}">
            <span class="wrap-text">${esc(it.label || (it.meta && it.meta.series) || '')}</span>
            <span class="badge src">${esc(it.source || '')}</span>
          </div>
        `).join('');
        box.querySelectorAll('[data-midx]').forEach(el => {
          el.onclick = () => {
            const pick = list[Number(el.dataset.midx)].meta || {};
            if (pick.series) document.getElementById('eSeries').value = pick.series;
            if (pick.issue) document.getElementById('eIssue').value = pick.issue;
            if (pick.publisher) document.getElementById('ePublisher').value = pick.publisher;
            if (pick.date) document.getElementById('eDate').value = pick.date;
            if (pick.volume) document.getElementById('eVolume').value = pick.volume;
          };
        });
      } catch (e) {
        box.innerHTML = '<div class="match-item"><span class="hint">' + esc(e.message) + '</span></div>';
      }
    };
    const btnOcrSingle = document.getElementById('btnOcrSingle');
    if (btnOcrSingle) btnOcrSingle.onclick = async () => {
      const stEl = document.getElementById('ocrStatus');
      const box = document.getElementById('matchResults');
      stEl.style.display = 'block';
      stEl.textContent = 'Scanning Page 1 cover (barcode + OCR)…';
      btnOcrSingle.disabled = true;
      try {
        const res = await api('POST', '/api/ocr-single', { id: r.id });
        const p = res.parsed || {};
        const parts = [];
        if (res.engineUsed) parts.push('Engine: ' + res.engineUsed);
        if (res.barcode) parts.push('Barcode: ' + res.barcode);
        if (p.series) parts.push('Title: ' + p.series);
        if (p.issue) parts.push('#' + p.issue);
        if (p.publisher) parts.push(p.publisher);
        stEl.textContent = parts.length ? parts.join(' · ') : 'No text or barcode detected on Page 1.';
        if (p.series && !document.getElementById('eSeries').value) document.getElementById('eSeries').value = p.series;
        if (p.issue && !document.getElementById('eIssue').value) document.getElementById('eIssue').value = p.issue;
        if (p.publisher && !document.getElementById('ePublisher').value) document.getElementById('ePublisher').value = p.publisher;
        if (p.year && !document.getElementById('eDate').value) document.getElementById('eDate').value = p.year;
        if (p.series) document.getElementById('eQuery').value = p.series;
        const list = res.candidates || [];
        if (list.length) {
          box.style.display = 'block';
          box.innerHTML = list.map((it, idx) => `
            <div class="match-item" data-midx="${idx}">
              <span class="wrap-text">${esc(it.label || (it.meta && it.meta.series) || '')}</span>
              <span class="badge src">${esc(it.source || '')}</span>
            </div>
          `).join('');
          box.querySelectorAll('[data-midx]').forEach(el => {
            el.onclick = () => {
              const pick = list[Number(el.dataset.midx)].meta || {};
              if (pick.series) document.getElementById('eSeries').value = pick.series;
              if (pick.issue) document.getElementById('eIssue').value = pick.issue;
              if (pick.publisher) document.getElementById('ePublisher').value = pick.publisher;
              if (pick.date) document.getElementById('eDate').value = pick.date;
              if (pick.volume) document.getElementById('eVolume').value = pick.volume;
            };
          });
        }
      } catch (e) {
        stEl.textContent = 'OCR error: ' + e.message;
      } finally {
        btnOcrSingle.disabled = false;
      }
    };

    document.getElementById('mSave').onclick = async () => {
      try {
        const res = await api('POST', '/api/edit', {
          id: r.id,
          meta: {
            series: document.getElementById('eSeries').value,
            issue: document.getElementById('eIssue').value,
            publisher: document.getElementById('ePublisher').value,
            date: document.getElementById('eDate').value,
            volume: document.getElementById('eVolume').value,
            suffix: document.getElementById('eSuffix').value
          }
        });
        S.state = res.state;
        if (S.tab === 'conflict') await loadConflicts();
        closeModal();
        render();
        setToast('Updated metadata for ' + r.name + '.', 'ok');
      } catch (e) { setToast(e.message, 'error'); }
    };
  }

  refreshState().then(() => { if (new URLSearchParams(location.search).get('settings') === '1') openSettingsModal(); });
})();
