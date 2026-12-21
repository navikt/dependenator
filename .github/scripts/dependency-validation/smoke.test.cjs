const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } = require('node:fs')
const { execFileSync, spawnSync } = require('node:child_process')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

test('only a regular smoke test on the dispatch commit is selected, even after PR checkout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'runtime-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const path = '.github/dependenator/smoke.sh'
  const file = join(cwd, path)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim()
  git('init', '-q', '--template=')
  const commit = () => {
    git('add', '.github')
    git('commit', '--allow-empty', '-qm', 'test')
    return git('rev-parse', 'HEAD')
  }
  const output = join(cwd, 'output')
  const prepare = sha => spawnSync('bash', [join(__dirname, 'prepare-smoke.sh')], {
    cwd, env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_SHA: sha, RUNNER_TEMP: cwd },
  }).status
  mkdirSync(join(cwd, '.github/dependenator'), { recursive: true })
  const empty = commit()
  writeFileSync(file, 'echo trusted')
  const main = commit()
  writeFileSync(file, 'echo changed')
  commit()
  assert.equal(prepare(empty), 0)
  assert.throws(() => readFileSync(output), /ENOENT/)
  assert.equal(prepare(main), 0)
  assert.match(readFileSync(output, 'utf8'), /^digest=[0-9a-f]{64}\n$/)
  assert.equal(readFileSync(join(cwd, 'dependenator-smoke.sh'), 'utf8'), 'echo trusted')
  rmSync(file)
  symlinkSync('script', file)
  assert.notEqual(prepare(commit()), 0)
  assert.notEqual(prepare('HEAD'), 0)
})
