'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const {net}=require('electron');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports=async(win,{app,host})=>{
 const result={errors:[],checks:[]};
 const ev=e=>win.webContents.executeJavaScript(e,true);
 const until=async e=>{for(let i=0;i<150;i++){if(await ev(e))return;await sleep(100);}throw new Error('Timeout: '+e);};
 const click=async s=>{await ev('document.querySelector('+JSON.stringify(s)+').click();1');await sleep(80);};
 const tab=async t=>click('[data-filter="'+t+'"]');
 const ids=()=>ev('[...selected].sort((a,b)=>a-b)');
 const sorted=a=>[...a].sort((a,b)=>a-b);
 const text=a=>ev('document.querySelector('+JSON.stringify('[data-a="'+a+'"]')+').textContent');
 const close=()=>click('#modal .dialogfoot [data-a=close]');
 const original=net.fetch;
 win.webContents.on('console-message',e=>{if(e.level==='error'||e.level===3)result.errors.push(e.message);});
 try{
  await sleep(700);await until('!busy');
  await click('[data-a=pick]');await until('!busy&&S.rows.length===9');
  assert.match(await ev("document.querySelector('h1').textContent"),/v\d+\.\d+\.\d+/);
  assert.deepEqual(await ev("[...document.querySelectorAll('[data-filter]')].map(b=>b.dataset.filter)"),['all','ready','missing','conflict','unchanged']);
  const groups={};
  for(const t of ['all','ready','missing','conflict','unchanged'])groups[t]=sorted(await ev('C.tabRows(S.rows,'+JSON.stringify(t)+').map(r=>r.id)'));
  assert.deepEqual(Object.values(groups).map(g=>g.length),[9,3,2,2,2]);

  for(const t of ['ready','missing','conflict','unchanged']) {
   await tab('all');await click('[data-a=deselectScope]');
   const outside=groups.all.filter(id=>!groups[t].includes(id));
   await ev('selected=new Set('+JSON.stringify([outside[0]])+');render();1');
   await tab(t);
   await click('#selectAll');
   assert.deepEqual(await ids(),sorted([outside[0],...groups[t]]));
   await click('[data-select="'+groups[t][0]+'"]');
   assert.deepEqual(await ids(),sorted([outside[0],...groups[t].slice(1)]));
   assert.equal(await ev("document.querySelector('#selectAll').indeterminate"),true);
   await click('[data-select="'+groups[t][0]+'"]');
   assert.equal(await text('batch'),'Batch Fix Match ('+groups[t].length+')');
   assert.equal(await text('lookup'),'Look Up Online ('+groups[t].length+')');
   await click('[data-a=batch]');
   assert.deepEqual(sorted(await ev('draft.ids')),groups[t]);
   await close();

   const queries=[];
   net.fetch=async url=>{
    const u=new URL(url);const gcd=u.hostname==='www.comics.org'&&u.pathname.match(/^\/api\/series\/name\/(.+)\/$/);
    queries.push(gcd?decodeURIComponent(gcd[1]):u.searchParams.get('title')||u.searchParams.get('gsrsearch')||u.searchParams.get('name')||'');
    return {ok:true,json:async()=>u.hostname==='en.wikipedia.org'?{query:{pages:{}}}:{docs:[]}};
   };
   await click('[data-a=lookup]');await until('!busy');
   const expectedSeries=await ev('C.tabRows(S.rows,'+JSON.stringify(t)+').map(r=>r.meta.series)');
   assert.ok(queries.length>0);
   for(const q of queries)assert.ok(expectedSeries.some(s=>q===s||q===s+' comics'),t+': unexpected lookup '+q);

   const renameable=await ev('C.tabRows(S.rows,'+JSON.stringify(t)+').filter(r=>r.canRename&&selected.has(r.id)).map(r=>r.id)');
   assert.equal(await text('rename'),'Rename Selected ('+renameable.length+')');
   if(renameable.length) {
    await click('[data-a=rename]');
    assert.deepEqual(sorted(await ev('draft.ids')),sorted(renameable));
    await close();
   }
   await click('[data-a=deselectScope]');
   assert.deepEqual(await ids(),[outside[0]]);
   await click('[data-a=selectScope]');
   assert.deepEqual(await ids(),sorted([outside[0],...groups[t]]));
   await click('#selectAll');
   assert.deepEqual(await ids(),[outside[0]]);
   result.checks.push(t+' tab selection and batch actions are isolated');
  }

  await tab('all');await click('[data-a=deselectScope]');
  await tab('missing');await click('[data-select="'+groups.missing[0]+'"]');
  await tab('conflict');await click('[data-select="'+groups.conflict[0]+'"]');
  await tab('ready');await click('[data-a=selectScope]');
  await tab('missing');
  assert.equal(await text('batch'),'Batch Fix Match (1)');
  await tab('ready');
  assert.equal(await text('rename'),'Rename Selected (3)');
  await ev("document.querySelector('#toast').classList.add('hidden');1");
  await sleep(700);
  fs.writeFileSync(path.join(process.env.CR_SHOTS_DIR,'06-v112-tabs-selection.png'),(await win.webContents.capturePage()).toPNG());
  result.checks.push('Switching tabs preserves each tab selection');

  await tab('all');await click('#selectAll');
  assert.deepEqual(await ids(),groups.all);
  assert.equal(await text('batch'),'Batch Fix Match (9)');
  await click('[data-a=batch]');assert.deepEqual(sorted(await ev('draft.ids')),groups.all);await close();
  await click('#selectAll');assert.deepEqual(await ids(),[]);
  await click('[data-a=selectScope]');assert.deepEqual(await ids(),groups.all);
  result.checks.push('All comics selects and controls every status');

  await tab('ready');
  await click('[data-a=rename]');await click('[data-a=confirmRename]');await until('!busy');
  const state=await host.call('state');
  for(const r of state.rows) {
   if(groups.ready.includes(r.id))assert.equal(r.status,'Unchanged');
   else assert.ok(!r.renamedInSession);
  }
  result.checks.push('Renaming from Ready to rename leaves other tabs untouched');

  const spawn=state.rows.find(r=>r.meta.series==='Spawn');
  await host.call('edit',{id:spawn.id,meta:Object.assign({},spawn.meta,{publisher:'Image Comics'})});
  await ev("H.call('state').then(v=>{accept(v);render();});1");await sleep(100);
  await click('[data-a=settings]');
  assert.match(await ev("document.querySelector('#publisherMemory').innerText"),/1 series has a saved publisher/);
  await click('[data-a=clearPublisherMemory]');await until('!busy&&S.publisherMemoryCount===0');
  assert.equal(await ev("document.querySelector('[data-a=clearPublisherMemory]').disabled"),true);
  await close();
  result.checks.push('Settings shows and clears saved publisher memory');
  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 net.fetch=original;
 fs.writeFileSync('/tmp/comic-tabs-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
