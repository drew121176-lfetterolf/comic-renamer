(() => {
  'use strict';
  const C = window.ComicCore;
  const S = {
    health: null,
    state: { root: '', rows: [], counts: { all: 0, ready: 0, missing: 0, conflict: 0, unchanged: 0 }, settings: {}, canUndo: false, lookupCache: { entries: 0, bytes: 0, enabled: true }, gcdStatus: { connected: false } },
    conflicts: [],
    tab: 'all',
    query: '',
    selected: new Set(),
    conflictSelected: new Set(),
    scanPath: '/comics',
    busy: false,
    progress: null,
    toast: null
  };

  let pollTimer = null;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtBytes(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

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

  function setToast(msg, kind = 'info') {
    S.toast = msg ? { msg, kind } : null;
    render();
  }

  function filteredRows() {
    const q = S.query.trim().toLowerCase();
    return (S.state.rows || []).filter(r => {
      if (S.tab === 'ready' && r.status !== 'Ready') return false;
      if (S.tab === 'missing' && r.status !== 'Missing metadata') return false;
      if (S.tab === 'conflict' && r.status !== 'Conflict') return false;
      if (S.tab === 'unchanged' && r.status !== 'Unchanged') return false;
      if (!q) return true;
      return [r.name, r.proposedName, r.proposedRelFolder, r.publisher, r.series, r.date].join(' ').toLowerCase().includes(q);
    });
  }

  function pruneSelection() {
    const live = new Set((S.state.rows || []).map(r => r.id));
    for (const id of [...S.selected]) if (!live.has(id)) S.selected.delete(id);
    const conflictIds = new Set((S.state.rows || []).filter(r => r.status === 'Conflict').map(r => r.id));
    for (const id of [...S.conflictSelected]) if (!conflictIds.has(id)) S.conflictSelected.delete(id);
  }

  async function loadConflicts() {
    try {
      const data = await api('GET', '/api/conflicts');
      S.conflicts = data.groups || [];
    } catch (e) {
      S.conflicts = [];
      setToast(e.message, 'error');
    }
  }

  async function refreshState(alsoConflicts = false) {
    const [health, state] = await Promise.all([
      S.health ? Promise.resolve(S.health) : api('GET', '/api/health'),
      api('GET', '/api/state')
    ]);
    S.health = health;
    S.state = state;
    if (!S.scanPath) S.scanPath = state.root || health.comicsRoot || '/comics';
    if (state.root) S.scanPath = state.root;
    pruneSelection();
    if (alsoConflicts || S.tab === 'conflict') await loadConflicts();
    render();
  }

  function render() {
    // Preserve exact scroll position across re-renders!
    const prevScroller = document.querySelector('.main-scroll');
    const savedScroll = prevScroller ? prevScroller.scrollTop : 0;

    const c = S.state.counts || { all: 0, ready: 0, missing: 0, conflict: 0, unchanged: 0 };
    const rows = filteredRows();
    const visibleSelected = rows.filter(r => S.selected.has(r.id));
    const allVisibleChecked = rows.length > 0 && visibleSelected.length === rows.length;
    const gcd = S.state.gcdStatus || {};

    const tabs = [
      ['all', 'All', c.all],
      ['ready', 'Ready to rename', c.ready],
      ['missing', 'Missing metadata', c.missing],
      ['conflict', 'Conflicts', c.conflict],
      ['unchanged', 'Unchanged', c.unchanged]
    ];

    const rootEl = document.getElementById('app');
    rootEl.innerHTML = `
      <div class="shell">
        <div class="topbar">
          <div class="brand">
            <img src="/logo.png" alt="Logo">
            <h1>Comic Renamer</h1>
            <span class="pill">Unraid Docker v${esc(S.health ? S.health.version : '1.1.6')}</span>
            ${gcd.connected ? '<span class="pill green">Local GCD: ' + Number(gcd.seriesCount || 0).toLocaleString() + ' series</span>' : ''}
          </div>
          <div class="actions">
            <button id="btnSettings">Settings</button>
          </div>
        </div>

        <div class="toolbar">
          <div class="path-group">
            <input id="inpPath" type="text" value="${esc(S.scanPath)}" placeholder="/comics">
            <button id="btnBrowse">Browse</button>
            <button id="btnScan" class="primary" ${S.busy ? 'disabled' : ''}>Scan Folder</button>
            <label class="check-inline"><input id="chkRecursive" type="checkbox" ${S.state.settings.recursive !== false ? 'checked' : ''}> Subfolders</label>
          </div>
          <div class="actions">
            <button id="btnLookup" ${S.busy || !S.state.rows.length ? 'disabled' : ''}>Look Up Online</button>
            <button id="btnRename" class="success" ${S.busy || !S.selected.size ? 'disabled' : ''}>Rename Selected (${S.selected.size})</button>
            <button id="btnUndo" ${S.busy || !S.state.canUndo ? 'disabled' : ''}>Undo</button>
            <button id="btnRemoveRenamed" ${S.busy || !S.state.rows.length ? 'disabled' : ''}>Remove Renamed</button>
          </div>
        </div>

        ${S.progress && S.progress.running ? `
          <div class="progress-bar">
            <span>${esc(S.progress.notice || 'Looking up metadata...')} (${S.progress.current}/${S.progress.total})</span>
            <div class="progress-track"><div class="progress-fill" style="width:${S.progress.total ? Math.round((S.progress.current / S.progress.total) * 100) : 15}%"></div></div>
            <button id="btnCancel" class="danger">Cancel</button>
          </div>
        ` : ''}

        ${S.toast ? `
          <div class="toast ${esc(S.toast.kind)}">
            <span>${esc(S.toast.msg)}</span>
            <button class="ghost" id="btnCloseToast">✕</button>
          </div>
        ` : ''}

        <div class="tabs-bar">
          <div class="tabs">
            ${tabs.map(([id, label, count]) => `
              <button class="tab ${S.tab === id ? 'active' : ''}" data-tab="${id}">
                ${esc(label)} <span class="cnt">${count}</span>
              </button>
            `).join('')}
          </div>
          <input id="inpSearch" class="search-box" type="text" value="${esc(S.query)}" placeholder="Filter comics...">
        </div>

        <div class="main-scroll">
          ${S.tab === 'conflict' ? renderConflicts() : renderTable(rows, allVisibleChecked)}
        </div>

        <div class="footer-bar">
          <span>Root: ${esc(S.state.root || (S.health ? S.health.comicsRoot : '/comics'))}</span>
          <span>Cache: ${S.state.lookupCache.entries} entries (${fmtBytes(S.state.lookupCache.bytes)})</span>
        </div>
      </div>
    `;

    const nextScroller = document.querySelector('.main-scroll');
    if (nextScroller) nextScroller.scrollTop = savedScroll;
    bindEvents();
  }

  function statusBadge(r) {
    const cls = r.status === 'Ready' ? 'ready' : r.status === 'Conflict' ? 'conflict' : r.status === 'Unchanged' ? 'unchanged' : 'missing';
    return `<span class="badge ${cls}" title="${esc(r.detail || r.statusDetail)}">${esc(r.statusDetail || r.status)}</span>`;
  }

  function renderTable(rows, allVisibleChecked) {
    if (!rows.length) {
      return `<div class="empty"><h2>${S.state.rows.length ? 'No comics match this filter' : 'No comics scanned yet'}</h2><p>Click <b>Browse</b> or <b>Scan Folder</b> to load comics from <code>/comics</code>.</p></div>`;
    }
    return `
      <table class="grid">
        <thead>
          <tr>
            <th class="col-chk"><input type="checkbox" id="chkAll" ${allVisibleChecked ? 'checked' : ''}></th>
            <th class="col-cur">Current File</th>
            <th class="col-prop">Proposed Name</th>
            <th class="col-stat">Status</th>
            <th class="col-src">Source</th>
            <th class="col-pub">Publisher</th>
            <th class="col-date">Date</th>
            <th class="col-act">Action</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(r => `
            <tr class="${S.selected.has(r.id) ? 'sel' : ''}" data-row-id="${r.id}">
              <td class="col-chk"><input type="checkbox" class="row-chk" data-id="${r.id}" ${S.selected.has(r.id) ? 'checked' : ''}></td>
              <td class="col-cur">
                <div class="wrap-text cover-hover-target" data-cover-id="${r.id}">${esc(r.name)}</div>
                <div class="sub-path">${esc(r.relPath)} · ${fmtBytes(r.size)}</div>
              </td>
              <td class="col-prop">
                <div class="wrap-text">${esc(r.proposedName)}</div>
                ${r.proposedRelFolder ? '<div class="sub-path">📁 ' + esc(r.proposedRelFolder) + '</div>' : ''}
              </td>
              <td class="col-stat">${statusBadge(r)}</td>
              <td class="col-src"><span class="badge src">${esc(r.source || 'Filename')}</span></td>
              <td class="col-pub wrap-text">${esc(r.publisher || '—')}</td>
              <td class="col-date">${esc(r.date || '—')}</td>
              <td class="col-act"><button data-edit="${r.id}">Fix</button></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function renderConflicts() {
    const q = S.query.trim().toLowerCase();
    const groups = (S.conflicts || []).filter(g => !q || g.targetPath.toLowerCase().includes(q) || g.items.some(i => i.name.toLowerCase().includes(q)));
    const allIds = groups.flatMap(g => g.items.map(i => i.id));
    if (!groups.length) {
      return `<div class="empty"><h2>No conflicts</h2><p>All scanned comics have unique target filenames.</p></div>`;
    }
    return `
      <div class="conflicts-wrap">
        <div class="conflicts-sticky">
          <div>
            <strong>${groups.length} conflict group${groups.length === 1 ? '' : 's'}</strong>
            <span class="conflicts-note"> · Tap cards to select. Deleting moves duplicates to <code>_Deleted_Duplicates</code> and always keeps at least 1 copy per group.</span>
          </div>
          <div class="actions">
            <button id="btnConfSelectDupes">Select Non-Suggested</button>
            <button id="btnConfClear">Clear (${S.conflictSelected.size})</button>
            <button id="btnConfDelete" class="danger" ${S.busy || !S.conflictSelected.size ? 'disabled' : ''}>Delete Selected (${S.conflictSelected.size})</button>
            <button id="btnConfKeepBoth" class="primary" ${S.busy || !S.conflictSelected.size ? 'disabled' : ''}>Keep Both (Selected)</button>
          </div>
        </div>
        ${groups.map(g => `
          <div class="conflict-group">
            <div class="conflict-head">
              <div class="conflict-target">Target: ${esc(g.proposed || g.targetPath)}</div>
              <span class="pill ${g.classification === 'variant' ? 'amber' : 'red'}">${esc(g.classificationLabel)}</span>
              <button data-keep-group="${esc(g.conflictKey)}" ${S.busy ? 'disabled' : ''}>Keep Both</button>
            </div>
            <div class="conflict-cards">
              ${g.items.map(it => {
                const isSel = S.conflictSelected.has(it.id);
                const isKeep = g.suggestedKeepId === it.id;
                return `
                  <div class="conflict-card ${isSel ? 'selected' : ''} ${isKeep ? 'suggested' : ''}" data-conf-card="${it.id}">
                    <div class="cover-box">
                      <img src="${esc(it.coverUrl)}" alt="Cover" loading="lazy" onerror="this.style.display='none';this.parentElement.textContent='No Cover'">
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

  function bindEvents() {
    const inpPath = document.getElementById('inpPath');
    if (inpPath) inpPath.oninput = e => { S.scanPath = e.target.value; };

    const inpSearch = document.getElementById('inpSearch');
    if (inpSearch) inpSearch.oninput = e => { S.query = e.target.value; render(); };

    const btnCloseToast = document.getElementById('btnCloseToast');
    if (btnCloseToast) btnCloseToast.onclick = () => setToast(null);

    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.onclick = async () => {
        S.tab = btn.dataset.tab;
        if (S.tab === 'conflict') await loadConflicts();
        render();
      };
    });

    const btnBrowse = document.getElementById('btnBrowse');
    if (btnBrowse) btnBrowse.onclick = () => openBrowseModal(S.scanPath);

    const btnScan = document.getElementById('btnScan');
    if (btnScan) btnScan.onclick = () => doScan();

    const btnLookup = document.getElementById('btnLookup');
    if (btnLookup) btnLookup.onclick = () => doLookup();

    const btnCancel = document.getElementById('btnCancel');
    if (btnCancel) btnCancel.onclick = () => api('POST', '/api/cancel', {});

    const btnRename = document.getElementById('btnRename');
    if (btnRename) btnRename.onclick = () => doRename();

    const btnUndo = document.getElementById('btnUndo');
    if (btnUndo) btnUndo.onclick = () => doUndo();

    const btnRemoveRenamed = document.getElementById('btnRemoveRenamed');
    if (btnRemoveRenamed) btnRemoveRenamed.onclick = () => doRemoveRenamed();

    const btnSettings = document.getElementById('btnSettings');
    if (btnSettings) btnSettings.onclick = () => openSettingsModal();

    const chkAll = document.getElementById('chkAll');
    if (chkAll) chkAll.onchange = e => {
      const rows = filteredRows();
      for (const r of rows) {
        if (e.target.checked) S.selected.add(r.id);
        else S.selected.delete(r.id);
      }
      render();
    };

    document.querySelectorAll('.row-chk').forEach(chk => {
      chk.onchange = e => {
        const id = Number(chk.dataset.id);
        if (e.target.checked) S.selected.add(id);
        else S.selected.delete(id);
        render();
      };
    });

    document.querySelectorAll('[data-edit]').forEach(btn => {
      btn.onclick = () => openEditModal(Number(btn.dataset.edit));
    });

    // Hover cover preview
    const hoverBox = document.getElementById('hoverCover');
    const hoverImg = document.getElementById('hoverCoverImg');
    document.querySelectorAll('.cover-hover-target').forEach(el => {
      el.onmouseenter = e => {
        hoverImg.src = '/api/cover/' + el.dataset.coverId;
        hoverImg.onload = () => hoverBox.classList.remove('hidden');
        hoverImg.onerror = () => hoverBox.classList.add('hidden');
        hoverBox.style.left = Math.min(window.innerWidth - 190, e.clientX + 18) + 'px';
        hoverBox.style.top = Math.min(window.innerHeight - 260, e.clientY + 12) + 'px';
      };
      el.onmousemove = e => {
        hoverBox.style.left = Math.min(window.innerWidth - 190, e.clientX + 18) + 'px';
        hoverBox.style.top = Math.min(window.innerHeight - 260, e.clientY + 12) + 'px';
      };
      el.onmouseleave = () => hoverBox.classList.add('hidden');
    });

    // Conflict cards tap-to-select (preserves scroll position!)
    document.querySelectorAll('[data-conf-card]').forEach(card => {
      card.onclick = e => {
        if (e.target.closest('button')) return;
        const id = Number(card.dataset.confCard);
        if (S.conflictSelected.has(id)) S.conflictSelected.delete(id);
        else S.conflictSelected.add(id);
        render();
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
      render();
    };

    const btnConfClear = document.getElementById('btnConfClear');
    if (btnConfClear) btnConfClear.onclick = () => { S.conflictSelected.clear(); render(); };

    const btnConfDelete = document.getElementById('btnConfDelete');
    if (btnConfDelete) btnConfDelete.onclick = () => doDeleteConflicts();

    const btnConfKeepBoth = document.getElementById('btnConfKeepBoth');
    if (btnConfKeepBoth) btnConfKeepBoth.onclick = () => doKeepBothSelected();

    document.querySelectorAll('[data-keep-group]').forEach(btn => {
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

  async function doScan() {
    S.busy = true; setToast('Scanning ' + S.scanPath + '...');
    try {
      const recursive = document.getElementById('chkRecursive')?.checked !== false;
      const state = await api('POST', '/api/scan', { path: S.scanPath, recursive });
      S.state = state;
      S.selected = new Set(state.rows.filter(r => r.status === 'Ready').map(r => r.id));
      S.conflictSelected.clear();
      if (S.tab === 'conflict') await loadConflicts();
      setToast('Scanned ' + state.counts.all + ' comic(s) (' + state.counts.ready + ' ready, ' + state.counts.conflict + ' conflicts).', 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doLookup() {
    const ids = S.selected.size ? [...S.selected] : S.state.rows.filter(r => r.status === 'Missing metadata').map(r => r.id);
    const targetIds = ids.length ? ids : S.state.rows.map(r => r.id);
    if (!targetIds.length) return;
    S.busy = true; render();
    try {
      await api('POST', '/api/lookup', { ids: targetIds });
      startPolling();
    } catch (e) {
      S.busy = false;
      setToast(e.message, 'error');
    }
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const p = await api('GET', '/api/progress');
        S.progress = p;
        if (!p.running && p.done) {
          clearInterval(pollTimer);
          S.busy = false;
          if (p.state) {
            S.state = p.state;
            pruneSelection();
          }
          if (S.tab === 'conflict') await loadConflicts();
          setToast(p.error ? p.error : (p.notice || 'Lookup complete.'), p.error ? 'error' : 'ok');
        } else {
          render();
        }
      } catch (e) {
        clearInterval(pollTimer);
        S.busy = false;
        setToast(e.message, 'error');
      }
    }, 500);
  }

  async function doRename() {
    const ids = [...S.selected];
    if (!ids.length) return;
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/rename', { ids });
      S.state = res.state;
      pruneSelection();
      if (S.tab === 'conflict') await loadConflicts();
      const msg = 'Renamed ' + res.renamed + ' comic(s)' + (res.errors.length ? ' (' + res.errors.length + ' error(s))' : '') + '.';
      setToast(msg, res.errors.length ? 'error' : 'ok');
    } catch (e) { setToast(e.message, 'error'); }
    finally { S.busy = false; render(); }
  }

  async function doUndo() {
    S.busy = true; render();
    try {
      const res = await api('POST', '/api/undo', {});
      S.state = res.state;
      pruneSelection();
      if (S.tab === 'conflict') await loadConflicts();
      setToast('Restored ' + res.undone + ' comic(s).', 'ok');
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

  async function openBrowseModal(startPath) {
    let current = startPath || (S.health ? S.health.comicsRoot : '/comics');
    async function loadDir(p) {
      const data = await api('GET', '/api/browse?path=' + encodeURIComponent(p || ''));
      current = data.path;
      const m = document.getElementById('modalRoot');
      m.innerHTML = `
        <div class="modal-backdrop" id="mb">
          <div class="modal">
            <div class="modal-head">
              <h2>Browse Comics Folder</h2>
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
              <button id="mChoose" class="primary">Scan This Folder</button>
            </div>
          </div>
        </div>
      `;
      document.getElementById('mClose').onclick = closeModal;
      document.getElementById('mCancel').onclick = closeModal;
      document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
      document.getElementById('mChoose').onclick = () => { S.scanPath = current; closeModal(); doScan(); };
      m.querySelectorAll('[data-dir]').forEach(el => {
        el.onclick = () => loadDir(el.dataset.dir);
      });
    }
    try { await loadDir(current); } catch (e) { setToast(e.message, 'error'); }
  }

  function openSettingsModal() {
    const s = S.state.settings || {};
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
            <div class="hint">Saving Settings immediately updates proposed names and folders for your current list without touching files on disk.</div>
            <label class="field">
              <span>Filename &amp; Folder Template</span>
              <input id="sTemplate" type="text" value="${esc(s.template || '')}">
            </label>
            <div class="presets">
              ${(C.FOLDER_PRESETS || []).map(p => '<button type="button" data-preset="' + esc(p.template) + '">' + esc(p.label) + '</button>').join('')}
            </div>
            <label class="field">
              <span>Output Folder inside /comics (optional — leave blank to rename in place)</span>
              <input id="sOutputDir" type="text" value="${esc(s.outputDir || '')}" placeholder="/comics/Organized">
            </label>
            <div class="field-row">
              <label class="field">
                <span>Issue Padding (digits)</span>
                <input id="sPadding" type="number" min="1" max="6" value="${esc(s.padding || 3)}">
              </label>
              <label class="field">
                <span>Date Format</span>
                <select id="sDateFormat">
                  <option value="YYYY-MM-DD" ${s.dateFormat === 'YYYY-MM-DD' ? 'selected' : ''}>YYYY-MM-DD</option>
                  <option value="YYYY" ${s.dateFormat === 'YYYY' ? 'selected' : ''}>YYYY</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>Publication Date Preference</span>
              <select id="sDateSource">
                <option value="store_date" ${s.dateSource === 'store_date' ? 'selected' : ''}>Store / Release Date</option>
                <option value="cover_date" ${s.dateSource === 'cover_date' ? 'selected' : ''}>Cover Date</option>
              </select>
            </label>
            <div class="field-row">
              <label class="check-inline"><input id="sOnline" type="checkbox" ${s.online ? 'checked' : ''}> Auto online lookup on scan</label>
              <label class="check-inline"><input id="sIncomplete" type="checkbox" ${s.allowIncomplete ? 'checked' : ''}> Allow rename if date/publisher missing</label>
              <label class="check-inline"><input id="sWriteXml" type="checkbox" ${s.writeComicInfo ? 'checked' : ''}> Write ComicInfo.xml into .cbz</label>
              <label class="check-inline"><input id="sRemoveEmpty" type="checkbox" ${s.removeEmptyFolders ? 'checked' : ''}> Remove empty folders after move</label>
              <label class="check-inline"><input id="sCache" type="checkbox" ${s.saveLookupCache !== false ? 'checked' : ''}> Save lookup cache</label>
            </div>
            <label class="field">
              <span>Comic Vine API Key (optional)</span>
              <div class="inline">
                <input id="sKey" type="password" value="${esc(s.comicVineKey || '')}" placeholder="Paste your free Comic Vine API key">
                <button type="button" id="btnTestKey">Test Key</button>
              </div>
              <div id="keyMsg" class="hint"></div>
            </label>
            <div class="field-row">
              <label class="field"><span>Metron Username (optional)</span><input id="sMetronUser" type="text" value="${esc(s.metronUser || '')}"></label>
              <label class="field"><span>Metron Password / Token</span><input id="sMetronPass" type="password" value="${esc(s.metronPassword || '')}"></label>
            </div>
            <label class="field">
              <span>Local comics.org GCD SQLite Database (place .db/.sqlite in /config)</span>
              <div class="inline">
                <input id="sGcdPath" type="text" value="${esc(s.gcdDbPath || '')}" placeholder="/config/gcd.db">
                ${gcd.connected ? '<button type="button" id="btnDisconnectGcd">Disconnect</button>' : ''}
              </div>
              <div class="hint">${gcd.connected ? 'Connected: ' + Number(gcd.seriesCount || 0).toLocaleString() + ' series, ' + Number(gcd.issueCount || 0).toLocaleString() + ' issues.' : 'Not connected. Drop your comics.org SQLite file into /mnt/user/appdata/comic-renamer/ and enter /config/<filename>.db.'}</div>
            </label>
            <div class="inline">
              <button type="button" id="btnClearCache">Clear Lookup Cache (${S.state.lookupCache.entries} entries)</button>
            </div>
          </div>
          <div class="modal-foot">
            <button id="mCancel">Cancel</button>
            <button id="mSave" class="primary">Save Settings</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mCancel').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    m.querySelectorAll('[data-preset]').forEach(b => {
      b.onclick = () => { document.getElementById('sTemplate').value = b.dataset.preset; };
    });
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
      setToast('Disconnected local GCD database.', 'ok');
    };
    document.getElementById('btnClearCache').onclick = async () => {
      const res = await api('POST', '/api/cache/clear', {});
      S.state = res.state;
      setToast('Cleared lookup cache.', 'ok');
      closeModal();
    };
    document.getElementById('mSave').onclick = async () => {
      try {
        const payload = {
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
          gcdDbPath: document.getElementById('sGcdPath').value
        };
        const res = await api('POST', '/api/settings', payload);
        S.state = res.state;
        if (S.tab === 'conflict') await loadConflicts();
        closeModal();
        setToast('Settings saved and previews updated.', 'ok');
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
            <h2>Fix Match / Edit Metadata</h2>
            <button class="ghost" id="mClose">✕</button>
          </div>
          <div class="modal-body">
            <div class="hint wrap-text">${esc(r.name)}</div>
            <div class="inline">
              <input id="eQuery" type="text" value="${esc(r.series)}" placeholder="Search series name...">
              <button id="eSearch" class="primary">Search</button>
            </div>
            <div id="eMatches" class="match-list"><div class="match-item"><span class="hint">Click Search to find matches from Local GCD / Comic Vine / Wikipedia / Open Library.</span></div></div>
            <div class="field-row">
              <label class="field"><span>Series</span><input id="eSeries" type="text" value="${esc(r.series)}"></label>
              <label class="field"><span>Issue</span><input id="eIssue" type="text" value="${esc(r.issue)}"></label>
            </div>
            <div class="field-row">
              <label class="field"><span>Publisher</span><input id="ePublisher" type="text" value="${esc(r.publisher)}"></label>
              <label class="field"><span>Date (YYYY-MM-DD or YYYY)</span><input id="eDate" type="text" value="${esc(r.date)}"></label>
            </div>
            <div class="field-row">
              <label class="field"><span>Volume</span><input id="eVolume" type="text" value="${esc(r.volume || '')}"></label>
              <label class="field"><span>Suffix (optional)</span><input id="eSuffix" type="text" value="${esc(r.suffix || '')}"></label>
            </div>
          </div>
          <div class="modal-foot">
            <button id="mCancel">Cancel</button>
            <button id="mSave" class="primary">Apply Metadata</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('mClose').onclick = closeModal;
    document.getElementById('mCancel').onclick = closeModal;
    document.getElementById('mb').onclick = e => { if (e.target.id === 'mb') closeModal(); };
    document.getElementById('eSearch').onclick = async () => {
      const box = document.getElementById('eMatches');
      box.innerHTML = '<div class="match-item"><span class="hint">Searching...</span></div>';
      try {
        const res = await api('POST', '/api/search', { id: r.id, query: document.getElementById('eQuery').value });
        const list = res.results || [];
        if (!list.length) {
          box.innerHTML = '<div class="match-item"><span class="hint">No matches found. Edit fields manually below.</span></div>';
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
        setToast('Updated metadata for ' + r.name + '.', 'ok');
      } catch (e) { setToast(e.message, 'error'); }
    };
  }

  refreshState();
})();
