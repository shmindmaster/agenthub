#!/usr/bin/env bash
# Reproduce the results table on Linux or macOS with Python 3.12 or newer:
#   bash benchmarks/approval-gates/run.sh            rewrite RESULTS.md and results.json
#   bash benchmarks/approval-gates/run.sh --check    fail if any outcome differs
# Everything is installed into a temporary virtual environment and removed.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python="${PYTHON:-python3}"
countersign_commit=d9b0e3b6a1d6016321ca9115464084b494f93c87

"$python" -c 'import sys; sys.exit(sys.version_info < (3, 12))' ||
  { echo "Python 3.12 or newer is required (set PYTHON=/path/to/python)." >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
"$python" -m venv "$work/venv"
py="$work/venv/bin/python"
export PYTHONDONTWRITEBYTECODE=1

"$py" -m pip install --quiet --disable-pip-version-check --require-hashes -r "$here/requirements.lock"
"$py" -m pip install --quiet --disable-pip-version-check --no-deps --no-build-isolation \
  "agent-tool-confirm @ git+https://github.com/issamYahiaoui/agent-tool-confirm@${countersign_commit}#subdirectory=python"

cd "$here"
"$py" -m unittest discover -s tests
"$py" -m gate_table "$@"
