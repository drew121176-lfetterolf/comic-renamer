'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const C=require('./core');
const {extract,extractCover}=require('./archive');
const {writeComicInfo}=require('./comicinfo-writer');
const {createLookup,mergeOnline}=require('./lookup');
const {verifyGcdDb,extractGcdZip,createLocalGcd}=require('./gcd-local');
const visualDup=require('./visual-dup');
const coverOcr=require('./cover-ocr');
const DELETED_DIR='_Deleted_Duplicates';
const SKIP=/^(\$RECYCLE\.BIN|System Volume Information|@eaDir|#recycle|#snapshot|\.Trash.*|\.recycle|_Deleted_Duplicates)$/i;
const key=p=>{const r=path.resolve(p);return process.platform==='win32'?r.toLowerCase():r;};
// Case-insensitive destination key catches collisions on Unraid/Linux SMB shares mounted on Windows
const ciKey=p=>path.resolve(p).toLowerCase();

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
 let names=listing;
 if(names===undefined) {
   try{names=fs.readdirSync(dir);}catch(e){if(e.code==='ENOENT')return false;throw e;}
 }
 if(!names)return false;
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
 const name=path.basename(to);
 if(!name||name==='.'||name==='..'||/[\\/<>:"|?*\x00-\x1f]/.test(name)||/[. ]$/.test(name))throw new Error('Invalid destination filename.');
 const destDir=path.dirname(to);
 if(!exists(destDir))fs.mkdirSync(destDir,{recursive:true});
 if(conflictOnDisk(from,to))throw new Error('A file with the destination name already exists. Nothing was overwritten.');
 const caseOnly=from.toLowerCase()===to.toLowerCase();
 if(caseOnly&&process.platform==='win32') {
   const tmp=path.join(path.dirname(from),'.comic-rename-'+crypto.randomUUID()+'.tmp');
   fs.renameSync(from,tmp);
   try{fs.renameSync(tmp,to);}catch(e){if(!exists(from))fs.renameSync(tmp,from);throw e;}
 } else {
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
   const e=new Error('File system did not confirm the renamed file. Check the folder before trying again.');
   e.code='RENAME_UNVERIFIED';throw e;
 }
}
function cleanupEmptyDirs(dirs,protectedDirs) {
 const stop=new Set(protectedDirs.filter(Boolean).map(d=>ciKey(d)));
 const sorted=[...new Set(dirs.filter(Boolean).map(d=>path.resolve(d)))].sort((a,b)=>b.length-a.length);
 for(let cur of sorted) {
   while(cur&&!stop.has(ciKey(cur))) {
     const parent=path.dirname(cur);
     if(parent===cur)break;
     try {
       const entries=fs.readdirSync(cur);
       if(entries.length)break;
       fs.rmdirSync(cur);
       cur=parent;
     }catch{break;}
   }
 }
}
function validSource(source) {
 return typeof source==='string'&&source.split(' + ').every(s=>['ComicVine','GCD','Local GCD','Wikipedia','OpenLibrary','Metron'].includes(s));
}

function createHost(opts) {
 const dir=opts.dataDir;fs.mkdirSync(dir,{recursive:true});
 const load=(name,def)=>{try{return JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch(e){if(e.code==='ENOENT')return def;return def;}};
 const save=(name,data)=>{const p=path.join(dir,name);fs.writeFileSync(p+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(p+'.tmp',p);};
 const saveCompact=(name,data)=>{const p=path.join(dir,name);fs.writeFileSync(p+'.tmp',JSON.stringify(data),{mode:0o600});fs.renameSync(p+'.tmp',p);};

 let settings=Object.assign({},C.DEFAULTS,load('settings.json',{}));
 const savedOcrSettings=load('settings.json',{})||{};
 let publisherMemory=Object.assign(Object.create(null),load('publisher-memory.json',{}));
 let scanIndex=Object.assign(Object.create(null),load('scan-index.json',{}));
 const localGcd=createLocalGcd(settings.gcdDbPath||'');
 coverOcr.configureGpuOcr({idleSeconds:savedOcrSettings.ocrGpuIdleSeconds??null,minFreeMb:savedOcrSettings.ocrGpuMinFreeMb??null});

 // Byte-budgeted LRU cover cache (default 2.5 GB, configurable via COVER_CACHE_MB)
 const coverCacheMb=Math.max(32,Number(opts.coverCacheMb||process.env.COVER_CACHE_MB||2560)||2560);
 const COVER_CACHE_MAX_BYTES=coverCacheMb*1024*1024;
 const coverCache=new Map();
 let coverCacheBytes=0;
 let closed=false;
 let prewarmGen=0;

 const scanWorkers=Math.max(1,Math.min(32,Number(opts.scanWorkers||process.env.SCAN_WORKERS||8)||8));

 function evictCoversIfNeeded(incomingBytes) {
  while(coverCache.size>0&&coverCacheBytes+incomingBytes>COVER_CACHE_MAX_BYTES) {
   const oldestKey=coverCache.keys().next().value;
   const oldestVal=coverCache.get(oldestKey);
   coverCache.delete(oldestKey);
   if(oldestVal&&oldestVal.bytes)coverCacheBytes=Math.max(0,coverCacheBytes-oldestVal.bytes);
  }
 }

 function getCachedCoverSync(filePath,sizeMode='card',stObj) {
  let st=stObj;
  if(!st) {
   try{st=fs.statSync(filePath);}catch{return null;}
  }
  const ck=key(filePath)+'|'+sizeMode+'|'+st.mtimeMs+'|'+st.size;
  if(coverCache.has(ck)) {
   const v=coverCache.get(ck);
   coverCache.delete(ck);coverCache.set(ck,v);
   return v;
  }
  return null;
 }

 async function getCachedCover(filePath,sizeMode='card') {
  const mode=sizeMode==='full'?'full':'card';
  const st=fs.statSync(filePath);
  const ck=key(filePath)+'|'+mode+'|'+st.mtimeMs+'|'+st.size;
  if(coverCache.has(ck)) {
   const v=coverCache.get(ck);
   coverCache.delete(ck);coverCache.set(ck,v);
   return v;
  }
  const maxWidth=mode==='full'?1600:760;
  const quality=mode==='full'?90:84;
  const info=await extractCover(filePath,{
   commands:opts.archiveOptions&&opts.archiveOptions.commands,
   resize:opts.resizeCover,
   maxWidth,
   quality
  });
  const bytes=info&&info.buffer?info.buffer.length:0;
  const etag='"'+crypto.createHash('sha1').update(ck).digest('hex').slice(0,16)+'"';
  const entry=Object.assign({},info,{etag,bytes,mtimeMs:st.mtimeMs,size:st.size});
  if(bytes<=COVER_CACHE_MAX_BYTES) {
   evictCoversIfNeeded(bytes);
   coverCache.set(ck,entry);
   coverCacheBytes+=bytes;
  }
  return entry;
 }

 function prewarmConflictCovers(conflictRows) {
  if(closed||!conflictRows||!conflictRows.length)return;
  const myGen=++prewarmGen;
  const list=conflictRows.slice(0,400); // cap single prewarm wave
  let idx=0;
  const workers=Math.min(4,list.length);
  const runWorker=async()=>{
   while(!closed&&myGen===prewarmGen&&idx<list.length) {
    const r=list[idx++];
    try {
     if(!exists(r.path))continue;
     const hit=getCachedCoverSync(r.path,'card',{mtimeMs:r.mtimeMs||0,size:r.size||0});
     if(!hit)await getCachedCover(r.path,'card');
    }catch{}
   }
  };
  for(let i=0;i<workers;i++)setImmediate(()=>{ runWorker().catch(()=>{}); });
 }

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
  for(const d of [parent,grandparent]) {
   const pub=C.publisher(path.basename(d));
   if(pub)return pub;
  }
  return '';
 }
 function localMetadata(file,embedded) {
  const parsed=C.parseFilename(path.basename(file));
  const meta=Object.assign({},parsed,embedded.meta);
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
 const cacheFile=opts.cacheFile||path.join(dir,'lookup-cache.json');
 const lookup=createLookup(opts.fetch,{cacheFile,persist:settings.saveLookupCache,paceMs:opts.paceMs});
 let rows=[],root='',lastPaths=[],nextId=1,busy=false,cancel=false;
 const progress=opts.progress||(()=>{});

 function cacheInfo() {
  let bytes=0,entries=0;
  try{
   const st=fs.statSync(cacheFile);
   bytes=st.size;
   const raw=JSON.parse(fs.readFileSync(cacheFile,'utf8'));
   if(raw&&Array.isArray(raw.entries))entries=raw.entries.length;
   else if(raw&&typeof raw==='object')entries=Object.keys(raw).length;
  }catch{}
  return {bytes,entries,enabled:!!settings.saveLookupCache};
 }
 function beginLookup(){lookup.begin(()=>cancel);}
 function validateSettings(a) {
   const next=Object.assign({},settings,a);
   const pad=Number(next.padding);
   if(!Number.isInteger(pad)||pad<1||pad>6)throw new Error('Issue padding must be between 1 and 6 digits.');
   if(!['YYYY-MM-DD','YYYY-MM','YYYY'].includes(next.dateFormat))throw new Error('Invalid date format.');
   if(!['store_date','cover_date','on_sale'].includes(next.dateSource))throw new Error('Invalid date preference.');
   if(!String(next.template||'').trim())throw new Error('Enter a filename template.');
   next.padding=pad;
   next.recursive=!!next.recursive;next.online=!!next.online;next.allowIncomplete=!!next.allowIncomplete;next.writeComicInfo=!!next.writeComicInfo;next.saveLookupCache=!!next.saveLookupCache;
   next.removeEmptyFolders=!!next.removeEmptyFolders;
   next.comicVineKey=String(next.comicVineKey||'').trim();
   next.metronUser=String(next.metronUser||'').trim();
   next.metronPassword=String(next.metronPassword||'').trim();
   next.outputDir=String(next.outputDir||'').trim();
   next.gcdDbPath=String(next.gcdDbPath||'').trim();
   if(!['off','cpu','gpu'].includes(next.coverOcrEngine))next.coverOcrEngine='cpu';
   {const v=Number(next.ocrGpuIdleSeconds);next.ocrGpuIdleSeconds=(next.ocrGpuIdleSeconds===''||next.ocrGpuIdleSeconds===null||next.ocrGpuIdleSeconds===undefined||!Number.isFinite(v)||v<0)?60:Math.min(86400,Math.round(v));}
   {const v=Number(next.ocrGpuMinFreeMb);next.ocrGpuMinFreeMb=(next.ocrGpuMinFreeMb===''||next.ocrGpuMinFreeMb===null||next.ocrGpuMinFreeMb===undefined||!Number.isFinite(v)||v<0)?1500:Math.min(65536,Math.round(v));}
   next.visualDuplicatesEnabled=next.visualDuplicatesEnabled!==false;
   if(!['strict','normal','loose'].includes(next.visualDuplicateSensitivity))next.visualDuplicateSensitivity='normal';
   return next;
 }
 function computeTarget(r) {
   const ext=path.extname(r.path);
   const rendered=C.renderPath(r.meta,settings,ext);
   let target,proposed,proposedFolder='';
   if(!rendered.filename) {
     target=r.path;
     proposed=path.basename(r.path);
     proposedFolder=path.dirname(target);
   } else if(rendered.hasFolders||settings.outputDir) {
     const baseDir=settings.outputDir?normalizeInput(settings.outputDir):(root||path.dirname(r.path));
     target=path.join(baseDir,...rendered.folders,rendered.filename);
     if(ciKey(path.dirname(target))===ciKey(path.dirname(r.path))) {
       proposed=rendered.filename;
       proposedFolder='';
     } else {
       const relDir=rendered.folders.length?rendered.folders.join('/'):path.basename(baseDir);
       proposedFolder=relDir;
       proposed=(rendered.folders.length?rendered.folders.join('/')+'/':(settings.outputDir?path.basename(baseDir)+'/':''))+rendered.filename;
     }
   } else {
     target=path.join(path.dirname(r.path),rendered.filename);
     proposed=rendered.filename;
   }
   return {target,proposed,proposedFolder,proposedName:rendered.filename};
 }
 function view() {
   const listings=new Map(),counts=new Map();
   const result=rows.map(r=>{
     const name=path.basename(r.path);
     const t=computeTarget(r);
     const k=ciKey(t.target);
     counts.set(k,(counts.get(k)||0)+1);
     return Object.assign({},r,{
       meta:Object.assign({},r.meta),
       name,
       size:Number(r.size)||0,
       mtimeMs:Number(r.mtimeMs)||0,
       proposed:t.proposed,
       proposedFolder:t.proposedFolder,
       proposedName:t.proposedName,
       target:t.target,
       conflictKey:k
     });
   });
   for(const r of result) {
     const d=path.dirname(r.target);
     if(!listings.has(d)){
       try{listings.set(d,fs.readdirSync(d));}
       catch(e){listings.set(d,e.code==='ENOENT'?[]:null);}
     }
     const list=listings.get(d);
     r.detail='';
     const sameLocation=ciKey(r.path)===ciKey(r.target)&&path.basename(r.path)===path.basename(r.target);
     if(list===null){r.status='Conflict';r.detail='The folder is unavailable.';}
     else if(counts.get(r.conflictKey)>1||conflictOnDisk(r.path,r.target,list)){r.status='Conflict';r.detail=counts.get(r.conflictKey)>1?'Multiple files would get the same name.':'A file with this name already exists.';}
     else if(sameLocation)r.status='Unchanged';
     else if(!r.meta.publisher||!r.meta.date)r.status=!r.meta.publisher&&!r.meta.date?'Missing Publisher & Date':!r.meta.publisher?'Missing Publisher':'Missing Date';
     else r.status='Ready';
     r.canRename=r.status==='Ready'||(r.status.startsWith('Missing')&&settings.allowIncomplete);
     if(!r.meta.series){r.canRename=false;r.detail='Enter a series name.';}
     if(r.error)r.detail=r.error;
   }
   return {
     rows:result,
     settings:Object.assign({},settings),
     lookupCache:cacheInfo(),
     gcdStatus:localGcd.status(),
     publisherMemoryCount:Object.keys(publisherMemory).length,
     coverCacheStats:{entries:coverCache.size,bytes:coverCacheBytes,maxBytes:COVER_CACHE_MAX_BYTES},
     root,
     canUndo:history.some(b=>b.items.length),
     undoCount:history.length
   };
 }
 function remember(r) {
   if(r.source==='Manual'||r.manual)remembered[key(r.path)]={meta:r.meta,source:r.source};
 }
 function persistMemory(){save('metadata.json',remembered);}
 function persistScanIndex() {
   try {
     const keys=Object.keys(scanIndex);
     if(keys.length>200000) {
       const pruned=Object.create(null);
       for(const k of keys.slice(keys.length-150000))pruned[k]=scanIndex[k];
       scanIndex=pruned;
     }
     saveCompact('scan-index.json',scanIndex);
   }catch{}
 }
 function refreshRowStat(r) {
   try {
     const st=fs.statSync(r.path);
     r.size=st.size;
     r.mtimeMs=st.mtimeMs;
   }catch{}
 }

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
     if(path.resolve(p).split(path.sep).some(part=>part.toLowerCase()===DELETED_DIR.toLowerCase()))return;
     let st;
     try{st=explicit?fs.statSync(p):fs.lstatSync(p);}catch(e){if(explicit)throw new Error('Cannot open '+p+'. Check that the drive or network share is connected.');warnings.push('Cannot read '+p);return;}
     if(st.isSymbolicLink())return;
     if(st.isDirectory()) {
       let ents;try{ents=fs.readdirSync(p,{withFileTypes:true});}catch(e){if(explicit)throw e;warnings.push('Cannot read '+p);return;}
       for(const e of ents) {
         if(e.isSymbolicLink()||SKIP.test(e.name))continue;
         if(e.isDirectory()){if(settings.recursive)walk(path.join(p,e.name),false);}
         else if(e.isFile()&&C.EXT.test(e.name)&&!e.name.startsWith('._'))walk(path.join(p,e.name),false);
       }
     }else if(st.isFile()&&C.EXT.test(p)&&!seen.has(key(p))){seen.add(key(p));files.push({path:p,size:st.size,mtimeMs:st.mtimeMs});}
   };
   for(const p of paths)walk(p,true);
   if(!a.append)rows=[];
   lastPaths=a.append?[...new Set(lastPaths.concat(paths))]:paths;
   const existing=new Set(rows.map(r=>key(r.path)));
   const todo=files.filter(f=>!existing.has(key(f.path)));
   cancel=false;

   const extractedRows=new Array(todo.length);
   let cursor=0,done=0,indexDirty=false,cacheHits=0;
   const total=todo.length;
   const workerCount=Math.min(scanWorkers,Math.max(1,total));

   const worker=async()=>{
     while(!cancel) {
       const i=cursor++;
       if(i>=total)break;
       const item=todo[i];
       const p=item.path;
       const pk=key(p);
       let e;
       const cached=scanIndex[pk];
       if(cached&&cached.size===item.size&&cached.mtimeMs===item.mtimeMs) {
         e={meta:Object.assign({},cached.meta||{}),source:cached.source||'',warning:cached.warning||''};
         cacheHits++;
       } else {
         e=await extract(p,opts.archiveOptions||{});
         scanIndex[pk]={size:item.size,mtimeMs:item.mtimeMs,meta:e.meta||{},source:e.source||'',warning:e.warning||'',coverHash:'',coverWidth:0,coverHeight:0,coverPageCount:0};
         indexDirty=true;
       }
       const mem=remembered[pk];
       const local=localMetadata(p,e);
       const meta=mem?Object.assign({},local.meta,mem.meta):local.meta;
       const source=mem?(mem.source||'Manual'):local.source;
       const row={
         id:nextId++,
         path:p,
         size:item.size,
         mtimeMs:item.mtimeMs,
         meta,
         source,
         warning:e.warning||'',
         manual:!!mem,
         xmlPublisher:local.xmlPublisher,
         error:''
       };
       if(!mem&&local.publisherSource)row.publisherSource=local.publisherSource;
       extractedRows[i]=row;
       done++;
       if(done===total||done%10===0||total<=50) {
         progress({type:'scan',current:done,total,name:path.basename(p)});
       }
       if(done%20===0)await new Promise(res=>setImmediate(res));
     }
   };

   await Promise.all(Array.from({length:workerCount},()=>worker()));
   for(const r of extractedRows)if(r)rows.push(r);
   if(indexDirty)persistScanIndex();

   let lookupInfo={matched:0,lookupErrors:[]};
   if(settings.online&&!cancel)lookupInfo=await doLookup(rows.filter(r=>!r.manual&&(!r.meta.publisher||!r.meta.date)).map(r=>r.id),true);
   const st=view();
   // Pre-warm conflict covers in background without blocking scan response
   const conflictRows=st.rows.filter(r=>r.status==='Conflict');
   if(conflictRows.length)prewarmConflictCovers(conflictRows);
   return Object.assign(st,{warnings,cancelled:cancel,matched:lookupInfo.matched,lookupErrors:lookupInfo.lookupErrors,scanIndexHits:cacheHits});
 }

 function getRow(id){const r=rows.find(x=>x.id===Number(id));if(!r)throw new Error('This comic is no longer in the list.');return r;}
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
   const hasLocalGcd=localGcd.status().connected;
   beginLookup();
   try {
    outer: for(const [k,group] of groups) {
     if(cancel)break;
     const remaining=[];
     for(const r of group) {
       if(cancel)break outer;
       const saved=savedPublisher(r.meta.series);
       const input=Object.assign({},r.meta,{seriesMaxIssue:ranges.get(k)||0});
       if(saved&&!r.xmlPublisher)input.rememberedPublisher=saved.publisher;
       if(hasLocalGcd) {
         const localHits=localGcd.queryIssue(input,settings);
         const localBest=localHits.find(c=>c.score>=90);
         if(localBest) {
           const merged=mergeOnline(r.meta,r.source,localBest);
           if(saved&&!r.xmlPublisher)merged.publisher=saved.publisher;
           else if(r.source==='ComicBookInfo'&&r.meta.publisher)merged.publisher=r.meta.publisher;
           r.meta=merged;r.source='Local GCD';r.manual=false;delete remembered[key(r.path)];
           if(saved&&!r.xmlPublisher)r.publisherSource='Saved Publisher';
           const complete=!!r.meta.publisher&&!!r.meta.date&&r.meta.date.length>=4;
           if(complete) {
             current++;matched++;
             progress({type:'lookup',current,total:targets.length,name:r.meta.series||path.basename(r.path),notice:'Matched from Local GCD'});
             continue;
           }
         }
       }
       remaining.push({r,input,saved});
     }
     if(!remaining.length)continue;
     const inputs=remaining.map(x=>x.input);
     progress({type:'lookup',current:current+1,total:targets.length,name:remaining[0].r.meta.series||path.basename(remaining[0].r.path)});
     const prepared=settings.comicVineKey?await lookup.prepareSeries(inputs,settings):null;
     for(let i=0;i<remaining.length;i++) {
       if(cancel)break outer;
       const {r,input,saved}=remaining[i];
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
       if(!res.results.length&&res.errors.length&&res.errors.every(e=>/Could not reach/.test(e)))break outer;
     }
    }
   } finally {
     lookup.flush();
     if(lookup.cacheError())errors.add(lookup.cacheError());
     lookup.end();
     persistMemory();
   }
   const st=view();
   const conflictRows=st.rows.filter(r=>r.status==='Conflict');
   if(conflictRows.length)prewarmConflictCovers(conflictRows);
   return Object.assign(st,{matched,lookupErrors:[...errors],cancelled:cancel});
 }
 function cleanMeta(input) {
   const out={};
   for(const f of C.FIELDS)out[f]=String(input[f]==null?'':input[f]).trim();
   if(input.suffix!==undefined)out.suffix=String(input.suffix||'').trim();
   if(!out.series)throw new Error('Series is required.');
   if(!C.validInputDate(out.date))throw new Error('Enter a valid date: YYYY-MM-DD, YYYY-MM, or YYYY.');
   out.publisher=C.normalizePublisher(out.publisher);
   return out;
 }
 function transferMemory(from,to) {
   lastPaths=lastPaths.map(p=>key(p)===key(from)?to:p);
   if(remembered[key(from)]){remembered[key(to)]=remembered[key(from)];delete remembered[key(from)];}
   if(scanIndex[key(from)]){scanIndex[key(to)]=scanIndex[key(from)];delete scanIndex[key(from)];}
 }
 function identity(p){const st=fs.statSync(p);return {size:st.size,ino:st.ino,mtimeMs:st.mtimeMs};}

 function classifyConflictGroup(items) {
   if(items.length<2)return {classification:'disk',label:'Existing File on Disk',suggestedKeepId:items[0]?items[0].id:null};
   const VARIANT_TAG=/^(?:c2c|\d+\s*covers|multiple\s*covers|variant|variant\s*cover|director's\s*cut|digital|upscaled|hybrid|hd)$/i;
   const pageCounts=items.map(x=>x.pageCount).filter(n=>n>0);
   const hasDifferentPages=pageCounts.length>=2&&new Set(pageCounts).size>1;
   const tagSets=items.map(x=>x.tags.filter(t=>VARIANT_TAG.test(t)).sort().join('|'));
   const hasDistinguishingTags=new Set(tagSets).size>1&&tagSets.some(Boolean);
   const isVariant=hasDifferentPages||hasDistinguishingTags;
   const scoreKeep=x=>{
     let sc=0;
     sc+=(x.pageCount||0)*1000;
     if(x.tags.some(t=>/c2c|covers|director/i.test(t)))sc+=500;
     sc+=Math.min(400,Math.round((x.size||0)/(1024*1024)));
     if(x.format==='.cbz')sc+=20;
     return sc;
   };
   const best=items.slice().sort((a,b)=>scoreKeep(b)-scoreKeep(a)||b.size-a.size||a.id-b.id)[0];
   return {
     classification:isVariant?'variant':'duplicate',
     label:isVariant?'Possible Variant / Extra Content':'Exact / Likely Duplicate',
     suggestedKeepId:best?best.id:items[0].id
   };
 }

 // Fast non-blocking conflict group builder (<50ms): NEVER extracts covers synchronously!
 function buildConflictGroups() {
   const st=view();
   const map=new Map();
   const allConflictRows=[];
   for(const r of st.rows) {
     if(r.status!=='Conflict')continue;
     allConflictRows.push(r);
     if(!map.has(r.conflictKey))map.set(r.conflictKey,{conflictKey:r.conflictKey,target:r.target,proposed:r.proposed,detail:r.detail,rows:[]});
     map.get(r.conflictKey).rows.push(r);
   }
   const groups=[];
   for(const g of map.values()) {
     const items=g.rows.map(r=>{
       const cached=getCachedCoverSync(r.path,'card',{mtimeMs:r.mtimeMs||0,size:r.size||0});
       return {
         id:r.id,
         name:r.name,
         path:r.path,
         size:r.size||(cached&&cached.size)||0,
         mtimeMs:r.mtimeMs||0,
         pageCount:(cached&&cached.pageCount)||0,
         format:path.extname(r.name||'').toLowerCase(),
         tags:C.detectVariantTags(r.name||'')
       };
     });
     let diskFile=null;
     if(items.length===1&&exists(g.target)&&ciKey(g.target)!==ciKey(items[0].path)) {
       try {
         const ds=fs.statSync(g.target);
         diskFile={name:path.basename(g.target),path:g.target,size:ds.size};
       }catch{}
     }
     const cls=classifyConflictGroup(items);
     groups.push({
       conflictKey:g.conflictKey,
       proposed:g.proposed,
       target:g.target,
       detail:g.detail,
       classification:cls.classification,
       classificationLabel:cls.label,
       suggestedKeepId:cls.suggestedKeepId,
       diskFile,
       items
     });
   }
   if(allConflictRows.length)prewarmConflictCovers(allConflictRows);
   return groups;
 }

 function buildVisualDuplicateGroups(sensitivityOverride) {
   const sensitivity=sensitivityOverride||settings.visualDuplicateSensitivity||'normal';
   const items=[];
   for(const r of rows) {
     const sc=scanIndex[key(r.path)];
     if(!sc||!sc.coverHash||sc.size!==r.size||sc.mtimeMs!==r.mtimeMs)continue;
     const cov=getCachedCoverSync(r.path,'card',{mtimeMs:r.mtimeMs||0,size:r.size||0});
     items.push({
       id:r.id,
       name:path.basename(r.path),
       path:r.path,
       size:r.size||0,
       mtimeMs:r.mtimeMs||0,
       format:path.extname(r.path).toLowerCase(),
       pageCount:(cov&&cov.pageCount)||sc.coverPageCount||0,
       hash:sc.coverHash,
       width:sc.coverWidth||0,
       height:sc.coverHeight||0,
       series:r.meta.series||'',
       issue:r.meta.issue||'',
       publisher:r.meta.publisher||'',
       tags:C.detectVariantTags(path.basename(r.path))
     });
   }
   const groups=visualDup.groupVisualDuplicates(items,sensitivity);
   return {
     groups,
     hashedCount:items.length,
     totalRows:rows.length,
     sensitivity,
     enabled:!!settings.visualDuplicatesEnabled
   };
 }
 function resolvedIds(group) {
   const ids=new Set(group.map(r=>r.id));
   return rows.filter(r=>ids.has(r.id)).map(r=>r.id);
 }
 function removeDeletedRows(deletions) {
   const ids=new Set(deletions.map(d=>d.id));
   rows=rows.filter(r=>!ids.has(r.id));
   for(const d of deletions){delete remembered[key(d.path)];delete scanIndex[key(d.path)];}
 }
 async function deleteDuplicate(r) {
   if(!exists(r.path))throw new Error('This comic file no longer exists.');
   let trashError=null;
   try {
     if(typeof opts.trashItem!=='function')throw new Error('Recycle Bin action is unavailable.');
     const result=await opts.trashItem(r.path);
     if(result===false)throw new Error('Failed to perform delete operation');
   }catch(e){trashError=e;}
   if(!trashError||!exists(r.path)) {
     return {id:r.id,name:path.basename(r.path),path:r.path,method:'recycle-bin',folder:'',folderName:'Recycle Bin',destination:''};
   }
   const folder=path.join(path.dirname(r.path),DELETED_DIR);
   try {
     if(exists(folder)) {
       const st=fs.lstatSync(folder);
       if(st.isSymbolicLink()||!st.isDirectory())throw new Error(folder+' is not a regular folder.');
     }else fs.mkdirSync(folder);
     const name=path.basename(r.path),ext=path.extname(name),base=name.slice(0,name.length-ext.length);
     const listing=fs.readdirSync(folder);
     let destination='';
     for(let n=1;;n++) {
       const addition=n===1?'':' ('+n+')';
       let stem=base;
       while(Buffer.byteLength(stem+addition+ext,'utf8')>255&&stem.length)stem=stem.slice(0,-1);
       stem=stem.replace(/[\uD800-\uDBFF]$/,'');
       const candidate=path.join(folder,stem+addition+ext);
       if(!conflictOnDisk(r.path,candidate,listing)){destination=candidate;break;}
     }
     safeMove(r.path,destination);
     return {id:r.id,name,path:r.path,method:'backup-folder',folder,folderName:DELETED_DIR,destination};
   }catch(e) {
     throw new Error('Could not move '+path.basename(r.path)+' to the Recycle Bin ('+trashError.message+') or to '+DELETED_DIR+' ('+e.message+').');
   }
 }
 function applyKeepBoth(groupRows,st,requestedKeep) {
   const items=groupRows.map(r=>{
     const cached=getCachedCoverSync(r.path,'card',{mtimeMs:r.mtimeMs||0,size:r.size||0});
     return {id:r.id,size:r.size||0,pageCount:(cached&&cached.pageCount)||0,format:path.extname(r.path).toLowerCase(),tags:C.detectVariantTags(r.name)};
   });
   const requested=requestedKeep?Number(requestedKeep):null;
   const keepId=requested&&groupRows.some(r=>r.id===requested)?requested:classifyConflictGroup(items).suggestedKeepId;
   const usedSuffixes=new Set();
   let copyNum=2;
   const pickSuffix=tags=>{
     const preferred=tags.find(t=>/^(?:c2c|\d+\s*covers|multiple\s*covers|variant(?:\s*cover)?|director's\s*cut|digital|upscaled|hybrid)$/i.test(t));
     if(preferred&&!usedSuffixes.has(preferred.toLowerCase())){usedSuffixes.add(preferred.toLowerCase());return preferred;}
     while(usedSuffixes.has('copy '+copyNum))copyNum++;
     const label='Copy '+copyNum++;
     usedSuffixes.add(label.toLowerCase());
     return label;
   };
   const reserved=new Set(st.rows.map(r=>r.conflictKey));
   const listings=new Map();
   let updated=0;
   for(const gr of groupRows) {
     if(gr.id===keepId)continue;
     const live=getRow(gr.id);
     const tags=C.detectVariantTags(gr.name);
     let suffix=pickSuffix(tags);
     for(let attempt=0;attempt<10000;attempt++) {
       const t=computeTarget(Object.assign({},live,{meta:Object.assign({},live.meta,{suffix})}));
       const d=path.dirname(t.target);
       if(!listings.has(d)){try{listings.set(d,fs.readdirSync(d));}catch{listings.set(d,[]);}}
       const k=ciKey(t.target);
       if(!reserved.has(k)&&!conflictOnDisk(live.path,t.target,listings.get(d))){reserved.add(k);break;}
       suffix=pickSuffix([]);
     }
     live.meta.suffix=suffix;
     live.source='Manual';live.manual=true;live.error='';
     remember(live);
     updated++;
   }
   return updated;
 }
 const M={
   state(){return view();},
   settings(){return {settings:Object.assign({},settings),gcdStatus:localGcd.status()};},
   filePath(a){const r=getRow(a.id);if(!exists(r.path))throw new Error('This comic file no longer exists.');return r.path;},
   async pickFolder(){const p=await opts.pickFolder();return p?scan({root:p}):view();},
   async pickOutputFolder(){const p=opts.pickOutputFolder?await opts.pickOutputFolder():await opts.pickFolder();return {path:p||''};},
   async pickFiles(){const p=opts.pickFiles?await opts.pickFiles():[];return p&&p.length?scan({paths:p,append:rows.length>0}):view();},
   async pickGcdFile(){
     if(!opts.pickGcdFile)throw new Error('File picker unavailable.');
     const p=await opts.pickGcdFile();
     if(!p)return Object.assign(view(),{imported:false});
     return M.importGcd({filePath:p});
   },
   async importGcd(a) {
     const filePath=normalizeInput(a.filePath);
     if(!exists(filePath))throw new Error('Selected database file does not exist.');
     let info;
     if(/\.zip$/i.test(filePath)) {
       const destDir=path.join(dir,'gcd');
       progress({type:'gcd',current:0,total:100,name:path.basename(filePath)});
       info=await extractGcdZip(filePath,destDir,p=>{
         const pct=p.total?Math.min(100,Math.round((p.written/p.total)*100)):0;
         progress({type:'gcd',current:pct,total:100,name:p.name});
       });
     } else {
       info=verifyGcdDb(filePath);
     }
     settings=Object.assign({},settings,{gcdDbPath:info.dbPath});
     save('settings.json',settings);
     localGcd.setPath(info.dbPath);
     return Object.assign(view(),{imported:true,gcdInfo:info});
   },
   disconnectGcd() {
     settings=Object.assign({},settings,{gcdDbPath:''});
     save('settings.json',settings);
     localGcd.setPath('');
     return view();
   },
   gcdStatus(){return localGcd.status();},
   async cover(a) {
     const r=getRow(a.id);
     if(!exists(r.path))throw new Error('This comic file no longer exists.');
     const sizeMode=a.size==='full'?'full':'card';
     const info=await getCachedCover(r.path,sizeMode);
     return {
       id:r.id,
       name:path.basename(r.path),
       buffer:info.buffer||null,
       dataUrl:info.dataUrl||'',
       mimeType:info.mimeType||'',
       etag:info.etag||'',
       mtimeMs:info.mtimeMs||r.mtimeMs||0,
       pageCount:info.pageCount||0,
       size:info.size||r.size||0,
       coverName:info.coverName||'',
       format:path.extname(r.path).toLowerCase(),
       tags:C.detectVariantTags(path.basename(r.path))
     };
   },
   conflictDetails() {
     return {groups:buildConflictGroups()};
   },
   conflicts() {
     return {groups:buildConflictGroups()};
   },
   async trashConflict(a) {
     const r=getRow(a.id);
     const st=view();
     const rowView=st.rows.find(x=>x.id===r.id);
     if(!rowView||rowView.status!=='Conflict')throw new Error('This comic is not in a conflict group.');
     const groupRows=st.rows.filter(x=>x.status==='Conflict'&&x.conflictKey===rowView.conflictKey);
     if(groupRows.length<=1||!groupRows.some(x=>x.id!==r.id&&exists(x.path)))throw new Error('At least one copy must be kept in every conflict group.');
     const deletion=await deleteDuplicate(r);
     removeDeletedRows([deletion]);
     persistMemory();
     return Object.assign(view(),{trashed:path.basename(r.path),deletion,method:deletion.method,folder:deletion.folder,folderName:deletion.folderName,resolvedIds:resolvedIds(groupRows)});
   },
   async trashConflicts(a) {
     const ids=new Set((a.ids||[]).map(Number));
     if(!ids.size)throw new Error('Select at least one conflicting comic.');
     const st=view(),groups=new Map();
     for(const r of st.rows) {
       if(r.status!=='Conflict')continue;
       if(!groups.has(r.conflictKey))groups.set(r.conflictKey,[]);
       groups.get(r.conflictKey).push(r);
     }
     const deletions=[],protectedCopies=[],errors=[],affected=[];
     for(const group of groups.values()) {
       let chosen=group.filter(r=>ids.has(r.id));
       if(!chosen.length)continue;
       affected.push(...group);
       const available=group.filter(r=>exists(r.path));
       if(!available.some(r=>!ids.has(r.id))) {
         const candidates=available.length?available:group;
         let keepId=candidates[0].id;
         if(candidates.length>1) {
           const items=candidates.map(r=>{
             const cov=getCachedCoverSync(r.path,'card',{mtimeMs:r.mtimeMs||0,size:r.size||0});
             return {id:r.id,size:r.size||0,pageCount:(cov&&cov.pageCount)||0,format:path.extname(r.path).toLowerCase(),tags:C.detectVariantTags(r.name)};
           });
           const suggested=classifyConflictGroup(items).suggestedKeepId;
           if(candidates.some(r=>r.id===suggested))keepId=suggested;
         }
         const kept=group.find(r=>r.id===keepId);
         protectedCopies.push({id:kept.id,name:kept.name,path:kept.path});
         chosen=chosen.filter(r=>r.id!==keepId);
       }
       for(const r of chosen) {
         try {
           if(!group.some(x=>x.id!==r.id&&rows.some(live=>live.id===x.id)&&exists(x.path)))throw new Error('At least one copy must be kept in every conflict group.');
           const deletion=await deleteDuplicate(getRow(r.id));
           deletions.push(deletion);
           removeDeletedRows([deletion]);
         }catch(e){errors.push({id:r.id,name:r.name,error:e.message});}
       }
     }
     if(deletions.length)persistMemory();
     return Object.assign(view(),{
       deletions,protectedCopies,errors,
       deleted:deletions.length,
       recycleBinCount:deletions.filter(d=>d.method==='recycle-bin').length,
       backupFolderCount:deletions.filter(d=>d.method==='backup-folder').length,
       backupFolders:[...new Set(deletions.filter(d=>d.method==='backup-folder').map(d=>d.folder))],
       resolvedIds:resolvedIds(affected)
     });
   },
   keepBothConflict(a) {
     const st=view();
     let groupRows=[];
     if(a.conflictKey) {
       groupRows=st.rows.filter(x=>x.status==='Conflict'&&x.conflictKey===a.conflictKey);
     } else if(a.id!==undefined) {
       const rv=st.rows.find(x=>x.id===Number(a.id));
       if(rv)groupRows=st.rows.filter(x=>x.status==='Conflict'&&x.conflictKey===rv.conflictKey);
     }
     if(groupRows.length<2)throw new Error('Need at least two conflicting files to keep both.');
     const updated=applyKeepBoth(groupRows,st,a.keepId);
     persistMemory();
     return Object.assign(view(),{updated,resolvedIds:resolvedIds(groupRows)});
   },
   keepBothConflicts(a) {
     const ids=new Set((a.ids||[]).map(Number));
     if(!ids.size)throw new Error('Select at least one conflicting comic.');
     const st=view(),groups=new Map();
     for(const r of st.rows) {
       if(r.status!=='Conflict')continue;
       if(!groups.has(r.conflictKey))groups.set(r.conflictKey,[]);
       groups.get(r.conflictKey).push(r);
     }
     let updated=0,resolvedGroups=0,skippedGroups=0;
     const affected=[];
     for(const group of groups.values()) {
       if(!group.some(r=>ids.has(r.id)))continue;
       if(group.length<2){skippedGroups++;continue;}
       updated+=applyKeepBoth(group,st);
       resolvedGroups++;
       affected.push(...group);
     }
     if(updated)persistMemory();
     return Object.assign(view(),{updated,resolvedGroups,skippedGroups,resolvedIds:resolvedIds(affected)});
   },
   scan,
   clear(){rows=[];root='';lastPaths=[];return view();},
   removeRenamed() {
     const ids=new Set(view().rows.filter(r=>r.status==='Unchanged'||r.renamedInSession).map(r=>r.id));
     rows=rows.filter(r=>!ids.has(r.id));
     return Object.assign(view(),{removed:ids.size});
   },
   saveSettings(a){
     const s=validateSettings(a);save('settings.json',s);
     const changed=s.metronUser!==settings.metronUser||s.metronPassword!==settings.metronPassword;
     settings=s;lookup.setPersistence(s.saveLookupCache);
     coverOcr.configureGpuOcr({idleSeconds:s.ocrGpuIdleSeconds,minFreeMb:s.ocrGpuMinFreeMb});
     localGcd.setPath(s.gcdDbPath||'');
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
     const localResults=localGcd.status().connected?localGcd.queryIssue(meta,settings,query):[];
     cancel=false;beginLookup();
     try{
       const online=await lookup.search(meta,settings,query);
       return {results:localResults.concat(online.results||[]),errors:online.errors||[]};
     }finally{lookup.end();}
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
     const allowed=['ComicVine','GCD','Local GCD','Wikipedia','OpenLibrary','Metron','Manual'];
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
   async reset(a) {
     const idList=Array.isArray(a.ids)&&a.ids.length?a.ids.map(Number):[Number(a.id)];
     for(const id of idList) {
       const r=getRow(id);
       delete remembered[key(r.path)];
       const e=await extract(r.path,opts.archiveOptions||{});
       const local=localMetadata(r.path,e);
       r.meta=local.meta;r.source=local.source;r.manual=false;r.error='';r.xmlPublisher=local.xmlPublisher;
       refreshRowStat(r);
       if(local.publisherSource)r.publisherSource=local.publisherSource;else delete r.publisherSource;
     }
     persistMemory();
     return view();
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
   async rename(a) {
     const ids=new Set((a.ids||[]).map(Number));
     const batch={time:new Date().toISOString(),items:[]};
     const errors=[],metadataWarnings=[],sourceDirs=new Set();
     let metadataWritten=0,done=0;
     cancel=false;
     const initial=view();
     const targets=initial.rows.filter(r=>ids.has(r.id));
     const reserved=new Set();
     const tasks=[];
     for(const r of targets) {
       const live=getRow(r.id);
       try {
         if(!r.canRename)throw new Error(r.detail||r.status);
         if(a.expected&&a.expected[r.id]!==undefined&&a.expected[r.id]!==r.proposed)throw new Error('The preview changed. Review the proposed filename and try again.');
         const tk=ciKey(r.target);
         if(reserved.has(tk))throw new Error('Multiple files would get the same name.');
         reserved.add(tk);
         tasks.push({r,live,from:r.path,to:r.target});
       }catch(e) {
         live.error=e.message;errors.push({name:path.basename(live.path),error:e.message});
       }
     }
     const destDirs=new Set(tasks.map(t=>path.dirname(t.to)));
     for(const d of destDirs){if(!exists(d))fs.mkdirSync(d,{recursive:true});}

     const total=tasks.length;
     const CONCURRENCY=Math.min(8,Math.max(1,total));
     let cursor=0;
     const worker=async()=>{
       while(!cancel&&cursor<tasks.length) {
         const idx=cursor++;
         const {r,live,from,to}=tasks[idx];
         let item=null;
         try {
           item={from,to,identity:identity(from),pending:true};
           safeMove(from,to);
           if(!exists(to)){const e=new Error('The renamed file could not be verified.');e.code='RENAME_UNVERIFIED';throw e;}
           item.pending=false;
           batch.items.push(item);
           live.path=to;live.error='';live.renamedInSession=true;
           transferMemory(from,to);
           refreshRowStat(live);
           if(ciKey(path.dirname(from))!==ciKey(path.dirname(to)))sourceDirs.add(path.dirname(from));
           if(settings.writeComicInfo&&/\.cbz$/i.test(to)) {
             try {
               const written=writeComicInfo(to,live.meta);
               if(written.written){item.identity=identity(to);refreshRowStat(live);metadataWritten++;}
             }catch(e){metadataWarnings.push(path.basename(to)+': '+e.message);}
           }
         }catch(e) {
           if(item&&e.code==='RENAME_UNVERIFIED')batch.items.push(item);
           live.error=e.message;errors.push({name:path.basename(live.path),error:e.message});
         }
         done++;
         if(done===total||done%4===0||total<=20) {
           progress({type:'rename',current:done,total,name:path.basename(to)});
         }
         if(done%100===0&&batch.items.length) {
           if(!history.includes(batch))history.push(batch);
           save('undo.json',history);persistMemory();
         }
         if(done%8===0)await new Promise(res=>setImmediate(res));
       }
     };
     await Promise.all(Array.from({length:CONCURRENCY},()=>worker()));
     if(batch.items.length) {
       if(!history.includes(batch))history.push(batch);
       save('undo.json',history);
       persistMemory();
       persistScanIndex();
     }
     if(settings.removeEmptyFolders&&sourceDirs.size) {
       cleanupEmptyDirs([...sourceDirs],[root,settings.outputDir?normalizeInput(settings.outputDir):'']);
     }
     return Object.assign(view(),{renamed:batch.items.length,errors,metadataWritten,metadataWarnings,cancelled:cancel});
   },
   async gpuStatus() {
     return await coverOcr.detectGpuStatus(settings.coverOcrEngine||'cpu');
   },
   visualDuplicates(a={}) {
     return buildVisualDuplicateGroups(a&&a.sensitivity);
   },
   async findVisualDuplicates(a={}) {
     cancel=false;
     const total=rows.length;
     let done=0,newlyHashed=0,cacheHits=0,indexDirty=false;
     const todo=[];
     for(const r of rows) {
       const pk=key(r.path);
       const sc=scanIndex[pk];
       if(sc&&sc.coverHash&&sc.size===r.size&&sc.mtimeMs===r.mtimeMs) {
         cacheHits++;
         done++;
       } else {
         todo.push(r);
       }
     }
     if(opts.onProgress)opts.onProgress({type:'visual-duplicates',current:done,total,name:''});
     let cursor=0;
     const workerCount=Math.min(Math.max(1,scanWorkers),Math.max(1,todo.length));
     const worker=async()=>{
       while(!cancel) {
         const i=cursor++;
         if(i>=todo.length)break;
         const r=todo[i];
         const pk=key(r.path);
         try {
           if(exists(r.path)) {
             const cov=await getCachedCover(r.path,'card');
             if(cov&&cov.buffer&&cov.buffer.length) {
               const res=await visualDup.computeCoverHash(cov.buffer,cov.mimeType);
               const prev=scanIndex[pk]||{size:r.size,mtimeMs:r.mtimeMs,meta:r.meta||{},source:r.source||'',warning:r.warning||''};
               scanIndex[pk]=Object.assign({},prev,{
                 size:r.size,
                 mtimeMs:r.mtimeMs,
                 coverHash:res.hash,
                 coverWidth:res.width||0,
                 coverHeight:res.height||0,
                 coverPageCount:cov.pageCount||0
               });
               newlyHashed++;
               indexDirty=true;
             }
           }
         }catch{}
         done++;
         if(opts.onProgress)opts.onProgress({type:'visual-duplicates',current:done,total,name:path.basename(r.path)});
       }
     };
     await Promise.all(Array.from({length:workerCount},()=>worker()));
     if(indexDirty)persistScanIndex();
     const res=buildVisualDuplicateGroups(a&&a.sensitivity);
     return Object.assign(res,{newlyHashed,cacheHits,cancelled:cancel});
   },
   async trashVisualDuplicates(a={}) {
     const ids=new Set((a.ids||[]).map(Number));
     if(!ids.size)throw new Error('Select at least one visual duplicate comic.');
     const vd=buildVisualDuplicateGroups(a&&a.sensitivity);
     const deletions=[],protectedCopies=[],errors=[];
     for(const group of vd.groups) {
       let chosen=group.items.filter(it=>ids.has(it.id));
       if(!chosen.length)continue;
       const available=group.items.filter(it=>exists(it.path));
       if(!available.some(it=>!ids.has(it.id))) {
         const keepId=available.some(it=>it.id===group.suggestedKeepId)?group.suggestedKeepId:(available[0]?available[0].id:group.items[0].id);
         const kept=group.items.find(it=>it.id===keepId);
         if(kept)protectedCopies.push({id:kept.id,name:kept.name,path:kept.path});
         chosen=chosen.filter(it=>it.id!==keepId);
       }
       for(const it of chosen) {
         try {
           if(!group.items.some(x=>x.id!==it.id&&rows.some(live=>live.id===x.id)&&exists(x.path))) {
             throw new Error('At least one copy must be kept in every visual duplicate group.');
           }
           const deletion=await deleteDuplicate(getRow(it.id));
           deletions.push(deletion);
           removeDeletedRows([deletion]);
         }catch(e){errors.push({id:it.id,name:it.name,error:e.message});}
       }
     }
     if(deletions.length){persistMemory();persistScanIndex();}
     return Object.assign(view(),{
       deletions,
       protectedCopies,
       errors,
       visualDuplicates:buildVisualDuplicateGroups(a&&a.sensitivity)
     });
   },
   async ocrSingle(a={}) {
     const r=getRow(a.id);
     if(!exists(r.path))throw new Error('This comic file no longer exists.');
     const engine=a.engine||settings.coverOcrEngine||'cpu';
     if(engine==='off')throw new Error('Cover OCR is turned off in Settings. Select CPU Fast or GPU AI first.');
     const cov=await getCachedCover(r.path,'full');
     if(!cov||!cov.buffer||!cov.buffer.length)throw new Error('Could not extract Page 1 cover image from this archive.');
     const ocr=await coverOcr.scanCoverBuffer(cov.buffer,cov.mimeType,{engine});
     const candidates=[];
     const seen=new Set();
     const pushAll=list=>{
       for(const c of (list||[])) {
         if(!c||seen.has(c.id))continue;
         seen.add(c.id);
         candidates.push(c);
       }
     };
     if(ocr.barcode) {
       try { pushAll(localGcd.queryBarcode(ocr.barcode,settings)); } catch {}
     }
     if(ocr.parsed&&ocr.parsed.series) {
       try {
         pushAll(localGcd.queryIssue({
           series:ocr.parsed.series,
           issue:ocr.parsed.issue,
           publisher:ocr.parsed.publisher,
           date:ocr.parsed.year
         },settings));
       } catch {}
       if(settings.online&&!candidates.length) {
         try {
           beginLookup();
           const online=await lookup.search(
             {series:ocr.parsed.series,issue:ocr.parsed.issue,publisher:ocr.parsed.publisher,date:ocr.parsed.year},
             settings,
             ocr.parsed.series
           );
           pushAll(online.results);
         } catch {}
       }
     }
     return {
       id:r.id,
       name:path.basename(r.path),
       barcode:ocr.barcode,
       text:ocr.text,
       parsed:ocr.parsed,
       candidates,
       engineUsed:ocr.engineUsed
     };
   },
   async ocrScan(a={}) {
     cancel=false;
     const engine=a.engine||settings.coverOcrEngine||'cpu';
     if(engine==='off')throw new Error('Cover OCR is turned off in Settings. Select CPU Fast or GPU AI first.');
     const explicit=Array.isArray(a.ids)&&a.ids.length>0;
     const targetRows=explicit
       ? a.ids.map(id=>rows.find(x=>x.id===Number(id))).filter(Boolean)
       : rows.filter(r=>{
           const meta=r.meta||{};
           if(!meta.series||!meta.issue||!meta.publisher||r.source==='Filename')return true;
           const template=String(settings.template||C.DEFAULTS.template);
           return [...template.matchAll(/\{(\w+)\}/g)].some(([,token])=>{
             const field=token==='year'||token==='decade'?'date':token==='letter'?'series':token;
             if(!C.FIELDS.includes(field))return false;
             return field==='date'?!C.normalizeDate(meta.date):!meta[field];
           });
         });
     const total=targetRows.length;
     let scanned=0,matched=0,barcodeHits=0,lastEngine=engine;
     if(opts.onProgress)opts.onProgress({type:'ocr-scan',current:0,total,name:''});
     for(const r of targetRows) {
       if(cancel)break;
       try {
         if(!exists(r.path)){scanned++;continue;}
         const cov=await getCachedCover(r.path,'full');
         if(cov&&cov.buffer&&cov.buffer.length) {
           const ocr=await coverOcr.scanCoverBuffer(cov.buffer,cov.mimeType,{engine});
           lastEngine=ocr.engineUsed||engine;
           let best=null;
           let viaBarcode=false;
           if(ocr.barcode) {
             try {
               const bc=localGcd.queryBarcode(ocr.barcode,settings);
               if(bc.length){best=bc[0];viaBarcode=true;barcodeHits++;}
             }catch{}
           }
           if(!best&&ocr.parsed&&ocr.parsed.series) {
             try {
               const local=localGcd.queryIssue({
                 series:ocr.parsed.series,
                 issue:ocr.parsed.issue,
                 publisher:ocr.parsed.publisher,
                 date:ocr.parsed.year
               },settings);
               if(local.length&&local[0].score>=80)best=local[0];
             }catch{}
           }
           if(!best&&settings.online&&ocr.parsed&&ocr.parsed.series) {
             try {
               beginLookup();
               const online=await lookup.search(
                 {series:ocr.parsed.series,issue:ocr.parsed.issue,publisher:ocr.parsed.publisher,date:ocr.parsed.year},
                 settings,
                 ocr.parsed.series
               );
               if(online.results&&online.results.length)best=online.results[0];
             }catch{}
           }
           if(best&&best.meta) {
             const nextMeta=Object.assign({},r.meta);
             for(const f of C.FIELDS) {
               if(best.meta[f]&&(explicit||!nextMeta[f]||r.source==='Filename'))nextMeta[f]=best.meta[f];
             }
             r.meta=nextMeta;
             r.source=viaBarcode?'Cover Barcode (GCD)':'Cover OCR ('+(best.source||'Match')+')';
             remember(r);
             matched++;
           } else if(ocr.parsed&&(ocr.parsed.series||ocr.parsed.issue||ocr.parsed.publisher)) {
             const nextMeta=Object.assign({},r.meta);
             let changed=false;
             if(ocr.parsed.series&&(explicit||!nextMeta.series)){nextMeta.series=ocr.parsed.series;changed=true;}
             if(ocr.parsed.issue&&(explicit||!nextMeta.issue)){nextMeta.issue=ocr.parsed.issue;changed=true;}
             if(ocr.parsed.publisher&&(explicit||!nextMeta.publisher)){nextMeta.publisher=ocr.parsed.publisher;changed=true;}
             if(ocr.parsed.year&&(explicit||!nextMeta.date)){nextMeta.date=ocr.parsed.year;changed=true;}
             if(changed) {
               r.meta=nextMeta;
               r.source='Cover OCR';
               remember(r);
               matched++;
             }
           }
         }
       }catch{}
       scanned++;
       if(opts.onProgress)opts.onProgress({type:'ocr-scan',current:scanned,total,name:path.basename(r.path)});
     }
     if(matched)persistMemory();
     return Object.assign(view(),{scanned,matched,barcodeHits,cancelled:cancel,engineUsed:lastEngine});
   },
   undo() {
     const batch=history[history.length-1];
     if(!batch)throw new Error('There is no rename batch to undo.');
     let restored=0;const errors=[],remaining=[],emptiedDirs=new Set();
     for(const item of batch.items.slice().reverse()) {
       try {
         if(item.pending&&exists(item.from)&&!exists(item.to))continue;
         if(!exists(item.to))throw new Error('The renamed file is missing.');
         const st=identity(item.to);
         if(st.size!==item.identity.size||(item.identity.ino&&st.ino&&st.ino!==item.identity.ino))throw new Error('The renamed file has changed since this batch.');
         safeMove(item.to,item.from);
         if(ciKey(path.dirname(item.to))!==ciKey(path.dirname(item.from)))emptiedDirs.add(path.dirname(item.to));
         transferMemory(item.to,item.from);
         const r=rows.find(x=>key(x.path)===key(item.to));
         if(r){r.path=item.from;r.error='';r.renamedInSession=false;refreshRowStat(r);}
         restored++;
       }catch(e){remaining.unshift(item);errors.push({name:path.basename(item.to),error:e.message});}
     }
     if(remaining.length)batch.items=remaining;else history.pop();
     save('undo.json',history);persistMemory();persistScanIndex();
     if(emptiedDirs.size) {
       cleanupEmptyDirs([...emptiedDirs],[root,settings.outputDir?normalizeInput(settings.outputDir):'']);
     }
     return Object.assign(view(),{restored,errors});
   }
 };

 const READ_ONLY=new Set(['state','settings','cacheInfo','conflicts','conflictDetails','cover','gcdStatus','filePath','gpuStatus','visualDuplicates']);
 return {
   async call(method,args={}) {
     if(method==='cancel'){cancel=true;return true;}
     if(!Object.prototype.hasOwnProperty.call(M,method))throw new Error('Unknown operation.');
     if(READ_ONLY.has(method))return await M[method](args);
     if(busy)throw new Error('Another operation is in progress.');
     busy=true;
     try{return await M[method](args);}finally{busy=false;}
   },
   isBusy(){return busy;},
   close(){closed=true;prewarmGen++;localGcd.close();visualDup.closeWorker();coverOcr.closeWorker();}
 };
}
module.exports={createHost,safeMove,normalizeInput,cleanupEmptyDirs};
