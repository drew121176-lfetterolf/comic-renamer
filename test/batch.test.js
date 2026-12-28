'use strict';
const {test,beforeEach,afterEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {createHost}=require('../app/host');
const {comic}=require('./fixtures');
const createMock=require('./batch-mock');
let tmp,lib,host,mock,ids;
beforeEach(async()=>{
 tmp=fs.mkdtempSync(path.join(os.tmpdir(),'comic-batch-'));lib=path.join(tmp,'Comics');fs.mkdirSync(lib);
 for(let i=1;i<=4;i++)comic(path.join(lib,'Saga 00'+i+'.cbz'),{series:'Saga Comic',issue:String(i),volume:'2',title:'Story '+i,publisher:'Marvel Comics',date:'2012-0'+i});
 mock=createMock();host=createHost({dataDir:path.join(tmp,'data'),fetch:mock.fetch});
 const v=await host.call('scan',{root:lib});ids=v.rows.slice(0,3).map(r=>r.id);
});
afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));

test('batch search uses key-free sources and applies publisher and series while preserving issues and dates',async()=>{
 const before=await host.call('state');
 const res=await host.call('batchSearch',{ids,query:'Saga'});
 assert.deepEqual(new Set(res.results.map(r=>r.source)),new Set(['Wikipedia','OpenLibrary']));
 const match=res.results.find(r=>r.source==='Wikipedia');
 assert.equal(match.meta.series,'Saga');
 const v=await host.call('batchFix',{ids,changes:{series:match.meta.series,publisher:match.meta.publisher},sources:{series:match.source,publisher:match.source}});
 for(let i=0;i<3;i++) {
  const r=v.rows[i],old=before.rows[i];
  assert.deepEqual(r.meta,Object.assign({},old.meta,{series:'Saga',publisher:'Image Comics'}));
  assert.equal(r.source,'Wikipedia');assert.equal(r.status,'Ready');
  assert.ok(fs.existsSync(r.path));
 }
 assert.deepEqual(v.rows[3],before.rows[3]);
 const again=await host.call('scan',{root:lib});
 assert.equal(again.rows[0].source,'Wikipedia');assert.equal(again.rows[0].meta.publisher,'Image Comics');
});

test('batch Comic Vine search ignores incorrect publisher and re-fetches dates from chosen volume',async()=>{
 await host.call('saveSettings',{comicVineKey:'test-key'});
 const res=await host.call('batchSearch',{ids,query:'Saga'});
 assert.equal(res.results[0].source,'ComicVine');
 assert.equal(res.results[0].volumeId,100);
 assert.equal(res.results[0].meta.publisher,'Image Comics');
 const all=(await host.call('state')).rows.map(r=>r.id);
 const v=await host.call('batchFix',{ids:all,changes:{publisher:'Image Comics'},sources:{publisher:'ComicVine'},refetchDates:true,volumeId:100});
 assert.deepEqual(v.rows.map(r=>r.meta.date),['2012-03-14','2012-04-11','2012-05-09','2012-04']);
 assert.deepEqual(v.rows.map(r=>r.meta.issue),['1','2','3','4']);
 assert.ok(v.rows.every(r=>r.meta.series==='Saga Comic'&&r.source==='ComicVine'));
 assert.equal(v.datesMissing,1);
 assert.ok(mock.calls.filter(u=>u.pathname.includes('/issues/')).every(u=>u.searchParams.get('filter')==='volume:100'));
});

test('batch search falls back when Comic Vine fails and failed date lookup changes nothing',async()=>{
 await host.call('saveSettings',{comicVineKey:'test-key'});
 mock.state.failComicVine=true;
 const res=await host.call('batchSearch',{ids,query:'Saga'});
 assert.ok(res.results.some(r=>r.source==='OpenLibrary'));
 const before=await host.call('state');
 await assert.rejects(host.call('batchFix',{ids,changes:{publisher:'Image Comics'},refetchDates:true,volumeId:100}));
 assert.deepEqual((await host.call('state')).rows,before.rows);
});

test('batch correction recalculates conflicts and records manual publisher changes',async()=>{
 fs.writeFileSync(path.join(lib,'Saga Comic - 001 (Image Comics) - 2012-01.cbz'),'existing');
 const v=await host.call('batchFix',{ids,changes:{publisher:'Image Comics'},sources:{publisher:'Manual'}});
 assert.equal(v.rows.find(r=>r.id===ids[0]).status,'Conflict');
 assert.equal(v.rows.find(r=>r.id===ids[1]).status,'Ready');
 assert.equal(v.rows.find(r=>r.id===ids[1]).source,'Manual');
 await assert.rejects(host.call('batchFix',{ids,changes:{publisher:''}}));
});
