#!/usr/bin/env bash
# Run in the clean directory created by install-pnpm.sh.
set -euo pipefail
[ -s packages ] || exit 0
# Newer pnpm versions only accept auth settings from the user configuration.
# This file is generated in the clean directory and refers to the env var.
export NPM_CONFIG_USERCONFIG="$PWD/.npmrc" npm_config_userconfig="$PWD/.npmrc"
version=$(pnpm --version)
case "$version" in
  10.* | 11.*) registry_cache=v11/metadata-full/npm.pkg.github.com ;;
  12.*) registry_cache=metadata ;;
  *) echo "::error::Unsupported pnpm metadata cache version: $version"; exit 1 ;;
esac
xargs -r -n 32 pnpm --config.ignore-scripts=true --config.ignore-pnpmfile=true store add < packages

# Save GitHub's own document for the tokenless integrity check. Older
# pnpm versions also read publication dates from the metadata cache.
mkdir registry
while IFS= read -r spec; do
  name=${spec%@*}
  file="registry/$name.json"
  if [ -f "$file" ]; then continue; fi
  mkdir -p "${file%/*}"
  curl --disable --fail --silent --show-error --max-time 40 --retry 2 \
    --header @- --header 'Accept: application/json' \
    "https://npm.pkg.github.com/${name/\//%2F}" <<< "Authorization: Bearer $NPM_AUTH_TOKEN" |
    jq -ce --arg name "$name" 'select(.name == $name and (.time | type == "object"))' > "$file"
  if [ "$registry_cache" != metadata ]; then
    cache="${pnpm_config_cache_dir:?}/$registry_cache/$name.jsonl"
    mkdir -p "${cache%/*}"
    { printf '{}\n'; cat "$file"; } > "$cache"
  fi
done < packages
if [ "$registry_cache" = metadata ]; then touch registry/serve; fi
