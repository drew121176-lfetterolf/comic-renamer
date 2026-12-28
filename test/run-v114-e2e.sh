#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-v114-e2e-XXXXXX)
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
zip(path.join(root,'Batman 001 (DC Comics) (2016-06-15).cbz'),{'001-cover.png':covBatman,'002.png':covBatman,'003.png':covBatman,'004.png':covBatman});
zip(path.join(root,'Saga 001 (Image Comics) (2012-03-14).cbz'),{'001.png':covSaga,'002.png':covSaga,'003.png':covSaga});
zip(path.join(root,'Action Comics 001 (DC Comics) (1938-06) (c2c 2 covers).cbz'),{'001.png':covAction1,'002.png':covAction1,'003.png':covAction1,'004.png':covAction1,'005.png':covAction1});
zip(path.join(root,'Action Comics 001 (DC Comics) (1938-06) (Digital).cbz'),{'001.png':covAction2,'002.png':covAction2,'003.png':covAction2});
zip(path.join(root,'Spawn 001 (Image Comics) (1992-05) [scanA].cbz'),{'001.png':covSpawn1,'002.png':covSpawn1,'003.png':covSpawn1});
zip(path.join(root,'Spawn 001 (Image Comics) (1992-05) [scanB].cbz'),{'001.png':covSpawn2,'002.png':covSpawn2,'003.png':covSpawn2});

const db=new DatabaseSync(path.join(e,'gcd-sample.db'));
db.exec([
 'CREATE TABLE gcd_publisher (id INTEGER PRIMARY KEY, name TEXT);',
 'CREATE TABLE gcd_series (id INTEGER PRIMARY KEY, name TEXT, year_began INTEGER, issue_count INTEGER, publisher_id INTEGER, deleted INTEGER DEFAULT 0);',
 'CREATE TABLE gcd_issue (id INTEGER PRIMARY KEY, series_id INTEGER, number TEXT, on_sale_date TEXT, key_date TEXT, publication_date TEXT, title TEXT, deleted INTEGER DEFAULT 0);',
 "INSERT INTO gcd_publisher VALUES (1, 'DC'), (2, 'Image');",
 "INSERT INTO gcd_series VALUES (1, 'Batman', 2016, 150, 1, 0), (2, 'Action Comics', 1938, 1050, 1, 0), (3, 'Saga', 2012, 70, 2, 0);",
 "INSERT INTO gcd_issue VALUES (1, 1, '1', '2016-06-15', '2016-08-00', 'August 2016', 'I Am Gotham', 0), (2, 2, '1', '1938-04-18', '1938-06-00', 'June 1938', 'Superman', 0), (3, 3, '1', '2012-03-14', '2012-03-00', 'March 2012', 'Chapter One', 0);"
].join('\n'));
db.close();
NODE
export CR_SHOT_SCRIPT="$W/test/v114-e2e.js" CR_PICK="$E/Comics" CR_PICK_OUT="$E/Organized" CR_PICK_GCD="$E/gcd-sample.db" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1 CR_H=1000
rm -f /tmp/comic-v114-e2e.json
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-v114-e2e.json
