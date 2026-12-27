#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-renamer-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics"
node - "$E/Comics" <<'NODE'
const path=require('path'),fs=require('fs');
const {comic}=require('/workspace/comic-renamer/windows/test/fixtures');
const root=process.argv[2];
const add=(n,m)=>m?comic(path.join(root,n),m):fs.writeFileSync(path.join(root,n),'Sample comic');
add('Batman v3 001 (2016) (Digital) (Zone-Empire).cbz',{series:'Batman',issue:'1',volume:'3',publisher:'DC Comics',date:'2016-06-15',title:'I Am Gotham'});
add('Amazing.Spider-Man.#014.(Marvel.Comics).(2022-11-23).cbr');
add('Saga_054_(Image)_2018-07-25.cbz');
add('Saga 055 (2018) (Digital).cbz');
add('X-Men Annual 002 (1994).cbz',{series:'X-Men',issue:'Annual 2',publisher:'Marvel Comics',date:'1994-10'});
add('Hellboy 001 (1994) (c2c) [DCP].cbz');
add('The Walking Dead 001.5 (Image Comics) (2010).cbz');
add('Watchmen (DC Comics) (1987).pdf');
add('Sandman - 001 (Vertigo) - 1988-11-29.cbz');
add('Teenage Mutant Ninja Turtles 001 (IDW) (2011).cbz');
add('TMNT 001 (IDW Publishing) (2011).cbz',{series:'Teenage Mutant Ninja Turtles',issue:'1',publisher:'IDW Publishing',date:'2011'});
NODE
export CR_SHOT_SCRIPT="$W/test/e2e-shots.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1
rm -f /tmp/comic-e2e.json
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1
cat /tmp/comic-e2e.json
