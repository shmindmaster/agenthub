#!/usr/bin/env bash
# Package an E2B agent's changes for review against the uploaded revision.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo 'Usage: bash e2b-handoff.sh <output.tar.gz>' >&2
  exit 2
fi
base=${E2B_SOURCE_REVISION:?E2B_SOURCE_REVISION is required}
git cat-file -e "$base^{commit}"
root=$(git rev-parse --show-toplevel)
output=$1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "$root" diff --binary "$base" -- > "$work/changes.patch"
git -C "$root" ls-files --others --exclude-standard -z > "$work/untracked.list"
tar -C "$root" --null -T "$work/untracked.list" -cf "$work/untracked.tar"
printf '%s\n' "$base" > "$work/base-revision"
git -C "$root" status --short > "$work/status.txt"
tar -C "$work" -czf "$output" base-revision status.txt changes.patch untracked.tar
