'use strict';
const fs=require('fs'),path=require('path'),zlib=require('zlib');
const {execFile}=require('child_process');
const C=require('./renderer/core');
const MAX=4*1024*1024;
const isInfo=n=>/(^|[\\/])comicinfo\.xml$/i.test(n)&&!/(^|[\\/])__MACOSX[\\/]/i.test(n);
function decodeXml(b) {
 if(b[0]===0xff&&b[1]===0xfe)return b.subarray(2).toString('utf16le');
 if(b[0]===0xfe&&b[1]===0xff){const c=Buffer.from(b.subarray(2));c.swap16();return c.toString('utf16le');}
 return b.toString('utf8').replace(/^\uFEFF/,'');
}
function parseComicBookInfo(comment) {
 try {
  const text=String(comment||'').replace(/^\uFEFF/,'').replace(/\0+$/,'').trim();
  if(!text)return {};
  let data;
  try{data=JSON.parse(text);}catch(e){
   const a=text.indexOf('{'),b=text.lastIndexOf('}');
   if(a<0||b<=a)return {};
   data=JSON.parse(text.slice(a,b+1));
  }
  if(!data||typeof data!=='object'||Array.isArray(data))return {};
  const nested=Object.keys(data).find(k=>/^ComicBookInfo(?:\/|$)/i.test(k));
  const info=nested?data[nested]:data;
  if(!info||typeof info!=='object'||Array.isArray(info))return {};
  const out={};
  const str=v=>(typeof v==='string'||typeof v==='number')?String(v).trim():'';
  for(const [k,f] of Object.entries({series:'series',issue:'issue',publisher:'publisher',title:'title',volume:'volume'})) {
   const v=str(info[k]);if(v)out[f]=v;
  }
  if(!out.issue&&str(info.number))out.issue=str(info.number);
  if(out.publisher)out.publisher=C.normalizePublisher(out.publisher);
  const d=C.date(info.publicationYear,info.publicationMonth,info.publicationDay);
  if(d)out.date=d;
  return out;
 }catch(e){return {};}
}
function readZip(file) {
 const fd=fs.openSync(file,'r');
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
  if(e<0)throw new Error('ZIP directory not found');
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
  if(cdSize>64*1024*1024)throw new Error('ZIP directory too large');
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
  function get(name) {
   const en=entries.find(x=>x.name===name);if(!en)return null;
   if(en.flags&1)throw new Error('Encrypted archive');
   if(en.us>MAX||en.cs>MAX)throw new Error('Metadata entry too large');
   const h=read(en.off,30);
   if(h.readUInt32LE(0)!==0x04034b50)throw new Error('Invalid ZIP local header');
   const data=read(en.off+30+h.readUInt16LE(26)+h.readUInt16LE(28),en.cs);
   let out;
   if(en.method===0)out=data;
   else if(en.method===8)out=zlib.inflateRawSync(data,{maxOutputLength:MAX});
   else throw new Error('Unsupported ZIP compression');
   if(out.length!==en.us)throw new Error('Invalid metadata size');
   if(typeof zlib.crc32==='function') {
    const idx=entries.indexOf(en);let q=0;
    for(let i=0;i<idx;i++)q+=46+cd.readUInt16LE(q+28)+cd.readUInt16LE(q+30)+cd.readUInt16LE(q+32);
    if((zlib.crc32(out)>>>0)!==cd.readUInt32LE(q+16))throw new Error('Metadata checksum mismatch');
   }
   return decodeXml(out);
  }
  const info=entries.filter(x=>isInfo(x.name)).sort((a,b)=>a.name.split('/').length-b.name.split('/').length)[0];
  if(info)return {xml:get(info.name)};
  if(/\.cbz$/i.test(file)) {
   const comment=tail.subarray(e+22,e+22+tail.readUInt16LE(e+20)).toString('utf8');
   const comicBookInfo=parseComicBookInfo(comment);
   if(Object.keys(comicBookInfo).length)return {comicBookInfo};
  }
  if(/\.epub$/i.test(file)) {
   const container=get('META-INF/container.xml');
   const m=container&&container.match(/<rootfile\b[^>]*\bfull-path\s*=\s*["']([^"']+)["']/i);
   if(m) {
    const opf=get(C.decode(m[1]));
    if(opf) {
     const tag=k=>{const x=opf.match(new RegExp('<dc:'+k+'(?:\\s[^>]*)?>([\\s\\S]*?)<\\/dc:'+k+'>','i'));return x?C.decode(x[1]).trim():'';};
     const out={};
     if(tag('title'))out.title=tag('title');
     if(tag('publisher'))out.publisher=C.normalizePublisher(tag('publisher'));
     if(C.normalizeDate(tag('date')))out.date=C.normalizeDate(tag('date'));
     return {epub:out};
    }
   }
  }
  return null;
 } finally {fs.closeSync(fd);}
}
function readTar(file) {
 const fd=fs.openSync(file,'r');
 try {
  const size=fs.fstatSync(fd).size;let pos=0,longName='';
  while(pos+512<=size) {
   const h=Buffer.alloc(512);fs.readSync(fd,h,0,512,pos);
   if(h.every(b=>b===0))break;
   const str=(a,b)=>h.subarray(a,b).toString('utf8').replace(/\0.*$/s,'');
   const len=parseInt(str(124,136).trim()||'0',8);
   if(!Number.isFinite(len)||len<0)break;
   const type=String.fromCharCode(h[156]||48);
   const prefix=str(345,500);
   const name=longName||((prefix?prefix+'/':'')+str(0,100));
   if((type==='L'||type==='x')&&len<=MAX) {
    const b=Buffer.alloc(len);fs.readSync(fd,b,0,len,pos+512);
    if(type==='L')longName=b.toString('utf8').replace(/\0.*$/s,'');
    else {const m=b.toString('utf8').match(/(?:^|\n)\d+ path=([^\n]+)/);if(m)longName=m[1];}
   } else {
    if(isInfo(name)&&len<=MAX){const b=Buffer.alloc(len);fs.readSync(fd,b,0,len,pos+512);return {xml:decodeXml(b)};}
    longName='';
   }
   pos+=512+Math.ceil(len/512)*512;
  }
  return null;
 }finally{fs.closeSync(fd);}
}
function run(cmd,args) {
 return new Promise((resolve,reject)=>execFile(cmd,args,{encoding:'buffer',timeout:12000,maxBuffer:MAX,windowsHide:true},(err,stdout)=>err?reject(err):resolve(stdout)));
}
function tools() {
 const list=[];
 if(process.platform==='win32') {
  for(const base of [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.ProgramW6432].filter(Boolean)) {
   for(const p of [path.join(base,'7-Zip','7z.exe'),path.join(base,'WinRAR','UnRAR.exe')])if(fs.existsSync(p))list.push(p);
  }
 }
 list.push('unrar','7z','7zz','7za','bsdtar');
 if(process.platform==='win32')list.push('tar');
 return [...new Set(list)];
}
async function external(file,commands=tools()) {
 for(const cmd of commands) {
  const base=path.win32.basename(cmd).toLowerCase().replace(/\.exe$/,'');
  try {
   let names=[];
   if(base==='unrar') {
    names=(await run(cmd,['lb','-p-', '--',file])).toString('utf8').split(/\r?\n/);
   } else if(base==='bsdtar'||base==='tar') {
    names=(await run(cmd,['-tf',file])).toString('utf8').split(/\r?\n/);
   } else {
    const listing=(await run(cmd,['l','-slt','-ba','-p-',file])).toString('utf8');
    names=listing.split(/\r?\n/).filter(l=>l.startsWith('Path = ')).map(l=>l.slice(7));
   }
   const name=names.filter(isInfo).sort((a,b)=>a.split(/[\\/]/).length-b.split(/[\\/]/).length)[0];
   if(!name)return null;
   let data;
   if(base==='unrar')data=await run(cmd,['p','-inul','-p-','--',file,name]);
   else if(base==='bsdtar'||base==='tar')data=await run(cmd,['-xOf',file,'--',name]);
   else data=await run(cmd,['e','-so','-spd','-p-',file,name]);
   const meta=C.parseComicInfo(decodeXml(data));
   if(Object.keys(meta).length)return {xml:decodeXml(data)};
  } catch(e) { /* Try the next installed extractor, then use the filename. */ }
 }
 return null;
}
async function extract(file,opts={}) {
 let magic=Buffer.alloc(8);
 try {const fd=fs.openSync(file,'r');try{fs.readSync(fd,magic,0,8,0);}finally{fs.closeSync(fd);}}catch(e){return {meta:{},source:'',warning:e.message};}
 try {
  let result=null;
  if(/\.cbz$/i.test(file)&&!(magic[0]===0x50&&magic[1]===0x4b))throw new Error('Invalid ZIP archive');
  if(magic[0]===0x50&&magic[1]===0x4b)result=readZip(file);
  else if(/\.cbt$/i.test(file))result=readTar(file);
  else if(/\.(cbr|cb7)$/i.test(file))result=await external(file,opts.commands||tools());
  if(result&&result.xml){const meta=C.parseComicInfo(result.xml);if(Object.keys(meta).length)return {meta,source:'ComicInfo.xml'};}
  if(result&&result.comicBookInfo&&Object.keys(result.comicBookInfo).length)return {meta:result.comicBookInfo,source:'ComicBookInfo'};
  if(result&&result.epub&&Object.keys(result.epub).length)return {meta:result.epub,source:'EPUB'};
  return {meta:{},source:''};
 }catch(e){return {meta:{},source:'',warning:'Could not read embedded metadata; using filename. '+e.message};}
}
module.exports={extract,readZip,parseComicBookInfo};
