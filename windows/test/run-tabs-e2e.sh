#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-tabs-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics/Image"
node - "$W" "$E/Comics" <<'NODE'
const fs=require('fs'),path=require('path');
const [w,root]=process.argv.slice(2);
const {comic,zip}=require(path.join(w,'test/fixtures'));
comic(path.join(root,'Batman 001 (Digital).cbz'),{series:'Batman',issue:'1',publisher:'DC Comics',date:'2016-06-15'});
comic(path.join(root,'Hellboy 002 (Digital).cbz'),{series:'Hellboy',issue:'2',publisher:'Dark Horse Comics',date:'1994-04'});
const f=path.join(root,'Saga 003 (Digital).cbz');zip(f,{'001.txt':'page'});
const b=fs.readFileSync(f),c=Buffer.from(JSON.stringify({'ComicBookInfo/1.0':{series:'Saga',issue:3,publisher:'Image Comics',publicationYear:2012,publicationMonth:5}}));
b.writeUInt16LE(c.length,b.length-2);fs.writeFileSync(f,Buffer.concat([b,c]));
zip(path.join(root,'Image','Spawn 004.cbz'),{'001.txt':'page'});
zip(path.join(root,'Unknown Adventure 005.cbz'),{'001.txt':'page'});
comic(path.join(root,'TMNT 001 (copy A).cbz'),{series:'Teenage Mutant Ninja Turtles',issue:'1',publisher:'IDW Publishing',date:'2011'});
comic(path.join(root,'TMNT 001 (copy B).cbz'),{series:'Teenage Mutant Ninja Turtles',issue:'1',publisher:'IDW Publishing',date:'2011'});
comic(path.join(root,'Sandman - 001 (Vertigo) - 1988-11-29.cbz'),{series:'Sandman',issue:'1',publisher:'Vertigo',date:'1988-11-29'});
comic(path.join(root,'X-Men - 002 (Marvel Comics) - 1991-10.cbz'),{series:'X-Men',issue:'2',publisher:'Marvel Comics',date:'1991-10'});
NODE
export CR_SHOT_SCRIPT="$W/test/tabs-e2e.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1
rm -f /tmp/comic-tabs-e2e.json
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-tabs-e2e.json
