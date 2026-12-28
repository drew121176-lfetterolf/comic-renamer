'use strict';
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {shell,dialog}=require('electron');

module.exports=async function(win,{app}) {
 const root=process.env.CR_PICK,shots=process.env.CR_SHOTS_DIR;
 const trash=path.join(path.dirname(root),'trash');fs.mkdirSync(trash,{recursive:true});
 let trashCount=0;
 shell.trashItem=async p=>{fs.renameSync(p,path.join(trash,String(++trashCount)+'-'+path.basename(p)));};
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
  assert.ok(await ev('(()=>{const e=document.querySelector('+JSON.stringify(sel)+');if(!e)return false;e.click();return true;})()'),'Missing '+sel);
 };
 const settled=async()=>{
  await until('!busy&&!conflictsLoading&&(filter!=="conflict"||!S.rows.some(r=>r.status==="Conflict")||conflictGroups!==null)');
  await wait(100);
 };
 const top=()=>ev('document.querySelector(".tablewrap").scrollTop');
 const setTop=n=>ev('(()=>{const w=document.querySelector(".tablewrap");w.scrollTop='+n+';return w.scrollTop;})()');
 const near=(a,b,msg)=>assert.ok(Math.abs(a-b)<=1,(msg||'scroll position')+': expected '+b+', got '+a);
 const mouseClick=async sel=>{
  const pt=await ev('(()=>{const e=document.querySelector('+JSON.stringify(sel)+');const r=e.getBoundingClientRect();return {x:Math.round(r.left+Math.min(r.width/2,30)),y:Math.round(r.top+r.height/2)};})()');
  win.webContents.sendInputEvent({type:'mouseMove',x:pt.x,y:pt.y});
  win.webContents.sendInputEvent({type:'mouseDown',x:pt.x,y:pt.y,button:'left',clickCount:1});
  win.webContents.sendInputEvent({type:'mouseUp',x:pt.x,y:pt.y,button:'left',clickCount:1});
  await wait(120);
 };
 const tab=async f=>{await click('[data-filter="'+f+'"]');await settled();};
 try {
  await until('document.querySelector("[data-a=pick]")&&!busy');
  await click('[data-a=pick]');
  await until('S.rows.length===110&&!busy');
  assert.equal(await ev('document.querySelector(".brand h1 span").textContent'),'v'+require('../package.json').version);
  assert.equal(require('../package.json').version,'1.1.6');
  await tab('conflict');
  await ev('selected.clear();render();1');

  const before=await setTop(900);
  assert.ok(before>500,'Conflicts list must be scrollable');
  const id=await ev(`(()=>{
   const w=document.querySelector('.conflicts-wrap').getBoundingClientRect();
   const t=document.querySelector('.conflicts-toolbar').getBoundingClientRect();
   const c=[...document.querySelectorAll('.conflict-card[data-conflict-card]')].find(c=>{
    const r=c.querySelector('.conflict-thumb').getBoundingClientRect();
    return r.top>=t.bottom&&r.bottom<=w.bottom;
   });
   return c?Number(c.dataset.conflictCard):null;
  })()`);
  assert.ok(id,'A lower conflict card should be visible');
  const card='.conflict-card[data-conflict-card="'+id+'"]';
  await mouseClick(card+' .conflict-thumb');
  assert.equal(await ev('selected.has('+id+')'),true);
  near(await top(),before,'Clicking a conflict card preserves scroll');
  assert.notEqual(await top(),0);

  const sticky=await ev(`(()=>{
   const w=document.querySelector('.conflicts-wrap'),t=document.querySelector('.conflicts-toolbar');
   const wr=w.getBoundingClientRect(),tr=t.getBoundingClientRect(),s=getComputedStyle(t);
   const hit=document.elementFromPoint(tr.left+tr.width/2,tr.top+tr.height/2);
   return {position:s.position,top:s.top,z:s.zIndex,bg:s.backgroundColor,border:s.borderBottomWidth,shadow:s.boxShadow,
    wrapTop:wr.top+w.clientTop,toolbarTop:tr.top,toolbarBottom:tr.bottom,wrapBottom:wr.bottom,
    left:tr.left,right:tr.right,wrapLeft:wr.left,wrapRight:wr.right,hit:!!hit&&t.contains(hit)};
  })()`);
  assert.equal(sticky.position,'sticky');
  assert.equal(sticky.top,'0px');
  assert.equal(sticky.z,'5');
  assert.equal(sticky.bg,'rgb(24, 27, 33)');
  assert.ok(parseFloat(sticky.border)>0);
  assert.notEqual(sticky.shadow,'none');
  near(sticky.toolbarTop,sticky.wrapTop,'Toolbar pinned to top');
  assert.ok(sticky.toolbarBottom<=sticky.wrapBottom);
  assert.ok(sticky.left>=sticky.wrapLeft-1&&sticky.right<=sticky.wrapRight+1);
  assert.equal(sticky.hit,true,'Toolbar stays above scrolling cards');
  result.checks.push('Clicking a lower conflict card preserves scroll and the sticky toolbar remains pinned and visible');

  await ev('document.querySelector("#toast").classList.add("hidden");hideCoverPopover();1');
  await wait(250);
  fs.writeFileSync(path.join(shots,'13-v116-conflicts-sticky.png'),(await win.webContents.capturePage()).toPNG());

  await mouseClick(card+' input[type=checkbox]');
  assert.equal(await ev('selected.has('+id+')'),false);
  near(await top(),before,'Checkbox toggle preserves scroll');
  assert.equal(await ev('document.activeElement===document.querySelector('+JSON.stringify(card+' input[type=checkbox]')+')'),true);
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
  await wait(120);
  assert.equal(await ev('selected.has('+id+')'),true);
  near(await top(),before,'Keyboard checkbox toggle preserves scroll');

  await click('[data-filter=conflict]');await settled();
  near(await top(),before,'Clicking the active tab preserves scroll');
  await click('#selectAll');near(await top(),before,'Select all preserves scroll');
  await click('#selectAll');near(await top(),before,'Deselect all preserves scroll');
  result.checks.push('Mouse and keyboard checkbox changes preserve scroll and restore focus without scrolling');

  // Resolve the first group while viewing a lower part of the list.
  await ev('selected.clear();selected.add(conflictGroups[0].items[0].id);render();1');
  await setTop(before);
  await click('[data-a=trashConflicts]');
  await until('!busy&&S.rows.length===109');await settled();
  near(await top(),before,'Deleting a conflict preserves scroll after details reload');

  await ev('selected.clear();selected.add(conflictGroups[0].items[0].id);render();1');
  await setTop(before);
  await click('[data-a=keepBothConflicts]');await settled();
  near(await top(),before,'Keep Both preserves scroll after details reload');

  const bottom=await ev('(()=>{const w=document.querySelector(".tablewrap");w.scrollTop=w.scrollHeight;return w.scrollTop;})()');
  await ev('selected.clear();selected.add(conflictGroups[conflictGroups.length-1].items[0].id);render();1');
  await click('[data-a=keepBothConflicts]');await settled();
  const clamped=await ev('(()=>{const w=document.querySelector(".tablewrap");return {top:w.scrollTop,max:w.scrollHeight-w.clientHeight};})()');
  assert.ok(clamped.max<bottom);
  near(clamped.top,clamped.max,'Scroll clamps to the new maximum');
  result.checks.push('Deleting and resolving conflicts preserve scroll across asynchronous reloads and clamp at the bottom');

  for(const f of ['all','ready','missing','unchanged','conflict']) {
   if(f!=='all')await setTop(200);
   await tab(f);
   if(f!=='all')near(await top(),0,'Switching to '+f+' resets scroll');
   const pos=await setTop(180);
   assert.ok(pos>0,'Tab '+f+' should scroll');
   const selector=await ev('(()=>{const e=document.querySelector(".tablewrap [data-select]");return e?"[data-select=\\""+e.dataset.select+"\\"]":null;})()');
   assert.ok(selector);
   await click(selector);
   near(await top(),pos,'Toggling a checkbox in '+f+' preserves scroll');
  }
  result.checks.push('Every tab preserves checkbox scrolling and switching tabs resets to the top');

  await tab('all');
  await setTop(250);
  const outer=await ev(`(()=>{
   const style=document.createElement('style');style.id='outerScrollTest';
   style.textContent='html,body{height:auto!important;overflow:auto!important}#app{height:1800px!important}main{overflow:auto;flex:none;height:1500px}';
   document.head.appendChild(style);
   window.scrollTo(0,120);
   const m=document.querySelector('main');m.scrollTop=40;
   const saved={window:window.scrollY,main:m.scrollTop,table:document.querySelector('.tablewrap').scrollTop};
   document.querySelector('.tablewrap [data-select]').click();
   const after={window:window.scrollY,main:document.querySelector('main').scrollTop,table:document.querySelector('.tablewrap').scrollTop};
   style.remove();window.scrollTo(0,0);document.querySelector('main').scrollTop=0;
   return {saved,after};
  })()`);
  assert.ok(outer.saved.window>0,JSON.stringify(outer));
  assert.deepEqual(outer.after,outer.saved);
  result.checks.push('Window and ancestor scroll positions survive re-rendering');

  await setTop(250);
  await click('[data-a=rescan]');await settled();
  near(await top(),250,'Rescanning the current list preserves scroll');

  delete process.env.CR_PICK;
  dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});
  await click('[data-a=pick]');await settled();
  near(await top(),250,'Canceling folder selection preserves scroll');

  const other=path.join(path.dirname(root),'Other Comics');
  await ev('document.querySelector("#folderPath").value='+JSON.stringify(other)+';1');
  await click('[data-a=scanPath]');await settled();
  assert.equal(await ev('S.root'),other);
  near(await top(),0,'Scanning a new folder resets scroll');

  await tab('conflict');await setTop(500);
  process.env.CR_PICK=root;
  await click('[data-a=pick]');await settled();
  assert.equal(await ev('S.root'),root);
  near(await top(),0,'Choosing a folder resets scroll');
  result.checks.push('New folder scans reset scroll; rescans and canceled folder selection preserve it');

  await tab('all');
  await ev('(()=>{const e=document.querySelector("#search");e.focus();e.value="Bat";e.setSelectionRange(3,3);e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  assert.equal(await ev('document.activeElement.id'),'search');
  assert.equal(await ev('document.activeElement.selectionStart'),3);
  result.checks.push('Search input retains focus and caret across re-renders');

  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-v116-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
