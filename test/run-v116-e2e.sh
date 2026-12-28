#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-v116-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics" "$E/Organized"
node - "$W" "$E" <<'NODE'
const fs=require('fs'),path=require('path'),zlib=require('zlib');
const {DatabaseSync}=require('node:sqlite');
const [w,e]=process.argv.slice(2);
const {zip}=require(path.join(w,'test/fixtures'));

function makeCoverPng(bg,band,accent) {
 const W=180,H=260;
 const raw=Buffer.alloc((W*3+1)*H);
 for(let y=0;y<H;y++) {
  const row=y*(W*3+1);
  raw[row]=0;
  for(let x=0;x<W;x++) {
   let c=bg;
   if(y<42)c=band;
   else if(x<10||x>=W-10||y>=H-10)c=[24,27,34];
   else if(y>70&&y<190&&x>28&&x<W-28)c=accent;
   else if(y>205&&y<235&&x>24&&x<W-24)c=band;
   const p=row+1+x*3;
   raw[p]=c[0];raw[p+1]=c[1];raw[p+2]=c[2];
  }
 }
 const crcTable=new Uint32Array(256);
 for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);crcTable[n]=c>>>0;}
 const crc32=buf=>{let c=0xffffffff;for(let i=0;i<buf.length;i++)c=crcTable[(c^buf[i])&0xff]^(c>>>8);return (c^0xffffffff)>>>0;};
 const chunk=(type,data)=>{
  const t=Buffer.from(type,'ascii');
  const len=Buffer.alloc(4);len.writeUInt32BE(data.length,0);
  const body=Buffer.concat([t,data]);
  const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(body),0);
  return Buffer.concat([len,body,crc]);
 };
 const ihdr=Buffer.alloc(13);
 ihdr.writeUInt32BE(W,0);ihdr.writeUInt32BE(H,4);ihdr[8]=8;ihdr[9]=2;
 return Buffer.concat([
  Buffer.from([137,80,78,71,13,10,26,10]),
  chunk('IHDR',ihdr),
  chunk('IDAT',zlib.deflateSync(raw)),
  chunk('IEND',Buffer.alloc(0))
 ]);
}

const covBatman=makeCoverPng([32,54,96],[245,189,80],[18,28,52]);
const covAction1=makeCoverPng([180,38,42],[245,200,66],[36,92,168]);
const covAction2=makeCoverPng([150,48,54],[220,175,60],[44,112,176]);
const covSpawn1=makeCoverPng([38,42,56],[168,36,48],[68,148,92]);
const covSpawn2=makeCoverPng([38,42,56],[168,36,48],[68,148,92]);
const covSaga=makeCoverPng([94,48,118],[236,160,82],[46,118,128]);

const root=path.join(e,'Comics');
const escape=s=>s.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
function add(series,index,pages,color,missing=false,name) {
 const entries={};
 for(let i=1;i<=pages;i++)entries[String(i).padStart(3,'0')+'.png']=color;
 entries['ComicInfo.xml']='<ComicInfo><Series>'+escape(series)+'</Series><Number>48</Number>'+(missing?'':'<Publisher>DC Comics</Publisher><Year>1942</Year><Month>5</Month>')+'</ComicInfo>';
 zip(path.join(root,name||series+' 048 [scan '+index+'].cbz'),entries);
}
const names=['Action Comics','Batman','Superman','Spawn','Wonder Woman','Saga','Flash','Green Lantern','X-Men','Daredevil'];
const colors=[covAction1,covBatman,covSaga,covSpawn1,covAction2];
names.forEach((name,i)=>{
 add(name,'A',3,colors[i%colors.length]);
 add(name,'B',2,colors[(i+1)%colors.length]);
});
for(let i=1;i<=30;i++) {
 const n=String(i).padStart(2,'0');
 zip(path.join(root,'Ready '+n+'.cbz'),{'001.txt':'page','ComicInfo.xml':'<ComicInfo><Series>Ready '+n+'</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2020</Year><Month>1</Month></ComicInfo>'});
 zip(path.join(root,'Unknown '+n+'.cbz'),{'001.txt':'page'});
 zip(path.join(root,'Unchanged '+n+' - 001 (DC Comics) - 2020-01.cbz'),{'001.txt':'page','ComicInfo.xml':'<ComicInfo><Series>Unchanged '+n+'</Series><Number>1</Number><Publisher>DC Comics</Publisher><Year>2020</Year><Month>1</Month></ComicInfo>'});
}
const other=path.join(e,'Other Comics');
fs.cpSync(root,other,{recursive:true});
NODE
export CR_SHOT_SCRIPT="$W/test/v116-e2e.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1 CR_W=1440 CR_H=1100
rm -f /tmp/comic-v116-e2e.json
cd "$W"
xvfb-run -a -s "-screen 0 1440x1100x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-v116-e2e.json
