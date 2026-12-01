#!/usr/bin/env bash
set -euo pipefail
scope="${1:?scope required}"
package="${2:-}"
shard="${3:-0}"
shards="${4:-1}"
export CI=true
export RUNNER_TEMP="${RUNNER_TEMP:-/tmp/agenthub-ci}"
mkdir -p "$RUNNER_TEMP"
if ! command -v rg >/dev/null; then sudo apt-get update -q && sudo apt-get install -y -q ripgrep; fi
if [[ "$scope" == core || "$scope" == package ]]; then
  if [[ "$package" == media-studio ]] && ! command -v ffmpeg >/dev/null; then sudo apt-get update -q && sudo apt-get install -y -q ffmpeg; fi
  npm install -g --allow-scripts=@anthropic-ai/claude-code --prefix "$RUNNER_TEMP/claude" @anthropic-ai/claude-code@2.1.310
  export PATH="$RUNNER_TEMP/claude/bin:$PATH"
  npm install --no-audit --no-fund --prefix "$RUNNER_TEMP/kit-tsc" typescript@5.9.3 @types/node@24.10.1
  export EXECUTION_CONTROLS_TSC="$RUNNER_TEMP/kit-tsc/node_modules/typescript/bin/tsc"
  export EXECUTION_CONTROLS_TYPE_ROOTS="$RUNNER_TEMP/kit-tsc/node_modules/@types"
fi
if [[ "$scope" == core && "$shard" == 0 ]]; then
  mkdir -p "$RUNNER_TEMP/agenthub-synthetic-profile"
  pwsh -NoProfile -File ./scripts/AgentHub.ps1 sync -UserProfile "$RUNNER_TEMP/agenthub-synthetic-profile"
fi
case "$scope" in
  core) pwsh -NoProfile -File ./tests/Run-AllTests.ps1 -SkipListPath tests/ci-skip.json -Scope core -Shard "$shard" -Shards "$shards" ;;
  package) pwsh -NoProfile -File ./tests/Run-AllTests.ps1 -SkipListPath tests/ci-skip.json -Scope package -Package "$package" -Shard "$shard" -Shards "$shards" ;;
  docs) pwsh -NoProfile -File ./tests/Run-AllTests.ps1 -SkipListPath tests/ci-skip.json -Scope docs ;;
  *) echo "Unknown scope: $scope" >&2; exit 2 ;;
esac
