#!/usr/bin/env bash
set -eu
W=$(cd "$(dirname "$0")/.." && pwd)
E=$(mktemp -d /tmp/comic-dual-e2e-XXXXXX)
trap 'rm -rf "$E"' EXIT
mkdir -p "$E/Comics"
printf comic > "$E/Comics/Batman 001 (DC) (2016).cbz"
printf comic > "$E/Comics/Saga 002 (Image) (2012).cbz"
export CR_DUAL_ROOT="$E" CR_TEST_INSTALLER="$W/test/dual-installer.js"
export CR_SHOT_SCRIPT="$W/test/dual-e2e.js" CR_PICK="$E/Comics" CR_SHOTS_DIR="$W/screenshots" CR_USERDATA="$E/profile" CR_SHOW=1
cd "$W"
xvfb-run -a -s "-screen 0 1440x1000x24" ./node_modules/.bin/electron . --no-sandbox --disable-gpu --force-device-scale-factor=1 2>/dev/null
cat /tmp/comic-dual-e2e.json
