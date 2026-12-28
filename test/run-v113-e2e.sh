#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-v113-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics"
node - "$W" "$E/Comics" <<'NODE'
const path=require('path');
const [w,root]=process.argv.slice(2);
const {zip,comic}=require(path.join(w,'test/fixtures'));
for(let i=1;i<=3;i++)zip(path.join(root,'Action Comics 00'+i+' (c2c 52pg).cbz'),{'001.txt':'page'});
for(let i=1;i<=2;i++)zip(path.join(root,'Saga 00'+i+' (Digital).cbz'),{'001.txt':'page'});
comic(path.join(root,'Batman - 001 (DC Comics) - 2016-06-15.cbz'),{series:'Batman',issue:'1',publisher:'DC Comics',date:'2016-06-15'});
NODE
export CR_SHOT_SCRIPT="$W/test/v113-e2e.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1 CR_H=1000
rm -f /tmp/comic-v113-e2e.json
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-v113-e2e.json
