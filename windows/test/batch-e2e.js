'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const {net}=require('electron');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports=async(win,{app,host})=>{
 const result={errors:[],checks:[]};
 const ev=e=>win.webContents.executeJavaScript(e,true);
 const until=async(e,ms=30000)=>{const t=Date.now();while(Date.now()-t<ms){if(await ev(e))return;await sleep(100);}throw new Error('Timeout: '+e);};
 const click=async sel=>{await ev('document.querySelector('+JSON.stringify(sel)+').click();1');await sleep(100);};
 const original=net.fetch;
 const mock=require('./batch-mock')();
 win.webContents.on('console-message',e=>{if(e.level==='error'||e.level===3)result.errors.push(e.message);});
 try{
  await sleep(700);await until('!busy');
  await click('[data-a=pick]');await until('!busy&&S.rows.length===5');
  const before=await ev('S.rows.map(r=>({id:r.id,name:r.name,meta:r.meta,source:r.source}))');
  await ev("selected=new Set();render();1");
  for(const r of before.slice(0,4))await click('[data-select="'+r.id+'"]');
  assert.equal(await ev("document.querySelector('[data-a=batch]').textContent"),'Batch Fix Match (4)');
  assert.ok(await ev("document.querySelector('[data-a=batch]').classList.contains('primary')"));
  result.checks.push('Selected four comics and opened prominent Batch Fix Match button');
  await click('[data-a=batch]');
  assert.equal(await ev("document.querySelector('#bQuery').value"),'Saga');
  assert.match(await ev("document.querySelector('.dialoghead').innerText"),/Fixing 4 selected comics/);
  assert.equal(await ev("document.querySelector('#bUse_publisher').checked"),true);
  assert.equal(await ev("document.querySelector('#bUse_series').checked"),false);

  if(process.env.CR_MOCK_SEARCH)net.fetch=mock.fetch;
  await click('[data-a=batchSearch]');await until('!draft.working');
  if(!await ev('draft.results.length')) {
   net.fetch=mock.fetch;
   await click('[data-a=batchSearch]');await until('!draft.working');
  }
  assert.ok(await ev('draft.results.length>0'));
  const idx=await ev("draft.results.findIndex(r=>r.meta.series==='Saga'&&r.meta.publisher==='Image Comics')");
  assert.ok(idx>=0);
  await click('[data-batch-match="'+idx+'"]');
  assert.equal(await ev("document.querySelector('#b_publisher').value"),'Image Comics');
  assert.equal(await ev("document.querySelector('#bUse_series').checked"),true);
  await click('#bUse_series');
  assert.equal(await ev("document.querySelector('#bUse_series').checked"),false);
  await click('#bUse_series');
  assert.ok(await ev("document.querySelectorAll('.batch-preview-item').length>=3"));
  assert.match(await ev("document.querySelector('#batchPreview').innerText"),/Saga - 001 \(Image Comics\) - 2012-03-14\.cbz/);
  await sleep(600);
  const img=await win.webContents.capturePage();
  fs.writeFileSync(path.join(process.env.CR_SHOTS_DIR,'04-batch-fix-match.png'),img.toPNG());
  result.screenshotSource=await ev('draft.chosen.source');
  const source=result.screenshotSource;
  await click('[data-a=saveBatch]');await until('!modal');
  let after=await ev('S.rows.map(r=>({id:r.id,name:r.name,meta:r.meta,source:r.source,status:r.status}))');
  for(let i=0;i<4;i++) {
   assert.equal(after[i].meta.publisher,'Image Comics');assert.equal(after[i].meta.series,'Saga');
   assert.equal(after[i].meta.issue,before[i].meta.issue);assert.equal(after[i].meta.date,before[i].meta.date);
   assert.equal(after[i].source,source);assert.equal(after[i].status,'Ready');
   assert.ok(fs.existsSync(path.join(process.env.CR_PICK,before[i].name)));
  }
  assert.deepEqual(after[4].meta,before[4].meta);
  result.checks.push('Online match applied publisher and series, preserving individual issues and dates');

  await click('[data-a=batch]');
  await click('[data-pub="Dark Horse Comics"]');
  assert.match(await ev("document.querySelector('#batchPreview').innerText"),/Dark Horse Comics/);
  await click('[data-a=saveBatch]');await until('!modal');
  assert.ok(await ev("S.rows.slice(0,4).every(r=>r.meta.publisher==='Dark Horse Comics'&&r.source==='Manual')"));
  result.checks.push('Publisher quick-pick applied a manual correction');

  net.fetch=mock.fetch;
  await host.call('saveSettings',{comicVineKey:'test-key'});
  await ev("H.call('state').then(v=>{accept(v);render();});1");await sleep(150);
  await click('[data-a=batch]');
  await click('[data-a=batchSearch]');await until('!draft.working');
  await click('[data-batch-match="0"]');
  await click('#bUse_series');
  assert.equal(await ev("document.querySelector('#bRefetch').checked"),true);
  await click('#bRefetch');
  assert.equal(await ev("document.querySelector('#bRefetch').checked"),false);
  await click('#bRefetch');await until('!draft.working');
  assert.match(await ev("document.querySelector('#batchPreview').innerText"),/2012-04-11/);
  await click('[data-a=saveBatch]');await until('!modal');
  after=await ev('S.rows.map(r=>({meta:r.meta,source:r.source}))');
  assert.deepEqual(after.slice(0,4).map(r=>r.meta.date),['2012-03-14','2012-04-11','2012-05-09','2012-06']);
  assert.ok(after.slice(0,4).every(r=>r.source==='ComicVine'&&r.meta.publisher==='Image Comics'));
  result.checks.push('Comic Vine re-fetched individual issue dates');
  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 net.fetch=original;
 fs.writeFileSync('/tmp/comic-batch-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
