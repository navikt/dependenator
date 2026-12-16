const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function checkout(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'validation-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8' }).trim()
  const commit = message => {
    git('commit', '--allow-empty', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  const base = commit('Base')
  const tip = commit('Main')
  const branch = 'dependabot/npm_and_yarn/example-2'
  git('checkout', '-q', '-b', branch, base)
  const head = commit('Update')
  git('update-ref', 'refs/remotes/origin/' + branch, head)
  git('checkout', '-q', '--detach', tip)
  const select = (target, changes = {}) => spawnSync('bash', [path.join(__dirname, 'select-revision.sh'), target], {
    cwd, encoding: 'utf8', env: {
      ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
      DEFAULT_BRANCH: 'main', GITHUB_SHA: tip, HEAD_SHA: head, BASE_SHA: base, HEAD_REF: branch, ...changes,
    },
  })
  return { select, current: () => git('rev-parse', 'HEAD'), base, head, tip }
}

for (const target of ['base', 'head']) {
  test('selects the verified ' + target + ' even when the default branch has moved on', t => {
    const repo = checkout(t)
    const result = repo.select(target)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(repo.current(), repo[target])
  })
}

test('rejects stale or untrusted revisions without switching away from the dispatch commit', t => {
  const repo = checkout(t)
  for (const change of [
    { HEAD_SHA: repo.base }, { BASE_SHA: repo.tip }, { GITHUB_SHA: repo.head }, { HEAD_REF: 'main' },
    { HEAD_REF: 'dependabot/missing' }, { GITHUB_REF: 'refs/heads/other' }, { GITHUB_EVENT_NAME: 'pull_request' },
  ]) {
    assert.notEqual(repo.select('head', change).status, 0)
    assert.equal(repo.current(), repo.tip)
  }
  assert.notEqual(repo.select('other').status, 0)
  assert.equal(repo.current(), repo.tip)
})
