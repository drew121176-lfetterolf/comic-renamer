'use strict';
const fs=require('fs'),path=require('path'),zlib=require('zlib');
const {pipeline}=require('stream/promises');
const {Transform}=require('stream');
const C=require('./renderer/core');
const {norm,issueKey}=require('./lookup');

let _DatabaseSync=null;
function getDatabaseSync() {
 if(_DatabaseSync)return _DatabaseSync;
 const sqlite=require('node:sqlite');
 if(!sqlite||!sqlite.DatabaseSync)throw new Error('SQLite support is unavailable in this runtime.');
 _DatabaseSync=sqlite.DatabaseSync;
 return _DatabaseSync;
}

function readZipEntryInfo(zipPath) {
 const fd=fs.openSync(zipPath,'r');
 try {
  const size=fs.fstatSync(fd).size;
  const read=(pos,len)=>{
   if(pos<0||len<0||pos+len>size)throw new Error('Invalid ZIP archive');
   const b=Buffer.alloc(len);let n=0;
   while(n<len){const k=fs.readSync(fd,b,n,len-n,pos+n);if(!k)throw new Error('Truncated ZIP archive');n+=k;}
   return b;
  };
  const tailLen=Math.min(size,65557),tail=read(size-tailLen,tailLen);
  let e=-1;
  for(let i=tail.length-22;i>=0;i--)if(tail.readUInt32LE(i)===0x06054b50&&i+22+tail.readUInt16LE(i+20)<=tail.length){e=i;break;}
  if(e<0)throw new Error('Not a valid ZIP file.');
  let count=tail.readUInt16LE(e+10),cdSize=tail.readUInt32LE(e+12),cdOff=tail.readUInt32LE(e+16);
  if(count===0xffff||cdSize===0xffffffff||cdOff===0xffffffff) {
   const end=size-tailLen+e;
   if(end>=20) {
    const loc=read(end-20,20);
    if(loc.readUInt32LE(0)===0x07064b50) {
     const z=read(Number(loc.readBigUInt64LE(8)),56);
     if(z.readUInt32LE(0)!==0x06064b50)throw new Error('Invalid ZIP64 directory');
     count=Number(z.readBigUInt64LE(32));cdSize=Number(z.readBigUInt64LE(40));cdOff=Number(z.readBigUInt64LE(48));
    }
   }
  }
  const cd=read(cdOff,cdSize),entries=[];
  let p=0;
  for(let i=0;i<count&&p+46<=cd.length;i++) {
   if(cd.readUInt32LE(p)!==0x02014b50)throw new Error('Invalid ZIP entry');
   const flags=cd.readUInt16LE(p+8),method=cd.readUInt16LE(p+10);
   let cs=cd.readUInt32LE(p+20),us=cd.readUInt32LE(p+24),off=cd.readUInt32LE(p+42);
   const nl=cd.readUInt16LE(p+28),xl=cd.readUInt16LE(p+30),cl=cd.readUInt16LE(p+32);
   const name=cd.subarray(p+46,p+46+nl).toString('utf8');
   const extra=cd.subarray(p+46+nl,p+46+nl+xl);
   for(let x=0;x+4<=extra.length;) {
    const id=extra.readUInt16LE(x),len=extra.readUInt16LE(x+2);x+=4;
    if(id===1){let q=x;const take=()=>{if(q+8>x+len)throw new Error('Invalid ZIP64 entry');const v=Number(extra.readBigUInt64LE(q));q+=8;return v;};
     if(us===0xffffffff)us=take();if(cs===0xffffffff)cs=take();if(off===0xffffffff)off=take();
    }
    x+=len;
   }
   entries.push({name,flags,method,cs,us,off});p+=46+nl+xl+cl;
  }
  const target=entries.find(en=>/\.(?:db|sqlite3?)$/i.test(en.name)&&!/(^|[\\/])__MACOSX[\\/]/i.test(en.name));
  if(!target)throw new Error('No .db or .sqlite file found inside the ZIP archive.');
  if(target.flags&1)throw new Error('Encrypted ZIP files are not supported.');
  if(target.method!==0&&target.method!==8)throw new Error('Unsupported ZIP compression method '+target.method);
  const lh=read(target.off,30);
  if(lh.readUInt32LE(0)!==0x04034b50)throw new Error('Invalid ZIP entry header');
  const dataStart=target.off+30+lh.readUInt16LE(26)+lh.readUInt16LE(28);
  return {name:target.name,method:target.method,cs:target.cs,us:target.us,dataStart};
 } finally {fs.closeSync(fd);}
}

async function extractGcdZip(zipPath,destDir,onProgress) {
 const info=readZipEntryInfo(zipPath);
 fs.mkdirSync(destDir,{recursive:true});
 const base=path.basename(info.name).replace(/[^a-zA-Z0-9._-]/g,'_')||'gcd.db';
 const outPath=path.join(destDir,base);
 const tmpPath=outPath+'.extracting';
 let written=0,lastEmit=0;
 const counter=new Transform({
  transform(chunk,enc,cb) {
   written+=chunk.length;
   const now=Date.now();
   if(onProgress&&now-lastEmit>150){lastEmit=now;onProgress({written,total:info.us||0,name:base});}
   cb(null,chunk);
  }
 });
 try {
  const input=fs.createReadStream(zipPath,{start:info.dataStart,end:info.dataStart+info.cs-1});
  const output=fs.createWriteStream(tmpPath);
  if(info.method===8)await pipeline(input,zlib.createInflateRaw(),counter,output);
  else await pipeline(input,counter,output);
  if(onProgress)onProgress({written,total:info.us||written,name:base});
  const verified=verifyGcdDb(tmpPath);
  try{if(fs.existsSync(outPath))fs.unlinkSync(outPath);}catch{}
  fs.renameSync(tmpPath,outPath);
  return Object.assign({},verified,{dbPath:outPath});
 }catch(e) {
  try{if(fs.existsSync(tmpPath))fs.unlinkSync(tmpPath);}catch{}
  throw e;
 }
}

function verifyGcdDb(dbPath) {
 if(!dbPath||!fs.existsSync(dbPath))throw new Error('Database file does not exist.');
 const DatabaseSync=getDatabaseSync();
 let db;
 try {
  db=new DatabaseSync(dbPath,{readOnly:true});
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map(r=>String(r.name||'').toLowerCase()));
  const required=['gcd_series','gcd_issue','gcd_publisher'];
  const missing=required.filter(t=>!tables.has(t));
  if(missing.length)throw new Error('This file is not a valid Grand Comics Database dump (missing: '+missing.join(', ')+').');
  const seriesCount=Number((db.prepare('SELECT COUNT(*) AS c FROM gcd_series').get()||{}).c||0);
  const issueCount=Number((db.prepare('SELECT COUNT(*) AS c FROM gcd_issue').get()||{}).c||0);
  return {ok:true,dbPath,seriesCount,issueCount};
 } finally {
  if(db){try{db.close();}catch{}}
 }
}

function parseGcdDate(onSale,keyDate,pubDate,dateSource) {
 const tryParse=v=>{
  const s=String(v||'').trim();
  if(!s)return '';
  const n=C.normalizeDate(s);
  if(n)return n;
  const m=s.match(/\b((?:18|19|20|21)\d{2})\b/);
  return m?m[1]:'';
 };
 const order=dateSource==='cover_date'?[keyDate,pubDate,onSale]:[onSale,keyDate,pubDate];
 let best='';
 for(const raw of order) {
  const d=tryParse(raw);
  if(d&&d.length>best.length)best=d;
  if(best.length===10)break;
 }
 return best;
}

function createLocalGcd(initialPath) {
 let dbPath=initialPath||'';
 let db=null,cols=null,statusCache=null;

 function close() {
  if(db){try{db.close();}catch{}}
  db=null;cols=null;statusCache=null;
 }
 function setPath(nextPath) {
  const p=String(nextPath||'').trim();
  if(p===dbPath)return;
  close();
  dbPath=p;
 }
 function open() {
  if(!dbPath||!fs.existsSync(dbPath))return null;
  if(db)return db;
  const DatabaseSync=getDatabaseSync();
  db=new DatabaseSync(dbPath,{readOnly:true});
  const colSet=tbl=>new Set(db.prepare('PRAGMA table_info('+tbl+')').all().map(r=>String(r.name||'').toLowerCase()));
  cols={
   series:colSet('gcd_series'),
   issue:colSet('gcd_issue'),
   publisher:colSet('gcd_publisher')
  };
  return db;
 }
 function status() {
  if(!dbPath)return {connected:false,dbPath:'',seriesCount:0,issueCount:0};
  if(statusCache)return statusCache;
  try {
   const v=verifyGcdDb(dbPath);
   statusCache={connected:true,dbPath,seriesCount:v.seriesCount,issueCount:v.issueCount};
   return statusCache;
  }catch(e) {
   return {connected:false,dbPath,seriesCount:0,issueCount:0,error:e.message};
  }
 }
 function queryIssue(meta,settings={},queryOverride) {
  const conn=open();
  if(!conn)return [];
  const rawSeries=String(queryOverride||meta.series||'').trim();
  if(!rawSeries)return [];
  const wantSeries=norm(rawSeries);
  const wantPub=C.normalizePublisher(meta.rememberedPublisher||meta.publisher||'');
  const wantYear=String(meta.date||'').slice(0,4);
  const maxIss=Number(meta.seriesMaxIssue)||0;

  const sDeleted=cols.series.has('deleted')?' AND COALESCE(s.deleted,0)=0':'';
  const sYearBegan=cols.series.has('year_began')?'s.year_began':'NULL AS year_began';
  const sIssueCount=cols.series.has('issue_count')?'s.issue_count':'0 AS issue_count';
  const sSql='SELECT s.id, s.name, '+sYearBegan+', '+sIssueCount+', p.name AS publisher_name FROM gcd_series s LEFT JOIN gcd_publisher p ON p.id=s.publisher_id WHERE LOWER(s.name)=LOWER(?)'+sDeleted+' LIMIT 30';
  let seriesRows=conn.prepare(sSql).all(rawSeries);
  if(!seriesRows.length&&!/^the\s+/i.test(rawSeries)) {
   seriesRows=conn.prepare(sSql).all('The '+rawSeries);
  }
  if(!seriesRows.length&&/^the\s+/i.test(rawSeries)) {
   seriesRows=conn.prepare(sSql).all(rawSeries.replace(/^the\s+/i,''));
  }
  if(!seriesRows.length) {
   const likeSql='SELECT s.id, s.name, '+sYearBegan+', '+sIssueCount+', p.name AS publisher_name FROM gcd_series s LEFT JOIN gcd_publisher p ON p.id=s.publisher_id WHERE LOWER(s.name) LIKE LOWER(?)'+sDeleted+' LIMIT 30';
   seriesRows=conn.prepare(likeSql).all(rawSeries+'%');
  }
  if(!seriesRows.length)return [];

  const wantIssue=issueKey(meta.issue);
  const iDeleted=cols.issue.has('deleted')?' AND COALESCE(deleted,0)=0':'';
  const iOnSale=cols.issue.has('on_sale_date')?'on_sale_date':'NULL AS on_sale_date';
  const iKeyDate=cols.issue.has('key_date')?'key_date':'NULL AS key_date';
  const iPubDate=cols.issue.has('publication_date')?'publication_date':'NULL AS publication_date';
  const iTitle=cols.issue.has('title')?'title':'NULL AS title';
  const iSql='SELECT id, number, '+iOnSale+', '+iKeyDate+', '+iPubDate+', '+iTitle+' FROM gcd_issue WHERE series_id=?'+iDeleted;
  const issueStmt=conn.prepare(iSql);

  const candidates=[];
  for(const sr of seriesRows) {
   const pub=C.normalizePublisher(sr.publisher_name||'');
   let score=82;
   if(norm(sr.name)===wantSeries)score+=10;
   if(wantPub&&pub&&pub.toLowerCase()===wantPub.toLowerCase())score+=8;
   else if(wantPub&&pub&&pub.toLowerCase()!==wantPub.toLowerCase())score-=12;
   if(maxIss&&sr.issue_count&&Number(sr.issue_count)>=maxIss)score+=4;
   else if(maxIss&&sr.issue_count&&Number(sr.issue_count)<maxIss)score-=8;
   if(wantYear&&sr.year_began&&Number(wantYear)>=Number(sr.year_began)&&Number(wantYear)-Number(sr.year_began)<=80)score+=3;

   if(wantIssue) {
    const issues=issueStmt.all(sr.id);
    const match=issues.find(i=>issueKey(i.number)===wantIssue);
    if(match) {
     const d=parseGcdDate(match.on_sale_date,match.key_date,match.publication_date,settings.dateSource);
     let issueScore=score+6;
     if(wantYear&&d&&d.startsWith(wantYear))issueScore+=6;
     else if(wantYear&&d&&Math.abs(Number(d.slice(0,4))-Number(wantYear))>2)issueScore-=15;
     candidates.push({
      source:'Local GCD',
      id:'gcd-'+match.id,
      score:issueScore,
      startYear:Number(sr.year_began)||0,
      label:sr.name+(sr.year_began?' ('+sr.year_began+')':'')+' #'+match.number+(pub?' — '+pub:''),
      meta:{
       series:sr.name,
       issue:String(match.number||meta.issue||''),
       volume:'',
       publisher:pub,
       date:d,
       title:String(match.title||'').trim()
      }
     });
     continue;
    }
   }
   // Series-only fallback if no issue number specified
   if(!wantIssue) {
    candidates.push({
     source:'Local GCD',
     id:'gcd-s-'+sr.id,
     score,
     startYear:Number(sr.year_began)||0,
     label:sr.name+(sr.year_began?' ('+sr.year_began+')':'')+(pub?' — '+pub:''),
     meta:{series:sr.name,issue:'',volume:'',publisher:pub,date:sr.year_began?String(sr.year_began):'',title:''}
    });
   }
  }
  candidates.sort((a,b)=>b.score-a.score);
  return candidates.slice(0,10);
 }
 return {setPath,status,queryIssue,close,getPath:()=>dbPath};
}

module.exports={verifyGcdDb,extractGcdZip,createLocalGcd,parseGcdDate};
