#!/usr/bin/env bash
# Renders the launch demo assets from a REAL doctor run on the synthetic demo
# home. Run it on a disposable Linux sandbox (E2B), never on a workstation:
#
#   pwsh -NoProfile -File <agenthub-private>/scripts/e2b-run.ps1 --owner agenthub \
#     --template agenthub-work-v1 --repo <this checkout> --minutes 30 \
#     --get /home/user/repo/docs/assets/doctor-demo.gif=docs/assets/doctor-demo.gif \
#     --get /home/user/repo/docs/assets/doctor-demo.txt=docs/assets/doctor-demo.txt \
#     --get /home/user/repo/docs/assets/social-preview.png=docs/assets/social-preview.png \
#     -- "bash scripts/demo/render-demo.sh"
#
# Outputs (under docs/assets/): doctor-demo.txt, doctor-demo.gif, social-preview.png.
# Installs VHS, ttyd, fonts, gifsicle and a headless Chromium into the sandbox.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DEMO=${AGENTHUB_DEMO_HOME:-/home/demo}
VHS_VERSION=${VHS_VERSION:-2.0.0}
TTYD_VERSION=${TTYD_VERSION:-1.7.7}
OUT=$ROOT/docs/assets
BIN=$HOME/.local/bin
mkdir -p "$OUT" "$BIN"
export PATH="$BIN:$PATH"

echo "== install tools"
if [ ! -x "$BIN/vhs" ]; then
  curl -fsSL "https://github.com/charmbracelet/vhs/releases/download/v${VHS_VERSION}/vhs_${VHS_VERSION}_Linux_x86_64.tar.gz" | tar -xz -C /tmp
  cp "$(find /tmp -maxdepth 2 -name vhs -type f | head -1)" "$BIN/vhs"
fi
if [ ! -x "$BIN/ttyd" ]; then
  curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64" -o "$BIN/ttyd"
fi
chmod +x "$BIN/vhs" "$BIN/ttyd"
sudo apt-get update -qq >/dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg gifsicle fonts-jetbrains-mono fonts-inter >/dev/null
vhs --version; ttyd --version | head -1

echo "== playwright chromium"
PW=/tmp/pw
mkdir -p "$PW" && (cd "$PW" && [ -d node_modules/playwright ] || { npm init -y >/dev/null; npm i --silent playwright; })
(cd "$PW" && npx playwright install --with-deps chromium >/dev/null)
CHROME=$(find "$HOME/.cache/ms-playwright" -type f -name chrome -path '*chrome-linux*' | head -1)
echo "chrome: $CHROME"

echo "== build demo home at $DEMO"
sudo mkdir -p "$DEMO" && sudo chown "$(id -u):$(id -g)" "$DEMO"
bash "$ROOT/scripts/demo/make-demo-home.sh" "$DEMO"

echo "== doctor-demo.txt"
(
  cd "$DEMO"
  env -u XDG_CONFIG_HOME -u XDG_DATA_HOME HOME="$DEMO" PATH="$DEMO/bin:$PATH" \
    node "$ROOT/scripts/agenthub-cli.mjs" audit --no-color > "$OUT/doctor-demo.txt"
)
grep -q $'\x1b' "$OUT/doctor-demo.txt" && { echo "ANSI codes in doctor-demo.txt" >&2; exit 1; }
wc -l "$OUT/doctor-demo.txt"; head -2 "$OUT/doctor-demo.txt"

echo "== doctor-demo.gif (vhs)"
export AGENTHUB_REPO=$ROOT AGENTHUB_DEMO_HOME=$DEMO
export VHS_NO_SANDBOX=true
(cd "$ROOT" && vhs scripts/demo/doctor-demo.tape)
gifsicle -O3 --lossy=40 --colors 96 "$OUT/doctor-demo.gif" -o "$OUT/doctor-demo.opt.gif"
mv "$OUT/doctor-demo.opt.gif" "$OUT/doctor-demo.gif"
ls -l "$OUT/doctor-demo.gif"
# Last frame, for visual checking only (kept outside the repo).
ffmpeg -loglevel error -y -sseof -0.5 -i "$OUT/doctor-demo.gif" -frames:v 1 /home/user/gif-last.png || true
ffmpeg -loglevel error -y -i "$OUT/doctor-demo.gif" -frames:v 1 /home/user/gif-first.png || true

echo "== social-preview.png"
node - "$ROOT" "$PW" "$CHROME" <<'JS'
const [root, pw, chrome] = process.argv.slice(2);
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { chromium } = createRequire(pw + '/package.json')('playwright');
const lines = fs.readFileSync(root + '/docs/assets/doctor-demo.txt', 'utf8').split('\n');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const l1 = esc(lines[0]).replace(/^AgentHub (doctor|audit):/, '<span class="h">AgentHub $1:</span>');
const l2 = esc(lines[1])
  .replace(/(\d+ high)/, '<span class="hi">$1</span>')
  .replace(/(\d+ warn)/, '<span class="wa">$1</span>')
  .replace(/(\d+ info)/, '<span class="in">$1</span>')
  .replace(/(Always-on context:)/, '<span class="dim">$1</span>');
const html = fs.readFileSync(root + '/scripts/demo/social-preview.html', 'utf8')
  .replace('{{HEADLINE_1}}', l1).replace('{{HEADLINE_2}}', l2);
fs.writeFileSync('/tmp/social-preview.html', html);
(async () => {
  const browser = await chromium.launch({ executablePath: chrome || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
  await page.goto('file:///tmp/social-preview.html');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: root + '/docs/assets/social-preview.png', clip: { x: 0, y: 0, width: 1280, height: 640 } });
  await browser.close();
})();
JS
ls -l "$OUT"
file "$OUT/social-preview.png" 2>/dev/null || true
