'use strict'

// The caller verifies the author/signature and regenerates the lockfile. Read
// only immutable objects here. Never invoke pnpm or read a PR's working tree.
const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const { checkPackageJsonChange, lockfileFor } = require('./package-json.js')

const MANIFEST = 'package.json'
const WORKSPACE = 'pnpm-workspace.yaml'
const LOCK = 'pnpm-lock.yaml'
const FILES = [MANIFEST, WORKSPACE, LOCK]
const VERSION = /^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}$/
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const options = { maxBuffer: 1024 * 1024, timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] }

function requireSafe(ok) {
  if (!ok) throw Error('Kan ikke bekrefte én samsvarende endring av en eksisterende pnpm-overstyring.')
}

function git(root, ...args) {
  const bytes = execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], { ...options, cwd: root })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function inspect(root, ref, baseModes, allowTree = false) {
  requireSafe(typeof ref === 'string' && /^[0-9a-f]{40}$/.test(ref))
  const type = git(root, 'cat-file', '-t', ref).trim()
  requireSafe(type === 'commit' || (allowTree && type === 'tree'))
  const files = new Map()
  for (const record of git(root, 'ls-tree', '-z', ref).split('\0').filter(Boolean)) {
    const file = record.slice(record.indexOf('\t') + 1)
    requireSafe(!files.has(file) && !/^\.?pnpmfile\.[cm]?js$/i.test(file))
    files.set(file, record.split(' ', 1)[0])
  }
  requireSafe(lockfileFor([...files.keys()]).lockfile === LOCK)
  for (const file of FILES) {
    requireSafe(/^100(?:644|755)$/.test(files.get(file)) && (!baseModes || files.get(file) === baseModes.get(file)))
  }
  return files
}

function changes(root, before, after, required, allowLock) {
  const files = git(root, 'diff-tree', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '-r', '--name-only', '-z', before, after, '--').split('\0').filter(Boolean)
  requireSafe(required.every(file => files.includes(file)) &&
    files.every(file => required.includes(file) || (allowLock && file === LOCK)))
}

function exactBump(before, after) {
  // Reject duplicate JSON keys (including escaped equivalents) and changes
  // outside dependency sections before locating the one literal value.
  const { updated, removed, problems } = checkPackageJsonChange(before, after)
  requireSafe(!problems.length && !removed.length && updated.length === 1)
  const dot = updated[0].indexOf('.')
  const section = updated[0].slice(0, dot)
  const name = updated[0].slice(dot + 1)
  requireSafe(['dependencies', 'devDependencies'].includes(section) && NAME.test(name))
  const original = JSON.parse(before)
  requireSafe(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
    .filter(key => Object.hasOwn(original[key] ?? {}, name)).length === 1)
  const blocked = new Set(['overrides', 'pnpmfile', 'globalpnpmfile', 'configdependencies', 'hooks'])
  requireSafe(!Object.hasOwn(original, 'overrides') &&
    Object.keys(original.pnpm ?? {}).every(k => !blocked.has(k.toLowerCase().replaceAll(/[-_]/g, ''))))
  const from = original[section][name]
  const to = JSON.parse(after)[section][name]
  requireSafe(typeof from === 'string' && typeof to === 'string' && VERSION.test(from) && VERSION.test(to))
  const a = from.split('.').map(Number), b = to.split('.').map(Number)
  const first = a.findIndex((n, i) => n !== b[i])
  requireSafe(first !== -1 && a[first] < b[first])
  const key = JSON.stringify(name)
  const start = before.indexOf(key)
  requireSafe(start !== -1 && start === before.lastIndexOf(key))
  const rest = before.slice(start + key.length)
  const colon = rest.match(/^[ \t\r\n]*:[ \t\r\n]*/)?.[0]
  requireSafe(colon && rest.slice(colon.length).startsWith(JSON.stringify(from)))
  const offset = start + key.length + colon.length
  requireSafe(after === before.slice(0, offset) + JSON.stringify(to) + before.slice(offset + from.length + 2))
  return { name, from, to }
}

// With no intermediate commit, check the complete frozen diff, including a
// possible generated lockfile. The lockfile has its own independent checks.
function checkOverride(base, head, { root = '.', dependabot } = {}) {
  const modes = inspect(root, base)
  inspect(root, head, modes, true)
  if (dependabot !== undefined) {
    inspect(root, dependabot, modes)
    const parents = git(root, 'cat-file', 'commit', dependabot).split('\n\n', 1)[0].split('\n').filter(s => s.startsWith('parent '))
    requireSafe(parents.length === 1 && parents[0] === 'parent ' + base)
    changes(root, base, dependabot, [MANIFEST], true)
    changes(root, dependabot, head, [WORKSPACE], false)
  } else {
    changes(root, base, head, [MANIFEST, WORKSPACE], true)
  }
  const read = (ref, path) => git(root, 'cat-file', 'blob', ref + ':' + path)
  const bump = exactBump(read(base, MANIFEST), read(head, MANIFEST))
  try {
    execFileSync('ruby', [join(__dirname, 'pnpm-override.rb')], {
      ...options, input: JSON.stringify({ ...bump, before: read(base, WORKSPACE), after: read(head, WORKSPACE) }),
    })
  } catch {
    throw Error('Kan ikke bekrefte en entydig pinne i pnpm-workspace.yaml.')
  }
  return bump
}

if (require.main === module) {
  try {
    const [base, dependabot, tree, option, ...extra] = process.argv.slice(2)
    requireSafe(dependabot && !extra.length && (option === undefined || option === '--json'))
    const bump = checkOverride(base, tree, { dependabot })
    if (option) console.log(JSON.stringify(bump))
  } catch {
    console.error('Kunne ikke bekrefte pnpm-overstyringen. Kontroller endringen manuelt.')
    process.exitCode = 1
  }
}

module.exports = { checkOverride }
