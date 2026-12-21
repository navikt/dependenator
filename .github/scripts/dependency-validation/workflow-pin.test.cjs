'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { workflowPin } = require('./workflow-pin.cjs')

const base = 'a'.repeat(40), head = 'b'.repeat(40)
const oldTree = 'c'.repeat(40), newTree = 'd'.repeat(40)
const oldFile = 'e'.repeat(40), newFile = 'f'.repeat(40)
const file = '.github/workflows/build.yaml'
const pin = '    uses: org/ci/.github/workflows/build.yaml@' + '1'.repeat(40) + ' # v1.0.0'
const caller = 'on: push\njobs:\n  deploy:\n' + pin + '\n    secrets: inherit\n'
const update = text => text.replace('1'.repeat(40), '2'.repeat(40)).replace('v1.0.0', 'v1.1.0')

function fixture(before = caller, after = update(before)) {
  const env = { HEAD_SHA: head, BASE_SHA: base, GITHUB_REPOSITORY: 'org/app' }
  const commit = {
    sha: head, parents: [{ sha: base }],
    author: { login: 'dependabot[bot]', id: 49699333 }, committer: { login: 'web-flow', id: 19864447 },
    commit: { verification: { verified: true, reason: 'valid' }, tree: { sha: newTree } },
    files: [{ filename: file, status: 'modified', sha: newFile, additions: 1, deletions: 1 }],
  }
  const parent = { sha: base, tree: { sha: oldTree } }
  const tree = (sha, blob, text) => ({ sha, truncated: false, tree: [
    { path: '.github', type: 'tree', mode: '040000', sha },
    { path: '.github/workflows', type: 'tree', mode: '040000', sha },
    { path: file, type: 'blob', mode: '100644', sha: blob, size: Buffer.byteLength(text) },
    { path: 'app.ts', type: 'blob', mode: '100644', sha: '3'.repeat(40) },
  ] })
  const blob = (sha, text) => ({ sha, encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') })
  const a = tree(oldTree, oldFile, before), b = tree(newTree, newFile, after)
  const source = blob(oldFile, before), target = blob(newFile, after)
  const responses = new Map([
    ['commits/' + head, commit], ['git/commits/' + base, parent],
    ['git/trees/' + oldTree + '?recursive=1', a], ['git/trees/' + newTree + '?recursive=1', b],
    ['git/blobs/' + oldFile, source], ['git/blobs/' + newFile, target],
  ])
  const calls = []
  const check = () => workflowPin(env, endpoint => {
    calls.push(endpoint)
    assert.ok(endpoint.startsWith('repos/org/app/'))
    return responses.get(endpoint.slice('repos/org/app/'.length))
  })
  return { env, check, calls, commit, parent, a, b, source, target }
}

test('only a single reusable job pin changes, with or without inherited secrets', () => {
  for (const text of [caller, caller.replace('secrets: inherit', 'permissions:\n      contents: write'),
    caller.replace(' # v1.0.0', '')]) {
    const f = fixture(text)
    assert.equal(f.check(), true)
    assert.equal(f.calls.length, 6)
  }
})

test('reject invalid identifiers before invoking gh and stop after one request for other updates', () => {
  for (const bad of [{ HEAD_SHA: 'main' }, { BASE_SHA: head }, { GITHUB_REPOSITORY: 'x/y?per_page=1' }]) {
    const f = fixture()
    Object.assign(f.env, bad)
    assert.equal(f.check(), false)
    assert.deepEqual(f.calls, [])
  }
  assert.equal(workflowPin(fixture().env, () => { throw Error('timeout') }), false)
  const f = fixture()
  f.commit.files[0].filename = 'app.ts'
  assert.equal(f.check(), false)
  assert.equal(f.calls.length, 1)
})

test('only the verified Dependabot commit on the exact merge base qualifies', () => {
  for (const alter of [
    c => { c.author.id = 7 }, c => { c.author.login = 'writer' },
    c => { c.committer.login = 'other' }, c => { c.committer.id = 1 },
    c => { c.commit.verification.verified = false }, c => { c.commit.verification.reason = 'unknown_key' },
    c => { c.parents[0].sha = oldTree }, c => c.parents.push({ sha: oldTree }), c => { c.sha = base },
    c => { c.files[0].filename = '.github/workflows/build.lock.yml' },
    c => { c.files[0].filename = '.github/workflows/sub/build.yml' },
    c => { c.files[0].status = 'renamed' }, c => { c.files[0].previous_filename = 'another' },
    c => c.files.push({ filename: 'app.ts' }), c => { c.files[0].deletions = 2 },
    c => { c.truncated = true }, c => { c.files[0].sha = oldFile },
  ]) {
    const f = fixture()
    alter(f.commit)
    assert.equal(f.check(), false, String(alter))
  }
})

test('fail closed for incomplete trees, unrelated edits, symlinks, duplicated paths or invalid blobs', () => {
  for (const alter of [
    f => { f.a.truncated = true }, f => { f.parent.sha = head }, f => { f.b.sha = oldTree },
    f => { f.a.tree[3].sha = f.b.tree[3].sha = '' }, f => { f.b.tree[3].sha = newFile }, f => { f.b.tree[3].mode = '100755' },
    f => { f.a.tree[2].mode = f.b.tree[2].mode = '120000' }, f => f.a.tree.pop(),
    f => f.a.tree.push(f.a.tree[2]), f => { f.source.sha = newFile },
    f => { f.target.content += '!' }, f => { f.target.size += 1 }, f => { f.source.content = '' }, f => { f.source.encoding = 'raw' },
  ]) {
    const f = fixture()
    alter(f)
    assert.equal(f.check(), false, String(alter))
  }
})

test('ignore patch excerpts and inspect both complete files and the actual location of the uses key', () => {
  for (const after of [caller, caller.replace('v1.0.0', 'v2.0.0'), update(caller).replace('org/ci', 'other/ci'),
    update(caller).replace('inherit', 'changed'), update(caller) + '\n', update(caller).replace('v1.1.0', 'unrelated')]) {
    assert.equal(fixture(caller, after).check(), false)
  }
  for (const text of [
    'jobs:\n  deploy:\n    run: |\n  ' + pin, 'jobs:\n  deploy:\n    steps:\n      - run: true\n    other: |\n  ' + pin,
    'jobs:\n  deploy:\n    steps:\n      - name: test\n    ' + pin,
    'other:\n  deploy:\n' + pin, caller + 'jobs: {}\n', caller + '---\njobs: {}\n',
    caller.replace('jobs:', 'jobs: &jobs'), caller.replace('inherit', '!ruby/object:X {}'),
    caller.replace('build.yaml', 'build.lock.yaml'), caller.replace('    uses:', '    # uses:'),
  ]) assert.equal(fixture(text).check(), false)
})
