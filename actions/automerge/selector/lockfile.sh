#!/usr/bin/env bash
# Prepares the lockfile before dependenator pushes a change to
# package.json. Runs in a trusted worktree where only the validated manifests
# differ from the index. Installs nothing and runs no scripts or pnpm hooks.
# Refuses a pnpm repository with hooks or config dependencies, because pnpm
# would run their code. Writes changed=true|false to GITHUB_OUTPUT.
# See docs/agent.md.
#
# lockfile.sh <pnpm|npm> <pnpm-lock.yaml|package-lock.json> [manifest ...]
# The manifests default to package.json. In a workspace they are the
# package.json files that differ, as listed by manifests.js.
set -euo pipefail

tool=$1
lockfile=$2
shift 2
manifests=("$@")
[ ${#manifests[@]} -gt 0 ] || manifests=(package.json)
case "$tool:$lockfile" in
  pnpm:pnpm-lock.yaml | npm:package-lock.json) ;;
  *) echo "::error::Ukjent verktøy eller lockfil: $tool $lockfile"; exit 1 ;;
esac

expected=
for file in "${manifests[@]}"; do
  if [[ "$file" != package.json && "$file" != */package.json ]]; then
    echo "::error::$file er ikke et package.json."
    exit 1
  fi
  expected+=" M $file"$'\n'
done
expected=$(sort -u <<< "${expected%$'\n'}")
for file in "${manifests[@]}" "$lockfile"; do
  if [ ! -f "$file" ] || [ -L "$file" ] || ! git ls-files --error-unmatch -- "$file" >/dev/null; then
    echo "::error::$file må være en vanlig, versjonert fil."
    exit 1
  fi
done
digest() { git hash-object --no-filters -- "${manifests[@]}"; }
manifest=$(digest)
before=$(git status --porcelain --untracked-files=all | sort)
if [ "$before" != "$expected" ]; then
  echo "::error::Arbeidskatalogen skal bare ha endringene i ${manifests[*]}:"
  printf '%s\n' "$before"
  exit 1
fi

case "$tool" in
  # pnpm uses frozen-lockfile in CI, so turn it off explicitly.
  pnpm)
    ruby "$(dirname "$0")/check-pnpm-config.rb"
    pnpm install --lockfile-only --ignore-scripts --ignore-pnpmfile --no-frozen-lockfile
    ;;
  npm) npm install --package-lock=true --package-lock-only --ignore-scripts --no-audit --no-fund ;;
esac

if [ ! -f "$lockfile" ] || [ -L "$lockfile" ] || [ "$(digest)" != "$manifest" ]; then
  echo "::error::$tool endret et manifest eller erstattet lockfila."
  exit 1
fi
after=$(git status --porcelain --untracked-files=all | sort)
if [ "$after" = "$expected" ]; then
  changed=false
elif [ "$after" = "$(sort <<< "$expected"$'\n'" M $lockfile")" ]; then
  changed=true
else
  echo "::error::$tool endret andre filer enn manifestene og $lockfile:"
  printf '%s\n' "$after"
  exit 1
fi
echo "changed=$changed" >> "${GITHUB_OUTPUT:-/dev/null}"
echo "Lockfila er endret: $changed"
