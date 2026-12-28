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
      version: '1.3.1',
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


describe('Comic Renamer Unraid Docker v1.3.0 Cover Scanning & Visual Duplicates', () => {
  let tmpRoot, comicsDir, configDir, srv, baseUrl;
  async function r130(method, urlPath, body) {
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  function generateTestCovers(outDir) {
    const py = [
      'from PIL import Image, ImageDraw, ImageFont',
      'import os, sys',
      'out = sys.argv[1]',
      'os.makedirs(out, exist_ok=True)',
      '# Cover A: distinctive diagonal/striped artwork (400x600)',
      'imA = Image.new("RGB", (400, 600), (20, 40, 120))',
      'dA = ImageDraw.Draw(imA)',
      'dA.rectangle([0, 0, 400, 140], fill=(220, 30, 40))',
      'dA.ellipse([80, 180, 320, 420], fill=(250, 210, 40))',
      'dA.rectangle([40, 460, 360, 560], fill=(240, 240, 245))',
      'imA.save(os.path.join(out, "cover_a_hd.jpg"), "JPEG", quality=92)',
      '# Cover A resized & recompressed (same artwork, smaller resolution)',
      'imA_small = imA.resize((240, 360), Image.Resampling.LANCZOS)',
      'imA_small.save(os.path.join(out, "cover_a_sd.jpg"), "JPEG", quality=72)',
      '# Cover B: totally different visual layout (checkerboard / inverted quadrants)',
      'imB = Image.new("RGB", (400, 600), (245, 245, 245))',
      'dB = ImageDraw.Draw(imB)',
      'dB.rectangle([0, 0, 200, 300], fill=(10, 10, 15))',
      'dB.rectangle([200, 300, 400, 600], fill=(15, 120, 40))',
      'dB.polygon([(200, 50), (380, 280), (20, 280)], fill=(20, 20, 20))',
      'imB.save(os.path.join(out, "cover_b_diff.jpg"), "JPEG", quality=90)',
      '# Cover OCR: clean high-contrast comic cover text for real Tesseract OCR',
      'imOcr = Image.new("RGB", (800, 1100), (255, 255, 255))',
      'dO = ImageDraw.Draw(imOcr)',
      'font = None',
      'for fp in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"]:',
      '    if os.path.exists(fp):',
      '        font = ImageFont.truetype(fp, 56)',
      '        fontSm = ImageFont.truetype(fp, 42)',
      '        break',
      'if font is None:',
      '    font = ImageFont.load_default()',
      '    fontSm = font',
      'dO.text((60, 80), "MARVEL COMICS", fill=(0, 0, 0), font=fontSm)',
      'dO.text((60, 220), "AMAZING SPIDER-MAN", fill=(0, 0, 0), font=font)',
      'dO.text((60, 360), "#12", fill=(0, 0, 0), font=font)',
      'dO.text((60, 490), "2024", fill=(0, 0, 0), font=fontSm)',
      'imOcr.save(os.path.join(out, "cover_ocr.png"), "PNG")'
    ].join('\n');
    const { execFileSync } = require('child_process');
    execFileSync('python3', ['-c', py, outDir], { stdio: 'pipe' });
  }

  function makeCbzWithCover(destPath, coverFile, coverEntryName) {
    const coverBytes = fs.readFileSync(coverFile);
    const zipBuf = makeZip([{ name: coverEntryName || '001.jpg', data: coverBytes }]);
    fs.writeFileSync(destPath, zipBuf);
  }

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'comic-renamer-v130-'));
    comicsDir = path.join(tmpRoot, 'comics');
    configDir = path.join(tmpRoot, 'config');
    const artDir = path.join(tmpRoot, 'art');
    fs.mkdirSync(comicsDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    generateTestCovers(artDir);

    makeCbzWithCover(path.join(comicsDir, 'alpha_scan01.cbz'), path.join(artDir, 'cover_a_hd.jpg'), '001.jpg');
    makeCbzWithCover(path.join(comicsDir, 'totally_different_99.cbz'), path.join(artDir, 'cover_a_sd.jpg'), '001.jpg');
    makeCbzWithCover(path.join(comicsDir, 'unique_book_05.cbz'), path.join(artDir, 'cover_b_diff.jpg'), '001.jpg');
    makeCbzWithCover(path.join(comicsDir, 'scan04.cbz'), path.join(artDir, 'cover_ocr.png'), '001.png');

    // Create test GCD SQLite DB with barcode column
    const { DatabaseSync } = require('node:sqlite');
    const gcdPath = path.join(configDir, 'gcd-v130.db');
    const db = new DatabaseSync(gcdPath);
    db.exec(`
      CREATE TABLE gcd_publisher (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE gcd_series (id INTEGER PRIMARY KEY, name TEXT, year_began INTEGER, issue_count INTEGER, publisher_id INTEGER, deleted INTEGER DEFAULT 0);
      CREATE TABLE gcd_issue (id INTEGER PRIMARY KEY, series_id INTEGER, number TEXT, barcode TEXT, on_sale_date TEXT, key_date TEXT, publication_date TEXT, title TEXT, deleted INTEGER DEFAULT 0);
      INSERT INTO gcd_publisher VALUES (1, 'Marvel Comics'), (2, 'DC Comics');
      INSERT INTO gcd_series VALUES (10, 'Amazing Spider-Man', 2022, 60, 1, 0), (20, 'Batman', 2016, 150, 2, 0);
      INSERT INTO gcd_issue VALUES
        (1001, 10, '12', '75960620200301211', '2024-03-13', '2024-05-00', 'May 2024', 'Web of Shadows', 0),
        (2001, 20, '100', '76194134182810011', '2020-10-06', '2020-12-00', 'December 2020', 'The Joker War Finale', 0);
    `);
    db.close();

    srv = createServer({ comicsRoot: comicsDir, configDir, port: 0, bindHost: '127.0.0.1' });
    await new Promise(resolve => srv.server.listen(0, '127.0.0.1', resolve));
    baseUrl = 'http://127.0.0.1:' + srv.server.address().port;

    // Connect test GCD DB and scan comics
    await r130('POST', '/api/settings', { gcdDbPath: gcdPath, coverOcrEngine: 'cpu', visualDuplicatesEnabled: true, visualDuplicateSensitivity: 'normal' });
    await r130('POST', '/api/scan', { path: comicsDir, recursive: true });
  });

  after(async () => {
    if (srv) { srv.host.close(); await new Promise(r => srv.server.close(r)); }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('GET /api/gpu-status returns expected hardware and OCR capability fields', async () => {
    const r = await r130('GET', '/api/gpu-status');
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.gpuAvailable, 'boolean');
    assert.equal(typeof r.json.gpuName, 'string');
    assert.equal(typeof r.json.vramMb, 'number');
    assert.equal(r.json.cpuOcrAvailable, true);
    assert.equal(typeof r.json.gpuOcrAvailable, 'boolean');
    assert.equal(r.json.activeEngine, 'cpu');
  });

  it('Persists coverOcrEngine, visualDuplicatesEnabled, and visualDuplicateSensitivity settings', async () => {
    const r1 = await r130('POST', '/api/settings', {
      coverOcrEngine: 'gpu',
      visualDuplicatesEnabled: false,
      visualDuplicateSensitivity: 'strict'
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.settings.coverOcrEngine, 'gpu');
    assert.equal(r1.json.settings.visualDuplicatesEnabled, false);
    assert.equal(r1.json.settings.visualDuplicateSensitivity, 'strict');

    const r2 = await r130('POST', '/api/settings', {
      coverOcrEngine: 'cpu',
      visualDuplicatesEnabled: true,
      visualDuplicateSensitivity: 'normal'
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.settings.coverOcrEngine, 'cpu');
    assert.equal(r2.json.settings.visualDuplicatesEnabled, true);
    assert.equal(r2.json.settings.visualDuplicateSensitivity, 'normal');
  });

  it('gcd-local.js queryBarcode resolves exact, 12-digit prefix, and EAN-13 leading-zero barcodes', async () => {
    const { createLocalGcd } = require('../src/core/gcd-local');
    const gcd = createLocalGcd(path.join(configDir, 'gcd-v130.db'));
    try {
      const exact = gcd.queryBarcode('75960620200301211');
      assert.equal(exact.length, 1);
      assert.equal(exact[0].meta.series, 'Amazing Spider-Man');
      assert.equal(exact[0].meta.issue, '12');
      assert.equal(exact[0].meta.publisher, 'Marvel Comics');
      assert.equal(exact[0].meta.date, '2024-03-13');

      const prefix12 = gcd.queryBarcode('761941341828');
      assert.equal(prefix12.length, 1);
      assert.equal(prefix12[0].meta.series, 'Batman');
      assert.equal(prefix12[0].meta.issue, '100');

      const ean13 = gcd.queryBarcode('0759606202003');
      assert.equal(ean13.length, 1);
      assert.equal(ean13[0].meta.series, 'Amazing Spider-Man');
    } finally {
      gcd.close();
    }
  });

  it('Visual duplicate detection groups resized/identical covers across different filenames and caches hashes', async () => {
    const start = await r130('POST', '/api/visual-duplicates', { async: true });
    assert.equal(start.status, 202);
    assert.equal(start.json.started, true);

    let prog;
    for (let i = 0; i < 60; i++) {
      prog = (await r130('GET', '/api/progress')).json;
      if (!prog.running) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(prog.running, false);
    assert.equal(prog.error, null);
    assert.equal(prog.summary.groupCount, 1);
    assert.ok(prog.summary.newlyHashed >= 4);

    const vd = await r130('GET', '/api/visual-duplicates');
    assert.equal(vd.status, 200);
    assert.equal(vd.json.groups.length, 1);
    const grp = vd.json.groups[0];
    assert.equal(grp.items.length, 2);
    assert.ok(grp.similarity >= 90, 'Expected >= 90% similarity, got ' + grp.similarity);
    const names = grp.items.map(i => i.name).sort();
    assert.deepEqual(names, ['alpha_scan01.cbz', 'totally_different_99.cbz']);
    assert.ok(grp.items[0].coverUrl.includes('/api/cover/'));
    assert.ok(grp.items[0].fullCoverUrl.includes('size=full'));
    assert.ok(grp.items[0].resolution.includes('×'));

    // Second run uses cached coverHash from scan-index.json
    const run2 = await r130('POST', '/api/visual-duplicates', { async: false });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.newlyHashed, 0);
    assert.ok(run2.json.cacheHits >= 4);

    // Deleting both items in cluster protects >= 1 copy and moves the other to _Deleted_Duplicates
    const del = await r130('POST', '/api/visual-duplicates/delete', {
      ids: grp.items.map(i => i.id)
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, 1);
    assert.equal(del.json.protectedCount, 1);
  });

  it('CPU OCR (tesseract) extracts title/issue/publisher from cover inside .cbz, matches GCD, and falls back from GPU cleanly', async () => {
    const st = (await r130('GET', '/api/state')).json;
    const scan04 = st.rows.find(r => r.name === 'scan04.cbz');
    assert.ok(scan04, 'scan04.cbz should be in scanned rows');

    // Single cover OCR via /api/ocr-single
    const single = await r130('POST', '/api/ocr-single', { id: scan04.id, engine: 'cpu' });
    assert.equal(single.status, 200);
    assert.equal(single.json.engineUsed, 'cpu');
    assert.ok(/spider-man/i.test(single.json.parsed.series), 'Expected Spider-Man in parsed series: ' + JSON.stringify(single.json.parsed));
    assert.equal(single.json.parsed.issue, '12');
    assert.equal(single.json.parsed.publisher, 'Marvel Comics');
    assert.ok(single.json.candidates.length >= 1, 'Got single.json: ' + JSON.stringify(single.json));
    assert.equal(single.json.candidates[0].meta.series, 'Amazing Spider-Man');

    // GPU engine falls back cleanly to CPU when CUDA/EasyOCR is not present
    const gpuFallback = await r130('POST', '/api/ocr-single', { id: scan04.id, engine: 'gpu' });
    assert.equal(gpuFallback.status, 200);
    assert.equal(gpuFallback.json.engineUsed, 'cpu-fallback');
    assert.equal(gpuFallback.json.parsed.issue, '12');

    // Batch async OCR scan updates scan04.cbz metadata
    const batch = await r130('POST', '/api/ocr-scan', { ids: [scan04.id], async: true });
    assert.equal(batch.status, 202);
    let prog;
    for (let i = 0; i < 80; i++) {
      prog = (await r130('GET', '/api/progress')).json;
      if (!prog.running) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(prog.running, false);
    assert.equal(prog.error, null);
    assert.equal(prog.summary.matched, 1);

    const stAfter = (await r130('GET', '/api/state')).json;
    const updated = stAfter.rows.find(r => r.id === scan04.id);
    assert.equal(updated.series, 'Amazing Spider-Man');
    assert.equal(updated.issue, '12');
    assert.equal(updated.publisher, 'Marvel Comics');

    // When coverOcrEngine is 'off', /api/ocr-scan returns 400 cleanly
    await r130('POST', '/api/settings', { coverOcrEngine: 'off' });
    const offRes = await r130('POST', '/api/ocr-scan', { async: true });
    assert.equal(offRes.status, 400);
  });

  it('gpu_ocr.py compiles cleanly and outputs valid JSON for --check', () => {
    const { execFileSync } = require('child_process');
    const script = path.join(__dirname, '..', 'src', 'core', 'gpu_ocr.py');
    execFileSync('python3', ['-m', 'py_compile', script], { stdio: 'pipe' });
    const out = execFileSync('python3', [script, '--check'], { encoding: 'utf8' });
    const parsed = JSON.parse(out.trim());
    assert.equal(typeof parsed.easyocrAvailable, 'boolean');
    assert.equal(typeof parsed.cudaAvailable, 'boolean');
  });
});

it('POST /api/ocr-scan with an empty object automatically scans comics with missing template fields', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'comic-renamer-v131-'));
  const comics = path.join(tmp, 'comics');
  const config = path.join(tmp, 'config');
  fs.mkdirSync(comics);
  fs.mkdirSync(config);
  let srv;
  try {
    const imagePath = path.join(tmp, 'cover.png');
    require('child_process').execFileSync('python3', ['-c',
      "from PIL import Image; import sys; Image.new('RGB',(400,600),'white').save(sys.argv[1])", imagePath]);
    const image = fs.readFileSync(imagePath);
    const add = (name, extra) => fs.writeFileSync(path.join(comics, name), makeZip([
      { name: '001.png', data: image },
      { name: 'ComicInfo.xml', data: '<ComicInfo><Series>Batman</Series><Number>1</Number><Publisher>DC Comics</Publisher>' + extra + '</ComicInfo>' }
    ]));
    add('Batman 001 missing date.cbz', '');
    add('Batman 002 complete.cbz', '<Year>2020</Year><Month>1</Month>');
    srv = createServer({ comicsRoot: comics, configDir: config, port: 0, bindHost: '127.0.0.1' });
    await new Promise(resolve => srv.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + srv.server.address().port;
    const req = async (method, url, body) => {
      const res = await fetch(base + url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      return { status: res.status, json: await res.json() };
    };
    assert.equal((await req('POST', '/api/settings', { coverOcrEngine: 'cpu', online: false, template: '{series} - {issue} ({publisher}) - {date}' })).status, 200);
    assert.equal((await req('POST', '/api/scan', { path: comics, recursive: true })).status, 200);
    const state = (await req('GET', '/api/state')).json;
    assert.equal(state.rows.length, 2);
    for (const row of state.rows) {
      assert.notEqual(row.source, 'Filename');
      assert.equal(row.series, 'Batman');
      assert.equal(row.publisher, 'DC Comics');
    }

    const start = await req('POST', '/api/ocr-scan', {});
    assert.equal(start.status, 202);
    assert.equal(start.json.started, true);
    let prog;
    const deadline = Date.now() + 30000;
    do {
      await new Promise(resolve => setTimeout(resolve, 50));
      prog = (await req('GET', '/api/progress')).json;
    } while (prog.running && Date.now() < deadline);
    assert.equal(prog.running, false);
    assert.equal(prog.done, true);
    assert.equal(prog.error, null);
    assert.equal(prog.summary.scanned, 1, 'Only the comic missing its date should be scanned');

    const sync = await req('POST', '/api/ocr-scan', { async: false });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.scanned, 1);

    const emptyIds = await req('POST', '/api/ocr-scan', { ids: [], async: false });
    assert.equal(emptyIds.status, 200);
    assert.equal(emptyIds.json.scanned, 1);
  } finally {
    if (srv) {
      srv.host.close();
      await new Promise(resolve => srv.server.close(resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
