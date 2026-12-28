'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const C=require('./renderer/core');
const {extract}=require('./archive');
const {writeComicInfo}=require('./comicinfo-writer');
const {createLookup,mergeOnline}=require('./lookup');
const SKIP=/^(\$RECYCLE\.BIN|System Volume Information|@eaDir|#recycle|#snapshot|\.Trash.*|\.recycle)$/i;
const key=p=>{const r=path.resolve(p);return process.platform==='win32'?r.toLowerCase():r;};
function exists(p){try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function normalizeInput(p) {
 let s=String(p||'').trim();
 if((s.startsWith('"')&&s.endsWith('"'))||(s.startsWith("'")&&s.endsWith("'")))s=s.slice(1,-1);
 if(!s)throw new Error('Choose a folder or enter a folder path.');
 if(process.platform==='win32') {
   s=s.replace(/\//g,'\\');
   if(s.startsWith('\\\\')&&!/^\\\\(?:\?\\UNC\\|[^\\]+\\[^\\]+)/i.test(s))throw new Error('Enter a complete network path, such as \\\\server\\share\\Comics.');
 }
 return path.resolve(s);
}
function conflictOnDisk(from,to,listing) {
 const dir=path.dirname(to),name=path.basename(to).toLowerCase();
 const names=listing||fs.readdirSync(dir);
 const hit=names.find(n=>n.toLowerCase()===name);
 if(hit!==undefined) {
   const actual=path.join(dir,hit);
   if(actual===from)return false;
   if(process.platform==='win32'&&actual.toLowerCase()===from.toLowerCase()&&path.basename(from)===hit)return false;
   return true;
 }
 return exists(to)&&to!==from;
}
function safeMove(from,to) {
 if(from===to)return;
 if(!exists(from))throw new Error('The original file no longer exists.');
 if(path.dirname(from)!==path.dirname(to))throw new Error('Renaming must stay in the same folder.');
 const name=path.basename(to);
 if(!name||name==='.'||name==='..'||/[\\/<>:"|?*\x00-\x1f]/.test(name)||/[. ]$/.test(name))throw new Error('Invalid destination filename.');
 if(conflictOnDisk(from,to))throw new Error('A file with the destination name already exists. Nothing was overwritten.');
 const caseOnly=process.platform==='win32'&&from.toLowerCase()===to.toLowerCase();
 if(caseOnly) {
   const tmp=path.join(path.dirname(from),'.comic-rename-'+crypto.randomUUID()+'.tmp');
   fs.renameSync(from,tmp);
   try{fs.renameSync(tmp,to);}catch(e){if(!exists(from))fs.renameSync(tmp,from);throw e;}
 } else {
   // A native rename notifies Windows Explorer and network shares of the new name.
   try {
     fs.renameSync(from,to);
   } catch(e) {
     if(e.code!=='EXDEV')throw e;
     const input=fs.openSync(from,'r');
     let created=false;
     try {
       try {
         const output=fs.openSync(to,'wx');created=true;
         try {
           const buf=Buffer.allocUnsafe(1024*1024);let n;
           while((n=fs.readSync(input,buf,0,buf.length,null))>0) {
             let written=0;while(written<n)written+=fs.writeSync(output,buf,written,n-written);
           }
         }finally{fs.closeSync(output);}
         const st=fs.statSync(from);try{fs.utimesSync(to,st.atime,st.mtime);}catch{}
       } finally {fs.closeSync(input);}
       if(!exists(to))throw new Error('The copied file could not be verified.');
       fs.unlinkSync(from);
     }catch(err) {
       if(created&&exists(from)){try{fs.unlinkSync(to);}catch{}}
       throw err;
     }
   }
 }
 if(!exists(to)) {
   const e=new Error('Windows did not confirm the renamed file. Check the folder before trying again.');
   e.code='RENAME_UNVERIFIED';throw e;
 }
}
function validSource(source) {
 return typeof source==='string'&&source.split(' + ').every(s=>['ComicVine','GCD','Wikipedia','OpenLibrary','Metron'].includes(s));
}
function createHost(opts) {
 const dir=opts.dataDir;fs.mkdirSync(dir,{recursive:true});
 const load=(name,def)=>{try{return JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch(e){if(e.code==='ENOENT')return def;throw new Error('Cannot read '+name+': '+e.message);}};
 const save=(name,data)=>{const p=path.join(dir,name);fs.writeFileSync(p+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(p+'.tmp',p);};
 let settings=Object.assign({},C.DEFAULTS,load('settings.json',{}));
 let publisherMemory=Object.assign(Object.create(null),load('publisher-memory.json',{}));
 function savedPublisher(series) {
  const k=C.seriesKey(series);
  const v=k&&Object.prototype.hasOwnProperty.call(publisherMemory,k)?publisherMemory[k]:null;
  return v&&typeof v.publisher==='string'&&v.publisher?v:null;
 }
 function savePublishers(entries) {
  const next=Object.assign(Object.create(null),publisherMemory);
  let changed=false;
  for(const e of entries) {
   const publisher=C.normalizePublisher(e.publisher),series=String(e.series||'').trim(),k=C.seriesKey(series);
   if(!k||!publisher)continue;
   next[k]={publisher,series,updatedAt:new Date().toISOString()};changed=true;
  }
  if(changed){save('publisher-memory.json',next);publisherMemory=next;}
 }
 function folderPublisher(file) {
  const parent=path.dirname(file),grandparent=path.dirname(parent);
  for(const dir of [parent,grandparent]) {
   const pub=C.publisher(path.basename(dir));
   if(pub)return pub;
  }
  return '';
 }
 function localMetadata(file,embedded) {
  const parsed=C.parseFilename(path.basename(file));
  const meta=Object.assign({},parsed,embedded.meta);
  // Keep a more precise filename date when embedded metadata only has the same year/month.
  if(embedded.meta.date&&parsed.date&&parsed.date.length>embedded.meta.date.length&&parsed.date.startsWith(embedded.meta.date))meta.date=parsed.date;
  const out={meta,source:embedded.source||'Filename'};
  const xmlPublisher=embedded.source==='ComicInfo.xml'&&!!embedded.meta.publisher;
  out.xmlPublisher=xmlPublisher;
  const saved=savedPublisher(meta.series)||savedPublisher(parsed.series);
  if(!xmlPublisher&&saved) {
   meta.publisher=saved.publisher;
   out.source='Saved Publisher';
   out.publisherSource='Saved Publisher';
  } else if(!meta.publisher) {
   const hint=folderPublisher(file);
   if(hint){meta.publisher=hint;out.source='Folder';out.publisherSource='Folder';}
  }
  return out;
 }
 function propagatePublishers(entries,excludeIds) {
  const excluded=new Set(excludeIds.map(Number));
  const keys=new Set(entries.filter(e=>e.publisher).map(e=>C.seriesKey(e.series)).filter(Boolean));
  for(const r of rows) {
   if(excluded.has(r.id)||r.manual||r.xmlPublisher)continue;
   const k=C.seriesKey(r.meta.series);
   if(!keys.has(k))continue;
   const saved=savedPublisher(r.meta.series);
   if(saved&&(!r.meta.publisher||['Folder','Saved Publisher'].includes(r.publisherSource))) {
    r.meta.publisher=saved.publisher;r.source='Saved Publisher';r.publisherSource='Saved Publisher';
   }
  }
 }
 function recordPublishers(entries,ids) {
  savePublishers(entries);
  propagatePublishers(entries,ids);
 }
 let remembered=load('metadata.json',{});
 let history=load('undo.json',[]);
 let rows=[],nextId=1,root='',lastPaths=[],busy=false,cancel=false;
 const cacheFile=opts.cacheFile||path.join(dir,'lookup-cache.json');
 const lookup=createLookup(opts.fetch||globalThis.fetch,{
   cacheFile,persist:settings.saveLookupCache!==false,
   paceMs:opts.paceMs!==undefined?opts.paceMs:200,
   retryMs:opts.retryMs,sleep:opts.sleep
 });
 let currentProgress=null;
 const progress=p=>{currentProgress=p;if(opts.progress)opts.progress(p);};
 function beginLookup() {
   lookup.begin({
     notify:notice=>{if(currentProgress&&currentProgress.type==='lookup')progress(Object.assign({},currentProgress,{notice}));},
     cancelled:()=>cancel
   });
 }
 function cacheInfo() {
   let bytes=0;try{bytes=fs.statSync(cacheFile).size;}catch(e){if(e.code!=='ENOENT')throw e;}
   return {bytes,enabled:settings.saveLookupCache!==false};
 }
 function validateSettings(input) {
   const s=Object.assign({},settings,input);
   s.template=String(s.template||'').trim();
   if(!s.template)throw new Error('Enter a filename template.');
   const tokens=[...s.template.matchAll(/\{([^{}]*)\}/g)].map(m=>m[1]);
   if(!tokens.length||tokens.some(t=>!['series','issue','volume','publisher','date','year','title'].includes(t)))throw new Error('Use at least one valid filename token.');
   if(/[{}]/.test(s.template.replace(/\{[^{}]*\}/g,'')))throw new Error('The filename template contains an unmatched brace.');
   s.padding=Number(s.padding);
   if(!Number.isInteger(s.padding)||s.padding<1||s.padding>6)throw new Error('Issue padding must be between 1 and 6 digits.');
   if(!['YYYY-MM-DD','YYYY'].includes(s.dateFormat))throw new Error('Invalid date format.');
   if(!['store_date','cover_date'].includes(s.dateSource))throw new Error('Invalid publication date preference.');
   for(const f of ['recursive','online','allowIncomplete','saveLookupCache','writeComicInfo'])s[f]=!!s[f];
   s.metronUser=String(s.metronUser||'').trim();
   s.metronPassword=String(s.metronPassword||'');
   s.comicVineKey=String(s.comicVineKey||'').trim();
   return s;
 }
 function view() {
   const listings=new Map(),counts=new Map();
   const result=rows.map(r=>{
     const name=path.basename(r.path),ext=path.extname(r.path);
     const proposed=C.render(r.meta,settings,ext);
     const target=path.join(path.dirname(r.path),proposed);
     const k=path.dirname(target).toLowerCase()+'\0'+proposed.toLowerCase();
     counts.set(k,(counts.get(k)||0)+1);
     return Object.assign({},r,{meta:Object.assign({},r.meta),name,proposed,target,k});
   });
   for(const r of result) {
     const d=path.dirname(r.path);
     if(!listings.has(d)){try{listings.set(d,fs.readdirSync(d));}catch{listings.set(d,null);}}
     const list=listings.get(d);
     r.detail='';
     if(!list){r.status='Conflict';r.detail='The folder is unavailable.';}
     else if(counts.get(r.k)>1||conflictOnDisk(r.path,r.target,list)){r.status='Conflict';r.detail=counts.get(r.k)>1?'Multiple files would get the same name.':'A file with this name already exists.';}
     else if(r.name===r.proposed)r.status='Unchanged';
     else if(!r.meta.publisher||!r.meta.date)r.status=!r.meta.publisher&&!r.meta.date?'Missing Publisher & Date':!r.meta.publisher?'Missing Publisher':'Missing Date';
     else r.status='Ready';
     r.canRename=r.status==='Ready'||(r.status.startsWith('Missing')&&settings.allowIncomplete);
     if(!r.meta.series){r.canRename=false;r.detail='Enter a series name.';}
     if(r.error)r.detail=r.error;
     delete r.k;
   }
   return {rows:result,settings:Object.assign({},settings),lookupCache:cacheInfo(),publisherMemoryCount:Object.keys(publisherMemory).length,root,canUndo:history.some(b=>b.items.length),undoCount:history.length};
 }
 function remember(r) {
   if(r.source==='Manual'||r.manual)remembered[key(r.path)]={meta:r.meta,source:r.source};
 }
 function persistMemory(){save('metadata.json',remembered);}
 async function scan(a={}) {
   let paths=a.paths;
   if(!paths) {
     if(a.root){root=normalizeInput(a.root);paths=[root];}
     else paths=lastPaths;
   } else if(!a.append) {
     root=paths.length===1&&exists(paths[0])&&fs.statSync(paths[0]).isDirectory()?path.resolve(paths[0]):'';
   }
   if(!paths||!paths.length)throw new Error('Choose a folder first.');
   paths=paths.map(normalizeInput);
   const files=[],seen=new Set(),warnings=[];
   const walk=(p,explicit)=>{
     let st;
     try{st=explicit?fs.statSync(p):fs.lstatSync(p);}catch(e){if(explicit)throw new Error('Cannot open '+p+'. Check that the drive or network share is connected.');warnings.push('Cannot read '+p);return;}
     if(st.isSymbolicLink())return;
     if(st.isDirectory()) {
       let ents;try{ents=fs.readdirSync(p,{withFileTypes:true});}catch(e){if(explicit)throw e;warnings.push('Cannot read '+p);return;}
       ents.sort((x,y)=>x.name.localeCompare(y.name,undefined,{numeric:true,sensitivity:'base'}));
       for(const e of ents) {
         if(e.isSymbolicLink())continue;
         if(e.isDirectory()){if(settings.recursive&&!SKIP.test(e.name)&&!e.name.startsWith('.'))walk(path.join(p,e.name),false);}
         else if(e.isFile()&&C.EXT.test(e.name)&&!e.name.startsWith('._'))walk(path.join(p,e.name),false);
       }
     }else if(st.isFile()&&C.EXT.test(p)&&!seen.has(key(p))){seen.add(key(p));files.push(p);}
   };
   for(const p of paths)walk(p,true);
   if(!a.append)rows=[];
   lastPaths=a.append?[...new Set(lastPaths.concat(paths))]:paths;
   const existing=new Set(rows.map(r=>key(r.path)));
   cancel=false;
   for(let i=0;i<files.length;i++) {
     if(cancel)break;
     const p=files[i];if(existing.has(key(p)))continue;
     progress({type:'scan',current:i+1,total:files.length,name:path.basename(p)});
     const embedded=await extract(p,opts.archiveOptions||{});
     const local=localMetadata(p,embedded);
     const r={id:nextId++,path:p,meta:local.meta,source:local.source,warning:embedded.warning||'',selected:true,xmlPublisher:local.xmlPublisher};
     if(local.publisherSource)r.publisherSource=local.publisherSource;
     if(remembered[key(p)]){r.meta=Object.assign({},remembered[key(p)].meta);r.source=remembered[key(p)].source;r.manual=true;}
     rows.push(r);
   }
   if(settings.online&&!cancel)await doLookup(rows.filter(r=>files.includes(r.path)&&!r.manual).map(r=>r.id),true);
   const v=view();v.warnings=warnings;return v;
 }
 function getRow(id){const r=rows.find(x=>x.id===Number(id));if(!r)throw new Error('File is no longer in the preview.');return r;}
 function seriesGroup(meta) {
   const series=String(meta.series||'');
   const annual=/^annual(?:\s|$)/i.test(meta.issue||'')&&!/annual$/i.test(series);
   return C.seriesKey(annual?series+' Annual':series);
 }
 function issueRanges() {
   const ranges=new Map();
   for(const r of rows) {
     const m=String(r.meta.issue||'').trim().match(/^(?:annual\s*)?#?\s*(\d+(?:\.\d+)?)[a-z]*$/i);
     if(!m)continue;
     const k=seriesGroup(r.meta),n=parseFloat(m[1]);
     if(k&&Number.isFinite(n))ranges.set(k,Math.max(ranges.get(k)||0,n));
   }
   return ranges;
 }
 async function doLookup(ids,automatic=false) {
   const wanted=new Set(ids.map(Number));
   const targets=rows.filter(r=>wanted.has(r.id)&&!(automatic&&r.manual));
   let matched=0,current=0;const errors=new Set();cancel=false;
   const ranges=issueRanges(),groups=new Map();
   for(const r of targets) {
     const k=seriesGroup(r.meta);
     if(!groups.has(k))groups.set(k,[]);
     groups.get(k).push(r);
   }
   beginLookup();
   try {
    outer: for(const [k,group] of groups) {
     if(cancel)break;
     const inputs=group.map(r=>{
       const saved=savedPublisher(r.meta.series);
       const input=Object.assign({},r.meta,{seriesMaxIssue:ranges.get(k)||0});
       if(saved&&!r.xmlPublisher)input.rememberedPublisher=saved.publisher;
       return input;
     });
     progress({type:'lookup',current:current+1,total:targets.length,name:group[0].meta.series||path.basename(group[0].path)});
     const prepared=settings.comicVineKey?await lookup.prepareSeries(inputs,settings):null;
     for(let i=0;i<group.length;i++) {
       if(cancel)break outer;
       const r=group[i],input=inputs[i],saved=savedPublisher(r.meta.series);
       current++;
       progress({type:'lookup',current,total:targets.length,name:r.meta.series||path.basename(r.path)});
       const pre=prepared?{results:prepared.results.get(i)||[],error:prepared.errors.get(i)||''}:undefined;
       const res=await lookup.search(input,settings,undefined,pre);
       res.errors.forEach(e=>errors.add(e));
       const best=res.results.find(c=>c.score>=90);
       if(best) {
         const merged=mergeOnline(r.meta,r.source,best);
         if(saved&&!r.xmlPublisher)merged.publisher=saved.publisher;
         else if(r.source==='ComicBookInfo'&&r.meta.publisher)merged.publisher=r.meta.publisher;
         if(JSON.stringify(merged)!==JSON.stringify(r.meta)||r.source!=='ComicInfo.xml') {
           r.meta=merged;r.source=best.source;r.manual=false;delete remembered[key(r.path)];
           if(saved&&!r.xmlPublisher)r.publisherSource='Saved Publisher';
         }
         matched++;
       }
       if(current%50===0)lookup.flush();
       // Avoid repeatedly waiting for network timeouts when offline.
       if(!res.results.length&&res.errors.length&&res.errors.every(e=>/Could not reach/.test(e)))break outer;
     }
    }
   } finally {
     lookup.flush();
     if(lookup.cacheError())errors.add(lookup.cacheError());
     lookup.end();
     persistMemory();
   }
   return Object.assign(view(),{matched,lookupErrors:[...errors],cancelled:cancel});
 }
 function cleanMeta(input) {
   const out={};
   for(const f of C.FIELDS)out[f]=String(input[f]==null?'':input[f]).trim();
   if(!out.series)throw new Error('Series is required.');
   if(!C.validInputDate(out.date))throw new Error('Enter a valid date: YYYY-MM-DD, YYYY-MM, or YYYY.');
   out.publisher=C.normalizePublisher(out.publisher);
   return out;
 }
 function transferMemory(from,to) {
   lastPaths=lastPaths.map(p=>key(p)===key(from)?to:p);
   if(remembered[key(from)]){remembered[key(to)]=remembered[key(from)];delete remembered[key(from)];}
 }
 function identity(p){const st=fs.statSync(p);return {size:st.size,ino:st.ino,mtimeMs:st.mtimeMs};}
 const M={
   state(){return view();},
   filePath(a){const r=getRow(a.id);if(!exists(r.path))throw new Error('This comic file no longer exists.');return r.path;},
   async pickFolder(){const p=await opts.pickFolder();return p?scan({root:p}):view();},
   async pickFiles(){const p=opts.pickFiles?await opts.pickFiles():[];return p&&p.length?scan({paths:p,append:rows.length>0}):view();},
   scan,
   clear(){rows=[];root='';lastPaths=[];return view();},
   removeRenamed() {
     const ids=new Set(view().rows.filter(r=>r.status==='Unchanged'||r.renamedInSession).map(r=>r.id));
     // Only remove preview entries. Files and undo history remain untouched.
     rows=rows.filter(r=>!ids.has(r.id));
     return Object.assign(view(),{removed:ids.size});
   },
   saveSettings(a){
     const s=validateSettings(a);save('settings.json',s);
     const changed=s.metronUser!==settings.metronUser||s.metronPassword!==settings.metronPassword;
     settings=s;lookup.setPersistence(s.saveLookupCache);
     if(changed)lookup.resetMetron();
     return view();
   },
   cacheInfo(){return cacheInfo();},
   clearLookupCache(){lookup.clearCache();return view();},
   async testKey(a){const k=String(a.key||'').trim();if(!k)throw new Error('Enter a Comic Vine API key first.');return lookup.testKey(k);},
   async search(a){
     const r=getRow(a.id);const meta=Object.assign({},r.meta,a.meta||{});
     const query=a.query?String(a.query).trim():undefined;
     const saved=savedPublisher(query||meta.series);
     if(saved&&!r.xmlPublisher)meta.rememberedPublisher=saved.publisher;
     if(!query||C.seriesKey(query)===seriesGroup(r.meta)||C.seriesKey(query)===C.seriesKey(r.meta.series))meta.seriesMaxIssue=issueRanges().get(seriesGroup(r.meta))||0;
     cancel=false;beginLookup();
     try{return await lookup.search(meta,settings,query);}finally{lookup.end();}
   },
   lookup(a){return doLookup(a.ids||rows.map(r=>r.id));},
   edit(a) {
     const r=getRow(a.id),meta=cleanMeta(a.meta);
     const originalSeries=r.meta.series;
     r.meta=meta;r.source=validSource(a.source)?a.source:'Manual';
     r.manual=true;r.error='';delete r.publisherSource;remember(r);persistMemory();
     if(meta.publisher) {
       const entries=[];
       if(originalSeries&&C.seriesKey(originalSeries)!==C.seriesKey(meta.series))entries.push({series:originalSeries,publisher:meta.publisher});
       entries.push({series:meta.series,publisher:meta.publisher});
       recordPublishers(entries,[r.id]);
     }
     return view();
   },
   batch(a) {
     const ids=(a.ids||[]).map(Number);if(!ids.length)throw new Error('Select at least one file.');
     const changes={};
     for(const f of ['series','publisher','volume','date'])if(a.changes&&Object.prototype.hasOwnProperty.call(a.changes,f))changes[f]=String(a.changes[f]).trim();
     if(!Object.keys(changes).length)throw new Error('Choose at least one field to apply.');
     if('series'in changes&&!changes.series)throw new Error('Series cannot be empty.');
     if('date'in changes&&!C.validInputDate(changes.date))throw new Error('Enter a valid publication date.');
     if('publisher'in changes)changes.publisher=C.normalizePublisher(changes.publisher);
     const entries=[];
     for(const id of ids){
       const r=getRow(id),originalSeries=r.meta.series;
       Object.assign(r.meta,changes);r.source='Manual';r.manual=true;r.error='';remember(r);
       if(changes.publisher) {
         delete r.publisherSource;
         if(originalSeries&&C.seriesKey(originalSeries)!==C.seriesKey(r.meta.series))entries.push({series:originalSeries,publisher:changes.publisher});
         entries.push({series:r.meta.series,publisher:changes.publisher});
       }
     }
     persistMemory();recordPublishers(entries,ids);return view();
   },
   async batchSearch(a) {
     const ids=(a.ids||[]).map(Number);if(!ids.length)throw new Error('Select at least one file.');
     ids.forEach(getRow);
     const ranges=issueRanges();
     const max=Math.max(0,...ids.map(getRow).filter(r=>C.seriesKey(r.meta.series)===C.seriesKey(a.query)||seriesGroup(r.meta)===C.seriesKey(a.query)).map(r=>ranges.get(seriesGroup(r.meta))||0));
     cancel=false;beginLookup();
     try{return await lookup.batchSearch(a.query,settings,max);}finally{lookup.end();}
   },
   async batchDates(a) {
     const items=(a.ids||[]).map(getRow);
     cancel=false;beginLookup();
     try{return await lookup.volumeDates(a.volumeId,items,settings,a.context||{});}finally{lookup.end();}
   },
   async batchFix(a) {
     const ids=[...new Set((a.ids||[]).map(Number))];
     if(!ids.length)throw new Error('Select at least one file.');
     const items=ids.map(getRow),changes={};
     for(const f of ['series','publisher','volume','date']) {
       if(a.changes&&Object.prototype.hasOwnProperty.call(a.changes,f))changes[f]=String(a.changes[f]).trim();
     }
     if(!Object.keys(changes).length&&!a.refetchDates)throw new Error('Choose at least one field to apply.');
     if('series'in changes&&!changes.series)throw new Error('Series cannot be empty.');
     if('publisher'in changes&&!changes.publisher)throw new Error('Enter or choose a publisher, or uncheck Apply Publisher.');
     if('date'in changes&&!C.validInputDate(changes.date))throw new Error('Enter a valid publication date.');
     if('publisher'in changes)changes.publisher=C.normalizePublisher(changes.publisher);
     if(a.refetchDates&&'date'in changes)throw new Error('Choose either a manual publication date or Comic Vine issue dates.');
     let fetched={dates:{},missing:[]};
     if(a.refetchDates) {
       cancel=false;beginLookup();
       try{fetched=await lookup.volumeDates(a.volumeId,items,settings,a.context||{});}finally{lookup.end();}
     }
     const allowed=['ComicVine','GCD','Wikipedia','OpenLibrary','Metron','Manual'];
     const entries=[];
     for(const r of items) {
       const originalSeries=r.meta.series;
       const sources=[];
       for(const f of Object.keys(changes)) {
         const src=a.sources&&a.sources[f];
         sources.push(allowed.includes(src)?src:'Manual');
       }
       Object.assign(r.meta,changes);
       if(a.refetchDates&&fetched.dates[r.id]){r.meta.date=fetched.dates[r.id];sources.push(fetched.dateSources&&fetched.dateSources[r.id]||'ComicVine');}
       if(sources.length) {
         r.source=sources.find(src=>src!=='Manual')||'Manual';
         r.manual=true;r.error='';remember(r);
       }
       if(changes.publisher) {
         delete r.publisherSource;
         if(originalSeries&&C.seriesKey(originalSeries)!==C.seriesKey(r.meta.series))entries.push({series:originalSeries,publisher:changes.publisher});
         entries.push({series:r.meta.series,publisher:changes.publisher});
       }
     }
     persistMemory();recordPublishers(entries,ids);
     return Object.assign(view(),{updated:items.length,datesUpdated:Object.keys(fetched.dates).length,datesMissing:fetched.missing.length});
   },
   reset(a) {
     // Resetting removes the saved override; the next rescan reloads the file.
     const r=getRow(a.id);delete remembered[key(r.path)];persistMemory();
     return extract(r.path,opts.archiveOptions||{}).then(e=>{
       const local=localMetadata(r.path,e);
       r.meta=local.meta;r.source=local.source;r.manual=false;r.error='';r.xmlPublisher=local.xmlPublisher;
       if(local.publisherSource)r.publisherSource=local.publisherSource;else delete r.publisherSource;
       return view();
     });
   },
   async clearPublisherMemory() {
     save('publisher-memory.json',{});
     publisherMemory=Object.create(null);
     for(const r of rows) {
       if(r.manual||r.publisherSource!=='Saved Publisher')continue;
       const e=await extract(r.path,opts.archiveOptions||{});
       const local=localMetadata(r.path,e);
       r.meta.publisher=local.meta.publisher||'';
       if(r.source==='Saved Publisher')r.source=local.source;
       if(local.publisherSource)r.publisherSource=local.publisherSource;else delete r.publisherSource;
     }
     return view();
   },
   rename(a) {
     const ids=new Set((a.ids||[]).map(Number)),batch={time:new Date().toISOString(),items:[]},errors=[],metadataWarnings=[];
     let metadataWritten=0;
     const initial=view();
     for(const r of initial.rows) {
       if(!ids.has(r.id))continue;
       const live=getRow(r.id);
       try {
         const current=view().rows.find(x=>x.id===r.id);
         if(!current.canRename)throw new Error(current.detail||current.status);
         if(a.expected&&a.expected[r.id]!==undefined&&a.expected[r.id]!==current.proposed)throw new Error('The preview changed. Review the proposed filename and try again.');
         const item={from:r.path,to:current.target,identity:identity(r.path),pending:true};
         if(!history.includes(batch))history.push(batch);
         batch.items.push(item);
         save('undo.json',history);
         try{
           safeMove(item.from,item.to);
           if(!exists(item.to)){const e=new Error('The renamed file could not be verified.');e.code='RENAME_UNVERIFIED';throw e;}
         }catch(e){
           if(e.code!=='RENAME_UNVERIFIED'){batch.items.pop();if(!batch.items.length)history.splice(history.indexOf(batch),1);save('undo.json',history);}
           throw e;
         }
         item.pending=false;
         live.path=item.to;live.error='';live.renamedInSession=true;transferMemory(item.from,item.to);
         if(settings.writeComicInfo&&/\.cbz$/i.test(item.to)) {
           try {
             const written=writeComicInfo(item.to,live.meta);
             if(written.written){item.identity=identity(item.to);metadataWritten++;}
           }catch(e){metadataWarnings.push(path.basename(item.to)+': '+e.message);}
         }
         save('undo.json',history);persistMemory();
       }catch(e){live.error=e.message;errors.push({name:path.basename(live.path),error:e.message});}
     }
     return Object.assign(view(),{renamed:batch.items.length,errors,metadataWritten,metadataWarnings});
   },
   undo() {
     const batch=history[history.length-1];
     if(!batch)throw new Error('There is no rename batch to undo.');
     let restored=0;const errors=[],remaining=[];
     for(const item of batch.items.slice().reverse()) {
       try {
         if(item.pending&&exists(item.from)&&!exists(item.to))continue;
         if(!exists(item.to))throw new Error('The renamed file is missing.');
         const st=identity(item.to);
         if(st.size!==item.identity.size||(item.identity.ino&&st.ino&&st.ino!==item.identity.ino))throw new Error('The renamed file has changed since this batch.');
         safeMove(item.to,item.from);
         transferMemory(item.to,item.from);
         const r=rows.find(x=>key(x.path)===key(item.to));if(r){r.path=item.from;r.error='';r.renamedInSession=false;}
         restored++;
       }catch(e){remaining.unshift(item);errors.push({name:path.basename(item.to),error:e.message});}
     }
     if(remaining.length)batch.items=remaining;else history.pop();
     save('undo.json',history);persistMemory();
     return Object.assign(view(),{restored,errors});
   }
 };
 return {
   async call(method,args={}) {
     if(method==='cancel'){cancel=true;return true;}
     if(!Object.prototype.hasOwnProperty.call(M,method))throw new Error('Unknown operation.');
     if(busy)throw new Error('Another operation is in progress.');
     busy=true;
     try{return await M[method](args);}finally{busy=false;}
   },
   isBusy(){return busy;}
 };
}
module.exports={createHost,safeMove,normalizeInput};
