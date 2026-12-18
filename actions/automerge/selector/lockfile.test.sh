#!/usr/bin/env bash
# Tests lockfile.sh with npm and pnpm against the public registry.
# bash actions/automerge/selector/lockfile.test.sh
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/lockfile.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
mkdir -p "$work/bin"
cat > "$work/bin/pnpm" <<'SH'
#!/usr/bin/env bash
exec corepack pnpm "$@"
SH
chmod +x "$work/bin/pnpm"
export PATH="$work/bin:$PATH"

fail() {
  echo "::error::$1"
  failures=$((failures + 1))
}

# A repository with left-pad and is-number in package.json and the lockfile.
# The preinstall script shows whether the package manager ran scripts.
fixture() {
  local tool=$1 dir=$2 pnpm_version=$3
  mkdir -p "$dir"
  cd "$dir"
  git init -q
  local manager=
  if [ "$tool" = pnpm ]; then
    manager="\"packageManager\": \"pnpm@$pnpm_version\","
    printf "packages: ['.']\n" > pnpm-workspace.yaml
  fi
  cat > package.json <<EOF
{
  "name": "fixture",
  "private": true,
  $manager
  "scripts": { "preinstall": "touch scripts-ran" },
  "dependencies": { "left-pad": "1.3.0", "is-number": "7.0.0" }
}
EOF
  case "$tool" in
    pnpm) corepack pnpm install --lockfile-only --ignore-scripts > /dev/null ;;
    npm) npm install --package-lock-only --ignore-scripts --no-audit --no-fund > /dev/null ;;
  esac
  # The caller can have package-lock disabled. Our explicit lockfile operation
  # must still update the committed npm lockfile.
  if [ "$tool" = npm ]; then echo 'package-lock=false' > .npmrc; fi
  git add -A
  git -c user.name=test -c user.email=test@example.com commit -qm fixture
}

remove_left_pad() {
  node -e 'const fs = require("fs"); const p = JSON.parse(fs.readFileSync("package.json")); delete p.dependencies["left-pad"]; fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n")'
}

# Consumer repositories pin different pnpm majors through packageManager.
for version in npm 10.12.1 11.3.0 12.4.1; do
  if [ "$version" = npm ]; then
    tool=npm
    lockfile=package-lock.json
  else
    tool=pnpm
    lockfile=pnpm-lock.yaml
  fi
  fixture "$tool" "$work/$version" "$version"

  # This is the workflow input: one approved package removal plus a version
  # change on an existing dependency, with the original committed lockfile.
  remove_left_pad
  node -e 'const fs = require("fs"); const p = require("./package.json"); p.dependencies["is-number"] = "6.0.0"; fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n")'
  out="$work/$version.out"
  if ! GITHUB_OUTPUT="$out" "$script" "$tool" "$lockfile"; then
    fail "$tool $version: lockfile.sh failed on a removal and version change"
  else
    grep -qx 'changed=true' "$out" || fail "$tool $version: expected changed=true"
    grep -q 'left-pad' "$lockfile" && fail "$tool $version: left-pad is still in $lockfile"
    grep -q '6.0.0' "$lockfile" || fail "$tool $version: the new version is missing from $lockfile"
    grep -q '7.0.0' "$lockfile" && fail "$tool $version: the old version is still in $lockfile"
    [ ! -e scripts-ran ] || fail "$tool $version: the preinstall script ran"
    [ ! -e node_modules ] || fail "$tool $version: node_modules was created"
  fi
done

git clone -q "$work/npm" "$work/other-file"
cd "$work/other-file"
remove_left_pad
touch other.txt
if GITHUB_OUTPUT=/dev/null "$script" npm package-lock.json > /dev/null 2>&1; then
  fail "lockfile.sh ran with another changed file"
fi

# A pnpm workspace: Dependabot updates the package.json of a package.
mkdir -p "$work/workspace/packages/app"
cd "$work/workspace"
git init -q
printf '{"name": "root", "private": true, "packageManager": "pnpm@11.3.0"}\n' > package.json
printf "packages: ['packages/*']\n" > pnpm-workspace.yaml
printf '{"name": "app", "private": true, "dependencies": {"is-number": "7.0.0"}}\n' > packages/app/package.json
corepack pnpm install --lockfile-only --ignore-scripts > /dev/null
git add -A
git -c user.name=test -c user.email=test@example.com commit -qm workspace
printf '{"name": "app", "private": true, "dependencies": {"is-number": "6.0.0"}}\n' > packages/app/package.json
if GITHUB_OUTPUT=/dev/null "$script" pnpm pnpm-lock.yaml > /dev/null 2>&1; then
  fail "pnpm workspace: lockfile.sh ran with an unlisted manifest change"
fi
out="$work/workspace.out"
if ! GITHUB_OUTPUT="$out" "$script" pnpm pnpm-lock.yaml packages/app/package.json; then
  fail "pnpm workspace: lockfile.sh failed on a listed package manifest"
else
  grep -qx 'changed=true' "$out" || fail "pnpm workspace: expected changed=true"
  grep -q '6.0.0' pnpm-lock.yaml || fail "pnpm workspace: the new version is missing from pnpm-lock.yaml"
fi
if GITHUB_OUTPUT=/dev/null "$script" pnpm pnpm-lock.yaml pnpm-workspace.yaml > /dev/null 2>&1; then
  fail "pnpm workspace: lockfile.sh accepted a different manifest for the override path"
fi

# Reproduce the Dependabot update first, with the old pin still in force.
# The second operation may change only that pin and the resulting lock.
for version in 11.3.0 12.4.1; do
  git clone -q "$work/$version" "$work/override-$version"
  cd "$work/override-$version"
  sed 's/7.0.0/6.0.0/' package.json > next.json
  mv next.json package.json
  printf 'overrides:\n  is-number: 6.0.0\n' >> pnpm-workspace.yaml
  corepack pnpm install --lockfile-only --ignore-scripts --ignore-pnpmfile --no-frozen-lockfile > /dev/null
  git -c user.name=test -c user.email=test@example.com commit -qam "Existing override"
  sed 's/6.0.0/7.0.0/' package.json > next.json
  mv next.json package.json
  GITHUB_OUTPUT=/dev/null "$script" pnpm pnpm-lock.yaml
  git -c user.name=test -c user.email=test@example.com commit -qam "Reproduce version update"
  printf "packages: ['.']\noverrides:\n  is-number: 7.0.0\n" > pnpm-workspace.yaml
  for args in 'npm package-lock.json pnpm-workspace.yaml' 'pnpm pnpm-lock.yaml pnpm-workspace.yaml package.json'; do
    read -r -a argv <<< "$args"
    if GITHUB_OUTPUT=/dev/null "$script" "${argv[@]}" > /dev/null 2>&1; then
      fail "pnpm override: accepted $args"
    fi
  done
  printf 'minimumReleaseAge: 0\n' >> pnpm-workspace.yaml
  if GITHUB_OUTPUT=/dev/null "$script" pnpm pnpm-lock.yaml pnpm-workspace.yaml > /dev/null 2>&1; then
    fail "pnpm override: accepted extra settings"
  fi
  printf "packages: ['.']\noverrides:\n  is-number: 7.0.0\n" > pnpm-workspace.yaml
  out="$work/override-$version.out"
  if ! GITHUB_OUTPUT="$out" "$script" pnpm pnpm-lock.yaml pnpm-workspace.yaml; then
    fail "pnpm $version: matching override rejected"
  else
    grep -qx 'changed=true' "$out" || fail "pnpm $version: override did not update the lock"
    grep -q 'is-number@7.0.0' pnpm-lock.yaml || fail "pnpm $version: override resolved the wrong package"
    git diff --cached --quiet || fail "pnpm $version: override modified the index"
    [ ! -e scripts-ran ] && [ ! -e node_modules ] || fail "pnpm $version: override ran scripts or installed packages"
  fi
done

# These are settings that make regenerating a lockfile without the project's
# normal configuration unsafe or inaccurate, including pnpm 10's manifest key.
for setup in pnpmfile workspace manifest npmrc manager dev-manager; do
  git clone -q "$work/11.3.0" "$work/unsupported-$setup"
  cd "$work/unsupported-$setup"
  case "$setup" in
    pnpmfile) touch .pnpmfile.mjs ;;
    workspace) printf "{'configDependencies': {'example': '1.0.0'}}\n" > pnpm-workspace.yaml ;;
    manifest) node -e 'const fs = require("fs"); const p = require("./package.json"); p.pnpm = {configDependencies: {example: "1.0.0"}}; fs.writeFileSync("package.json", JSON.stringify(p))' ;;
    npmrc) echo "global-pnpmfile = custom.cjs" > .npmrc ;;
    manager) node -e 'const fs = require("fs"); const p = require("./package.json"); p.packageManager = "pnpm@latest"; fs.writeFileSync("package.json", JSON.stringify(p))' ;;
    dev-manager) node -e 'const fs = require("fs"); const p = require("./package.json"); p.devEngines = { packageManager: { name: "yarn" } }; fs.writeFileSync("package.json", JSON.stringify(p))' ;;
  esac
  git add -A
  git -c user.name=test -c user.email=test@example.com commit -qm configuration
  remove_left_pad
  log="$work/config-$setup.log"
  if GITHUB_OUTPUT=/dev/null "$script" pnpm pnpm-lock.yaml > "$log" 2>&1; then
    fail "pnpm: expected rejection of $setup"
  fi
  grep -Eq 'inneholder en pnpmfile|konfigurerer pnpm-hooks|packageManager må angi' "$log" || fail "pnpm: configuration guard missed $setup"
done

# Corepack accepts an exact release with an optional integrity hash. Both
# supported manifest fields use the same validation.
mkdir "$work/manager-pin"
cd "$work/manager-pin"
node -e 'const version = "11.3.0+sha512." + "a".repeat(128); console.log(JSON.stringify({packageManager: "pnpm@" + version, devEngines: {packageManager: {name: "pnpm", version}}}))' > package.json
ruby "${script%/*}/check-pnpm-config.rb" || fail "pnpm: exact manager pin with integrity was rejected"

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)"
  exit 1
fi
echo "lockfile.sh: all tests passed"
