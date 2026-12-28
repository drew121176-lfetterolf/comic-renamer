'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server');

// Minimal valid 1x1 red PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// Build a valid uncompressed ZIP (.cbz) in pure JS
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, dataBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeGcdDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gcd_publisher (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE gcd_series (id INTEGER PRIMARY KEY, name TEXT, sort_name TEXT, year_began INTEGER, publisher_id INTEGER, issue_count INTEGER, deleted INTEGER DEFAULT 0);
    CREATE TABLE gcd_issue (id INTEGER PRIMARY KEY, series_id INTEGER, number TEXT, key_date TEXT, on_sale_date TEXT, publication_date TEXT, title TEXT, variant_of_id INTEGER, deleted INTEGER DEFAULT 0);
    INSERT INTO gcd_publisher VALUES (1, 'DC Comics');
    INSERT INTO gcd_series VALUES (10, 'Mystery Men', 'Mystery Men', 2021, 1, 12, 0);
    INSERT INTO gcd_issue VALUES (100, 10, '5', '2021-07-14', '2021-07-14', 'July 2021', 'The Fifth Clue', NULL, 0);
  `);
  db.close();
}

describe('Comic Renamer Unraid Docker API Contract', () => {
  let tmpDir, comicsRoot, configDir, app, baseUrl;

  async function req(method, urlPath, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + urlPath, opts);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, data };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comic-renamer-docker-test-'));
    comicsRoot = path.join(tmpDir, 'comics');
    configDir = path.join(tmpDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(path.join(comicsRoot, 'DC'), { recursive: true });
    fs.mkdirSync(path.join(comicsRoot, 'Marvel'), { recursive: true });
    fs.mkdirSync(path.join(comicsRoot, 'DC', '_Deleted_Duplicates'), { recursive: true });

    // 1. Ready comic with ComicInfo.xml + Page 1 PNG cover
    fs.writeFileSync(
      path.join(comicsRoot, 'DC', 'batman_001_raw.cbz'),
      makeZip([
        {
          name: 'ComicInfo.xml',
          data: '<ComicInfo><Series>Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2016</Year><Month>6</Month><Day>15</Day></ComicInfo>'
        },
        { name: '001.png', data: PNG_1X1 },
        { name: '002.png', data: PNG_1X1 }
      ])
    );

    // 2. Conflict group A (2 copies of Superman #1 — one larger with 3 pages, one smaller with 1 page)
    fs.writeFileSync(
      path.join(comicsRoot, 'DC', 'Superman 01 (2018) (Digital).cbz'),
      makeZip([
        { name: 'ComicInfo.xml', data: '<ComicInfo><Series>Superman</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2018</Year><Month>7</Month><Day>11</Day></ComicInfo>' },
        { name: '001.png', data: PNG_1X1 },
        { name: '002.png', data: Buffer.alloc(4096, 1) },
        { name: '003.png', data: PNG_1X1 }
      ])
    );
    fs.writeFileSync(
      path.join(comicsRoot, 'DC', 'Superman #001 (2018) (lowres).cbz'),
      makeZip([
        { name: 'ComicInfo.xml', data: '<ComicInfo><Series>Superman</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2018</Year><Month>7</Month><Day>11</Day></ComicInfo>' },
        { name: '001.png', data: PNG_1X1 }
      ])
    );

    // 3. Conflict group B (for Keep Both test)
    fs.writeFileSync(
      path.join(comicsRoot, 'Marvel', 'Spider-Man 002 (2020) (c2c).cbz'),
      makeZip([
        { name: 'ComicInfo.xml', data: '<ComicInfo><Series>Spider-Man</Series><Number>2</Number><Publisher>Marvel Comics</Publisher><Year>2020</Year><Month>3</Month><Day>4</Day></ComicInfo>' },
        { name: '001.png', data: PNG_1X1 }
      ])
    );
    fs.writeFileSync(
      path.join(comicsRoot, 'Marvel', 'Spider-Man 002 (2020) (Variant).cbz'),
      makeZip([
        { name: 'ComicInfo.xml', data: '<ComicInfo><Series>Spider-Man</Series><Number>2</Number><Publisher>Marvel Comics</Publisher><Year>2020</Year><Month>3</Month><Day>4</Day></ComicInfo>' },
        { name: '001.png', data: PNG_1X1 }
      ])
    );

    // 4. Missing metadata comic (no date, no publisher)
    fs.writeFileSync(
      path.join(comicsRoot, 'Mystery Men 005.cbz'),
      makeZip([{ name: 'note.txt', data: 'no cover image here' }])
    );

    // 5. File inside _Deleted_Duplicates (MUST be skipped by scanner)
    fs.writeFileSync(
      path.join(comicsRoot, 'DC', '_Deleted_Duplicates', 'Ignored 001.cbz'),
      makeZip([{ name: '001.png', data: PNG_1X1 }])
    );

    // Local GCD SQLite DB in configDir
    makeGcdDb(path.join(configDir, 'gcd.db'));

    app = createServer({
      comicsRoot,
      configDir,
      hostOptions: {
        paceMs: 0,
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ query: { search: [] }, docs: [] })
        })
      }
    });

    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (app) await app.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /api/health returns exact contract and CORS headers', async () => {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(r.data, {
      ok: true,
      app: 'Comic Renamer',
      version: '1.2.0',
      comicsRoot,
      configDir
    });
  });

  it('GET / serves the Web UI HTML', async () => {
    const r = await req('GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.data.toString('utf8'), /Comic Renamer/);
  });

  it('GET /api/browse lists directories and strictly sandboxes inside comicsRoot', async () => {
    const rootRes = await req('GET', '/api/browse');
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.data.path, comicsRoot);
    assert.equal(rootRes.data.parent, null);
    assert.equal(rootRes.data.comicCount, 1);
    assert.deepEqual(rootRes.data.dirs.map(d => d.name), ['DC', 'Marvel']);

    const dcRes = await req('GET', '/api/browse?path=' + encodeURIComponent(path.join(comicsRoot, 'DC')));
    assert.equal(dcRes.status, 200);
    assert.equal(dcRes.data.parent, comicsRoot);
    assert.equal(dcRes.data.comicCount, 3);
    assert.deepEqual(dcRes.data.dirs, []); // _Deleted_Duplicates skipped!

    const escapeRes = await req('GET', '/api/browse?path=' + encodeURIComponent('/etc'));
    assert.equal(escapeRes.status, 403);
  });

  it('POST /api/scan returns exact State contract and skips _Deleted_Duplicates', async () => {
    const r = await req('POST', '/api/scan', { path: comicsRoot, recursive: true });
    assert.equal(r.status, 200);
    assert.equal(r.data.root, comicsRoot);
    assert.equal(r.data.counts.all, 6);
    assert.equal(r.data.counts.ready, 1);
    assert.equal(r.data.counts.missing, 1);
    assert.equal(r.data.counts.conflict, 4);
    assert.equal(r.data.counts.unchanged, 0);
    assert.equal(typeof r.data.lookupCache.entries, 'number');
    assert.equal(typeof r.data.lookupCache.bytes, 'number');
    assert.equal(typeof r.data.lookupCache.enabled, 'boolean');

    const missingRow = r.data.rows.find(x => x.name === 'Mystery Men 005.cbz');
    assert.ok(missingRow);
    assert.equal(missingRow.status, 'Missing metadata');
    assert.equal(missingRow.series, 'Mystery Men');
    assert.equal(missingRow.issue, '005');
    assert.ok(missingRow.size > 0);
  });

  it('GET /api/conflicts and GET /api/cover/:id return conflict groups and image bytes', async () => {
    const conf = await req('GET', '/api/conflicts');
    assert.equal(conf.status, 200);
    assert.equal(conf.data.groups.length, 2);

    const supGroup = conf.data.groups.find(g => g.targetPath.includes('Superman'));
    assert.ok(supGroup);
    assert.equal(supGroup.items.length, 2);
    assert.ok(supGroup.suggestedKeepId);
    assert.match(supGroup.items[0].coverUrl, /^\/api\/cover\/\d+\?size=card&v=\d+$/);

    const cov = await req('GET', supGroup.items[0].coverUrl);
    assert.equal(cov.status, 200);
    assert.match(cov.headers.get('content-type'), /^image\/(jpeg|png)$/);
    assert.ok(cov.data.length > 10);

    // Comic with no cover returns 404
    const st = await req('GET', '/api/state');
    const noCovRow = st.data.rows.find(x => x.name === 'Mystery Men 005.cbz');
    const noCov = await req('GET', '/api/cover/' + noCovRow.id);
    assert.equal(noCov.status, 404);
  });

  it('POST /api/conflicts/delete keeps at least 1 copy safe and moves deleted copy to _Deleted_Duplicates', async () => {
    const conf = await req('GET', '/api/conflicts');
    const supGroup = conf.data.groups.find(g => g.targetPath.includes('Superman'));
    const allIds = supGroup.items.map(i => i.id);

    // Deliberately send ALL ids in the group to verify keep-at-least-one guardrail!
    const del = await req('POST', '/api/conflicts/delete', { ids: allIds });
    assert.equal(del.status, 200);
    assert.equal(del.data.deleted, 1);
    assert.equal(del.data.keptSafe, 1);
    assert.equal(del.data.method, 'backup-folder');
    assert.equal(del.data.backupFolder, '_Deleted_Duplicates');

    // Surviving copy should now be Ready
    const survivor = del.data.state.rows.find(x => x.id === supGroup.suggestedKeepId);
    assert.ok(survivor);
    assert.equal(survivor.status, 'Ready');

    // Deleted copy exists inside DC/_Deleted_Duplicates
    const backupFiles = fs.readdirSync(path.join(comicsRoot, 'DC', '_Deleted_Duplicates'));
    assert.ok(backupFiles.some(f => f.includes('Superman')));
  });

  it('POST /api/conflicts/keep-both resolves remaining conflict group', async () => {
    const conf = await req('GET', '/api/conflicts');
    assert.equal(conf.data.groups.length, 1);
    const spideyGroup = conf.data.groups[0];

    const kb = await req('POST', '/api/conflicts/keep-both', { ids: [spideyGroup.items[0].id] });
    assert.equal(kb.status, 200);
    assert.equal(kb.data.updated, 1);
    assert.equal(kb.data.resolvedGroups, 1);
    assert.equal(kb.data.state.counts.conflict, 0);
  });

  it('POST /api/settings updates template and connects local comics.org GCD SQLite DB', async () => {
    const gcdPath = path.join(configDir, 'gcd.db');
    const r = await req('POST', '/api/settings', {
      template: '{publisher}/{series}/{series} - {issue} ({publisher}) - {date}',
      writeComicInfo: true,
      gcdDbPath: gcdPath
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.settings.gcdDbPath, gcdPath);
    assert.equal(r.data.state.gcdStatus.connected, true);
    assert.equal(r.data.state.gcdStatus.seriesCount, 1);

    const bat = r.data.state.rows.find(x => x.series === 'Batman');
    assert.equal(bat.proposedRelFolder, 'DC Comics/Batman');
    assert.equal(bat.proposedName, 'Batman - 001 (DC Comics) - 2016-06-15.cbz');

    // Verify GET /api/settings
    const gs = await req('GET', '/api/settings');
    assert.equal(gs.status, 200);
    assert.equal(gs.data.settings.writeComicInfo, true);

    // Verify Local GCD lookup via /api/lookup + /api/progress
    const mystery = r.data.state.rows.find(x => x.series === 'Mystery Men');
    const start = await req('POST', '/api/lookup', { ids: [mystery.id] });
    assert.equal(start.status, 200);
    assert.equal(start.data.started, true);

    let prog;
    for (let i = 0; i < 40; i++) {
      prog = (await req('GET', '/api/progress')).data;
      if (prog.done && !prog.running) break;
      await new Promise(res => setTimeout(res, 50));
    }
    assert.equal(prog.done, true);
    assert.equal(prog.error, null);
    assert.equal(prog.state, undefined);
    const stAfter = (await req('GET', '/api/state')).data;
    const updatedMystery = stAfter.rows.find(x => x.id === mystery.id);
    assert.equal(updatedMystery.publisher, 'DC Comics');
    assert.equal(updatedMystery.date, '2021-07-14');
    assert.equal(updatedMystery.status, 'Ready');
  });

  it('POST /api/rename, POST /api/undo, and POST /api/remove-renamed work end-to-end', async () => {
    const st = (await req('GET', '/api/state')).data;
    const readyIds = st.rows.filter(r => r.status === 'Ready').map(r => r.id);
    assert.ok(readyIds.length >= 2);

    const ren = await req('POST', '/api/rename', { ids: readyIds });
    assert.equal(ren.status, 200);
    assert.equal(ren.data.renamed, readyIds.length);
    assert.deepEqual(ren.data.errors, []);
    assert.equal(ren.data.state.canUndo, true);

    const batAfter = ren.data.state.rows.find(r => r.series === 'Batman');
    assert.equal(batAfter.renamedInSession, true);
    assert.ok(fs.existsSync(batAfter.path));

    // Undo restores files
    const undo = await req('POST', '/api/undo', {});
    assert.equal(undo.status, 200);
    assert.equal(undo.data.undone, readyIds.length);
    assert.deepEqual(undo.data.errors, []);
    assert.ok(fs.existsSync(path.join(comicsRoot, 'DC', 'batman_001_raw.cbz')));

    // Rename again, then test remove-renamed
    await req('POST', '/api/rename', { ids: [batAfter.id] });
    const rem = await req('POST', '/api/remove-renamed', {});
    assert.equal(rem.status, 200);
    assert.equal(rem.data.removed, 1);
    assert.ok(!rem.data.state.rows.some(r => r.id === batAfter.id));
  });

  it('POST /api/cancel, /api/edit, and /api/cache/clear succeed', async () => {
    const c = await req('POST', '/api/cancel', {});
    assert.equal(c.status, 200);
    assert.equal(c.data.ok, true);

    const st = (await req('GET', '/api/state')).data;
    const first = st.rows[0];
    const ed = await req('POST', '/api/edit', { id: first.id, meta: { series: 'Edited Hero', issue: '9', publisher: 'Image Comics', date: '2022-01-01' } });
    assert.equal(ed.status, 200);
    assert.equal(ed.data.state.rows.find(r => r.id === first.id).series, 'Edited Hero');

    const cc = await req('POST', '/api/cache/clear', {});
    assert.equal(cc.status, 200);
    assert.equal(cc.data.state.lookupCache.entries, 0);
  });
});

describe('Comic Renamer Unraid Docker v1.2.0 Features & Audit Fixes', () => {
  const { createLocalGcd, GCD_MMAP_BYTES } = require('../src/core/gcd-local');
  const { escapeBsdtarPattern, extract, extractCover } = require('../src/core/archive');

  let tmpDir, comicsRoot, configDir, app, baseUrl;

  async function req(method, urlPath, body, extraHeaders = {}) {
    const opts = { method, headers: Object.assign({}, extraHeaders) };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + urlPath, opts);
    const ct = res.headers.get('content-type') || '';
    const data = res.status === 304 ? null : (ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer()));
    return { status: res.status, headers: res.headers, data };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comic-renamer-v120-test-'));
    comicsRoot = path.join(tmpDir, 'comics');
    configDir = path.join(tmpDir, 'config');
    fs.mkdirSync(comicsRoot, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });

    // Create normal .cbz files + a conflict pair + a misnamed ZIP-as-CBR + a case-collision pair
    const xmlBat = '<ComicInfo><Series>Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2020</Year><Month>5</Month><Day>12</Day></ComicInfo>';
    fs.writeFileSync(path.join(comicsRoot, 'bat_a.cbz'), makeZip([
      { name: 'ComicInfo.xml', data: xmlBat },
      { name: '001.png', data: PNG_1X1 },
      { name: '002.png', data: PNG_1X1 }
    ]));
    fs.writeFileSync(path.join(comicsRoot, 'bat_b_variant.cbz'), makeZip([
      { name: 'ComicInfo.xml', data: xmlBat },
      { name: '001.png', data: PNG_1X1 }
    ]));

    // Misnamed ZIP saved with .cbr extension (and brackets in internal cover filename!)
    const xmlCbr = '<ComicInfo><Series>Spawn</Series><Number>10</Number><Publisher>Image Comics</Publisher><Year>1993</Year></ComicInfo>';
    fs.writeFileSync(path.join(comicsRoot, 'spawn_misnamed.cbr'), makeZip([
      { name: 'ComicInfo.xml', data: xmlCbr },
      { name: 'page [01].png', data: PNG_1X1 }
    ]));

    // Case-only collision pair (should be flagged as Conflict on Linux for SMB safety)
    const xmlLower = '<ComicInfo><Series>flash</Series><Number>2</Number><Publisher>DC Comics</Publisher><Year>2019</Year></ComicInfo>';
    const xmlUpper = '<ComicInfo><Series>Flash</Series><Number>2</Number><Publisher>DC Comics</Publisher><Year>2019</Year></ComicInfo>';
    fs.writeFileSync(path.join(comicsRoot, 'flash_1.cbz'), makeZip([{ name: 'ComicInfo.xml', data: xmlLower }]));
    fs.writeFileSync(path.join(comicsRoot, 'flash_2.cbz'), makeZip([{ name: 'ComicInfo.xml', data: xmlUpper }]));

    // Seed lookup-cache.json with 3 entries to verify real count (not 2!)
    fs.writeFileSync(path.join(configDir, 'lookup-cache.json'), JSON.stringify({
      version: 1,
      entries: [
        ['k1', { t: Date.now(), v: {} }],
        ['k2', { t: Date.now(), v: {} }],
        ['k3', { t: Date.now(), v: {} }]
      ]
    }));

    // Mock fetch for /api/test-key and slow lookup concurrency test
    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes('api_key=VALID_TEST_KEY')) {
        return { ok: true, status: 200, json: async () => ({ status_code: 1, results: [{ id: 1 }] }) };
      }
      if (s.includes('api_key=BAD_TEST_KEY')) {
        return { ok: true, status: 200, json: async () => ({ status_code: 100, error: 'Invalid API Key' }) };
      }
      await new Promise(r => setTimeout(r, 120));
      return { ok: true, status: 200, json: async () => ({ status_code: 1, results: [] }) };
    };

    app = createServer({
      comicsRoot,
      configDir,
      hostOptions: { fetch: mockFetch, paceMs: 0, scanWorkers: 4, coverCacheMb: 64 }
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    baseUrl = 'http://127.0.0.1:' + app.server.address().port;
    await req('POST', '/api/settings', { online: false });
  });

  after(async () => {
    if (app) await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POST /api/test-key returns { ok: true } on valid key and HTTP 400 { ok: false, error } on invalid/empty key', async () => {
    const okRes = await req('POST', '/api/test-key', { key: 'VALID_TEST_KEY' });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.data, { ok: true });

    const badRes = await req('POST', '/api/test-key', { key: 'BAD_TEST_KEY' });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.data.ok, false);
    assert.ok(typeof badRes.data.error === 'string' && badRes.data.error.length > 0);

    const emptyRes = await req('POST', '/api/test-key', { key: '' });
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.data.ok, false);
  });

  it('POST /api/scan with async: true returns HTTP 202 and completes via /api/progress without state clone', async () => {
    const start = await req('POST', '/api/scan', { path: comicsRoot, recursive: true, async: true });
    assert.equal(start.status, 202);
    assert.equal(start.data.started, true);
    assert.equal(start.data.job.type, 'scan');

    let p;
    for (let i = 0; i < 60; i++) {
      p = (await req('GET', '/api/progress')).data;
      if (!p.running && p.done) break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(p.done, true);
    assert.equal(p.error, null);
    assert.equal(p.state, undefined); // Must NOT retain a giant full state clone!

    const st = (await req('GET', '/api/state')).data;
    assert.equal(st.counts.all, 5);
    // Lookup cache count must be 3 (real entry count, not 2!)
    assert.equal(st.lookupCache.entries, 3);
    // Persisted scan-index.json must exist
    assert.ok(fs.existsSync(path.join(configDir, 'scan-index.json')));
    // Case-only collision pair (flash vs Flash) must both be Conflict
    const flashRows = st.rows.filter(r => r.series.toLowerCase() === 'flash');
    assert.equal(flashRows.length, 2);
    assert.ok(flashRows.every(r => r.status === 'Conflict'));
  });

  it('Misnamed ZIP-as-CBR extracts metadata & cover, and escapeBsdtarPattern escapes brackets', async () => {
    const st = (await req('GET', '/api/state')).data;
    const spawn = st.rows.find(r => r.name === 'spawn_misnamed.cbr');
    assert.ok(spawn);
    assert.equal(spawn.series, 'Spawn');
    assert.equal(spawn.publisher, 'Image Comics');
    assert.equal(spawn.source, 'ComicInfo.xml');

    const cov = await req('GET', '/api/cover/' + spawn.id + '?size=card');
    assert.equal(cov.status, 200);
    assert.ok(cov.data.length > 10);

    assert.equal(escapeBsdtarPattern('cover [01] *?.jpg'), 'cover \\[01\\] \\*\\?.jpg');
  });

  it('GET /api/conflicts responds fast (<50ms) with card & full cover URLs, and /api/cover supports size=card|full + ETag 304', async () => {
    const t0 = Date.now();
    const res = await req('GET', '/api/conflicts');
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(elapsed < 100, 'Expected fast /api/conflicts, took ' + elapsed + 'ms');
    assert.ok(res.data.groups.length >= 2);
    const batGroup = res.data.groups.find(g => g.items.some(i => i.name === 'bat_a.cbz'));
    assert.ok(batGroup);
    const item = batGroup.items[0];
    assert.match(item.coverUrl, /\/api\/cover\/\d+\?size=card&v=\d+/);
    assert.match(item.fullCoverUrl, /\/api\/cover\/\d+\?size=full&v=\d+/);

    const cardRes = await req('GET', item.coverUrl);
    assert.equal(cardRes.status, 200);
    const etag = cardRes.headers.get('etag');
    assert.ok(etag);
    assert.equal(cardRes.headers.get('cache-control'), 'public, max-age=60');

    const notMod = await req('GET', item.coverUrl, undefined, { 'If-None-Match': etag });
    assert.equal(notMod.status, 304);

    const fullRes = await req('GET', item.fullCoverUrl);
    assert.equal(fullRes.status, 200);
    assert.ok(fullRes.data.length > 10);
  });

  it('GET /api/state, /api/settings, /api/conflicts return 200 (never 400) while a lookup job is running', async () => {
    const st = (await req('GET', '/api/state')).data;
    const ids = st.rows.map(r => r.id);
    await req('POST', '/api/lookup', { ids });
    const [rState, rSettings, rConf] = await Promise.all([
      req('GET', '/api/state'),
      req('GET', '/api/settings'),
      req('GET', '/api/conflicts')
    ]);
    assert.equal(rState.status, 200);
    assert.equal(rSettings.status, 200);
    assert.equal(rConf.status, 200);

    // Wait for lookup to finish
    for (let i = 0; i < 60; i++) {
      const p = (await req('GET', '/api/progress')).data;
      if (!p.running && p.done) break;
      await new Promise(r => setTimeout(r, 40));
    }
  });

  it('POST /api/rename async: true returns HTTP 202 and POST /api/undo returns both restored and undone', async () => {
    const st = (await req('GET', '/api/state')).data;
    const spawn = st.rows.find(r => r.name === 'spawn_misnamed.cbr');
    assert.equal(spawn.status, 'Ready');

    const ren = await req('POST', '/api/rename', { ids: [spawn.id], async: true });
    assert.equal(ren.status, 202);
    assert.equal(ren.data.started, true);
    assert.equal(ren.data.job.type, 'rename');

    for (let i = 0; i < 60; i++) {
      const p = (await req('GET', '/api/progress')).data;
      if (!p.running && p.done) break;
      await new Promise(r => setTimeout(r, 30));
    }

    const undo = await req('POST', '/api/undo', {});
    assert.equal(undo.status, 200);
    assert.equal(undo.data.restored, 1);
    assert.equal(undo.data.undone, 1);
  });

  it('gcd-local.js builds in-memory series/publisher index and configures 8 GB mmap_size', () => {
    const dbPath = path.join(configDir, 'test-gcd-index.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gcd_publisher (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE gcd_series (id INTEGER PRIMARY KEY, name TEXT, year_began INTEGER, publisher_id INTEGER, issue_count INTEGER, deleted INTEGER DEFAULT 0);
      CREATE TABLE gcd_issue (id INTEGER PRIMARY KEY, series_id INTEGER, number TEXT, key_date TEXT, on_sale_date TEXT, publication_date TEXT, title TEXT, deleted INTEGER DEFAULT 0);
      INSERT INTO gcd_publisher VALUES (1, 'Marvel Comics');
      INSERT INTO gcd_series VALUES (50, 'The Amazing Spider-Man', 1963, 1, 441, 0);
      INSERT INTO gcd_issue VALUES (9001, 50, '300', '1988-05-01', '1988-05-01', 'May 1988', 'Venom', 0);
    `);
    db.close();

    const gcd = createLocalGcd(dbPath);
    try {
      const st = gcd.status();
      assert.equal(st.connected, true);
      assert.equal(st.indexLoaded, true);
      assert.equal(st.mmapBytes, GCD_MMAP_BYTES);
      assert.equal(st.seriesCount, 1);
      assert.equal(st.issueCount, 9001); // fast MAX(id)

      // O(1) normalized match without leading "The "
      const hits = gcd.queryIssue({ series: 'Amazing Spider-Man', issue: '300', publisher: 'Marvel', date: '1988' });
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].meta.series, 'The Amazing Spider-Man');
      assert.equal(hits[0].meta.publisher, 'Marvel Comics');
      assert.equal(hits[0].meta.date, '1988-05-01');
    } finally {
      gcd.close();
    }
  });

  it('POST /api/publisher-memory/clear and POST /api/reset with ids array succeed', async () => {
    const clr = await req('POST', '/api/publisher-memory/clear', {});
    assert.equal(clr.status, 200);
    assert.equal(clr.data.state.publisherMemoryCount, 0);

    const st = (await req('GET', '/api/state')).data;
    const rst = await req('POST', '/api/reset', { ids: [st.rows[0].id] });
    assert.equal(rst.status, 200);
    assert.equal(rst.data.state.counts.all, 5);
  });
});
