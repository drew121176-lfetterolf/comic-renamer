'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const C=require('./renderer/core');
const {extract,extractCover}=require('./archive');
const {writeComicInfo}=require('./comicinfo-writer');
const {createLookup,mergeOnline}=require('./lookup');
const {verifyGcdDb,extractGcdZip,createLocalGcd}=require('./gcd-local');
const DELETED_DIR='_Deleted_Duplicates';
const SKIP=/^(\$RECYCLE\.BIN|System Volume Information|@eaDir|#recycle|#snapshot|\.Trash.*|\.recycle|_Deleted_Duplicates)$/i;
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
function cleanupEmptyDirs(dirs,protectedDirs) {
 const stop=new Set(protectedDirs.filter(Boolean).map(d=>key(d)));
 const sorted=[...new Set(dirs.filter(Boolean).map(d=>path.resolve(d)))].sort((a,b)=>b.length-a.length);
 for(let cur of sorted) {
   while(cur) {
     const k=key(cur);
     if(stop.has(k))break;
     const parent=path.dirname(cur);
     if(parent===cur)break;
     try {
       const ents=fs.readdirSync(cur);
       if(ents.length>0)break;
       fs.rmdirSync(cur);
     }catch{break;}
     cur=parent;
   }
 }
}
function validSource(source) {
 return typeof source==='string'&&source.split(' + ').every(s=>['ComicVine','GCD','Local GCD','Wikipedia','OpenLibrary','Metron'].includes(s));
}
function createHost(opts) {
 const dir=opts.dataDir;fs.mkdirSync(dir,{recursive:true});
 const load=(name,def)=>{try{return JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch(e){if(e.code==='ENOENT')return def;throw new Error('Cannot read '+name+': '+e.message);}};
 const save=(name,data)=>{const p=path.join(dir,name);fs.writeFileSync(p+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(p+'.tmp',p);};
 let settings=Object.assign({},C.DEFAULTS,load('settings.json',{}));
 let publisherMemory=Object.assign(Object.create(null),load('publisher-memory.json',{}));
 const localGcd=createLocalGcd(settings.gcdDbPath||'');
 const coverCache=new Map();
 const COVER_CACHE_MAX=250;

 function getCachedCover(filePath) {
  const st=fs.statSync(filePath);
  const ck=key(filePath)+'|'+st.mtimeMs+'|'+st.size;
  if(coverCache.has(ck)) {
   const v=coverCache.get(ck);
   coverCache.delete(ck);coverCache.set(ck,v);
   return Promise.resolve(v);
  }
  return extractCover(filePath,{
   commands:opts.archiveOptions&&opts.archiveOptions.commands,
   resize:opts.resizeCover
  }).then(info=>{
   if(coverCache.size>=COVER_CACHE_MAX)coverCache.delete(coverCache.keys().next().value);
   coverCache.set(ck,info);
   return info;
  });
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
   if(!tokens.length||tokens.some(t=>!C.VALID_TOKENS.includes(t)))throw new Error('Use at least one valid filename token.');
   if(/[{}]/.test(s.template.replace(/\{[^{}]*\}/g,'')))throw new Error('The filename template contains an unmatched brace.');
   s.padding=Number(s.padding);
   if(!Number.isInteger(s.padding)||s.padding<1||s.padding>6)throw new Error('Issue padding must be between 1 and 6 digits.');
   if(!['YYYY-MM-DD','YYYY'].includes(s.dateFormat))throw new Error('Invalid date format.');
   if(!['store_date','cover_date'].includes(s.dateSource))throw new Error('Invalid publication date preference.');
   for(const f of ['recursive','online','allowIncomplete','saveLookupCache','writeComicInfo','removeEmptyFolders'])s[f]=!!s[f];
   s.metronUser=String(s.metronUser||'').trim();
   s.metronPassword=String(s.metronPassword||'');
   s.comicVineKey=String(s.comicVineKey||'').trim();
   s.outputDir=String(s.outputDir||'').trim();
   s.unknownPublisherFolder=String(s.unknownPublisherFolder||'_Unknown Publisher').trim()||'_Unknown Publisher';
   s.unknownYearFolder=String(s.unknownYearFolder||'_Unknown Year').trim()||'_Unknown Year';
   s.unknownDecadeFolder=String(s.unknownDecadeFolder||'_Unknown Decade').trim()||'_Unknown Decade';
   s.gcdDbPath=String(s.gcdDbPath||'').trim();
   return s;
 }
 function computeTarget(r) {
   const ext=path.extname(r.path);
   const rendered=C.renderPath(r.meta,settings,ext);
   let target,proposed,proposedFolder='';
   if(rendered.absolutePrefix) {
     target=path.resolve(rendered.displayPath);
     proposed=rendered.displayPath;
     proposedFolder=path.dirname(target);
   } else if(rendered.hasFolders||settings.outputDir) {
     const baseDir=settings.outputDir?normalizeInput(settings.outputDir):(root||path.dirname(r.path));
     target=path.join(baseDir,...rendered.folders,rendered.filename);
     if(key(path.dirname(target))===key(path.dirname(r.path))) {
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
     const k=key(t.target);
     counts.set(k,(counts.get(k)||0)+1);
     return Object.assign({},r,{
       meta:Object.assign({},r.meta),
       name,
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
     const sameLocation=key(r.path)===key(r.target)&&path.basename(r.path)===path.basename(r.target);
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
     root,
     canUndo:history.some(b=>b.items.length),
     undoCount:history.length
   };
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
     if(path.resolve(p).split(path.sep).some(part=>part.toLowerCase()===DELETED_DIR.toLowerCase()))return;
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
     const e=await extract(p,opts.archiveOptions||{});
     const mem=remembered[key(p)];
     const local=localMetadata(p,e);
     const meta=mem?Object.assign({},local.meta,mem.meta):local.meta;
     const source=mem?(mem.source||'Manual'):local.source;
     const row={id:nextId++,path:p,meta,source,warning:e.warning||'',manual:!!mem,xmlPublisher:local.xmlPublisher,error:''};
     if(!mem&&local.publisherSource)row.publisherSource=local.publisherSource;
     rows.push(row);
   }
   let lookupInfo={matched:0,lookupErrors:[]};
   if(settings.online&&!cancel)lookupInfo=await doLookup(rows.filter(r=>!r.manual&&(!r.meta.publisher||!r.meta.date)).map(r=>r.id),true);
   return Object.assign(view(),{warnings,cancelled:cancel,matched:lookupInfo.matched,lookupErrors:lookupInfo.lookupErrors});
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
     // Step 1: Query Local GCD SQLite first (instant, zero rate limits).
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
   return Object.assign(view(),{matched,lookupErrors:[...errors],cancelled:cancel});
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

 async function buildConflictGroups() {
   const st=view();
   const map=new Map();
   for(const r of st.rows) {
     if(r.status!=='Conflict')continue;
     if(!map.has(r.conflictKey))map.set(r.conflictKey,{conflictKey:r.conflictKey,target:r.target,proposed:r.proposed,detail:r.detail,rows:[]});
     map.get(r.conflictKey).rows.push(r);
   }
   const groups=[];
   for(const g of map.values()) {
     const items=[];
     for(const r of g.rows) {
       let cov={dataUrl:'',pageCount:0,size:0,coverName:''};
       try{cov=await getCachedCover(r.path);}catch{try{cov.size=fs.statSync(r.path).size;}catch{}}
       items.push({
         id:r.id,
         name:r.name,
         path:r.path,
         proposed:r.proposed,
         format:path.extname(r.path).toLowerCase(),
         size:cov.size||0,
         pageCount:cov.pageCount||0,
         dataUrl:cov.dataUrl||'',
         tags:C.detectVariantTags(r.name),
         meta:r.meta,
         source:r.source
       });
     }
     const cls=classifyConflictGroup(items);
     let diskFile=null;
     if(items.length===1&&exists(g.target)&&key(g.target)!==key(items[0].path)) {
       try{const dst=fs.statSync(g.target);diskFile={path:g.target,name:path.basename(g.target),size:dst.size};}catch{}
     }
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
   return groups;
 }

 function resolvedIds(group) {
   const ids=new Set(group.map(r=>r.id));
   return rows.filter(r=>ids.has(r.id)).map(r=>r.id);
 }
 function removeDeletedRows(deletions) {
   const ids=new Set(deletions.map(d=>d.id));
   rows=rows.filter(r=>!ids.has(r.id));
   for(const d of deletions)delete remembered[key(d.path)];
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
     let cov={size:0,pageCount:0};
     try{
       const cs=fs.statSync(r.path);cov.size=cs.size;
       const cached=coverCache.get(key(r.path)+'|'+cs.mtimeMs+'|'+cs.size);
       if(cached)cov=cached;
     }catch{}
     return {id:r.id,size:cov.size||0,pageCount:cov.pageCount||0,format:path.extname(r.path).toLowerCase(),tags:C.detectVariantTags(r.name)};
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
       const k=key(t.target);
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
     const info=await getCachedCover(r.path);
     return {
       id:r.id,
       name:path.basename(r.path),
       dataUrl:info.dataUrl||'',
       mimeType:info.mimeType||'',
       pageCount:info.pageCount||0,
       size:info.size||0,
       coverName:info.coverName||'',
       format:path.extname(r.path).toLowerCase(),
       tags:C.detectVariantTags(path.basename(r.path))
     };
   },
   async conflictDetails() {
     return {groups:await buildConflictGroups()};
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
           const items=[];
           for(const r of candidates) {
             let cov={size:0,pageCount:0};
             try{cov=await getCachedCover(r.path);}catch{try{cov.size=fs.statSync(r.path).size;}catch{}}
             items.push({id:r.id,size:cov.size||0,pageCount:cov.pageCount||0,format:path.extname(r.path).toLowerCase(),tags:C.detectVariantTags(r.name)});
           }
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
   reset(a) {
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
   async rename(a) {
     const ids=new Set((a.ids||[]).map(Number));
     const batch={time:new Date().toISOString(),items:[]};
     const errors=[],metadataWarnings=[],sourceDirs=new Set();
     let metadataWritten=0,done=0;
     // Validate ONCE upfront instead of calling view() inside the loop (fixes O(N^2) bottleneck).
     const initial=view();
     const targets=initial.rows.filter(r=>ids.has(r.id));
     const reserved=new Set();
     const tasks=[];
     for(const r of targets) {
       const live=getRow(r.id);
       try {
         if(!r.canRename)throw new Error(r.detail||r.status);
         if(a.expected&&a.expected[r.id]!==undefined&&a.expected[r.id]!==r.proposed)throw new Error('The preview changed. Review the proposed filename and try again.');
         const tk=key(r.target);
         if(reserved.has(tk))throw new Error('Multiple files would get the same name.');
         reserved.add(tk);
         tasks.push({r,live,from:r.path,to:r.target});
       }catch(e) {
         live.error=e.message;errors.push({name:path.basename(live.path),error:e.message});
       }
     }
     // Pre-create unique destination directories once before parallel moves.
     const destDirs=new Set(tasks.map(t=>path.dirname(t.to)));
     for(const d of destDirs){if(!exists(d))fs.mkdirSync(d,{recursive:true});}

     const total=tasks.length;
     const CONCURRENCY=Math.min(8,Math.max(1,total));
     let cursor=0;
     const worker=async()=>{
       while(cursor<tasks.length) {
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
           if(key(path.dirname(from))!==key(path.dirname(to)))sourceDirs.add(path.dirname(from));
           if(settings.writeComicInfo&&/\.cbz$/i.test(to)) {
             try {
               const written=writeComicInfo(to,live.meta);
               if(written.written){item.identity=identity(to);metadataWritten++;}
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
         // Periodic checkpoint every 100 files for crash safety on huge batches.
         if(done%100===0&&batch.items.length) {
           if(!history.includes(batch))history.push(batch);
           save('undo.json',history);persistMemory();
         }
         // Yield briefly so IPC progress events flush to renderer.
         if(done%8===0)await new Promise(res=>setImmediate(res));
       }
     };
     await Promise.all(Array.from({length:CONCURRENCY},()=>worker()));
     if(batch.items.length) {
       if(!history.includes(batch))history.push(batch);
       save('undo.json',history);
       persistMemory();
     }
     if(settings.removeEmptyFolders&&sourceDirs.size) {
       cleanupEmptyDirs([...sourceDirs],[root,settings.outputDir?normalizeInput(settings.outputDir):'']);
     }
     return Object.assign(view(),{renamed:batch.items.length,errors,metadataWritten,metadataWarnings});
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
         if(key(path.dirname(item.to))!==key(path.dirname(item.from)))emptiedDirs.add(path.dirname(item.to));
         transferMemory(item.to,item.from);
         const r=rows.find(x=>key(x.path)===key(item.to));if(r){r.path=item.from;r.error='';r.renamedInSession=false;}
         restored++;
       }catch(e){remaining.unshift(item);errors.push({name:path.basename(item.to),error:e.message});}
     }
     if(remaining.length)batch.items=remaining;else history.pop();
     save('undo.json',history);persistMemory();
     if(emptiedDirs.size) {
       cleanupEmptyDirs([...emptiedDirs],[root,settings.outputDir?normalizeInput(settings.outputDir):'']);
     }
     return Object.assign(view(),{restored,errors});
   }
 };
 const READ_ONLY=new Set(['cover','cacheInfo','gcdStatus','filePath']);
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
   close(){localGcd.close();}
 };
}
module.exports={createHost,safeMove,normalizeInput,cleanupEmptyDirs};
