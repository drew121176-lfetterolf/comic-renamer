#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-batch-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics"
node - "$W" "$E/Comics" <<'NODE'
const path=require('path');
const [w,root]=process.argv.slice(2);
const {comic}=require(path.join(w,'test/fixtures'));
['2012-03-14','2012-04-11','2012-05-09','2012-06','2012-07'].forEach((date,i)=>
 comic(path.join(root,'Saga 00'+(i+1)+' (Marvel Comics) ('+date+').cbz'),{series:'Saga',issue:String(i+1),publisher:'Marvel Comics',date}));
NODE
export CR_SHOT_SCRIPT="$W/test/batch-e2e.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-batch-e2e.json
