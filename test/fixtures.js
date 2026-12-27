'use strict';
const fs=require('fs'),zlib=require('zlib');
function crc32(buf) {
 let c=0xffffffff;
 for(const b of buf){c^=b;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0);}
 return (c^0xffffffff)>>>0;
}
function zip(file,entries,stored=false) {
 const locals=[],central=[];let offset=0;
 for(const [name,value] of Object.entries(entries)) {
  const n=Buffer.from(name),data=Buffer.from(value),compressed=stored?data:zlib.deflateRawSync(data),crc=crc32(data);
  const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50,0);l.writeUInt16LE(20,4);l.writeUInt16LE(stored?0:8,8);
  l.writeUInt32LE(crc,14);l.writeUInt32LE(compressed.length,18);l.writeUInt32LE(data.length,22);l.writeUInt16LE(n.length,26);
  const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50,0);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(stored?0:8,10);
  c.writeUInt32LE(crc,16);c.writeUInt32LE(compressed.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
  locals.push(l,n,compressed);central.push(c,n);offset+=l.length+n.length+compressed.length;
 }
 const cd=Buffer.concat(central),end=Buffer.alloc(22);
 end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(central.length/2,8);end.writeUInt16LE(central.length/2,10);
 end.writeUInt32LE(cd.length,12);end.writeUInt32LE(offset,16);
 fs.writeFileSync(file,Buffer.concat([...locals,cd,end]));
}
const escape=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function comic(file,m={}) {
 const fields={Series:m.series,Number:m.issue,Volume:m.volume,Title:m.title,Publisher:m.publisher};
 if(m.date){const d=m.date.split('-');fields.Year=d[0];fields.Month=d[1];fields.Day=d[2];}
 const xml='<?xml version="1.0"?><ComicInfo>'+Object.entries(fields).filter(([,v])=>v!==undefined&&v!=='').map(([k,v])=>'<'+k+'>'+escape(v)+'</'+k+'>').join('')+'</ComicInfo>';
 zip(file,{'001.txt':'Test comic page','ComicInfo.xml':xml});
}
module.exports={zip,comic};
