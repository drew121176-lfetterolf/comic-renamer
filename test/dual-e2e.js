'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const {shell}=require('electron');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports=async(win,{app})=>{
 const result={errors:[],checks:[]};
 const ev=e=>win.webContents.executeJavaScript(e,true);
 const until=async e=>{for(let i=0;i<100;i++){if(await ev(e))return;await sleep(100);}throw new Error('Timeout: '+e);};
 const click=async s=>{await ev('document.querySelector('+JSON.stringify(s)+').click();1');await sleep(150);};
 win.webContents.on('console-message',e=>{if(e.level==='error'||e.level===3)result.errors.push(e.message);});
 try{
  await until("typeof installInfo!=='undefined'&&installInfo&&!busy&&!!document.querySelector('.install-banner')");
  await click('[data-a=pick]');await until('!busy&&S.rows.length===2');
  await ev("document.querySelector('#toast').classList.add('hidden');1");
  await sleep(600);
  fs.writeFileSync(path.join(process.env.CR_SHOTS_DIR,'05-dual-mode-v111.png'),(await win.webContents.capturePage()).toPNG());
  await click('.install-banner [data-a=runPortable]');
  await until("!document.querySelector('.install-banner')");
  assert.equal((await ev("H.call('installStatus')")).installed,false);
  result.checks.push('Run Portable dismisses banner without installing');

  await click('[data-filter=ready]');
  assert.equal(await ev('visible().length'),2);
  await click('[data-a=rename]');await click('[data-a=confirmRename]');
  await until('!busy&&S.rows.every(r=>r.status==="Unchanged")');
  assert.equal(await ev('filter'),'all');
  assert.equal(await ev("document.querySelectorAll('tbody tr').length"),2);
  result.checks.push('Empty filter resets after renaming');

  let revealed=null;const original=shell.showItemInFolder;
  shell.showItemInFolder=p=>{revealed=p;};
  await click('[data-a=reveal]');
  assert.equal(revealed,await ev('S.rows[0].path'));
  assert.ok(fs.existsSync(revealed));
  shell.showItemInFolder=original;
  result.checks.push('Reveal shows the renamed file');

  const renamedPaths=await ev('S.rows.map(r=>r.path)');
  assert.equal(await ev("document.querySelector('[data-a=removeRenamed]').disabled"),false);
  assert.equal(await ev("document.querySelector('[data-a=removeRenamed]').title"),'Remove already-renamed comics from this list (files stay on disk)');
  await click('[data-a=removeRenamed]');await until('!busy&&S.rows.length===0');
  for(const p of renamedPaths)assert.equal(fs.readFileSync(p,'utf8'),'comic');
  assert.equal(await ev("document.querySelector('[data-a=removeRenamed]').disabled"),true);
  assert.equal(await ev('selected.size'),0);
  result.checks.push('Remove Renamed clears preview while files remain intact');

  await click('[data-a=undo]');await until('!busy&&!S.canUndo');
  assert.ok(fs.existsSync(path.join(process.env.CR_PICK,'Batman 001 (DC) (2016).cbz')));
  result.checks.push('Undo restores original files');

  await click('[data-a=settings]');
  await click('#installSettings [data-a=installApp]');
  await until("modal==='installed'");
  const st=await ev("H.call('installStatus')");
  assert.equal(st.installed,true);
  assert.ok(await ev("!!document.querySelector('[data-a=launchInstalled]')"));
  await click('#modal [data-a=close]');
  await ev("installInfo.runningInstalled=true;openSettings();1");
  assert.ok(await ev("!!document.querySelector('#installSettings [data-a=uninstallApp]')"));
  result.checks.push('Settings installs app, offers launch, and shows uninstall for installed copy');
  assert.deepEqual(result.errors,[]);
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-dual-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
