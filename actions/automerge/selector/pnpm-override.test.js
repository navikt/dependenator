'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { checkOverride } = require('./pnpm-override.js')

const tool = path.join(__dirname, 'pnpm-override.js')
const from = '29.1.1'
const to = '31.3.0'
const manifest = version => JSON.stringify({
  packageManager: 'pnpm@12.29.0', scripts: { test: 'vitest' }, devDependencies: { jsdom: version },
}, null, 2) + '\n'
const workspace = version => [
  'allowBuilds:', '  esbuild: true', 'minimumReleaseAge: 4320', 'overrides:', '  jsdom: ' + version,
  '', '# Keep the existing routing metadata.', 'packageExtensions:', '  "@nais/apm@0.7.5":',
  '    peerDependenciesMeta:', '      react-router:', '        optional: true', '',
].join('\n')

// Build the immutable objects without checking out a single file. In
// particular, a symlink in the proposed tree must never be followed.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-override-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const git = (args, input) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
    { cwd: root, input, encoding: 'utf8' }).trim()
  git(['init', '-q', '--template='])
  const blobs = new Map()
  function tree(json, yaml, other = {}) {
    const files = { 'package.json': json, 'pnpm-workspace.yaml': yaml, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n', ...other }
    const entries = Object.entries(files).filter(([, data]) => data !== null).map(([name, data]) => {
      const [mode, text] = Array.isArray(data) ? data : ['100644', data]
      if (!blobs.has(text)) blobs.set(text, git(['hash-object', '-w', '--stdin'], text))
      return mode + ' blob ' + blobs.get(text) + '\t' + name + '\0'
    })
    return git(['mktree', '-z'], entries.join(''))
  }
  const commit = (hash, parent) => git(['commit-tree', hash, ...(parent ? ['-p', parent] : []), '-m', 'fixture'])
  const cli = (...args) => spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: 'utf8' })
  const check = (base, head) => checkOverride(base, head, { root })
  return { tree, commit, cli, check }
}

test('matches one root pin to Dependabot, with the generated lockfile only in the final diff', t => {
  const { tree, commit, cli, check } = fixture(t)
  const base = commit(tree(manifest(from), workspace(from)))
  const update = commit(tree(manifest(to), workspace(from)), base)
  const proposal = tree(manifest(to), workspace(to))
  const final = commit(tree(manifest(to), workspace(to), { 'pnpm-lock.yaml': 'updated\n' }), update)
  const expected = { name: 'jsdom', from, to }
  const result = cli(base, update, proposal, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, JSON.stringify(expected) + '\n')
  assert.deepEqual(check(base, final), expected)
  assert.throws(() => check(base, update))
  const withLock = commit(tree(manifest(to), workspace(from), { 'pnpm-lock.yaml': 'reproduced\n' }), base)
  const sameLock = tree(manifest(to), workspace(to), { 'pnpm-lock.yaml': 'reproduced\n' })
  assert.equal(cli(base, withLock, sameLock).status, 0)
  for (const args of [
    [base, update, final], [base, update, update], [base, commit(tree(manifest(to), workspace(from))), proposal],
    [base, commit(tree(manifest(to), workspace(to)), base), proposal], [base, update, proposal, '--unknown'],
    [base, update, proposal, '--json', 'extra'], ['HEAD', update, proposal], [base, update, '--help'],
  ]) {
    const denied = cli(...args)
    assert.equal(denied.status, 1)
    assert.equal(denied.stdout, '')
    assert.doesNotMatch(denied.stderr, /jsdom|example|git /)
  }
})

test('preserves quoted scoped names, numeric ordering and line endings', t => {
  const { tree, commit, check } = fixture(t)
  const files = version => tree(JSON.stringify({ dependencies: { '@org/lib': version } }),
    'overrides:\r\n  "@org/lib": \'' + version + '\'\r\n  other: 1.0.0\r\n')
  assert.deepEqual(check(commit(files('9.0.1')), files('10.0.0')), { name: '@org/lib', from: '9.0.1', to: '10.0.0' })
})

test('only a literal increase of one direct version is accepted', t => {
  const { tree, commit, check } = fixture(t)
  const base = commit(tree(manifest(from), workspace(from)))
  for (const next of ['28.9.1', from, '31.03.0', '31.3.0-beta', '31.3.0+build', '^31.3.0', '31.x', 'npm:other@31.3.0', 'file:lib']) {
    assert.throws(() => check(base, tree(manifest(next), workspace(next))), next)
  }
  const alterations = [
    text => text.replace('vitest', 'other'), text => text.replace('": ', '":  '),
    text => text.replace('"jsdom"', '"jsdom": "1.0.0", "jsdom"'),
    text => text.replace('"jsdom"', '"jsd\\u006fm": "1.0.0", "jsdom"'),
    text => text.replace('"jsdom"', '"jsd\\u006fm"'),
    text => text.replace('"jsdom"', '"other": "1.0.0", "jsdom"'),
    text => text.replace('devDependencies', 'peerDependencies'),
    text => text.replace(/"jsdom": "[^"]+"/, ''),
  ]
  for (const alter of alterations) assert.throws(() => check(base, tree(alter(manifest(to)), workspace(to))))
  for (const section of ['peerDependencies', 'optionalDependencies', 'overrides']) {
    const files = v => tree(JSON.stringify({ [section]: { jsdom: v } }), workspace(v))
    assert.throws(() => check(commit(files(from)), files(to)))
  }
  for (const json of [
    v => ({ dependencies: { jsdom: v, another: v } }),
    v => ({ dependencies: { jsdom: v }, devDependencies: { jsdom: from } }),
    v => ({ dependencies: { jsdom: v }, pnpm: { configDependencies: { malicious: '1.2.3' } } }),
  ]) {
    const files = v => tree(JSON.stringify(json(v)), workspace(v))
    assert.throws(() => check(commit(files(from)), files(to)))
  }
})

test('rejects new, removed, mismatched or ambiguous YAML even when Git shows one changed line', t => {
  const { tree, commit, check } = fixture(t)
  const base = commit(tree(manifest(from), workspace(from)))
  for (const next of [
    workspace('31.3.1'), workspace('^31.3.0'), workspace(to).replace('overrides:\n  jsdom: ' + to + '\n', ''),
    workspace(to).replace('4320', '0'), workspace(to).replace('  jsdom: ', '  jsdom:  '),
    workspace(to).replace('# Keep', '# Change'), workspace(to).replace(to, '"' + to + '"'),
    workspace(to) + 'pnpmfile: malicious.cjs\n', workspace(to) + 'overrides:\n  jsdom: 31.3.0\n',
    Buffer.concat([Buffer.from(workspace(to)), Buffer.from([0xff])]),
  ]) assert.throws(() => check(base, tree(manifest(to), next)))
  for (const yaml of [
    'overrides:\n  jsdom: PIN  # keep until verified', '# production issue\noverrides:\n  jsdom: PIN',
    'overrides:\n# production issue\n  jsdom: PIN',
    'overrides:\n  # SSR regression, keep this lock\n  jsdom: PIN', 'overrides: # temporary\n  jsdom: PIN',
    'catalog:\n  jsdom: PIN', 'overrides:\n  other: PIN', 'overrides:\n  parent>jsdom: PIN',
    'overrides:\n  jsdom@<30: PIN', 'overrides:\n  jsdom: PIN\n  "jsdom": PIN',
    'overrides:\n  jsdom: PIN\n  "jsd\\u006fm": 0.0.1',
    'overrides:\n  jsdom: &version PIN\nmetadata: *version',
    'pins: &values\n  jsdom: PIN\noverrides: *values', 'overrides:\n  jsdom: !!str PIN',
    'overrides:\n  jsdom: PIN\n---\nsetting: extra', 'overrides:\n  jsdom: PIN\nconfigDependencies: {}',
    'overrides:\n  jsdom: PIN\nglobal-pnpmfile: file.cjs',
  ]) {
    const files = v => tree(manifest(v), yaml.replace('PIN', v) + '\n')
    assert.throws(() => check(commit(files(from)), files(to)), yaml)
  }
  assert.throws(() => check(commit(tree(manifest(from), 'packages: []\n')), tree(manifest(to), workspace(to))))
})

test('no additional path, mode change, symlink or competing lockfile', t => {
  const { tree, commit, check } = fixture(t)
  const base = commit(tree(manifest(from), workspace(from)))
  for (const extra of [
    { 'app.js': 'source' }, { 'pnpm-lock.yaml': null }, { 'package-lock.json': '{}' },
    { 'pnpm-workspace.yaml': ['100755', workspace(to)] }, { 'pnpm-lock.yaml': ['120000', 'elsewhere'] },
    { 'package.json': ['100755', manifest(to)] }, { '.pnpmfile.cjs': 'hook' },
  ]) assert.throws(() => check(base, tree(manifest(to), workspace(to), extra)))
  const linked = v => tree(manifest(v), ['120000', workspace(v)])
  assert.throws(() => check(commit(linked(from)), linked(to)))
})
