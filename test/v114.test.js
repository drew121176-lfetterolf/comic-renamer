'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {DatabaseSync}=require('node:sqlite');
const C=require('../app/renderer/core');
const {extractCover}=require('../app/archive');
const {createHost}=require('../app/host');
const {verifyGcdDb,extractGcdZip}=require('../app/gcd-local');
const {zip,comic}=require('./fixtures');

const TINY_PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const TINY_PNG2=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoFFxT0GAAAAAElFTkSuQmCC','base64');

function tmpDir(prefix='comic-v114-') {
 return fs.mkdtempSync(path.join(os.tmpdir(),prefix));
}

test('extractCover returns naturally-sorted Page 1 image, page count, and file size while skipping __MACOSX', async () => {
 const dir=tmpDir();
 try {
  const cbz=path.join(dir,'Batman 001.cbz');
  zip(cbz,{
   '__MACOSX/._001.png':Buffer.from('junk'),
   'ComicInfo.xml':'<ComicInfo><Series>Batman</Series><Number>1</Number></ComicInfo>',
   'page10.png':TINY_PNG2,
   'page2.png':TINY_PNG2,
   'page1.png':TINY_PNG
  });
  const cov=await extractCover(cbz);
  assert.equal(cov.pageCount,3);
  assert.equal(cov.coverName,'page1.png');
  assert.equal(cov.mimeType,'image/png');
  assert.ok(cov.dataUrl.startsWith('data:image/png;base64,'));
  assert.ok(cov.size>0);

  const host=createHost({dataDir:path.join(dir,'data')});
  const st=await host.call('scan',{root:dir});
  const c1=await host.call('cover',{id:st.rows[0].id});
  const c2=await host.call('cover',{id:st.rows[0].id});
  assert.equal(c1.pageCount,3);
  assert.equal(c1.dataUrl,c2.dataUrl);
  host.close();
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('folder templates support {year}, {decade}, {letter}, fallbacks, outputDir, empty folder cleanup, and undo', async () => {
 const dir=tmpDir();
 try {
  assert.equal(C.seriesLetter('The Batman'),'B');
  assert.equal(C.seriesLetter('A Walk Through Hell'),'W');
  assert.equal(C.seriesLetter('100 Bullets'),'#');
  assert.equal(C.yearDecade('1948'),'1940s');
  assert.equal(C.yearDecade('2016'),'2010s');

  const srcRoot=path.join(dir,'Unsorted');
  const subDir=path.join(srcRoot,'BatchA');
  const outBase=path.join(dir,'Organized');
  fs.mkdirSync(subDir,{recursive:true});

  comic(path.join(subDir,'batman_1.cbz'),{series:'The Batman',issue:'1',publisher:'DC Comics',date:'2016-06-15'});
  comic(path.join(subDir,'mystery_2.cbz'),{series:'Mystery Book',issue:'2',publisher:'',date:''});

  const host=createHost({dataDir:path.join(dir,'data')});
  await host.call('saveSettings',{
   template:'{publisher}/{decade}/{year}/{letter}/{series} - {issue} ({publisher}) - {date}',
   outputDir:outBase,
   removeEmptyFolders:true
  });
  const st=await host.call('scan',{root:srcRoot});
  assert.equal(st.rows.length,2);
  const bat=st.rows.find(r=>r.meta.series==='The Batman');
  const mys=st.rows.find(r=>r.meta.series==='Mystery Book');
  assert.ok(bat.target.includes(path.join('DC Comics','2010s','2016','B')));
  assert.ok(mys.target.includes(path.join('_Unknown Publisher','_Unknown Decade','_Unknown Year','M')));

  const ren=await host.call('rename',{ids:st.rows.map(r=>r.id)});
  assert.equal(ren.renamed,2);
  assert.equal(ren.errors.length,0);
  assert.ok(fs.existsSync(bat.target));
  assert.ok(fs.existsSync(mys.target));
  assert.equal(fs.existsSync(subDir),false);
  assert.equal(fs.existsSync(srcRoot),true);

  const und=await host.call('undo');
  assert.equal(und.restored,2);
  assert.ok(fs.existsSync(path.join(subDir,'batman_1.cbz')));
  assert.ok(fs.existsSync(path.join(subDir,'mystery_2.cbz')));
  host.close();
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('fast batch rename processes 60 comics quickly with progress and clean undo', async () => {
 const dir=tmpDir();
 try {
  const lib=path.join(dir,'Comics');
  fs.mkdirSync(lib,{recursive:true});
  for(let i=1;i<=60;i++) {
   zip(path.join(lib,'Saga '+String(i).padStart(3,'0')+' (Image Comics) (2015).cbz'),{'001.png':TINY_PNG});
  }
  const progressEvents=[];
  const host=createHost({dataDir:path.join(dir,'data'),progress:p=>progressEvents.push(p)});
  const st=await host.call('scan',{root:lib});
  assert.equal(st.rows.length,60);

  const t0=Date.now();
  const ren=await host.call('rename',{ids:st.rows.map(r=>r.id)});
  const elapsed=Date.now()-t0;
  assert.equal(ren.renamed,60);
  assert.equal(ren.errors.length,0);
  assert.ok(elapsed<5000,'Expected 60-file batch rename to be fast, took '+elapsed+'ms');
  assert.ok(progressEvents.some(p=>p.type==='rename'&&p.current===60&&p.total===60));

  const und=await host.call('undo');
  assert.equal(und.restored,60);
  host.close();
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('conflicts inspector classifies duplicate vs variant, supports Keep Both, and enforces Recycle Bin keep-at-least-one guardrail', async () => {
 const dir=tmpDir();
 try {
  const lib=path.join(dir,'Comics');
  fs.mkdirSync(lib,{recursive:true});
  zip(path.join(lib,'Action Comics 001 (DC Comics) (1938) (c2c 2 covers).cbz'),{'001.png':TINY_PNG,'002.png':TINY_PNG,'003.png':TINY_PNG});
  zip(path.join(lib,'Action Comics 001 (DC Comics) (1938) (Digital).cbz'),{'001.png':TINY_PNG,'002.png':TINY_PNG});
  zip(path.join(lib,'Spawn 001 (Image Comics) (1992) [scan1].cbz'),{'001.png':TINY_PNG,'002.png':TINY_PNG});
  zip(path.join(lib,'Spawn 001 (Image Comics) (1992) [scan2].cbz'),{'001.png':TINY_PNG,'002.png':TINY_PNG});

  const trashed=[];
  const host=createHost({
   dataDir:path.join(dir,'data'),
   trashItem:async p=>{trashed.push(p);fs.unlinkSync(p);}
  });
  await host.call('scan',{root:lib});
  const details=await host.call('conflictDetails');
  assert.equal(details.groups.length,2);

  const actionGroup=details.groups.find(g=>g.proposed.includes('Action Comics'));
  const spawnGroup=details.groups.find(g=>g.proposed.includes('Spawn'));
  assert.equal(actionGroup.classification,'variant');
  assert.equal(spawnGroup.classification,'duplicate');
  const c2cItem=actionGroup.items.find(i=>i.name.includes('c2c'));
  assert.equal(actionGroup.suggestedKeepId,c2cItem.id);
  assert.ok(c2cItem.tags.includes('c2c'));
  assert.ok(c2cItem.tags.includes('2 covers'));
  assert.equal(c2cItem.pageCount,3);

  const kb=await host.call('keepBothConflict',{conflictKey:actionGroup.conflictKey,keepId:actionGroup.suggestedKeepId});
  assert.equal(kb.updated,1);
  const actionRows=kb.rows.filter(r=>r.meta.series==='Action Comics');
  assert.ok(actionRows.every(r=>r.status!=='Conflict'));
  assert.ok(actionRows.some(r=>r.proposed.includes('(Digital)')));

  const toTrash=spawnGroup.items.find(i=>i.id!==spawnGroup.suggestedKeepId);
  const kept=spawnGroup.items.find(i=>i.id===spawnGroup.suggestedKeepId);
  const afterTrash=await host.call('trashConflict',{id:toTrash.id});
  assert.equal(trashed.length,1);
  assert.equal(trashed[0],toTrash.path);
  assert.ok(afterTrash.rows.some(r=>r.id===kept.id&&r.status!=='Conflict'));
  await assert.rejects(()=>host.call('trashConflict',{id:kept.id}),/not in a conflict|At least one copy/);
  host.close();
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('local GCD SQLite supports verification, streaming .zip extraction, and takes priority over online lookup', async () => {
 const dir=tmpDir();
 try {
  const dbPath=path.join(dir,'gcd.db');
  const db=new DatabaseSync(dbPath);
  db.exec([
   'CREATE TABLE gcd_publisher (id INTEGER PRIMARY KEY, name TEXT);',
   'CREATE TABLE gcd_series (id INTEGER PRIMARY KEY, name TEXT, year_began INTEGER, issue_count INTEGER, publisher_id INTEGER, deleted INTEGER DEFAULT 0);',
   'CREATE TABLE gcd_issue (id INTEGER PRIMARY KEY, series_id INTEGER, number TEXT, on_sale_date TEXT, key_date TEXT, publication_date TEXT, title TEXT, deleted INTEGER DEFAULT 0);',
   "INSERT INTO gcd_publisher VALUES (1, 'DC');",
   "INSERT INTO gcd_series VALUES (10, 'Detective Comics', 1937, 1000, 1, 0);",
   "INSERT INTO gcd_issue VALUES (100, 10, '27', '1939-03-30', '1939-05-00', 'May 1939', 'The Case of the Chemical Syndicate', 0);"
  ].join('\n'));
  db.close();

  const v=verifyGcdDb(dbPath);
  assert.equal(v.ok,true);
  assert.equal(v.seriesCount,1);
  assert.equal(v.issueCount,1);

  const zipPath=path.join(dir,'gcd-dump.zip');
  zip(zipPath,{'2026-12-28/gcd.db':fs.readFileSync(dbPath)});
  const extracted=await extractGcdZip(zipPath,path.join(dir,'extracted'));
  assert.equal(extracted.seriesCount,1);
  assert.equal(extracted.issueCount,1);
  assert.ok(fs.existsSync(extracted.dbPath));

  const badDbPath=path.join(dir,'bad.db');
  const badDb=new DatabaseSync(badDbPath);
  badDb.exec('CREATE TABLE foo (id INTEGER);');
  badDb.close();
  assert.throws(()=>verifyGcdDb(badDbPath),/not a valid Grand Comics Database/);

  const lib=path.join(dir,'Comics');
  fs.mkdirSync(lib,{recursive:true});
  zip(path.join(lib,'Detective Comics 027.cbz'),{'001.png':TINY_PNG});

  let onlineFetchCalls=0;
  const host=createHost({
   dataDir:path.join(dir,'data'),
   fetch:async()=>{onlineFetchCalls++;throw new Error('Should not hit network when Local GCD has complete match');}
  });
  await host.call('importGcd',{filePath:zipPath});
  const scanned=await host.call('scan',{root:lib});
  assert.equal(scanned.gcdStatus.connected,true);
  const looked=await host.call('lookup',{ids:[scanned.rows[0].id]});
  assert.equal(looked.matched,1);
  assert.equal(onlineFetchCalls,0);
  const row=looked.rows[0];
  assert.equal(row.source,'Local GCD');
  assert.equal(row.meta.publisher,'DC Comics');
  assert.equal(row.meta.date,'1939-03-30');
  assert.equal(row.meta.title,'The Case of the Chemical Syndicate');

  const disc=await host.call('disconnectGcd');
  assert.equal(disc.gcdStatus.connected,false);
  host.close();
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
