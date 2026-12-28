'use strict';
const {test,beforeEach,afterEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const C=require('../app/renderer/core');
const {extract}=require('../app/archive');
const {createHost}=require('../app/host');
const {createLookup}=require('../app/lookup');
const {zip,comic}=require('./fixtures');

let tmp,lib,data,host;
beforeEach(()=>{
 tmp=fs.mkdtempSync(path.join(os.tmpdir(),'comic-v112-'));
 lib=path.join(tmp,'Comics');data=path.join(tmp,'data');fs.mkdirSync(lib);
 host=createHost({dataDir:data,fetch:async()=>{throw new Error('offline');}});
});
afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));

const settings=Object.assign({},C.DEFAULTS,{comicVineKey:'test-key'});
const cvResponse=results=>({ok:true,json:async()=>({status_code:1,results})});
function volume(id,name,publisher,count,start='2012'){return {id,name,start_year:start,publisher:{name:publisher},count_of_issues:count};}
function issue(v,n='45',date='2015-01-01'){return {id:v.id+1000,issue_number:n,store_date:date,cover_date:date,volume:{id:v.id}};}
function comment(file,value) {
 const b=fs.readFileSync(file),c=Buffer.from(typeof value==='string'?value:JSON.stringify(value));
 const end=b.length-22;
 assert.equal(b.readUInt32LE(end),0x06054b50);
 b.writeUInt16LE(c.length,end+20);
 fs.writeFileSync(file,Buffer.concat([b,c]));
}
function plain(file){fs.mkdirSync(path.dirname(file),{recursive:true});zip(file,{'001.txt':'page'});return file;}

test('Comic Vine merges exact and fuzzy volume searches and deduplicates volumes',async()=>{
 const calls=[];
 const saga=volume(1,'Saga','Image Comics',70);
 const other=volume(2,'Saga of the Swamp Thing','DC Comics',171,'1982');
 const lookup=createLookup(async url=>{
  const u=new URL(url);calls.push(u);
  if(u.pathname.includes('/volumes/'))return cvResponse([saga]);
  if(u.pathname.includes('/search/'))return cvResponse([other,saga]);
  if(u.pathname.includes('/issues/'))return cvResponse([issue(saga)]);
  throw new Error('unexpected');
 });
 const r=await lookup.search({series:'Saga',issue:'45'},settings);
 const exact=calls.find(u=>u.pathname.includes('/volumes/'));
 const fuzzy=calls.find(u=>u.pathname.includes('/search/'));
 assert.equal(exact.searchParams.get('filter'),'name:Saga');
 assert.equal(exact.searchParams.get('limit'),'25');
 assert.equal(fuzzy.searchParams.get('resources'),'volume');
 assert.equal(fuzzy.searchParams.get('limit'),'25');
 assert.equal(calls.find(u=>u.pathname.includes('/issues/')).searchParams.get('filter'),'volume:1|2,issue_number:45');
 assert.equal(r.results.length,1);
 assert.equal(r.results[0].meta.publisher,'Image Comics');
 const batch=await lookup.batchSearch('Saga',settings);
 assert.deepEqual(batch.results.map(v=>v.volumeId),[1,2]);
});

test('Comic Vine favors volumes containing the issue and primary English publishers',async()=>{
 const reprint=volume(1,'Batman','DC Comics',1);
 const foreign=volume(2,'Batman','Panini Comics',100);
 const primary=volume(3,'Batman','DC Comics',100);
 const televisa=volume(4,'Batman','Editorial Televisa',100);
 const volumes=[reprint,foreign,televisa,primary];
 const lookup=createLookup(async url=>{
  const u=new URL(url);
  if(u.pathname.includes('/issues/'))return cvResponse(volumes.map(v=>issue(v)));
  return cvResponse(volumes);
 });
 const r=await lookup.search({series:'Batman',issue:'045'},settings);
 assert.equal(r.results[0].meta.publisher,'DC Comics');
 assert.equal(r.results[0].id,1003);
 const byId=new Map(r.results.map(x=>[x.id-1000,x.score]));
 assert.ok(byId.get(3)>byId.get(1));
 assert.ok(byId.get(3)>byId.get(2));
 assert.ok(byId.get(3)>byId.get(4));
 const explicit=await lookup.search({series:'Batman',issue:'45',publisher:'Panini Comics'},settings);
 assert.equal(explicit.results[0].meta.publisher,'Panini Comics');
});

test('Comic Vine checks ten candidate volumes and survives one failed volume search',async()=>{
 const volumes=Array.from({length:12},(_,i)=>volume(i+1,'Saga','Image Comics',70));
 let requested=[];
 const lookup=createLookup(async url=>{
  const u=new URL(url);
  if(u.pathname.includes('/volumes/'))throw new Error('offline');
  if(u.pathname.includes('/search/'))return cvResponse(volumes);
  requested=u.searchParams.get('filter').split(',')[0].slice(7).split('|');
  return cvResponse([issue(volumes[7])]);
 });
 const r=await lookup.search({series:'Saga',issue:'45'},settings);
 assert.equal(requested.length,10);
 assert.equal(r.results[0].id,1008);
});

test('fallback lookups use publication eras and prefer comic publishers',async()=>{
 const wiki=(title,index,publisher,date)=>({title,index,revisions:[{slots:{main:{'*':
  '{{Infobox comic book title\n| title = Star Wars\n| publisher = '+publisher+'\n| date = '+date+'\n}}'}}}]});
 const lookup=createLookup(async url=>{
  const u=new URL(url);
  if(u.hostname==='en.wikipedia.org')return {ok:true,json:async()=>({query:{pages:{
   1:wiki('Star Wars (1977 comic book)',1,'[[Marvel Comics]]','1977–1986'),
   2:wiki('Star Wars (Dark Horse)',2,'[[Dark Horse Comics]]','1998–2014'),
   3:wiki('Star Wars (2015)',3,'[[Marvel Comics]]','2015–present')
  }}})};
  if(u.hostname==='openlibrary.org')return {ok:true,json:async()=>({docs:[
   {title:'Star Wars',publisher:['Scholastic'],first_publish_year:2005,subject:['Comics']},
   {title:'Star Wars',publisher:['Dark Horse Comics'],first_publish_year:2005,subject:['Comics']},
   {title:'Star Wars',publisher:['Marvel Comics'],first_publish_year:2015,subject:['Comics']},
   {title:'Star Wars',publisher:['Penguin','Image Comics'],first_publish_year:1970,subject:['Comics']}
  ]})};
  throw new Error('unexpected');
 });
 const old=await lookup.search({series:'Star Wars',issue:'5',date:'2005'},C.DEFAULTS);
 assert.equal(old.results[0].meta.publisher,'Dark Horse Comics');
 const ol=old.results.filter(r=>r.source==='OpenLibrary');
 assert.equal(ol[0].meta.publisher,'Dark Horse Comics');
 assert.ok(ol[0].score>ol.find(r=>r.meta.publisher==='Scholastic').score);
 assert.ok(ol.some(r=>r.meta.publisher==='Image Comics'));
 const recent=await lookup.search({series:'Star Wars',issue:'1',date:'2015'},C.DEFAULTS);
 assert.equal(recent.results[0].meta.publisher,'Marvel Comics');

 const combined=createLookup(async url=>{
  const u=new URL(url);
  if(u.hostname==='en.wikipedia.org')return {ok:true,json:async()=>({query:{pages:{1:wiki('Star Wars',1,
   '[[Marvel Comics]] (1977–1986)<br>[[Dark Horse Comics]] (1991–2014)<br>[[Marvel Comics]] (2015–present)','1977–present')}}})};
  return {ok:true,json:async()=>({docs:[]})};
 });
 assert.equal((await combined.search({series:'Star Wars',issue:'3',date:'2000'},C.DEFAULTS)).results[0].meta.publisher,'Dark Horse Comics');
 assert.equal((await combined.search({series:'Star Wars',issue:'3',date:'1980'},C.DEFAULTS)).results[0].meta.publisher,'Marvel Comics');
});

test('publisher corrections persist across restarts and apply to future issues',async()=>{
 const first=plain(path.join(lib,'Spider-Man 001.cbz'));
 let v=await host.call('scan',{root:lib});
 await host.call('edit',{id:v.rows[0].id,meta:Object.assign({},v.rows[0].meta,{publisher:'Marvel'})});
 const stored=JSON.parse(fs.readFileSync(path.join(data,'publisher-memory.json'),'utf8'));
 assert.equal(stored[C.seriesKey('Spider-Man')].publisher,'Marvel Comics');
 assert.equal(stored[C.seriesKey('Spider-Man')].series,'Spider-Man');
 assert.ok(stored[C.seriesKey('Spider-Man')].updatedAt);

 plain(path.join(lib,'SPIDER MAN 002.cbz'));
 comic(path.join(lib,'Spider-Man 003.cbz'),{series:'Spider-Man',issue:'3',publisher:'Panini Comics'});
 plain(path.join(lib,'Saga 001.cbz'));
 plain(path.join(lib,'Hellboy 001.cbz'));
 host=createHost({dataDir:data,fetch:async()=>{throw new Error('offline');}});
 v=await host.call('scan',{root:lib});
 const row=n=>v.rows.find(r=>r.name.startsWith(n));
 assert.equal(row('SPIDER MAN').meta.publisher,'Marvel Comics');
 assert.equal(row('SPIDER MAN').source,'Saved Publisher');
 assert.equal(row('Spider-Man 003').meta.publisher,'Panini Comics');
 assert.equal(row('Spider-Man 003').source,'ComicInfo.xml');

 v=await host.call('batchFix',{ids:[row('Saga').id],changes:{publisher:'Image Comics'}});
 v=await host.call('batch',{ids:[row('Hellboy').id],changes:{publisher:'Dark Horse Comics'}});
 v=await host.call('batchFix',{ids:[row('Saga').id],changes:{date:'2012'}});
 assert.equal(v.publisherMemoryCount,3);
 plain(path.join(lib,'Saga 002.cbz'));plain(path.join(lib,'Hellboy 002.cbz'));
 v=await host.call('scan',{root:lib});
 assert.equal(row('Saga 002').meta.publisher,'Image Comics');
 assert.equal(row('Hellboy 002').meta.publisher,'Dark Horse Comics');

 v=await host.call('clearPublisherMemory');
 assert.equal(v.publisherMemoryCount,0);
 assert.equal(row('Saga 002').meta.publisher,'');
 assert.equal(v.rows.find(r=>r.path===first).meta.publisher,'Marvel Comics');
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,'publisher-memory.json'),'utf8')),{});
});

test('online lookup uses and preserves remembered publisher',async()=>{
 plain(path.join(lib,'Star Wars 001.cbz'));
 plain(path.join(lib,'Star Wars 002.cbz'));
 const marvel=volume(1,'Star Wars','Marvel Comics',100,'2015');
 const dark=volume(2,'Star Wars','Dark Horse Comics',100,'2015');
 host=createHost({dataDir:data,fetch:async url=>{
  const u=new URL(url);
  if(u.pathname.includes('/issues/'))return cvResponse([issue(marvel,'2','2015-02-01'),issue(dark,'2','2015-02-01')]);
  return cvResponse([marvel,dark]);
 }});
 await host.call('saveSettings',{comicVineKey:'test-key'});
 let v=await host.call('scan',{root:lib});
 v=await host.call('edit',{id:v.rows[0].id,meta:Object.assign({},v.rows[0].meta,{publisher:'Dark Horse Comics'})});
 assert.equal(v.rows[1].meta.publisher,'Dark Horse Comics');
 const search=await host.call('search',{id:v.rows[1].id,meta:{publisher:''}});
 assert.equal(search.results[0].meta.publisher,'Dark Horse Comics');
 v=await host.call('lookup',{ids:[v.rows[1].id]});
 assert.equal(v.rows[1].meta.publisher,'Dark Horse Comics');
 assert.equal(v.rows[1].meta.date,'2015-02-01');
});

test('CBZ ZIP comments provide ComicBookInfo when ComicInfo.xml is absent',async()=>{
 const f=plain(path.join(lib,'unknown.cbz'));
 comment(f,{appID:'ComicTagger','ComicBookInfo/1.0':{series:'Saga',issue:0,publisher:'Image',publicationYear:2012,publicationMonth:3}});
 assert.deepEqual(await extract(f),{source:'ComicBookInfo',meta:{series:'Saga',issue:'0',publisher:'Image Comics',date:'2012-03'}});
 const v=await host.call('scan',{root:lib});
 assert.equal(v.rows[0].source,'ComicBookInfo');
 assert.equal(v.rows[0].meta.series,'Saga');

 const xml=path.join(lib,'xml.cbz');
 comic(xml,{series:'Batman',issue:'1',publisher:'DC Comics'});
 comment(xml,{'ComicBookInfo/1.0':{series:'Wrong',publisher:'Marvel Comics'}});
 assert.equal((await extract(xml)).meta.publisher,'DC Comics');
 assert.equal((await extract(xml)).source,'ComicInfo.xml');

 const flat=plain(path.join(lib,'flat.cbz'));
 comment(flat,{series:'Hellboy',number:2,publisher:'Dark Horse Comics',publicationYear:1994});
 assert.deepEqual((await extract(flat)).meta,{series:'Hellboy',issue:'2',publisher:'Dark Horse Comics',date:'1994'});
 const bad=plain(path.join(lib,'bad.cbz'));comment(bad,'not json');
 assert.deepEqual(await extract(bad),{meta:{},source:''});
});

test('known publisher folders fill only otherwise missing publishers',async()=>{
 const parent=plain(path.join(lib,'Image','Saga 001.cbz'));
 const grand=plain(path.join(lib,'Marvel','X-Men','X-Men 001.cbz'));
 const unknown=plain(path.join(lib,'New Folder','Unknown 001.cbz'));
 const filename=plain(path.join(lib,'Image','Batman 001 (DC) (2016).cbz'));
 const embedded=path.join(lib,'Image','Superman 001.cbz');
 comic(embedded,{series:'Superman',issue:'1',publisher:'DC Comics'});
 const saved=plain(path.join(lib,'DC','Hellboy 001.cbz'));
 let v=await host.call('scan',{paths:[saved]});
 await host.call('edit',{id:v.rows[0].id,meta:Object.assign({},v.rows[0].meta,{publisher:'Dark Horse Comics'})});
 const saved2=plain(path.join(lib,'DC','Hellboy 002.cbz'));
 v=await host.call('scan',{root:lib});
 const get=p=>v.rows.find(r=>r.path===p);
 assert.equal(get(parent).meta.publisher,'Image Comics');assert.equal(get(parent).source,'Folder');
 assert.equal(get(grand).meta.publisher,'Marvel Comics');
 assert.equal(get(unknown).meta.publisher,'');
 assert.equal(get(filename).meta.publisher,'DC Comics');
 assert.equal(get(embedded).meta.publisher,'DC Comics');
 assert.equal(get(saved2).meta.publisher,'Dark Horse Comics');
});

test('selection is scoped to each of the five status tabs',()=>{
 const rows=[
  {id:1,status:'Ready',name:'A',meta:{}},{id:2,status:'Ready',name:'B',meta:{}},
  {id:3,status:'Missing Publisher',name:'C',meta:{}},{id:4,status:'Missing Date',name:'D',meta:{}},
  {id:5,status:'Conflict',name:'E',meta:{}},{id:6,status:'Conflict',name:'F',meta:{}},
  {id:7,status:'Unchanged',name:'G',meta:{}},{id:8,status:'Unchanged',name:'H',meta:{}}
 ];
 const tabs={ready:[1,2],missing:[3,4],conflict:[5,6],unchanged:[7,8]};
 const selected=new Set();
 const ids=()=>[...selected].sort((a,b)=>a-b);
 for(const [tab,expected] of Object.entries(tabs)) {
  selected.clear();
  const outside=rows.filter(r=>!expected.includes(r.id)).map(r=>r.id);
  outside.forEach(id=>selected.add(id));
  C.setSelection(rows,selected,tab,'',true);
  assert.deepEqual(ids(),[1,2,3,4,5,6,7,8]);
  assert.deepEqual(C.selectedRows(rows,selected,tab).map(r=>r.id),expected);
  C.setSelection(rows,selected,tab,'',false,expected[0]);
  assert.deepEqual(C.selectedRows(rows,selected,tab).map(r=>r.id),[expected[1]]);
  C.setSelection(rows,selected,tab,'',false,outside[0]);
  assert.ok(selected.has(outside[0]));
  C.setSelection(rows,selected,tab,'',false);
  assert.deepEqual(ids(),outside);
 }
 C.setSelection(rows,selected,'all','',true);
 assert.deepEqual(C.selectedRows(rows,selected,'all').map(r=>r.id),[1,2,3,4,5,6,7,8]);
 C.setSelection(rows,selected,'all','',false);
 assert.equal(selected.size,0);
 C.setSelection(rows,selected,'ready','A',true);
 assert.deepEqual(ids(),[1]);
});
