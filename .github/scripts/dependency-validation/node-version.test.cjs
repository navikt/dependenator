const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { resolveNodeVersion } = require('../../../actions/automerge/selector/node-version')

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-version-'))
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content)
  }
  return root
}

test('prefers the repository-pinned .nvmrc version over the package engine range', () => {
  const root = project({
    '.nvmrc': '26\n',
    'package.json': JSON.stringify({ engines: { node: '>=24' } }),
  })

  try {
    assert.equal(resolveNodeVersion(root), '26')
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('uses the package Node engine range when the repository has no .nvmrc', () => {
  const root = project({
    'package.json': JSON.stringify({ engines: { node: '>=26 <27' } }),
  })

  try {
    assert.equal(resolveNodeVersion(root), '>=26 <27')
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('keeps Node 24 for repositories that do not declare a Node version', () => {
  const root = project({ 'package.json': JSON.stringify({}) })

  try {
    assert.equal(resolveNodeVersion(root), '24')
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('rejects malformed Node versions', () => {
  const malformed = project({
    '.nvmrc': '26\nversion=24\n',
    'package.json': JSON.stringify({ engines: { node: '>=24' } }),
  })
  const invalidEngine = project({
    'package.json': JSON.stringify({ engines: { node: 'node; echo unsafe' } }),
  })

  try {
    assert.throws(() => resolveNodeVersion(malformed), /\.nvmrc/)
    assert.throws(() => resolveNodeVersion(invalidEngine), /engines\.node/)
  } finally {
    fs.rmSync(malformed, { recursive: true })
    fs.rmSync(invalidEngine, { recursive: true })
  }
})
