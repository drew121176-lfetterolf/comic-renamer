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
beforeEach(()=>{tmp=fs.mkdtempSync(path.join(os.tmpdir(),'comic-renamer-'));lib=path.join(tmp,'Comics');data=path.join(tmp,'data');fs.mkdirSync(lib);host=createHost({dataDir:data,fetch:async()=>{throw new Error('offline');}});});
afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
const file=n=>path.join(lib,n);
const batman={series:'Batman',issue:'1',volume:'3',title:'I Am Gotham',publisher:'DC Comics',date:'2016-06-15'};

test('extracts ComicInfo.xml from real deflated and stored CBZ archives',async()=>{
 comic(file('unknown.cbz'),batman);
 const e=await extract(file('unknown.cbz'));
 assert.equal(e.source,'ComicInfo.xml');assert.deepEqual(e.meta,batman);
 assert.equal(C.render(e.meta),'Batman - 001 (DC Comics) - 2016-06-15.cbz');
 zip(file('stored.cbz'),{'nested/comicinfo.xml':'<ComicInfo><Series>Black &amp; White</Series><Number>0</Number><Year>2020</Year><Month>2</Month></ComicInfo>'},true);
 assert.deepEqual((await extract(file('stored.cbz'))).meta,{series:'Black & White',issue:'0',date:'2020-02'});
});
test('supports partial dates and gracefully falls back for unavailable CBR tools',async()=>{
 assert.equal(C.parseComicInfo('<ComicInfo><Year>1994</Year></ComicInfo>').date,'1994');
 assert.equal(C.parseComicInfo('<ComicInfo><Year>1994</Year><Month>3</Month></ComicInfo>').date,'1994-03');
 assert.equal(C.parseComicInfo('<ComicInfo><Year>2021</Year><Month>2</Month><Day>30</Day></ComicInfo>').date,'2021-02');
 fs.writeFileSync(file('Saga 001 (Image) (2012).cbr'),'Rar!\x1a\x07\x00');
 assert.deepEqual((await extract(file('Saga 001 (Image) (2012).cbr'),{commands:['comic-renamer-nonexistent-tool']})).meta,{});
 fs.writeFileSync(file('broken.cbz'),'broken');
 assert.ok((await extract(file('broken.cbz'))).warning);
});
test('parses messy digital and scene filenames',()=>{
 let p=C.parseFilename('Batman v3 001 (2016) (Digital) (Zone-Empire).cbz');
 assert.deepEqual(p,{series:'Batman',issue:'001',volume:'3',publisher:'',date:'2016',title:''});
 p=C.parseFilename('Amazing.Spider-Man.#014.(Marvel.Comics).(2022-11-23).cbr');
 assert.equal(p.series,'Amazing Spider-Man');assert.equal(p.issue,'014');assert.equal(p.publisher,'Marvel Comics');assert.equal(p.date,'2022-11-23');
 p=C.parseFilename('Saga_054_(Image)_2018-07-25.cbz');
 assert.equal(C.render(p),'Saga - 054 (Image Comics) - 2018-07-25.cbz');
 p=C.parseFilename('X-Men Annual 002 (1994).cbz');
 assert.equal(C.render(p),'X-Men - Annual 002 - 1994.cbz');
 p=C.parseFilename('[DCP] Hellboy 003 (c2c) (Minutemen-DCP) (1994).cbz');
 assert.equal(C.render(p),'Hellboy - 003 - 1994.cbz');
 p=C.parseFilename('Batman - 001 (DC Comics) - 2016-06-15.cbz');
 assert.equal(C.render(p),'Batman - 001 (DC Comics) - 2016-06-15.cbz');
});
test('formats decimal issues, annuals, trades, one-shots and missing fields',()=>{
 assert.equal(C.formatIssue('1.5'),'001.5');
 assert.equal(C.formatIssue('Annual 2'),'Annual 002');
 assert.equal(C.formatIssue('0'),'000');
 assert.equal(C.formatIssue('1',2),'01');
 assert.equal(C.render(C.parseFilename('Saga TPB 001 (Image Comics) (2012).cbz')),'Saga - TPB 001 (Image Comics) - 2012.cbz');
 assert.equal(C.render(C.parseFilename('Hellboy One-Shot (1994).pdf'),{},'.pdf'),'Hellboy - 1994.pdf');
 assert.equal(C.render({series:'Watchmen',publisher:'DC Comics',date:'1987'}),'Watchmen (DC Comics) - 1987.cbz');
 assert.equal(C.render({series:'Watchmen'}),'Watchmen.cbz');
 assert.equal(C.render({series:'Batman',issue:'1'}),'Batman - 001.cbz');
 assert.equal(C.render({series:'Batman',date:'2016'}),'Batman - 2016.cbz');
 assert.equal(C.render(batman,{dateFormat:'YYYY'}),'Batman - 001 (DC Comics) - 2016.cbz');
 assert.equal(C.render(batman,{template:'{publisher} - {series} - Vol {volume} - {issue} - {title} - {year}'}),'DC Comics - Batman - Vol 3 - 001 - I Am Gotham - 2016.cbz');
});
test('sanitizes Windows-invalid characters and reserved names',()=>{
 const n=C.render({series:'Batman: Dark / Knight?*',issue:'1',publisher:'A<B>|"C',date:'2016'});
 assert.ok(!/[<>:"/\\|?*]/.test(n),n);
 assert.equal(C.render({series:'CON'}),' _CON.cbz'.trim());
 assert.equal(C.render({series:'Comic... '}),'Comic.cbz');
});
test('scans recursively, previews without changes, renames actual files and persists undo',async()=>{
 comic(file('Batman v3 001 (2016) (Digital).cbz'),batman);
 fs.mkdirSync(file('nested'));
 for(const ext of ['cbr','cb7','cbt','pdf','epub'])fs.writeFileSync(path.join(lib,'nested','Saga '+({'cbr':1,'cb7':2,'cbt':3,'pdf':4,'epub':5}[ext])+' (Image) (2012).'+ext),'content '+ext);
 fs.writeFileSync(file('ignore.txt'),'ignore');
 const before=fs.readFileSync(file('Batman v3 001 (2016) (Digital).cbz'));
 let v=await host.call('scan',{root:lib});
 assert.equal(v.rows.length,6);assert.ok(fs.existsSync(file('Batman v3 001 (2016) (Digital).cbz')));
 const original=v.rows.map(r=>r.path).sort();
 v=await host.call('rename',{ids:v.rows.map(r=>r.id)});
 assert.equal(v.renamed,6);assert.deepEqual(v.errors,[]);
 assert.deepEqual(fs.readFileSync(file('Batman - 001 (DC Comics) - 2016-06-15.cbz')),before);
 assert.ok(v.rows.every(r=>r.status==='Unchanged'));
 const reopened=createHost({dataDir:data});
 v=await reopened.call('undo');assert.equal(v.restored,6);
 assert.deepEqual(v.rows,[]);
 for(const p of original)assert.ok(fs.existsSync(p),p);
 await host.call('saveSettings',{recursive:false});
 v=await host.call('scan',{root:lib});assert.equal(v.rows.length,1);
});
test('never overwrites existing files, duplicate targets, or undo conflicts',async()=>{
 comic(file('a.cbz'),batman);
 const target=file('Batman - 001 (DC Comics) - 2016-06-15.cbz');
 fs.writeFileSync(target,'existing');
 let v=await host.call('scan',{paths:[file('a.cbz')]});
 assert.equal(v.rows[0].status,'Conflict');
 v=await host.call('rename',{ids:[v.rows[0].id]});assert.equal(v.renamed,0);
 assert.equal(fs.readFileSync(target,'utf8'),'existing');
 fs.unlinkSync(target);
 comic(file('b.cbz'),batman);
 v=await host.call('scan',{root:lib});assert.ok(v.rows.every(r=>r.status==='Conflict'));
 fs.unlinkSync(file('b.cbz'));
 v=await host.call('scan',{root:lib});
 // A destination appearing after preview must still be protected.
 fs.writeFileSync(target,'late');
 v=await host.call('rename',{ids:[v.rows[0].id]});assert.equal(v.renamed,0);assert.equal(fs.readFileSync(target,'utf8'),'late');
 fs.unlinkSync(target);
 v=await host.call('rename',{ids:[v.rows[0].id]});assert.equal(v.renamed,1);
 fs.writeFileSync(file('a.cbz'),'new original');
 v=await host.call('undo');assert.equal(v.restored,0);assert.equal(v.errors.length,1);assert.equal(v.canUndo,true);
 assert.equal(fs.readFileSync(file('a.cbz'),'utf8'),'new original');
 fs.unlinkSync(file('a.cbz'));
 v=await host.call('undo');assert.equal(v.restored,1);
});
test('manual and batch edits persist and preserve individual issue numbers',async()=>{
 fs.writeFileSync(file('One 001.cbz'),'1');fs.writeFileSync(file('Two 002.cbz'),'2');
 let v=await host.call('scan',{root:lib});
 v=await host.call('batch',{ids:v.rows.map(r=>r.id),changes:{series:'Saga',publisher:'Image Comics'}});
 assert.deepEqual(v.rows.map(r=>r.meta.issue),['001','002']);
 v=await host.call('edit',{id:v.rows[0].id,meta:Object.assign({},v.rows[0].meta,{date:'2012-03-14'})});
 v=await host.call('scan',{root:lib});assert.equal(v.rows[0].source,'Manual');assert.equal(v.rows[0].meta.date,'2012-03-14');
 await assert.rejects(host.call('edit',{id:v.rows[0].id,meta:{series:'Saga',date:'2012-02-31'}}));
});
test('Comic Vine searches volumes and issues and prefers requested publication date',async()=>{
 const calls=[];
 const lookup=createLookup(async url=>{
  const u=new URL(url);calls.push(u);
  const results=u.pathname.includes('/search/')||u.pathname.includes('/volumes/')?[{id:10,name:'Batman',start_year:'2016',publisher:{name:'DC Comics'}}]:
   [{id:20,name:'I Am Gotham',issue_number:'1',cover_date:'2016-08-01',store_date:'2016-06-15',volume:{id:10}}];
  return {ok:true,json:async()=>({status_code:1,results})};
 });
 const settings=Object.assign({},C.DEFAULTS,{comicVineKey:'test-key'});
 let r=await lookup.search({series:'Batman',issue:'001',date:'2016'},settings);
 assert.equal(r.results[0].meta.date,'2016-06-15');assert.equal(r.results[0].meta.publisher,'DC Comics');
 assert.equal(calls.find(u=>u.pathname.includes('/issues/')).searchParams.get('filter'),'volume:10,issue_number:1');
 r=await lookup.search({series:'Batman',issue:'1'},Object.assign({},settings,{dateSource:'cover_date'}));
 assert.equal(r.results[0].meta.date,'2016-08-01');
});
test('key-free fallback returns Wikipedia and Open Library metadata',async()=>{
 const lookup=createLookup(async url=>{
  const u=new URL(url);
  const body=u.hostname==='en.wikipedia.org'?{query:{pages:{1:{title:'Saga (comics)',index:1,revisions:[{slots:{main:{'*':'{{Infobox comic book title\n| title = Saga\n| publisher = [[Image Comics]]\n| date = March 2012\n}}'}}}]}}}}:
   {docs:[{title:'Saga',publisher:['Image Comics'],first_publish_year:2012,subject:['Comic books']}]};
  return {ok:true,json:async()=>body};
 });
 const r=await lookup.search({series:'Saga',issue:'54',date:'2018'},C.DEFAULTS);
 assert.equal(r.results.length,2);assert.equal(r.results[0].meta.publisher,'Image Comics');assert.equal(r.results[0].meta.date,'2018');
});
