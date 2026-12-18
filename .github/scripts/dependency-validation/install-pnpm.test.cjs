const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const script = path.join(__dirname, 'install-pnpm.sh')

// Runs the script on a PR that updates a dependency in the root and in a
// workspace package, and changes one more file.
function install(file, content, { override = false, lockVersion = '2.0.0', pin = '1.0.0', nestedPin } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-pnpm-'))
  const project = path.join(root, 'project')
  const workspace = path.join(root, 'workspace')
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true })
    fs.writeFileSync(path.join(project, name), text)
  }
  fs.mkdirSync(path.join(root, 'temp'))
  // No copy of the trusted tools is available from the consumer workspace.
  fs.mkdirSync(workspace)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: project, encoding: 'utf8' }).trim()
  try {
    const manifest = (version) => JSON.stringify({ packageManager: 'pnpm@11.0.0', dependencies: { example: version } })
    const lock = version => JSON.stringify({
      lockfileVersion: '9.0', overrides: { example: version },
      importers: { '.': { dependencies: { example: { specifier: version, version } } } },
      packages: { ['example@' + version]: { resolution: { integrity: 'sha512-fixture' } } },
      snapshots: { ['example@' + version]: {} },
    })
    write('package.json', manifest('1.0.0'))
    write('packages/app/package.json', manifest('1.0.0'))
    write('pnpm-lock.yaml', override ? lock(pin) : "lockfileVersion: '9.0'\n")
    if (override) write('pnpm-workspace.yaml', 'overrides:\n  example: ' + pin + '\n')
    if (nestedPin) {
      write('packages/web app/package.json', JSON.stringify({ name: 'Eksempel på øving', devDependencies: { '@scope/lib': '1.0.0' } }))
      if (nestedPin === 'workspace') write('pnpm-workspace.yaml', 'overrides:\n  "@scope/lib": ' + pin + '\n')
      else write('package.json', JSON.stringify({ ...JSON.parse(manifest('1.0.0')), pnpm: { overrides: { '@scope/lib': pin } } }))
    }
    write('.npmrc', '')
    write('nais/app.yaml', 'replicas: 1\n')
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    git('checkout', '-q', '-b', 'pr')
    if (!nestedPin) write('package.json', manifest('2.0.0'))
    if (!override) write('packages/app/package.json', manifest('2.0.0'))
    else write('pnpm-lock.yaml', lock(lockVersion))
    if (content === null) {
      fs.unlinkSync(path.join(project, file))
      fs.symlinkSync('../../package.json', path.join(project, file))
    } else write(file, content)
    git('add', '-A')
    git('commit', '-q', '-m', 'pr')
    const head = git('rev-parse', 'HEAD')
    git('checkout', '-q', 'main')
    const result = spawnSync('bash', [script], {
      cwd: project,
      env: { ...process.env, HEAD_SHA: head, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: path.join(root, 'temp') },
      encoding: 'utf8',
    })
    if (result.status === 0 && override && file === 'pnpm-workspace.yaml') {
      assert.equal(fs.readFileSync(path.join(root, 'temp/validation-manifests'), 'utf8'), 'package.json\npnpm-workspace.yaml\n')
      assert.equal(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8'), 'overrides:\n  example: 1.0.0\n')
      assert.ok(!fs.existsSync(path.join(root, 'temp/validation-packages/pnpm-workspace.yaml')))
    }
    return result
  } finally {
    fs.rmSync(root, { recursive: true })
  }
}

test('a fix in the Nais manifests or in package sources does not stop the install', () => {
  for (const file of ['nais/app.yaml', '.nais/app.yaml', 'packages/app/src/index.ts']) {
    const result = install(file, 'replicas: 2\n')
    assert.equal(result.status, 0, result.stdout + result.stderr)
  }
})

test('other package configuration still needs a manual check', () => {
  const result = install('.npmrc', 'registry=https://example.invalid/\n')
  assert.notEqual(result.status, 0)
  assert.match(result.stdout, /Pakkeoppsettet har endret seg/)
})

test('only the verified matching root override joins the tokenless installation inputs', () => {
  const run = content => install('pnpm-workspace.yaml', content, { override: true })
  const matching = 'overrides:\n  example: 2.0.0\n'
  const result = run(matching)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const stale = install('pnpm-workspace.yaml', matching, { override: true, lockVersion: '1.0.0' })
  assert.notEqual(stale.status, 0)
  assert.match(stale.stderr, /ikke en entydig oppdatering/)
  for (const config of [matching + 'minimumReleaseAge: 0\n', matching + 'pnpmfile: bad.cjs\n', 'overrides:\n  example: 3.0.0\n']) {
    assert.notEqual(run(config).status, 0, config)
  }
})

test('validation catches a stale root pin even when the workspace file is untouched', () => {
  const stale = install('pnpm-lock.yaml', "lockfileVersion: '9.0'\n", { override: true })
  assert.notEqual(stale.status, 0)
  assert.match(stale.stderr, /fast pnpm-overstyring/)
  const matched = install('src/app.ts', 'export {}\n', { override: true, pin: '2.0.0' })
  assert.equal(matched.status, 0, matched.stdout + matched.stderr)
})

test('root overrides also guard a later changed workspace package without a root manifest change', () => {
  const file = 'packages/web app/package.json'
  const next = JSON.stringify({ name: 'Eksempel på øving', devDependencies: { '@scope/lib': '2.0.0' } })
  for (const nestedPin of ['workspace', 'manifest']) {
    const stale = install(file, next, { nestedPin })
    assert.notEqual(stale.status, 0)
    assert.match(stale.stderr, /fast pnpm-overstyring/)
    const matched = install(file, next, { nestedPin, pin: '2.0.0' })
    assert.equal(matched.status, 0, matched.stdout + matched.stderr)
  }
  const link = install(file, null, { nestedPin: 'workspace' })
  assert.notEqual(link.status, 0)
  assert.match(link.stdout, /eksisterende vanlig fil/)
})
