'use strict';
const {test,beforeEach,afterEach}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm');
const {createHost,safeMove}=require('../app/host');
const {createInstaller}=require('../app/installer');
let tmp,lib,host;
beforeEach(()=>{tmp=fs.mkdtempSync(path.join(os.tmpdir(),'comic-v111-'));lib=path.join(tmp,'Comics');fs.mkdirSync(lib);host=createHost({dataDir:path.join(tmp,'data')});});
afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));

test('rename and undo use native filesystem rename without linking or deleting',async()=>{
 const from=path.join(lib,'Batman 001 (DC) (2016).cbz');
 fs.writeFileSync(from,'comic contents');
 const v=await host.call('scan',{root:lib});
 const to=v.rows[0].target;
 const orig={rename:fs.renameSync,link:fs.linkSync,unlink:fs.unlinkSync};
 const moves=[];
 try {
  fs.renameSync=(a,b)=>{if(a===from||a===to)moves.push([a,b]);return orig.rename(a,b);};
  fs.linkSync=()=>{throw new Error('Hard links must not be used');};
  fs.unlinkSync=p=>{if(p===from||p===to)throw new Error('Comic files must not be deleted');return orig.unlink(p);};
  const renamed=await host.call('rename',{ids:[v.rows[0].id]});
  assert.equal(renamed.renamed,1);assert.deepEqual(renamed.errors,[]);
  assert.equal(renamed.rows[0].path,to);assert.equal(fs.readFileSync(to,'utf8'),'comic contents');
  assert.equal(fs.existsSync(from),false);
  assert.equal(await host.call('filePath',{id:v.rows[0].id}),to);
  const undone=await host.call('undo');
  assert.equal(undone.restored,1);assert.equal(fs.readFileSync(from,'utf8'),'comic contents');
  assert.deepEqual(moves,[[from,to],[to,from]]);
 }finally{fs.renameSync=orig.rename;fs.linkSync=orig.link;fs.unlinkSync=orig.unlink;}
});

test('native rename refuses conflicts and only copies on cross-device errors',()=>{
 const from=path.join(lib,'a.cbz'),to=path.join(lib,'b.cbz');
 fs.writeFileSync(from,'original');fs.writeFileSync(to,'existing');
 assert.throws(()=>safeMove(from,to),/already exists/);
 assert.equal(fs.readFileSync(to,'utf8'),'existing');
 fs.unlinkSync(to);
 assert.throws(()=>safeMove(from,path.join(lib,'bad?.cbz')),/Invalid destination/);
 const rename=fs.renameSync;
 try {
  for(const code of ['EPERM','EACCES','EBUSY']) {
   fs.renameSync=()=>{const e=new Error(code);e.code=code;throw e;};
   assert.throws(()=>safeMove(from,to),new RegExp(code));
   assert.equal(fs.readFileSync(from,'utf8'),'original');assert.equal(fs.existsSync(to),false);
  }
  fs.renameSync=()=>{const e=new Error('cross-device');e.code='EXDEV';throw e;};
  safeMove(from,to);
  assert.equal(fs.readFileSync(to,'utf8'),'original');assert.equal(fs.existsSync(from),false);
 }finally{fs.renameSync=rename;}
});

test('unverified rename does not update the row and retains undo information',async()=>{
 const from=path.join(lib,'Batman 001 (DC) (2016).cbz');fs.writeFileSync(from,'comic');
 const v=await host.call('scan',{root:lib});
 const rename=fs.renameSync;
 try {
  fs.renameSync=(a,b)=>{if(a===from)return;return rename(a,b);};
  const r=await host.call('rename',{ids:[v.rows[0].id]});
  assert.equal(r.errors.length,1);assert.equal(r.rows[0].path,from);
 }finally{fs.renameSync=rename;}
 const u=await host.call('undo');assert.equal(u.errors.length,0);assert.ok(fs.existsSync(from));
});

test('filter resets to all comics after a rename empties the current filter',async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../app/renderer/app.js'),'utf8');
 const line=source.split('\n').find(l=>l.includes("if(a==='confirmRename')"));
 assert.ok(line);
 for(const initial of ['ready','missing','all']) {
  let rendered=0;
  const ctx={busy:false,filter:initial,draft:{ids:[1]},S:{rows:[{id:1}]},closeModal(){},act:async()=>({renamed:1}),report(){},render(){rendered++;}};
  ctx.visible=()=>ctx.filter==='all'?ctx.S.rows:[];
  vm.createContext(ctx);
  await vm.runInContext('(async function(a){'+line+'})("confirmRename")',ctx);
  assert.equal(ctx.filter,'all');
  assert.equal(rendered,initial==='all'?0:1);
 }
});

test('dual-mode installer copies portable executable, creates shortcuts and registers uninstaller',async()=>{
 const source=path.join(tmp,'Comic-Renamer-1.1.1.exe');fs.writeFileSync(source,'portable executable');
 const calls=[],launches=[];
 const opts={env:{LOCALAPPDATA:path.join(tmp,'Local'),PORTABLE_EXECUTABLE_FILE:source},dataDir:path.join(tmp,'data'),
  startMenu:path.join(tmp,'Start'),desktop:path.join(tmp,'Desktop'),version:'1.1.1',supported:true,
  powershell:async(script,env)=>{calls.push({script,env});},
  spawn:(...args)=>{launches.push(args);return {on(){},unref(){}};} };
 const i=createInstaller(opts);
 assert.equal(i.status().dismissed,false);
 i.dismiss();assert.equal(i.status().dismissed,true);assert.equal(fs.existsSync(i.status().target),false);
 const st=await i.install();
 assert.equal(fs.readFileSync(st.target,'utf8'),'portable executable');
 assert.equal(st.target,path.join(tmp,'Local','Programs','Comic Renamer','Comic Renamer.exe'));
 assert.match(calls[0].script,/WScript.Shell/);
 assert.ok(calls[0].script.includes('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ComicRenamer'));
 assert.equal(calls[0].env.CR_START,path.join(tmp,'Start','Comic Renamer.lnk'));
 assert.equal(calls[0].env.CR_DESKTOP,path.join(tmp,'Desktop','Comic Renamer.lnk'));
 const un=fs.readFileSync(path.join(path.dirname(st.target),'Uninstall Comic Renamer.ps1'),'utf8');
 assert.ok(un.includes('\r\n'));assert.ok(un.startsWith('\uFEFFparam'));
 const installed=createInstaller(Object.assign({},opts,{env:{LOCALAPPDATA:opts.env.LOCALAPPDATA,PORTABLE_EXECUTABLE_FILE:st.target}}));
 assert.equal(installed.status().runningInstalled,true);
 i.launch();assert.equal(launches[0][0],st.target);
 assert.equal(launches[0][2].env.PORTABLE_EXECUTABLE_FILE,undefined);
 await installed.uninstall();assert.equal(launches[1][0],'powershell.exe');
});

test('Remove Renamed clears only preview rows and preserves files and undo',async()=>{
 const original=path.join(lib,'Batman 001 (DC) (2016).cbz');
 const unchanged=path.join(lib,'Saga - 002 (Image Comics) - 2012.cbz');
 const pending=path.join(lib,'Hellboy 003 (Dark Horse) (1994).cbz');
 fs.writeFileSync(original,'batman');fs.writeFileSync(unchanged,'saga');fs.writeFileSync(pending,'hellboy');
 let v=await host.call('scan',{root:lib});
 const batman=v.rows.find(r=>r.path===original);
 v=await host.call('rename',{ids:[batman.id]});
 const renamed=v.rows.find(r=>r.id===batman.id).path;
 v=await host.call('removeRenamed');
 assert.equal(v.removed,2);
 assert.deepEqual(v.rows.map(r=>r.path),[pending]);
 assert.equal(fs.readFileSync(renamed,'utf8'),'batman');
 assert.equal(fs.readFileSync(unchanged,'utf8'),'saga');
 assert.equal(fs.readFileSync(pending,'utf8'),'hellboy');
 assert.equal(v.canUndo,true);
 v=await host.call('removeRenamed');assert.equal(v.removed,0);
 v=await host.call('undo');assert.equal(v.restored,1);
 assert.equal(fs.readFileSync(original,'utf8'),'batman');
});
