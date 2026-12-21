#!/usr/bin/env bash
# Opt in from the default branch at dispatch time, never from the PR.
# The hook runs inside the unprivileged build job alongside the application.
set -euo pipefail
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
path=.github/dependenator/smoke.sh
entry=$(git ls-tree "$GITHUB_SHA" -- "$path")
if [[ -z "$entry" ]]; then exit 0; fi
[[ "$entry" =~ ^100(644|755)" blob "[a-f0-9]{40} ]] || {
  echo "::error::Oppstartstesten må være en vanlig fil."
  exit 1
}
target="$RUNNER_TEMP/dependenator-smoke.sh"
git cat-file blob "$GITHUB_SHA:$path" > "$target"
[[ -s "$target" ]]
bash -n "$target"
digest=$(shasum -a 256 "$target")
echo "digest=${digest%% *}" >> "$GITHUB_OUTPUT"
