'use strict';
const {test,beforeEach,afterEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path'),zlib=require('zlib');
const C=require('../app/renderer/core');
const {extract,readZip}=require('../app/archive');
const {writeComicInfo}=require('../app/comicinfo-writer');
const {createHost}=require('../app/host');
const {createLookup,parseGcdHtml}=require('../app/lookup');
const {zip,comic}=require('./fixtures');

let tmp,lib,data;
beforeEach(()=>{
 tmp=fs.mkdtempSync(path.join(os.tmpdir(),'comic-v113-'));
 lib=path.join(tmp,'_Unknown Date');data=path.join(tmp,'data');fs.mkdirSync(lib);
});
afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
const settings=Object.assign({},C.DEFAULTS,{comicVineKey:'test-key'});
const json=body=>({ok:true,status:200,json:async()=>body});
const cv=results=>json({status_code:1,results});
const vol=(id,name,publisher,count,start='1938')=>({id,name,start_year:start,publisher:publisher?{name:publisher}:null,count_of_issues:count});
const iss=(v,n,date='1948-09-01')=>({id:v*10000+Number(n),issue_number:String(n),name:'Story '+n,cover_date:date,store_date:date,volume:{id:v}});

function service(opts={}) {
 const calls=[];
 const volumes=opts.volumes||[vol(1,'Action Comics','DC Comics',904)];
 async function fetch(url,init={}) {
  const u=new URL(url);calls.push({u,init});
  if(opts.override){const r=await opts.override(u,init,calls);if(r)return r;}
  if(u.hostname==='comicvine.gamespot.com') {
   if(u.pathname.includes('/volumes/')||u.pathname.includes('/search/'))return cv(volumes);
   const filter=u.searchParams.get('filter')||'';
   const parts=Object.fromEntries(filter.split(',').map(x=>{const i=x.indexOf(':');return [x.slice(0,i),x.slice(i+1)];}));
   const ids=(parts.volume||'').split('|').map(Number);
   let all=[];
   for(const v of volumes)if(ids.includes(v.id)) {
    const max=Math.min(v.count_of_issues||0,opts.max||150);
    for(let n=1;n<=max;n++) {
     if(parts.issue_number&&!parts.issue_number.split('|').includes(String(n)))continue;
     all.push(iss(v.id,n,opts.noDate?'':'1948-09-01'));
    }
   }
   const offset=+(u.searchParams.get('offset')||0);
   return cv(all.slice(offset,offset+100));
  }
  if(u.hostname==='www.comics.org') {
   if(u.pathname.includes('/series/name/'))return json({results:[{api_url:'https://www.comics.org/api/series/97/?format=json',name:'Action Comics',country:'us',language:'en',year_began:1938,year_ended:2011,active_issues:Array(150).fill('x'),publisher:'https://www.comics.org/api/publisher/54/?format=json',notes:'large unused notes'}],next:null});
   if(u.pathname.includes('/publisher/'))return json({name:'DC'});
   if(u.pathname.includes('/overview/'))return json({results:Array.from({length:150},(_,i)=>({issue_id:i+1,number:String(i+1),descriptor:String(i+1),key_date:'1948-11-00',on_sale_date:'1948-09-15',longest_story:{title:'GCD story '+(i+1),synopsis:'unused'}})),next:null});
  }
  if(u.hostname==='metron.cloud')return {ok:false,status:401,json:async()=>({})};
  if(u.hostname==='en.wikipedia.org')return json({query:{pages:{}}});
  if(u.hostname==='openlibrary.org')return json({docs:[]});
  throw new Error('Unexpected '+u.hostname);
 }
 return {fetch,calls};
}
function files(count,series='Action Comics') {
 for(let i=1;i<=count;i++)fs.writeFileSync(path.join(lib,series+' '+String(i).padStart(3,'0')+'.cbr'),'comic');
}
function make(svc,extra={}){return createHost(Object.assign({dataDir:data,fetch:svc.fetch,paceMs:0,retryMs:0},extra));}

test('large folder lookup batches Comic Vine requests by series and reports progress',async()=>{
 files(130);
 fs.writeFileSync(path.join(lib,'ACTION-COMICS 131.cbr'),'comic');
 const svc=service({volumes:[vol(1,'Action Comics','DC Comics',904)]});
 const events=[];
 const h=make(svc,{progress:p=>events.push(p)});
 await h.call('saveSettings',{comicVineKey:'test-key'});
 let v=await h.call('scan',{root:lib});
 // The mock series contains 150 issues.
 v=await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.equal(v.matched,131);
 assert.ok(v.rows.every(r=>r.meta.date==='1948-09-01'&&r.meta.publisher==='DC Comics'));
 const count=p=>svc.calls.filter(c=>c.u.hostname==='comicvine.gamespot.com'&&c.u.pathname.includes(p)).length;
 assert.equal(count('/volumes/'),1);
 assert.equal(count('/search/'),1);
 assert.equal(count('/issues/'),2);
 assert.equal(svc.calls.length,4);
 const lp=events.filter(e=>e.type==='lookup');
 assert.equal(lp[lp.length-1].current,131);
 assert.equal(lp[lp.length-1].total,131);
});

test('small series batches request several issue numbers together',async()=>{
 files(3);
 const svc=service();const h=make(svc);
 await h.call('saveSettings',{comicVineKey:'test-key'});
 const v=await h.call('scan',{root:lib});
 const r=await h.call('lookup',{ids:v.rows.map(x=>x.id)});
 assert.equal(r.matched,3);
 const requests=svc.calls.filter(c=>c.u.pathname.includes('/issues/'));
 assert.equal(requests.length,1);
 assert.equal(requests[0].u.searchParams.get('filter'),'volume:1,issue_number:1|2|3');
});

test('folder issue range rules out short reboots when filenames have no year',async()=>{
 files(1);
 fs.writeFileSync(path.join(lib,'Action Comics 126.cbr'),'comic');
 const reboot=vol(2,'Action Comics','DC Comics',52,'2011');
 const original=vol(1,'Action Comics','DC Comics',904,'1938');
 const svc=service({volumes:[reboot,original]});
 const h=make(svc);
 await h.call('saveSettings',{comicVineKey:'test-key'});
 const v=await h.call('scan',{root:lib});
 const first=v.rows.find(r=>r.meta.issue==='001');
 const r=await h.call('lookup',{ids:[first.id]});
 const row=r.rows.find(x=>x.id===first.id);
 assert.equal(row.meta.date,'1948-09-01');
 const requests=svc.calls.filter(c=>c.u.pathname.includes('/issues/'));
 assert.ok(requests[0].u.searchParams.get('filter').startsWith('volume:1|2'));
 const search=await h.call('search',{id:first.id});
 assert.equal(search.results[0].volumeId,1);
 assert.ok(search.results.find(x=>x.volumeId===2).score<90);

 const l=createLookup(svc.fetch);
 const without=await l.search({series:'Action Comics',issue:'1'},settings);
 const rebootOnly=without.results.find(x=>x.volumeId===2).score;
 const withRange=await l.search({series:'Action Comics',issue:'1',seriesMaxIssue:126},settings);
 assert.equal(withRange.results.find(x=>x.volumeId===2).score,rebootOnly-100);
});

for(const status of [420,429])test('Comic Vine HTTP '+status+' retries once and then succeeds',async()=>{
 let failed=false;const waits=[],notices=[];
 const svc=service({override:u=>{
  if(u.hostname==='comicvine.gamespot.com'&&u.pathname.includes('/issues/')&&!failed){failed=true;return {ok:false,status,json:async()=>({})};}
 }});
 const l=createLookup(svc.fetch,{sleep:async ms=>waits.push(ms),retryMs:25});
 l.begin({notify:n=>notices.push(n)});
 const r=await l.search({series:'Action Comics',issue:'2'},settings);
 assert.equal(r.results[0].source,'ComicVine');
 assert.deepEqual(waits,[25]);
 assert.ok(notices.some(n=>/rate limit/i.test(n)));
 assert.equal(svc.calls.filter(c=>c.u.pathname.includes('/issues/')).length,2);
});

test('persistent Comic Vine rate limit switches the batch to secondary sources',async()=>{
 files(8);
 const svc=service({override:u=>u.hostname==='comicvine.gamespot.com'?{ok:false,status:429,json:async()=>({})}:null});
 const h=make(svc);
 await h.call('saveSettings',{comicVineKey:'test-key'});
 let v=await h.call('scan',{root:lib});
 v=await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.equal(v.matched,8);
 assert.ok(v.rows.every(r=>r.source==='GCD'&&r.meta.date==='1948-09-15'));
 assert.ok(v.lookupErrors.some(e=>/Comic Vine rate limit/.test(e)));
 assert.ok(svc.calls.filter(c=>c.u.hostname==='comicvine.gamespot.com').length<=4);
 assert.equal(svc.calls.filter(c=>c.u.pathname.includes('/overview/')).length,1);
});

test('GCD fills missing Comic Vine dates and titles without replacing primary fields',async()=>{
 const svc=service({override:u=>{
  if(u.hostname==='comicvine.gamespot.com'&&u.pathname.includes('/issues/'))
   return cv([{id:5,issue_number:'126',name:'',cover_date:null,store_date:null,volume:{id:1}}]);
 }});
 const l=createLookup(svc.fetch);
 const r=await l.search({series:'Action Comics',issue:'126'},settings);
 assert.equal(r.results[0].source,'ComicVine + GCD');
 assert.equal(r.results[0].meta.publisher,'DC Comics');
 assert.equal(r.results[0].meta.date,'1948-09-15');
 assert.equal(r.results[0].meta.title,'GCD story 126');
 const cover=await l.search({series:'Action Comics',issue:'126'},Object.assign({},settings,{dateSource:'cover_date'}));
 assert.equal(cover.results[0].meta.date,'1948-11');
});

test('Metron uses optional credentials and Wikipedia fills remaining publisher gaps',async()=>{
 const svc=service({override:u=>{
  if(u.hostname==='www.comics.org')return {ok:false,status:503,json:async()=>({})};
  if(u.hostname==='metron.cloud'&&u.pathname==='/api/series/')return json({results:[{id:7,series:'Action Comics (1938)',year_began:1938,issue_count:904,publisher:{name:'DC'}}],next:null});
  if(u.hostname==='metron.cloud'&&u.pathname==='/api/issue/')return json({results:[{id:8,series:{id:7,name:'Action Comics'},number:'3',cover_date:'1938-08-01',store_date:'1938-06-01'}],next:null});
 }});
 const l=createLookup(svc.fetch);
 const r=await l.search({series:'Action Comics',issue:'3'},Object.assign({},C.DEFAULTS,{metronUser:'reader',metronPassword:'secret'}));
 assert.equal(r.results[0].source,'Metron');
 assert.equal(r.results[0].meta.date,'1938-06-01');
 assert.equal(svc.calls.find(c=>c.u.hostname==='metron.cloud').init.headers.Authorization,'Basic '+Buffer.from('reader:secret').toString('base64'));

 const wiki=service({volumes:[vol(1,'Action Comics','',904)],override:u=>{
  if(u.hostname==='www.comics.org')throw new Error('offline');
  if(u.hostname==='en.wikipedia.org')return json({query:{pages:{1:{title:'Action Comics',revisions:[{slots:{main:{'*':'{{Infobox comic book title\n| title = Action Comics\n| publisher = [[DC Comics]]\n| date = June 1938\n}}'}}}]}}}});
 }});
 const w=await createLookup(wiki.fetch).search({series:'Action Comics',issue:'4'},settings);
 assert.equal(w.results[0].source,'ComicVine + Wikipedia');
 assert.equal(w.results[0].meta.publisher,'DC Comics');
 assert.equal(w.results[0].meta.date,'1948-09-01');
});

test('GCD HTML parser reads series results and unavailable sources fail gracefully',async()=>{
 const parsed=parseGcdHtml('<table><tr><td><a href="/series/97/">Action Comics (1938 series)</a></td><td>DC Comics</td></tr></table>');
 assert.equal(parsed.results[0].name,'Action Comics');
 assert.equal(parsed.results[0].publisher,'DC Comics');
 const l=createLookup(async()=>{throw new Error('offline');});
 const r=await l.search({series:'Action Comics',issue:'2'},settings);
 assert.deepEqual(r.results,[]);
 assert.ok(r.errors.length);
});

test('lookup cache persists compact data, can be disabled, and can be cleared',async()=>{
 files(2);
 const svc=service();let h=make(svc);
 let v=await h.call('state');
 assert.equal(v.settings.saveLookupCache,true);
 assert.equal(v.settings.writeComicInfo,false);
 assert.equal(v.lookupCache.bytes,0);
 await h.call('saveSettings',{comicVineKey:'private-test-key'});
 v=await h.call('scan',{root:lib});
 v=await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 const cache=path.join(data,'lookup-cache.json');
 const saved=fs.readFileSync(cache,'utf8');
 assert.ok(saved.length>0);
 assert.equal(v.lookupCache.bytes,fs.statSync(cache).size);
 assert.ok(!saved.includes('private-test-key'));
 assert.ok(!saved.includes('api_key'));

 const before=svc.calls.length;
 h=make(svc);
 v=await h.call('scan',{root:lib});
 v=await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.equal(v.matched,2);
 assert.equal(svc.calls.length,before);

 v=await h.call('saveSettings',{saveLookupCache:false});
 assert.equal(fs.existsSync(cache),false);
 assert.equal(v.lookupCache.bytes,0);
 v=await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.equal(svc.calls.length,before);
 assert.equal(fs.existsSync(cache),false);

 h=make(svc);
 v=await h.call('scan',{root:lib});
 await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.ok(svc.calls.length>before);
 assert.equal(fs.existsSync(cache),false);

 v=await h.call('saveSettings',{saveLookupCache:true});
 assert.ok(v.lookupCache.bytes>0);
 v=await h.call('clearLookupCache');
 assert.equal(v.lookupCache.bytes,0);
 assert.equal(fs.existsSync(cache),false);
 const cleared=svc.calls.length;
 await h.call('lookup',{ids:v.rows.map(r=>r.id)});
 assert.ok(svc.calls.length>cleared);
});

test('scanner and release tags are removed while years and publishers remain',()=>{
 const cases=[
  ['Action Comics 126 (c2c 52pg).cbr','Action Comics','126','',''],
  ['Action Comics 126 (c2c) (1948) (DC Comics).cbz','Action Comics','126','1948','DC Comics'],
  ['Action Comics 126 [c2c] (2 covers).cbz','Action Comics','126','',''],
  ['Saga 003 (of 6) (2012) (Image Comics).cbz','Saga','003','2012','Image Comics'],
  ['Saga 003 (52pg) (Digital-Empire).cbz','Saga','003','',''],
  ['Saga - 003 (Minutemen-DCP) (Marvel Comics) - 2012-03-14.cbz','Saga','003','2012-03-14','Marvel Comics'],
  ['Saga 003 (Zone-Empire) [Digital] (2012).cbz','Saga','003','2012',''],
  ['Saga 003 {2 covers} (of 6).cbz','Saga','003','',''],
  ['Cover Story 004 (2010).cbz','Cover Story','004','2010',''],
  ['Batman - 001 (DC Comics) - 2016-06-15 (c2c).cbz','Batman','001','2016-06-15','DC Comics']
 ];
 for(const [name,series,issue,date,publisher] of cases) {
  const p=C.parseFilename(name);
  assert.deepEqual([p.series,p.issue,p.date,p.publisher],[series,issue,date,publisher],name);
  assert.equal(p.title,'',name);
 }
});

function unzip(file) {
 const b=fs.readFileSync(file);let e=b.length-22;
 while(e>=0&&b.readUInt32LE(e)!==0x06054b50)e--;
 assert.ok(e>=0);
 const count=b.readUInt16LE(e+10);let p=b.readUInt32LE(e+16);
 const out={};
 for(let i=0;i<count;i++) {
  assert.equal(b.readUInt32LE(p),0x02014b50);
  const method=b.readUInt16LE(p+10),cs=b.readUInt32LE(p+20),nl=b.readUInt16LE(p+28),xl=b.readUInt16LE(p+30),cl=b.readUInt16LE(p+32),off=b.readUInt32LE(p+42);
  const name=b.subarray(p+46,p+46+nl).toString();
  const start=off+30+b.readUInt16LE(off+26)+b.readUInt16LE(off+28);
  const raw=b.subarray(start,start+cs);
  out[name]=(method===8?zlib.inflateRawSync(raw):raw).toString();
  p+=46+nl+xl+cl;
 }
 return {entries:out,comment:b.subarray(e+22,e+22+b.readUInt16LE(e+20)).toString()};
}

test('ComicInfo.xml is added and updated safely while preserving other CBZ contents',async()=>{
 const f=path.join(lib,'Action Comics 126.cbz');
 zip(f,{'001.jpg':'first page','folder/002.jpg':'second page'},true);
 const b=fs.readFileSync(f),comment=Buffer.from('original archive comment');
 b.writeUInt16LE(comment.length,b.length-2);fs.writeFileSync(f,Buffer.concat([b,comment]));
 const meta={series:'Action Comics',issue:'126',publisher:'DC Comics',date:'1948-09-15',title:'Superman & Lois <3',volume:''};
 assert.equal(writeComicInfo(f,meta).written,true);
 let z=unzip(f);
 assert.equal(z.entries['001.jpg'],'first page');
 assert.equal(z.entries['folder/002.jpg'],'second page');
 assert.equal(z.comment,'original archive comment');
 assert.deepEqual((await extract(f)).meta,{series:'Action Comics',issue:'126',title:'Superman & Lois <3',publisher:'DC Comics',date:'1948-09-15'});

 const g=path.join(lib,'existing.cbz');
 zip(g,{'ComicInfo.xml':'<?xml version="1.0"?><ComicInfo><Series>Old</Series><Writer>Jerry Siegel</Writer><Year>1940</Year><Month>2</Month><Day>3</Day><Pages><Page Image="0"/></Pages></ComicInfo>','001.jpg':'page'});
 writeComicInfo(g,{series:'New',issue:'2',date:'1948'});
 z=unzip(g);
 assert.equal(Object.keys(z.entries).filter(n=>n==='ComicInfo.xml').length,1);
 assert.match(z.entries['ComicInfo.xml'],/<Writer>Jerry Siegel<\/Writer>/);
 assert.match(z.entries['ComicInfo.xml'],/<Pages><Page Image="0"\/><\/Pages>/);
 assert.equal((await extract(g)).meta.date,'1948');
 assert.equal(z.entries['001.jpg'],'page');

 const bad=path.join(lib,'bad.cbz');fs.writeFileSync(bad,'not a zip');
 assert.throws(()=>writeComicInfo(bad,meta));
 assert.equal(fs.readFileSync(bad,'utf8'),'not a zip');
 assert.deepEqual(fs.readdirSync(lib).filter(n=>n.endsWith('.tmp')),[]);
});

test('rename writes CBZ metadata only when enabled, skips other formats, and supports undo',async()=>{
 const a=path.join(lib,'Saga 001 (Image) (2012).cbz');
 const b=path.join(lib,'Saga 002 (Image) (2012).cbr');
 const c=path.join(lib,'Saga 003 (Image) (2012).cbz');
 zip(a,{'001.txt':'a'});fs.writeFileSync(b,'cbr');fs.writeFileSync(c,'broken');
 const h=createHost({dataDir:data});
 let v=await h.call('scan',{root:lib});
 const before=fs.readFileSync(a);
 v=await h.call('rename',{ids:[v.rows[0].id]});
 assert.deepEqual(fs.readFileSync(v.rows[0].path),before);
 await h.call('undo');
 await h.call('saveSettings',{writeComicInfo:true});
 v=await h.call('scan',{root:lib});
 v=await h.call('rename',{ids:v.rows.map(r=>r.id)});
 assert.equal(v.renamed,3);
 assert.equal(v.metadataWritten,1);
 assert.equal(v.metadataWarnings.length,1);
 assert.equal(readZip(v.rows[0].path).xml.includes('<Publisher>Image Comics</Publisher>'),true);
 assert.equal(fs.readFileSync(v.rows[1].path,'utf8'),'cbr');
 assert.equal(fs.readFileSync(v.rows[2].path,'utf8'),'broken');
 const undone=await h.call('undo');
 assert.equal(undone.restored,3);
 assert.ok(fs.existsSync(a));
});
