'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {createHost}=require('../app/host');
const {zip}=require('./fixtures');
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');

function fixture(t,mode='recycle') {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'comic-v115-'));
 const lib=path.join(dir,'Comics');fs.mkdirSync(lib);
 const trash=path.join(dir,'trash');fs.mkdirSync(trash);
 const calls=[];
 const host=createHost({dataDir:path.join(dir,'data'),trashItem:async p=>{
  calls.push(p);
  if(mode==='fail')throw new Error('Failed to perform delete operation');
  fs.renameSync(p,path.join(trash,calls.length+'-'+path.basename(p)));
 }});
 t.after(()=>{host.close();fs.rmSync(dir,{recursive:true,force:true});});
 function add(series,suffix,pages=1,extra={}) {
  const m=Object.assign({series,publisher:'DC Comics',date:'1948-01'},extra);
  const entries={};
  for(let i=1;i<=pages;i++)entries[String(i).padStart(3,'0')+'.png']=PNG;
  const [year,month]=m.date?[m.date.split('-')[0],m.date.split('-')[1]]:['',''];
  entries['ComicInfo.xml']='<ComicInfo><Series>'+m.series+'</Series><Number>1</Number><Publisher>'+m.publisher+'</Publisher>'+(year?'<Year>'+year+'</Year><Month>'+Number(month)+'</Month>':'')+'</ComicInfo>';
  const folder=extra.folder?path.join(lib,extra.folder):lib;
  fs.mkdirSync(folder,{recursive:true});
  const file=path.join(folder,extra.name||(series+' ['+suffix+'].cbz'));
  zip(file,entries);
  return file;
 }
 return {dir,lib,host,calls,add,scan:()=>host.call('scan',{root:lib})};
}

test('batch delete preserves Suggested Keep when every copy is selected and resolves survivors',async t=>{
 const f=fixture(t);
 f.add('Action Comics','a',1);
 const best=f.add('Action Comics','b',4);
 f.add('Action Comics','c',2);
 f.add('Missing Comics','a',1,{publisher:'',date:''});
 f.add('Missing Comics','b',3,{publisher:'',date:''});
 f.add('Untouched Comics','a');f.add('Untouched Comics','b');
 const st=await f.scan();
 const ids=st.rows.filter(r=>r.meta.series!=='Untouched Comics').map(r=>r.id);
 const v=await f.host.call('trashConflicts',{ids});
 assert.equal(v.deleted,3);
 assert.equal(v.recycleBinCount,3);
 assert.equal(v.backupFolderCount,0);
 assert.equal(v.protectedCopies.length,2);
 assert.deepEqual(v.errors,[]);
 assert.equal(v.rows.find(r=>r.path===best).status,'Ready');
 assert.ok(fs.existsSync(best));
 assert.ok(v.rows.find(r=>r.meta.series==='Missing Comics').status.startsWith('Missing'));
 assert.equal(v.rows.filter(r=>r.status==='Conflict').length,2);
 await assert.rejects(()=>f.host.call('trashConflict',{id:v.rows.find(r=>r.path===best).id}),/not in a conflict|At least one copy/);
});

test('partial batch deletion keeps unselected copies and reports remaining disk collisions',async t=>{
 const f=fixture(t);
 f.add('Batman','a',1);f.add('Batman','b',2);f.add('Batman','c',3);
 f.add('Superman','a',1);f.add('Superman','b',2);
 let st=await f.scan();
 const bat=st.rows.filter(r=>r.meta.series==='Batman');
 const sup=st.rows.filter(r=>r.meta.series==='Superman');
 fs.copyFileSync(sup[0].path,sup[0].target);
 let v=await f.host.call('trashConflicts',{ids:[bat[0].id,sup[0].id]});
 assert.equal(v.deleted,2);
 assert.equal(v.protectedCopies.length,0);
 assert.equal(v.rows.filter(r=>r.meta.series==='Batman'&&r.status==='Conflict').length,2);
 assert.equal(v.rows.find(r=>r.meta.series==='Superman').status,'Conflict');
 v=await f.host.call('trashConflict',{id:bat[1].id});
 assert.equal(v.method,'recycle-bin');
 assert.equal(v.rows.find(r=>r.id===bat[2].id).status,'Ready');
});

test('batch delete leaves unchanged and single-copy conflicts protected',async t=>{
 const f=fixture(t);
 const first=f.add('Flash','a');
 const second=f.add('Flash','b',2);
 const st=await f.scan();
 const target=st.rows[0].target;
 fs.renameSync(first,target);
 const rescanned=await f.scan();
 const ids=rescanned.rows.filter(r=>r.path===second).map(r=>r.id);
 const v=await f.host.call('trashConflicts',{ids});
 assert.equal(v.rows.length,1);
 assert.equal(v.rows[0].status,'Unchanged');
 assert.equal(v.rows[0].path,target);
 assert.equal(fs.existsSync(second),false);

 f.add('Solo','a');
 const solo=(await f.scan()).rows.find(r=>r.meta.series==='Solo');
 fs.copyFileSync(solo.path,solo.target);
 const soloState=await f.host.call('scan',{paths:[solo.path]});
 const solo2=soloState.rows[0];
 const protectedResult=await f.host.call('trashConflicts',{ids:[solo2.id]});
 assert.equal(protectedResult.deleted,0);
 assert.equal(protectedResult.protectedCopies.length,1);
 assert.ok(fs.existsSync(solo.path));
});

test('batch Keep Both resolves every selected group with unique suffixes',async t=>{
 const f=fixture(t);
 f.add('Saga','a',1);f.add('Saga','b',2);f.add('Saga','c',3);
 const long='Action Comics; Crime\'s Caravan; The Adventure of the Secret Submarine; The Pied Piper of Doom; Suddenly at War; '+ 'The Case of the Long Anthology; '.repeat(5);
 f.add(long,'a',1,{name:'anthology-a.cbz'});
 f.add(long,'b',2,{name:'anthology-b.cbz'});
 f.add('Other','a');f.add('Other','b');
 const st=await f.scan();
 const saga=st.rows.find(r=>r.meta.series==='Saga');
 const anthology=st.rows.find(r=>r.name==='anthology-a.cbz');
 const v=await f.host.call('keepBothConflicts',{ids:[saga.id,anthology.id]});
 assert.equal(v.resolvedGroups,2);
 assert.equal(v.updated,3);
 const resolved=v.rows.filter(r=>r.meta.series!=='Other');
 assert.equal(resolved.length,5);
 assert.ok(resolved.every(r=>r.status==='Ready'),JSON.stringify(resolved.map(r=>[r.name,r.status,r.proposed])));
 assert.equal(new Set(resolved.map(r=>r.target.toLowerCase())).size,5);
 assert.equal(v.rows.filter(r=>r.status==='Conflict').length,2);
 const renamed=await f.host.call('rename',{ids:resolved.map(r=>r.id)});
 assert.equal(renamed.renamed,5);
});

test('failed Recycle Bin deletion moves duplicates to _Deleted_Duplicates without overwriting and scanner skips it',async t=>{
 const f=fixture(t,'fail');
 const a=f.add('Spawn','a',1);
 const b=f.add('Spawn','b',2);
 const c=f.add('Spawn','c',3);
 const backup=path.join(f.lib,'_Deleted_Duplicates');fs.mkdirSync(backup);
 fs.writeFileSync(path.join(backup,path.basename(a)),'previous backup');
 fs.writeFileSync(path.join(backup,'Spawn [a] (2).cbz'),'second backup');
 const original=fs.readFileSync(a);
 let st=await f.scan();
 assert.equal(st.rows.length,3);
 let v=await f.host.call('trashConflict',{id:st.rows.find(r=>r.path===a).id});
 assert.equal(v.method,'backup-folder');
 assert.equal(v.folder,backup);
 assert.equal(v.folderName,'_Deleted_Duplicates');
 assert.equal(path.basename(v.deletion.destination),'Spawn [a] (3).cbz');
 assert.deepEqual(fs.readFileSync(v.deletion.destination),original);
 assert.equal(fs.readFileSync(path.join(backup,path.basename(a)),'utf8'),'previous backup');
 assert.equal(fs.existsSync(a),false);
 v=await f.host.call('trashConflicts',{ids:[st.rows.find(r=>r.path===b).id]});
 assert.equal(v.backupFolderCount,1);
 assert.equal(v.deletions[0].method,'backup-folder');
 assert.ok(fs.existsSync(path.join(backup,path.basename(b))));
 assert.equal(v.rows[0].status,'Ready');
 st=await f.scan();
 assert.deepEqual(st.rows.map(r=>r.path),[c]);
 st=await f.host.call('scan',{paths:[backup,path.join(backup,path.basename(b))],append:true});
 assert.deepEqual(st.rows.map(r=>r.path),[c]);
});

test('fallback deletion copies and removes the source across volumes',async t=>{
 const f=fixture(t,'fail');
 const a=f.add('Cross Volume','a',1);f.add('Cross Volume','b',2);
 const st=await f.scan();
 const original=fs.readFileSync(a);
 const rename=fs.renameSync;
 fs.renameSync=function(from,to){
  if(from===a){const e=new Error('cross-device link');e.code='EXDEV';throw e;}
  return rename.apply(this,arguments);
 };
 let v;
 try{v=await f.host.call('trashConflict',{id:st.rows.find(r=>r.path===a).id});}
 finally{fs.renameSync=rename;}
 assert.equal(v.method,'backup-folder');
 assert.equal(fs.existsSync(a),false);
 assert.deepEqual(fs.readFileSync(v.deletion.destination),original);
});

test('failed fallback retains the comic in the list and reports the error',async t=>{
 const f=fixture(t,'fail');
 const a=f.add('Locked','a',1);f.add('Locked','b',2);
 fs.writeFileSync(path.join(f.lib,'_Deleted_Duplicates'),'not a directory');
 const st=await f.scan();
 const v=await f.host.call('trashConflicts',{ids:[st.rows.find(r=>r.path===a).id]});
 assert.equal(v.deleted,0);
 assert.equal(v.errors.length,1);
 assert.equal(v.rows.length,2);
 assert.ok(fs.existsSync(a));
});
