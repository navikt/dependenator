'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pin = { name: 'example', from: '1.0.0', to: '1.0.1' }
const manager = "---\nlockfileVersion: '9.0'\nimporters: {.: {packageManagerDependencies: {pnpm: {version: 12.29.0}}}}\n"
const project = [
  '---', "lockfileVersion: '9.0'", 'overrides: {example: 1.0.1}',
  'importers:', '  .:', '    devDependencies:', '      example:',
  '        specifier: 1.0.1', '        version: 1.0.1(react@19.1.1)',
  'packages:', '  example@1.0.1:', '    resolution: {integrity: sha512-fixture}',
  'snapshots:', '  example@1.0.1(react@19.1.1): {}', '',
].join('\n')

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'override-lock-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ devDependencies: { example: pin.to } }))
  return (after, before = project.replaceAll(pin.to, pin.from)) => {
    fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), after)
    return spawnSync('ruby', [path.join(__dirname, 'pnpm-override-lock.rb'), JSON.stringify(pin)],
      { cwd, input: before, encoding: 'utf8' })
  }
}

test('accepts one exact dependency with peers, keeping an optional manager document intact', t => {
  const verify = fixture(t)
  assert.equal(verify(project).status, 0)
  const original = manager + project.replaceAll(pin.to, pin.from)
  assert.equal(verify(manager + project, original).status, 0)
  for (const change of [project, manager.replace('12.29.0', '12.30.0') + project, manager + manager + project]) {
    assert.notEqual(verify(change, original).status, 0)
  }
})

test('rejects divergent versions, ambiguous keys, aliases and missing package evidence', t => {
  const verify = fixture(t)
  for (const change of [
    project.replace('9.0', '8.0'), project.replace('example: 1.0.1', 'example: 1.0.0'),
    project.replace('specifier: 1.0.1', 'specifier: ^1.0.1'), project.replace('version: 1.0.1', 'version: 1.0.10'),
    project.replace('version: 1.0.1', 'version: other@1.0.1'), project.replace('devDependencies', 'dependencies'),
    project.replace('devDependencies:', 'dependencies: {example: 1.0.0}\n    devDependencies:'),
    project.replace('example@1.0.1:', 'other@1.0.1:'), project.replace('integrity:', 'url:'),
    project.replace('example@1.0.1(', 'example@1.0.2('), project.replace('react@19.1.1', 'react@19.1.2'),
    project.replace('specifier:', 'specifier: 1.0.0\n        specifier:'), project.replace('overrides:', 'overrides: &copy') + 'other: *copy\n',
    project + 'invalid: !ruby/object:Private {}\n', 'malformed: [private\n',
  ]) {
    const result = verify(change)
    assert.notEqual(result.status, 0, change)
    assert.match(result.stderr, /ikke en entydig oppdatering/)
    assert.doesNotMatch(result.stderr, /private/i)
  }
})
