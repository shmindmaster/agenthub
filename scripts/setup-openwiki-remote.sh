#!/usr/bin/env bash
set -euo pipefail

# This setup runs inside an isolated remote coding workspace.
if [[ -z "${E2B_SANDBOX_ID:-}" ]]; then
  echo "OpenWiki setup requires an E2B workspace" >&2
  exit 1
fi

node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 22)) { console.error("OpenWiki needs Node.js 22.22 or newer"); process.exit(1); }'

openwiki_prefix="${HOME}/.local"
npm install --global --prefix "$openwiki_prefix" --no-audit --no-fund \
  --allow-scripts=better-sqlite3 openwiki@0.9.0
export PATH="$openwiki_prefix/bin:$PATH"

for openwiki_host in codex claude opencode cursor antigravity copilot kiro; do
  openwiki integrations install "$openwiki_host"
done

# ZCode is not an upstream installer target. Configure its documented stdio
# shape only in this disposable workspace and reuse the upstream skill.
python3 - <<'PY'
import json
from pathlib import Path
home = Path.home()
path = home / '.zcode/cli/config.json'
path.parent.mkdir(parents=True, exist_ok=True)
config = json.loads(path.read_text()) if path.exists() else {}
servers = config.setdefault('mcp', {}).setdefault('servers', {})
servers.setdefault('openwiki', {'type': 'stdio', 'command': 'openwiki', 'args': ['mcp', '--host', 'zcode']})
path.write_text(json.dumps(config, indent=2) + '\n')
PY
mkdir -p "$HOME/.zcode/skills"
cp -R "$HOME/.agents/skills/openwiki" "$HOME/.zcode/skills/"

openwiki integrations list
