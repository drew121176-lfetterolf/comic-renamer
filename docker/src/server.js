'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const C = require('./core/core');
const { createHost } = require('./core/host');

const APP_NAME = 'Comic Renamer';
const APP_VERSION = '1.1.6';
const DELETED_DIR = '_Deleted_Duplicates';
const SKIP_DIR = /^(\$RECYCLE\.BIN|System Volume Information|@eaDir|#recycle|#snapshot|\.Trash.*|\.recycle|_Deleted_Duplicates)$/i;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res, statusCode, payload) {
  setCors(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(makeHttpError(413, 'Request body too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(makeHttpError(400, 'Invalid JSON body.'));
      }
    });
    req.on('error', err => reject(makeHttpError(400, err.message)));
  });
}

function resolveUnderRoot(requested, rootDir) {
  const base = path.resolve(rootDir);
  let realBase = base;
  try { realBase = fs.realpathSync(base); } catch {}
  let target;
  if (!requested || !String(requested).trim()) {
    target = base;
  } else {
    const raw = String(requested).trim();
    if (path.isAbsolute(raw)) {
      target = path.resolve(raw);
    } else {
      target = path.resolve(base, raw);
    }
  }
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw makeHttpError(403, 'Path must be inside ' + base);
  }
  if (fs.existsSync(target)) {
    const realTarget = fs.realpathSync(target);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
      throw makeHttpError(403, 'Symlink target escapes ' + base);
    }
  }
  return target;
}

function normalizeStatus(rawStatus) {
  if (!rawStatus) return 'Missing metadata';
  if (rawStatus === 'Ready' || rawStatus === 'Conflict' || rawStatus === 'Unchanged') return rawStatus;
  if (String(rawStatus).startsWith('Missing')) return 'Missing metadata';
  return 'Missing metadata';
}

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

function createServer(options = {}) {
  const comicsRoot = path.resolve(options.comicsRoot || process.env.COMICS_ROOT || '/comics');
  const configDir = path.resolve(options.configDir || process.env.CONFIG_DIR || '/config');
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, '..', 'public'));
  fs.mkdirSync(comicsRoot, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const cacheFile = path.join(configDir, 'lookup-cache.json');
  let cacheEntryCount = 0;
  let cacheEntryMtime = -1;

  function getLookupCacheEntries() {
    try {
      const st = fs.statSync(cacheFile);
      if (st.mtimeMs !== cacheEntryMtime) {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        cacheEntryCount = parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0;
        cacheEntryMtime = st.mtimeMs;
      }
      return cacheEntryCount;
    } catch {
      cacheEntryCount = 0;
      cacheEntryMtime = -1;
      return 0;
    }
  }

  let progressState = {
    running: false,
    current: 0,
    total: 0,
    notice: '',
    done: false,
    error: null
  };

  const host = createHost(Object.assign({
    dataDir: configDir,
    cacheFile,
    progress(p) {
      if (!p) return;
      if (p.type === 'lookup') {
        progressState.current = Number(p.current) || 0;
        progressState.total = Number(p.total) || progressState.total;
        progressState.notice = p.notice || (p.name ? 'Looking up ' + p.name : progressState.notice);
      } else if (p.type === 'scan') {
        progressState.notice = p.name ? 'Scanning ' + p.name : '';
      }
    }
  }, options.hostOptions || {}));

  function serializeState(raw) {
    const baseRoot = raw.root || comicsRoot;
    const counts = { all: 0, ready: 0, missing: 0, conflict: 0, unchanged: 0 };
    const rows = (raw.rows || []).map(r => {
      const status = normalizeStatus(r.status);
      counts.all++;
      if (status === 'Ready') counts.ready++;
      else if (status === 'Missing metadata') counts.missing++;
      else if (status === 'Conflict') counts.conflict++;
      else if (status === 'Unchanged') counts.unchanged++;

      let size = 0;
      try { size = fs.statSync(r.path).size; } catch {}

      let relPath = r.name;
      if (baseRoot && r.path) {
        const rel = path.relative(baseRoot, r.path);
        if (rel && !rel.startsWith('..')) relPath = toPosix(rel);
      }

      const proposedPath = r.target || r.path;
      let proposedRelFolder = r.proposedFolder ? toPosix(r.proposedFolder) : '';
      if (!proposedRelFolder && baseRoot && proposedPath) {
        const relDir = path.relative(baseRoot, path.dirname(proposedPath));
        if (relDir && relDir !== '.' && !relDir.startsWith('..')) {
          proposedRelFolder = toPosix(relDir);
        }
      }

      const meta = r.meta || {};
      return {
        id: r.id,
        name: r.name,
        path: r.path,
        relPath,
        proposedName: r.proposedName || path.basename(proposedPath),
        proposedPath,
        proposedRelFolder,
        status,
        statusDetail: r.status || status,
        detail: r.detail || '',
        source: r.source || '',
        series: meta.series || '',
        issue: meta.issue || '',
        volume: meta.volume || '',
        publisher: meta.publisher || '',
        date: meta.date || '',
        title: meta.title || '',
        suffix: meta.suffix || '',
        size,
        renamedInSession: Boolean(r.renamedInSession),
        canRename: Boolean(r.canRename),
        conflictKey: r.conflictKey || '',
        proposed: r.proposed || r.proposedName || '',
        meta: {
          series: meta.series || '',
          issue: meta.issue || '',
          volume: meta.volume || '',
          publisher: meta.publisher || '',
          date: meta.date || '',
          title: meta.title || '',
          suffix: meta.suffix || ''
        }
      };
    });

    const lc = raw.lookupCache || { bytes: 0, enabled: true };
    return {
      root: raw.root || '',
      rows,
      counts,
      settings: raw.settings || {},
      canUndo: Boolean(raw.canUndo),
      undoCount: Number(raw.undoCount) || 0,
      gcdStatus: raw.gcdStatus || { connected: false, path: '', seriesCount: 0, issueCount: 0 },
      publisherMemoryCount: Number(raw.publisherMemoryCount) || 0,
      lookupCache: {
        entries: getLookupCacheEntries(),
        bytes: Number(lc.bytes) || 0,
        enabled: lc.enabled !== false
      }
    };
  }

  function browseDirectory(requestedPath) {
    const dir = resolveUnderRoot(requestedPath, comicsRoot);
    let st;
    try { st = fs.statSync(dir); } catch { throw makeHttpError(404, 'Folder not found: ' + dir); }
    if (!st.isDirectory()) throw makeHttpError(400, 'Not a directory: ' + dir);

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const dirs = [];
    let comicCount = 0;
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIR.test(e.name)) continue;
        dirs.push({ name: e.name, path: path.join(dir, e.name) });
      } else if (e.isFile() && C.EXT.test(e.name) && !e.name.startsWith('._')) {
        comicCount++;
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const parent = dir === comicsRoot ? null : path.dirname(dir);
    return { path: dir, parent, dirs, comicCount };
  }

  function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname;
    rel = decodeURIComponent(rel).replace(/^\/+/, '');
    const filePath = path.resolve(publicDir, rel);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    const ext = path.extname(filePath).toLowerCase();
    const data = fs.readFileSync(filePath);
    setCors(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60'
    });
    res.end(data);
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    // 1. Health
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        app: APP_NAME,
        version: APP_VERSION,
        comicsRoot,
        configDir
      });
    }

    // 2. State
    if (method === 'GET' && pathname === '/api/state') {
      const raw = await host.call('state');
      return sendJson(res, 200, serializeState(raw));
    }

    // 3. Browse
    if (method === 'GET' && pathname === '/api/browse') {
      const dir = url.searchParams.get('path') || '';
      return sendJson(res, 200, browseDirectory(dir));
    }

    // 4. Scan
    if (method === 'POST' && pathname === '/api/scan') {
      const body = await readJsonBody(req);
      const scanPath = resolveUnderRoot(body.path || '', comicsRoot);
      if (typeof body.recursive === 'boolean') {
        await host.call('saveSettings', { recursive: body.recursive });
      }
      const raw = await host.call('scan', { root: scanPath });
      return sendJson(res, 200, serializeState(raw));
    }

    // 5. Lookup (async background)
    if (method === 'POST' && pathname === '/api/lookup') {
      const body = await readJsonBody(req);
      if (progressState.running || host.isBusy()) {
        return sendJson(res, 409, { error: 'Another operation is already running.' });
      }
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
      progressState = {
        running: true,
        current: 0,
        total: ids.length,
        notice: ids.length ? 'Starting online lookup...' : 'Starting lookup...',
        done: false,
        error: null
      };
      host.call('lookup', { ids: ids.length ? ids : undefined })
        .then(raw => {
          const st = serializeState(raw);
          progressState = {
            running: false,
            current: progressState.total || ids.length,
            total: progressState.total || ids.length,
            notice: raw.cancelled ? 'Lookup cancelled.' : ('Matched ' + (raw.matched || 0) + ' comic(s).'),
            done: true,
            error: null,
            state: st
          };
        })
        .catch(async err => {
          let st;
          try { st = serializeState(await host.call('state')); } catch {}
          progressState = {
            running: false,
            current: progressState.current,
            total: progressState.total,
            notice: '',
            done: true,
            error: err.message || 'Lookup failed.',
            state: st
          };
        });
      return sendJson(res, 200, { started: true });
    }

    // 6. Progress
    if (method === 'GET' && pathname === '/api/progress') {
      return sendJson(res, 200, progressState);
    }

    // 7. Cancel
    if (method === 'POST' && pathname === '/api/cancel') {
      await host.call('cancel');
      return sendJson(res, 200, { ok: true });
    }

    // 8. Conflicts
    if (method === 'GET' && pathname === '/api/conflicts') {
      const raw = await host.call('conflictDetails');
      const groups = (raw.groups || []).map(g => ({
        conflictKey: g.conflictKey,
        targetPath: g.target,
        proposed: g.proposed,
        detail: g.detail || '',
        classification: g.classification,
        classificationLabel: g.classificationLabel,
        suggestedKeepId: g.suggestedKeepId !== undefined ? g.suggestedKeepId : null,
        diskFile: g.diskFile || null,
        items: (g.items || []).map(it => ({
          id: it.id,
          name: it.name,
          path: it.path,
          size: it.size || 0,
          pageCount: it.pageCount || 0,
          format: it.format || path.extname(it.name || '').toLowerCase(),
          tags: Array.isArray(it.tags) ? it.tags : [],
          coverUrl: '/api/cover/' + it.id
        }))
      }));
      return sendJson(res, 200, { groups });
    }

    // 9. Cover image bytes
    const coverMatch = method === 'GET' && pathname.match(/^\/api\/cover\/(\d+)$/);
    if (coverMatch) {
      const id = Number(coverMatch[1]);
      let info;
      try {
        info = await host.call('cover', { id });
      } catch (e) {
        return sendJson(res, 404, { error: e.message || 'Cover not found.' });
      }
      if (!info || !info.dataUrl) {
        return sendJson(res, 404, { error: 'No cover image available.' });
      }
      const m = info.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) {
        return sendJson(res, 404, { error: 'Invalid cover image data.' });
      }
      const mimeType = m[1] || info.mimeType || 'image/jpeg';
      const buf = Buffer.from(m[2], 'base64');
      setCors(res);
      res.writeHead(200, {
        'Content-Type': mimeType,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=300'
      });
      return res.end(buf);
    }

    // 10. Conflicts delete
    if (method === 'POST' && pathname === '/api/conflicts/delete') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
      if (!ids.length) throw makeHttpError(400, 'Provide at least one comic id to delete.');
      const resData = await host.call('trashConflicts', { ids });
      return sendJson(res, 200, {
        deleted: resData.deleted || 0,
        keptSafe: (resData.protectedCopies || []).length,
        method: 'backup-folder',
        backupFolder: DELETED_DIR,
        errors: (resData.errors || []).map(e => typeof e === 'string' ? e : (e.name + ': ' + e.error)),
        state: serializeState(resData)
      });
    }

    // 11. Conflicts keep-both
    if (method === 'POST' && pathname === '/api/conflicts/keep-both') {
      const body = await readJsonBody(req);
      let resData;
      if (body.conflictKey && (!Array.isArray(body.ids) || !body.ids.length)) {
        resData = await host.call('keepBothConflict', { conflictKey: body.conflictKey, keepId: body.keepId });
        return sendJson(res, 200, {
          updated: resData.updated || 0,
          resolvedGroups: resData.updated > 0 ? 1 : 0,
          state: serializeState(resData)
        });
      }
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
      if (!ids.length) throw makeHttpError(400, 'Provide ids or conflictKey.');
      resData = await host.call('keepBothConflicts', { ids });
      return sendJson(res, 200, {
        updated: resData.updated || 0,
        resolvedGroups: resData.resolvedGroups || 0,
        state: serializeState(resData)
      });
    }

    // 12. Rename
    if (method === 'POST' && pathname === '/api/rename') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
      if (!ids.length) throw makeHttpError(400, 'Select at least one comic to rename.');
      const resData = await host.call('rename', { ids, expected: body.expected });
      const errors = (resData.errors || []).map(e => typeof e === 'string' ? e : (e.name + ': ' + e.error));
      const renamed = Number(resData.renamed) || 0;
      const skipped = Math.max(0, ids.length - renamed - errors.length);
      return sendJson(res, 200, {
        renamed,
        skipped,
        errors,
        metadataWritten: resData.metadataWritten || 0,
        state: serializeState(resData)
      });
    }

    // 13. Undo
    if (method === 'POST' && pathname === '/api/undo') {
      await readJsonBody(req);
      const resData = await host.call('undo');
      const errors = (resData.errors || []).map(e => typeof e === 'string' ? e : (e.name + ': ' + e.error));
      return sendJson(res, 200, {
        undone: Number(resData.restored) || 0,
        errors,
        state: serializeState(resData)
      });
    }

    // 14. Remove renamed
    if (method === 'POST' && pathname === '/api/remove-renamed') {
      await readJsonBody(req);
      const resData = await host.call('removeRenamed');
      return sendJson(res, 200, {
        removed: Number(resData.removed) || 0,
        state: serializeState(resData)
      });
    }

    // 15. Get settings
    if (method === 'GET' && pathname === '/api/settings') {
      const raw = await host.call('state');
      return sendJson(res, 200, {
        settings: raw.settings,
        gcdStatus: raw.gcdStatus
      });
    }

    // 16. Update settings
    if (method === 'POST' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      if (body.outputDir && String(body.outputDir).trim()) {
        body.outputDir = resolveUnderRoot(body.outputDir, comicsRoot);
      }
      const raw = await host.call('saveSettings', body);
      const state = serializeState(raw);
      return sendJson(res, 200, {
        settings: state.settings,
        state
      });
    }

    // 17. Test Comic Vine API key
    if (method === 'POST' && pathname === '/api/test-key') {
      const body = await readJsonBody(req);
      const result = await host.call('testKey', { key: body.key });
      return sendJson(res, 200, result);
    }

    // 18. Clear lookup cache
    if (method === 'POST' && pathname === '/api/cache/clear') {
      await readJsonBody(req);
      const raw = await host.call('clearLookupCache');
      return sendJson(res, 200, { state: serializeState(raw) });
    }

    // 19. Edit single comic metadata
    if (method === 'POST' && pathname === '/api/edit') {
      const body = await readJsonBody(req);
      const raw = await host.call('edit', body);
      return sendJson(res, 200, { state: serializeState(raw) });
    }

    // 20. Batch edit comics
    if (method === 'POST' && pathname === '/api/batch-edit') {
      const body = await readJsonBody(req);
      const op = body.refetchDates || body.volumeId ? 'batchFix' : 'batch';
      const raw = await host.call(op, body);
      return sendJson(res, 200, { state: serializeState(raw) });
    }

    // 21. Search online/local matches for a comic
    if (method === 'POST' && pathname === '/api/search') {
      const body = await readJsonBody(req);
      const results = await host.call('search', body);
      return sendJson(res, 200, results);
    }

    // 22. GCD status & disconnect
    if (method === 'GET' && pathname === '/api/gcd/status') {
      const status = await host.call('gcdStatus');
      return sendJson(res, 200, status);
    }
    if (method === 'POST' && pathname === '/api/gcd/disconnect') {
      await readJsonBody(req);
      const raw = await host.call('disconnectGcd');
      return sendJson(res, 200, { state: serializeState(raw) });
    }

    // 23. Reset / Clear
    if (method === 'POST' && pathname === '/api/reset') {
      const body = await readJsonBody(req);
      const raw = await host.call('reset', body);
      return sendJson(res, 200, { state: serializeState(raw) });
    }
    if (method === 'POST' && pathname === '/api/clear') {
      await readJsonBody(req);
      const raw = await host.call('clear');
      return sendJson(res, 200, { state: serializeState(raw) });
    }

    return sendJson(res, 404, { error: 'Unknown API endpoint: ' + pathname });
  }

  const server = http.createServer(async (req, res) => {
    try {
      setCors(res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url.pathname);
      }
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 400;
      sendJson(res, code, { error: (err && err.message) || 'Unexpected server error.' });
    }
  });

  function close() {
    host.close();
    return new Promise(resolve => server.close(() => resolve()));
  }

  return { server, host, comicsRoot, configDir, close };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8787;
  const bindHost = process.env.HOST || '0.0.0.0';
  const app = createServer();
  app.server.listen(port, bindHost, () => {
    console.log('[Comic Renamer v' + APP_VERSION + '] Listening on http://' + bindHost + ':' + port);
    console.log('[Comic Renamer] Comics root: ' + app.comicsRoot + ' | Config dir: ' + app.configDir);
  });
  const shutdown = () => {
    console.log('[Comic Renamer] Shutting down...');
    app.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createServer };
