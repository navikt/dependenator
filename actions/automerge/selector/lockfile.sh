#!/usr/bin/env bash
# Prepares the lockfile before dependenator pushes a change to
# package.json or one matching pnpm override. Runs in a trusted worktree
# where only the validated manifests differ from the index. Installs
# nothing and runs no scripts or pnpm hooks.
# Refuses a pnpm repository with hooks or config dependencies, because pnpm
# would run their code. Writes changed=true|false to GITHUB_OUTPUT.
# See docs/agent.md.
#
# lockfile.sh <pnpm|npm> <pnpm-lock.yaml|package-lock.json> [manifest ...]
# The manifests default to package.json. In a workspace they are the
# package.json files that differ, as listed by manifests.js. The override
# path runs separately after the verified Dependabot update is reproduced.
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

tools=$(dirname "$0")
override=
expected=
for file in "${manifests[@]}"; do
  if [[ "$tool" == pnpm && ${#manifests[@]} == 1 && "$file" == pnpm-workspace.yaml ]]; then
    override=true
  elif [[ "$file" != package.json && "$file" != */package.json ]]; then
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

# Recheck the exact bytes pnpm will see against the trusted base and the
# locally reproduced Dependabot commit. Never stage changes in the caller.
if [ "$override" = true ]; then
  override=$(
    set -e
    unset NPM_AUTH_TOKEN NODE_AUTH_TOKEN GH_TOKEN GITHUB_TOKEN
    head=$(git rev-parse --verify HEAD)
    base=$(git rev-parse --verify HEAD^)
    tmp=$(mktemp -d)
    trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
    export GIT_INDEX_FILE="$tmp/index"
    git read-tree "$head"
    [ "$(git hash-object -w --no-filters -- pnpm-workspace.yaml)" = "$manifest" ]
    [ ! -x pnpm-workspace.yaml ]
    git update-index --cacheinfo "100644,$manifest,pnpm-workspace.yaml"
    tree=$(git write-tree)
    node "$tools/pnpm-override.js" "$base" "$head" "$tree" --json
  )
  [ -n "$override" ] || exit 1
fi

case "$tool" in
  # pnpm uses frozen-lockfile in CI, so turn it off explicitly.
  pnpm)
    ruby "$tools/check-pnpm-config.rb"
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
if [ -n "$override" ]; then
  git cat-file blob HEAD:pnpm-lock.yaml | ruby "$tools/pnpm-override-lock.rb" "$override"
fi
echo "changed=$changed" >> "${GITHUB_OUTPUT:-/dev/null}"
echo "Lockfila er endret: $changed"
