'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports=async(win,{app,host})=>{
 const out=process.env.CR_SHOTS_DIR,root=process.env.CR_PICK;
 const result={errors:[],checks:[]};
 const ev=e=>win.webContents.executeJavaScript(e,true);
 const until=async(e,ms=30000)=>{const t=Date.now();while(Date.now()-t<ms){if(await ev(e))return;await sleep(150);}throw new Error('Timeout: '+e);};
 const click=async sel=>{await ev('document.querySelector('+JSON.stringify(sel)+').click();1');await sleep(150);};
 const idle=()=>until('!busy');
 const shot=async name=>{await sleep(700);const img=await win.webContents.capturePage();fs.writeFileSync(path.join(out,name),img.toPNG());};
 win.webContents.on('console-message',e=>{if(e.level==='error'||e.level===3)result.errors.push(e.message);});
 try{
  await sleep(800);await idle();
  const before=fs.readdirSync(root).sort();
  await click('[data-a=pick]');await idle();await until('S.rows.length>0');
  assert.deepEqual(fs.readdirSync(root).sort(),before);
  result.checks.push('Folder scan is a dry run');
  // Use the real key-free lookup for one sample.
  const saga=await ev("S.rows.find(r=>r.name.startsWith('Saga 055')).id");
  await ev('selected=new Set(['+saga+']);render();1');
  await click('[data-a=lookup]');await idle();
  result.online=await ev('S.rows.filter(r=>['+saga+'].includes(r.id)).map(r=>({source:r.source,meta:r.meta}))');
  await ev("selected=new Set(S.rows.filter(r=>r.canRename).map(r=>r.id));document.querySelector('#toast').classList.add('hidden');render();1");
  await shot('01-main-preview.png');

  const hellboy=await ev("S.rows.find(r=>r.name.startsWith('Hellboy')).id");
  await click('[data-a=edit][data-id="'+hellboy+'"]');
  await click('[data-a=searchMatch]');
  await until("!document.querySelector('#matchResults').textContent.includes('Searching online')");
  result.search=await ev("document.querySelector('#matchResults').innerText");
  if(await ev("!!document.querySelector('[data-match]')"))await click('[data-match="0"]');
  await ev("document.querySelector('#toast').classList.add('hidden');1");
  await shot('02-fix-match.png');
  await ev("const p=document.querySelector('[data-pub=\"Dark Horse Comics\"]');p.click();1");
  await click('[data-a=saveEdit]');await idle();
  assert.equal(await ev('S.rows.find(r=>r.id==='+hellboy+').meta.publisher'),'Dark Horse Comics');
  result.checks.push('Edit metadata and publisher quick-pick');

  await click('[data-a=settings]');
  await ev("const t=document.querySelector('#sTemplate');t.value='{series} - {issue} ({publisher}) - {year}';t.dispatchEvent(new Event('input',{bubbles:true}));1");
  assert.equal(await ev("document.querySelector('#settingsPreview').textContent"),'Batman - 001 (DC Comics) - 2016.cbz');
  await click('[data-a=resetTemplate]');
  await ev("document.querySelector('#toast').classList.add('hidden');1");
  await shot('03-settings.png');
  await ev("document.querySelector('#sPadding').value='2';document.querySelector('#sPadding').dispatchEvent(new Event('input',{bubbles:true}));1");
  await click('[data-a=saveSettings]');await idle();
  assert.equal(await ev('S.settings.padding'),2);
  await host.call('saveSettings',{padding:3});
  await ev("H.call('state').then(v=>{accept(v);render();});1");await sleep(200);
  result.checks.push('Settings live preview and persistence');

  const first=await ev("S.rows.find(r=>r.name.startsWith('Batman v3')).id");
  await ev('selected=new Set(['+first+']);render();1');
  await click('[data-a=batch]');
  await ev("document.querySelector('#b_volume').value='3';document.querySelector('#b_volume').dispatchEvent(new Event('input',{bubbles:true}));1");
  await click('[data-a=saveBatch]');await idle();
  result.checks.push('Batch metadata editing');

  await click('[data-a=rename]');await click('[data-a=confirmRename]');await idle();
  assert.ok(fs.existsSync(path.join(root,'Batman - 001 (DC Comics) - 2016-06-15.cbz')));
  await click('[data-a=undo]');await idle();
  assert.ok(fs.existsSync(path.join(root,'Batman v3 001 (2016) (Digital) (Zone-Empire).cbz')));
  result.checks.push('UI rename and undo');
  result.ok=true;
 }catch(e){result.error=e.stack;console.error(e);}
 fs.writeFileSync('/tmp/comic-e2e.json',JSON.stringify(result,null,2));
 app.exit(result.ok?0:1);
};
