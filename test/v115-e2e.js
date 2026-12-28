'use strict';
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {shell}=require('electron');

module.exports=async function(win,{app}) {
 const root=process.env.CR_PICK,shots=process.env.CR_SHOTS_DIR;
 const trash=path.join(path.dirname(root),'trash');fs.mkdirSync(trash,{recursive:true});
 let network=false,trashCount=0;
 const revealed=[];
 shell.trashItem=async p=>{
  if(network)throw new Error('Failed to perform delete operation');
  fs.renameSync(p,path.join(trash,String(++trashCount)+'-'+path.basename(p)));
 };
 shell.showItemInFolder=p=>{revealed.push(p);};
 const result={ok:false,checks:[],errors:[]};
 win.webContents.on('console-message',(_e,level,msg)=>{if(level>=3)result.errors.push(msg);});
 win.webContents.on('render-process-gone',(_e,d)=>result.errors.push('renderer gone: '+d.reason));
 const ev=js=>win.webContents.executeJavaScript(js,true);
 const wait=ms=>new Promise(r=>setTimeout(r,ms));
 const until=async(expr,ms=15000)=>{
  const end=Date.now()+ms;
  while(Date.now()<end){if(await ev('Boolean('+expr+')'))return;await wait(40);}
  throw new Error('Timed out waiting for: '+expr);
 };
 const click=async sel=>{
  const ok=await ev('(()=>{const e=document.querySelector('+JSON.stringify(sel)+');if(!e)return false;e.click();return true;})()');
  assert.ok(ok,'Missing element '+sel);
 };
 const card=id=>'.conflict-card[data-conflict-card="'+id+'"]';
 const checked=id=>ev('document.querySelector('+JSON.stringify(card(id)+' input[type=checkbox]')+').checked');
 const mouseClick=async sel=>{
  const pt=await ev('(()=>{const e=document.querySelector('+JSON.stringify(sel)+');e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()');
  win.webContents.sendInputEvent({type:'mouseMove',x:pt.x,y:pt.y});
  win.webContents.sendInputEvent({type:'mouseDown',x:pt.x,y:pt.y,button:'left',clickCount:1});
  win.webContents.sendInputEvent({type:'mouseUp',x:pt.x,y:pt.y,button:'left',clickCount:1});
  await wait(100);
 };
 const settled=async()=>{
  await until('!busy&&!conflictsLoading&&(filter!=="conflict"||!S.rows.some(r=>r.status==="Conflict")||conflictGroups!==null)');
  await wait(80);
 };
 const openConflicts=async()=>{await click('[data-filter=conflict]');await settled();};
 const deselect=async()=>{await ev('selected.clear();render();1');};
 const rows=()=>ev('S.rows.map(r=>({id:r.id,name:r.name,path:r.path,status:r.status,series:r.meta.series}))');
 const shot=async name=>{
  await wait(250);
  const img=await win.webContents.capturePage();
  fs.writeFileSync(path.join(shots,name),img.toPNG());
 };
 try {
  await until('document.querySelector("[data-a=pick]")');
  await click('[data-a=pick]');
  await until('S.rows.length===11&&!busy');
  assert.match(await ev('document.querySelector(".brand h1 span").textContent'),/^v\d+\.\d+\.\d+$/);
  await openConflicts();
  await until('document.querySelectorAll(".conflict-card[data-conflict-card]").length===11');
  await deselect();
  let all=await rows();
  const series=name=>all.filter(r=>r.series===name);
  const anthology=all.filter(r=>r.series.startsWith('Action Comics'));
  assert.equal(anthology.length,3);
  const first=anthology[0].id;

  assert.deepEqual(await ev('[...document.querySelectorAll(".conflicts-batch-actions button")].map(b=>({text:b.textContent,disabled:b.disabled}))'),[
   {text:'Delete Selected',disabled:true},{text:'Keep Both (Selected)',disabled:true}
  ]);

  await mouseClick(card(first)+' .conflict-thumb');
  assert.equal(await checked(first),true);
  const visual=await ev('(()=>{const c=document.querySelector('+JSON.stringify(card(first))+');const s=getComputedStyle(c);return {selected:c.classList.contains("selected"),cursor:s.cursor,border:s.borderColor,bg:s.backgroundColor};})()');
  assert.equal(visual.selected,true);
  assert.equal(visual.cursor,'pointer');
  assert.equal(visual.border,'rgb(245, 189, 80)');
  assert.equal(await ev('document.querySelector("[data-a=trashConflicts]").textContent'),'Delete Selected (1)');
  await mouseClick(card(first)+' .conflict-metrics');
  assert.equal(await checked(first),false);
  await mouseClick(card(first)+' input[type=checkbox]');
  assert.equal(await checked(first),true);
  await mouseClick(card(first)+' input[type=checkbox]');
  assert.equal(await checked(first),false);
  await mouseClick(card(first)+' .conflict-card-name');
  assert.equal(await checked(first),true);
  await mouseClick(card(first)+' .conflict-card-name');
  assert.equal(await checked(first),false);
  result.checks.push('Clicking a conflict card toggles selection and highlights it; checkbox and filename toggle only once');

  await mouseClick(card(first)+' [data-a=edit]');
  await until('modal==="edit"');
  assert.equal(await ev('selected.size'),0);
  await click('#modal [data-a=close]');
  await mouseClick(card(first)+' [data-a=reveal]');
  await wait(100);
  assert.equal(revealed.length,1);
  assert.equal(await ev('selected.size'),0);
  result.checks.push('Edit and Reveal buttons do not toggle card selection');

  for(const size of [[1440,1100],[900,760]]) {
   win.setSize(size[0],size[1]);await wait(250);
   const layout=await ev('(()=>{'+
    'const wrap=document.querySelector(".tablewrap"),view=document.querySelector(".conflicts-view");'+
    'const outside=[];'+
    'for(const c of document.querySelectorAll(".conflict-group,.conflict-card,.conflict-card button,.conflict-group-title,.conflict-card-name,.conflicts-toolbar")){'+
    'const r=c.getBoundingClientRect(),p=wrap.getBoundingClientRect();'+
    'if(r.left<p.left-1||r.right>p.right+1)outside.push(c.className||c.textContent);'+
    'if(c.scrollWidth>c.clientWidth+1)outside.push("scroll:"+c.className);'+
    '}'+
    'return {wrap:[wrap.scrollWidth,wrap.clientWidth],view:[view.scrollWidth,view.clientWidth],doc:[document.documentElement.scrollWidth,document.documentElement.clientWidth],outside,overflow:getComputedStyle(view).overflowX};'+
   '})()');
   assert.ok(layout.wrap[0]<=layout.wrap[1],JSON.stringify(layout));
   assert.ok(layout.view[0]<=layout.view[1],JSON.stringify(layout));
   assert.ok(layout.doc[0]<=layout.doc[1],JSON.stringify(layout));
   assert.deepEqual(layout.outside,[],JSON.stringify(layout));
   assert.equal(layout.overflow,'clip');
  }
  win.setSize(1440,1100);await wait(200);
  result.checks.push('Long anthology titles wrap without horizontal overflow at normal and minimum window widths');

  for(const r of anthology)await click(card(r.id)+' .conflict-thumb');
  const batman=series('Batman'),superman=series('Superman');
  await click(card(batman[0].id)+' .conflict-thumb');
  await ev('document.querySelector(".tablewrap").scrollTop=0;window.scrollTo(0,0);document.querySelector("#toast").classList.add("hidden");1');
  await shot('12-v115-conflicts-batch.png');

  await deselect();
  for(const r of anthology)await click(card(r.id)+' .conflict-thumb');
  const suggested=await ev('conflictGroups.find(g=>g.items[0].meta.series.startsWith("Action Comics")).suggestedKeepId');
  await click('[data-a=trashConflicts]');
  await until('!busy&&S.rows.length===9');await settled();
  all=await rows();
  assert.equal(all.find(r=>r.id===suggested).status,'Ready');
  assert.equal(trashCount,2);
  let message=await ev('document.querySelector("#toast").textContent');
  assert.match(message,/Recycle Bin/);
  assert.match(message,/kept safe/);
  assert.equal(await ev('selected.size'),0);
  assert.equal(await ev('document.querySelector("[data-a=trashConflicts]").disabled'),true);
  await click('[data-filter=ready]');
  assert.ok(await ev('document.querySelector(".tablewrap").textContent.includes('+JSON.stringify(all.find(r=>r.id===suggested).name)+')'));
  result.checks.push('Batch Delete Selected preserves Suggested Keep, recycles other copies, and moves survivor to Ready to rename');

  await openConflicts();
  await click(card(batman[0].id)+' .conflict-thumb');
  await click(card(superman[0].id)+' .conflict-thumb');
  assert.equal(await ev('document.querySelector("[data-a=keepBothConflicts]").textContent'),'Keep Both (Selected) (2)');
  await click('[data-a=keepBothConflicts]');
  await until('!busy&&S.rows.filter(r=>r.status==="Conflict").length===4');await settled();
  all=await rows();
  assert.ok(all.filter(r=>['Batman','Superman'].includes(r.series)).every(r=>r.status==='Ready'));
  assert.equal(await ev('selected.size'),0);
  const targets=await ev("S.rows.filter(function(r){return r.meta.series==='Batman'||r.meta.series==='Superman';}).map(function(r){return r.target;})");
  assert.equal(new Set(targets).size,4);
  result.checks.push('Batch Keep Both resolves multiple conflict groups and clears selection');

  network=true;
  const spawn=series('Spawn'),wonder=series('Wonder Woman');
  const backup=path.join(root,'_Deleted_Duplicates');
  fs.mkdirSync(backup,{recursive:true});
  fs.writeFileSync(path.join(backup,spawn[0].name),'existing backup');
  await mouseClick(card(spawn[0].id)+' [data-a=trashConflict]');
  await until('!busy&&S.rows.length===8');await settled();
  all=await rows();
  assert.equal(all.find(r=>r.id===spawn[1].id).status,'Ready');
  assert.equal(fs.readFileSync(path.join(backup,spawn[0].name),'utf8'),'existing backup');
  assert.equal(fs.readdirSync(backup).length,2);
  assert.match(await ev('document.querySelector("#toast").textContent'),/_Deleted_Duplicates/);
  result.checks.push('Individual delete falls back to _Deleted_Duplicates with a unique name and resolves the survivor');

  await click(card(wonder[0].id)+' .conflict-thumb');
  await click('[data-a=trashConflicts]');
  await until('!busy&&S.rows.length===7');await settled();
  all=await rows();
  assert.ok(all.find(r=>r.id===wonder[1].id).status.startsWith('Missing'));
  assert.match(await ev('document.querySelector("#toast").textContent'),/_Deleted_Duplicates/);
  assert.equal(fs.readdirSync(backup).length,3);
  await click('[data-a=rescan]');
  await until('!busy&&S.rows.length===7');await settled();
  all=await rows();
  assert.equal(all.some(r=>r.path.includes('_Deleted_Duplicates')),false);
  result.checks.push('Batch network fallback reports _Deleted_Duplicates, moves incomplete survivor to Missing metadata, and rescan skips deleted files');

  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-v115-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
