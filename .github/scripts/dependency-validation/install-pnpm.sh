#!/usr/bin/env bash
# Prepare a clean directory for the registry step, without a token. The agent
# receives this script and the checks together in a pinned artifact. Its
# shallow checkout is already at the common ancestor selected by GitHub.
set -euo pipefail
[[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]
scripts=$(dirname "$0")
if [ "${1:-}" = --pre-agent ]; then
  base=$(git rev-parse HEAD)
  tools="$scripts"
else
  base=$(git merge-base --all HEAD "$HEAD_SHA")
  [[ "$base" =~ ^[0-9a-f]{40}$ ]]
  git checkout --quiet --detach "$base"
  tools="$scripts/../../../actions/automerge/selector"
fi
# Changes to source files, Nais manifests and workflow definitions do not
# affect the dependency install. Each changed package.json in the workspace
# may only update or remove dependencies. A verified matching root override
# joins the list used by the tokenless install. Keep the checkout at the
# trusted base throughout preparation of the separate registry directory.
GITHUB_OUTPUT="$RUNNER_TEMP/validation-selection" node "$tools/manifests.js" "$base" "$HEAD_SHA" "$RUNNER_TEMP/validation-manifests" --workflows || {
  echo "::error::Pakkeoppsettet har endret seg. Installasjonen krever manuell kontroll."
  exit 1
}
grep -Fqx 'lockfile=pnpm-lock.yaml' "$RUNNER_TEMP/validation-selection"
manifests="$RUNNER_TEMP/validation-manifests"
if grep -Fqx 'pnpm-workspace.yaml' "$manifests"; then
  # Check the actual PR lock, too. A frozen install alone may still resolve
  # the old version when an override masks the requested dependency.
  pin=$(sed -n 's/^override=//p' "$RUNNER_TEMP/validation-selection")
  candidate=$(mktemp -d "$RUNNER_TEMP/validation-pin.XXXXXX")
  git cat-file blob "$HEAD_SHA:package.json" > "$candidate/package.json"
  git cat-file blob "$HEAD_SHA:pnpm-lock.yaml" > "$candidate/pnpm-lock.yaml"
  ruby "$tools/pnpm-override-lock.rb" "$pin" "$candidate" < pnpm-lock.yaml
  ruby "$tools/check-pnpm-config.rb"
elif [ "${1:-}" != --pre-agent ] && [ -s "$manifests" ]; then
  # The agent may inspect the old resolution to diagnose the mismatch.
  # Read only the regular manifests already verified above. One Git process
  # streams all pairs from immutable objects, without following symlinks.
  while IFS= read -r file; do
    printf '%s:%s\n%s:%s\n' "$base" "$file" "$HEAD_SHA" "$file"
  done < "$manifests" | git --no-replace-objects cat-file --batch | ruby "$tools/check-pnpm-config.rb" --validate-manifests
else
  ruby "$tools/check-pnpm-config.rb"
fi
tmp="$RUNNER_TEMP/validation-packages"
mkdir "$tmp"
jq -ec '{private: true, packageManager: (.packageManager | select(startswith("pnpm@")))}' package.json > "$tmp/package.json"
git cat-file blob "$HEAD_SHA:pnpm-lock.yaml" |
  ruby "$scripts/registry-packages.rb" "$RUNNER_TEMP/validation-resolutions.json" pnpm-lock.yaml > "$tmp/packages"
cat > "$tmp/.npmrc" <<'CONFIG'
@navikt:registry=https://npm.pkg.github.com/
@nais:registry=https://npm.pkg.github.com/
//npm.pkg.github.com/:_authToken=${NPM_AUTH_TOKEN}
CONFIG
