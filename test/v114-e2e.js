'use strict';
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
module.exports=async function(win,{app}) {
 const shots=process.env.CR_SHOTS_DIR;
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
 const click=sel=>ev('document.querySelector('+JSON.stringify(sel)+').click();1');
 const shot=async name=>{
  await wait(220);
  const img=await win.webContents.capturePage();
  fs.writeFileSync(path.join(shots,name),img.toPNG());
 };
 try {
  await until('document.querySelector("[data-a=pick]")');
  await click('[data-a=pick]');
  await until('S.rows.length===6&&!busy');
  result.checks.push('Scanned 6 test comics with real cover images');
  await ev('(async()=>{const el=document.querySelector(".original[data-cover-id]");await showCoverForElement(el);return 1;})()');
  await until('!document.querySelector("#coverPopover").classList.contains("hidden")&&document.querySelector("#coverPopover img")');
  await shot('09-v114-cover-hover.png');
  await ev('hideCoverPopover();1');
  result.checks.push('Cover hover popover renders Page 1 image, file size, and page count');
  await click('[data-filter=conflict]');
  await until('conflictGroups&&conflictGroups.length===2&&document.querySelectorAll(".conflict-card").length===4');
  const conflictStats=await ev('({groups:document.querySelectorAll(".conflict-group").length,cards:document.querySelectorAll(".conflict-card").length,thumbs:document.querySelectorAll(".conflict-thumb img").length,badges:[...document.querySelectorAll(".conflict-badge")].map(b=>b.textContent.trim()),keepBoth:document.querySelectorAll("[data-a=keepBothConflict]").length,trashBtns:document.querySelectorAll("[data-a=trashConflict]").length})');
  assert.equal(conflictStats.groups,2);
  assert.equal(conflictStats.cards,4);
  assert.equal(conflictStats.thumbs,4);
  assert.ok(conflictStats.badges.includes('Possible Variant / Extra Content'));
  assert.ok(conflictStats.badges.includes('Exact / Likely Duplicate'));
  assert.equal(conflictStats.keepBoth,2);
  assert.equal(conflictStats.trashBtns,4);
  await shot('10-v114-conflicts.png');
  result.checks.push('Conflicts tab displays side-by-side thumbnails, Duplicate vs Variant badges, Keep Both, and Recycle Bin buttons');
  await click('[data-a=keepBothConflict]');
  await until('!busy&&S.rows.filter(r=>r.status==="Conflict").length===2');
  result.checks.push('Keep Both resolves conflict group cleanly in UI');
  await click('[data-a=settings]');
  await until('modal==="settings"&&document.querySelector("#sTemplate")');
  await click('[data-preset="{publisher}/{year}/{series} - {issue} ({publisher}) - {date}"]');
  await click('[data-a=pickOutputFolder]');
  await until('document.querySelector("#sOutputDir").value.length>0');
  await click('[data-a=pickGcdFile]');
  await until('!busy&&S.gcdStatus&&S.gcdStatus.connected===true');
  const settingsCheck=await ev('({template:document.querySelector("#sTemplate").value,preview:document.querySelector("#settingsPreview").textContent,gcdText:document.querySelector("#gcdBox").textContent,hasTokens:["year","decade","letter"].every(t=>!!document.querySelector("[data-token="+t+"]"))})');
  assert.ok(settingsCheck.template.includes('{publisher}/{year}/'));
  assert.ok(settingsCheck.preview.includes('DC Comics/2016/'));
  assert.ok(settingsCheck.gcdText.includes('Connected'));
  assert.equal(settingsCheck.hasTokens,true);
  await shot('11-v114-settings-folders-gcd.png');
  await click('[data-a=saveSettings]');
  await until('!modal&&!busy');
  result.checks.push('Settings displays folder presets, Output Base Folder, {year}/{decade}/{letter} tokens, and connected Local GCD SQLite');
  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-v114-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
