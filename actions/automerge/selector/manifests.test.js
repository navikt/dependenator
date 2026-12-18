'use strict'

// node --test actions/automerge/selector/manifests.test.js
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { execFileSync, spawnSync } = require('node:child_process')
const { checkChange, checkPaths } = require('./manifests.js')

const manifest = (deps) => `${JSON.stringify({ name: 'app', private: true, dependencies: deps }, null, 2)}\n`

// A pnpm workspace with a root package and one package. change() edits the
// working tree and returns the base and the head commit.
function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifests-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  git('init', '-q')
  write('package.json', manifest({ 'is-number': '^7.0.0' }))
  write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
  write('pnpm-workspace.yaml', "packages: ['apps/*']\n")
  write('apps/web/package.json', manifest({ react: '^18.0.0' }))
  write('apps/web/src/index.ts', 'export {}\n')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const change = (files) => {
    for (const [file, text] of Object.entries(files)) write(file, text)
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'head')
    return { base, head: git('rev-parse', 'HEAD') }
  }
  return { dir, change }
}

function check(t, { dir, change }, files, options) {
  const { base, head } = change(files)
  return checkChange(base, head, { ...options, root: dir })
}

test('accepts version updates in workspace manifests with source and Nais changes', (t) => {
  const repo = workspace(t)
  const result = check(t, repo, {
    'apps/web/package.json': manifest({ react: '^19.0.0' }),
    'package.json': manifest({ 'is-number': '^7.0.1' }),
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n# updated\n',
    'apps/web/src/index.ts': 'export const x = 1\n',
    'apps/web/vite.config.ts': 'export default {}\n',
    'apps/web/.storybook/main.ts': 'export default {}\n',
    'apps/web/nais/dev.yaml': 'kind: Application\n',
    'nais/envs/.env.dev': 'NEXT_PUBLIC_X=1\n',
    '.nais/prod.yaml': 'kind: Application\n',
  })
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.manifests.sort(), ['apps/web/package.json', 'package.json'])
  assert.equal(result.lockfile, 'pnpm-lock.yaml')
})

test('rejects a new dependency in a workspace manifest', (t) => {
  const result = check(t, workspace(t), { 'apps/web/package.json': manifest({ react: '^18.0.0', evil: '^1.0.0' }) })
  assert.match(result.problems.join(), /apps\/web\/package\.json.*evil.*er ny/)
})

test('rejects files that steer the install', (t) => {
  for (const file of ['.npmrc', 'apps/web/.npmrc', 'nais/.npmrc', '.pnpmfile.cjs', 'pnpm-workspace.yaml', 'npm-shrinkwrap.json', 'apps/web/pnpm-lock.yaml', '.nais/pnpm-lock.yaml', 'Dockerfile']) {
    const result = check(t, workspace(t), { [file]: 'x\n' })
    assert.ok(result.problems.some((problem) => problem.startsWith(`\`${file}\``)), file)
  }
})

test('accepts workflow definitions only when asked', (t) => {
  const repo = workspace(t)
  const { base, head } = repo.change({ '.github/workflows/ci.yaml': 'on: push\n' })
  assert.equal(checkChange(base, head, { root: repo.dir }).problems.length, 1)
  assert.deepEqual(checkChange(base, head, { root: repo.dir, workflows: true }).problems, [])
})

test('Gradle wrapper properties are inert during pnpm install but never writable by the agent', (t) => {
  const repo = workspace(t)
  const file = 'apps/backend/gradle/wrapper/gradle-wrapper.properties'
  const { base, head } = repo.change({ [file]: 'distributionUrl=fixture\n' })
  assert.deepEqual(checkChange(base, head, { root: repo.dir, workflows: true }).problems, [])
  assert.equal(checkChange(base, head, { root: repo.dir }).problems.length, 1)
  assert.equal(checkPaths([file]).length, 1)
  assert.equal(check(t, workspace(t), { 'gradle/wrapper/gradle-wrapper.jar': 'x' }, { workflows: true }).problems.length, 1)
})

test('checks the paths in the agent commit with the same rules', () => {
  assert.deepEqual(checkPaths(['src/a.ts', 'apps/web/.storybook/main.ts', 'nais/envs/.env.dev', 'package.json', 'build.gradle.kts']), [])
  const problems = checkPaths(['.pnpmfile.cjs', 'node_modules/x/index.js', '.github/workflows/ci.yaml'])
  assert.equal(problems.length, 3)
  assert.match(problems[0], /^`\.pnpmfile\.cjs` styrer pakkeinstallasjonen/)
})

test('agent changes exclude lockfiles, nested manifests, automation and non-manifest Nais files', () => {
  for (const file of ['pnpm-lock.yaml', 'package-lock.json', 'packages/lib/package.json',
    '.github/actions/tool/index.js', '.github/dependenator.json', '.vscode/tasks.json', '.husky/run.js',
    'nais/app.js', 'nais/notes.txt', 'src/../settings.json', 'apps/api/nais/package.json']) {
    assert.equal(checkPaths([file]).length, 1, file)
  }
  assert.deepEqual(checkPaths(['.nais/app.yaml', 'apps/api/nais/dev.json', 'apps/api/src/main.kt']), [])
})

test('the dedicated override path accepts only the single root workspace file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'override-paths-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const list = path.join(dir, 'paths')
  const run = (...options) => spawnSync(process.execPath, [path.join(__dirname, 'manifests.js'), '--paths', list, ...options],
    { env: { ...process.env, GITHUB_OUTPUT: path.join(dir, 'output'), ALLOW_NAIS: 'enabled' } })
  const file = 'pnpm-workspace.yaml'
  fs.writeFileSync(list, file + '\0')
  assert.equal(run().status, 1)
  assert.equal(run('--override').status, 0)
  assert.equal(run('--override', '--workflows').status, 1)
  for (const files of [[], [file, file], [file, 'package.json'], [file, 'nais/app.yaml'], ['apps/' + file],
    ['pnpm-workspace.yml'], ['.npmrc'], ['pnpm-lock.yaml'], ['package.json'], ['src/main.ts']]) {
    fs.writeFileSync(list, files.join('\0') + '\0')
    assert.equal(run('--override').status, 1, files.join(','))
  }
})
