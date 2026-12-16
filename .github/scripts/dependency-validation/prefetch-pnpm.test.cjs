const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const script = path.join(__dirname, 'prefetch-pnpm.sh')

function run(version) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prefetch-pnpm-'))
  const bin = path.join(root, 'bin')
  const cache = path.join(root, 'cache')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(root, 'packages'), '@navikt/example@1.2.3\n')
  fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo "$PNPM_VERSION"; exit 0; }\nexit 0\n')
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf \'{"name":"@navikt/example","time":{"1.2.3":"2020-01-01T00:00:00Z"}}\\n\'\n')
  fs.chmodSync(path.join(bin, 'pnpm'), 0o755)
  fs.chmodSync(path.join(bin, 'curl'), 0o755)
  const result = spawnSync('bash', [script], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PNPM_VERSION: version,
      pnpm_config_cache_dir: cache,
      NPM_AUTH_TOKEN: 'synthetic-token',
    },
    encoding: 'utf8',
  })

  try {
    const metadata = path.join(cache, 'v11/metadata-full/npm.pkg.github.com/@navikt/example.jsonl')
    const document = path.join(root, 'registry/@navikt/example.json')
    return {
      ...result, metadata: fs.existsSync(metadata) ? fs.readFileSync(metadata, 'utf8') : '',
      document: fs.existsSync(document) ? JSON.parse(fs.readFileSync(document)) : null,
      serve: fs.existsSync(path.join(root, 'registry/serve')),
    }
  } finally {
    fs.rmSync(root, { recursive: true })
  }
}

test('prefetches complete registry metadata to the pnpm 11 cache location', () => {
  const result = run('11.3.0')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.metadata, /"time":/)
  assert.equal(result.serve, false)
})

test('uses the original GitHub document across pnpm 12 metadata cache formats', () => {
  for (const version of ['12.4.1', '12.29.0']) {
    const result = run(version)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(result.document.time['1.2.3'], '2020-01-01T00:00:00Z')
    assert.equal(result.serve, true)
    assert.equal(result.metadata, '')
  }
})

test('rejects a pnpm major whose metadata cache layout is not verified', () => {
  const result = run('13.0.0')
  assert.notEqual(result.status, 0)
  assert.match(result.stdout, /Unsupported pnpm metadata cache version/)
})

function frozen(t, { fail = false, mutate = () => {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frozen-pnpm-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const registry = path.join(root, 'validation-packages/registry')
  fs.mkdirSync(path.join(registry, '@navikt'), { recursive: true })
  const dist = { integrity: 'sha512-test', tarball: 'https://npm.pkg.github.com/download/@navikt/example/1.2.3/abc' }
  const data = { name: '@navikt/example', time: { '1.2.3': '2025-01-01T00:00:00Z' }, versions: { '1.2.3': { dist } } }
  fs.writeFileSync(path.join(registry, '@navikt/example.json'), JSON.stringify(data))
  fs.writeFileSync(path.join(registry, 'serve'), '')
  mutate(dist)
  fs.writeFileSync(path.join(root, 'validation-resolutions.json'), JSON.stringify({ '@navikt/example@1.2.3': dist }))
  fs.writeFileSync(path.join(root, 'pnpm'), `#!/usr/bin/env node
const assert = require('node:assert/strict')
const fs = require('node:fs')
;(async () => {
  for (const key of ['NPM_AUTH_TOKEN', 'NODE_AUTH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) assert.equal(process.env[key], undefined)
  const args = process.argv.slice(2)
  const url = args.shift().split('=')[1]
  assert.equal(new URL(url).hostname, '127.0.0.1')
  assert.deepEqual(args, ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'])
  const config = JSON.parse(fs.readFileSync(process.env.XDG_CONFIG_HOME + '/pnpm/config.yaml'))
  assert.deepEqual(config.registries[url], { prefix: 'gh', scopes: ['@navikt'] })
  fs.writeFileSync('address', url)
  const res = await fetch(url + '@navikt%2Fexample')
  assert.equal((await res.json()).name, '@navikt/example')
  assert.equal((await fetch(url + '@navikt%2Fother')).status, 404)
  assert.equal((await fetch(url + '@navikt%2Fexample', { method: 'PUT' })).status, 404)
  assert.equal((await fetch(new URL('/@navikt%2Fexample', url))).status, 404)
  if (process.env.FAIL === 'interrupt') {
    process.kill(process.ppid, 'SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 4000))
  }
  if (process.env.FAIL) process.exitCode = 42
})()
`, {mode: 0o755})
  const result = spawnSync(process.execPath, [path.join(__dirname, 'frozen-pnpm.cjs')], {
    cwd: root,
    env: { ...process.env, PATH: root + ':' + process.env.PATH, RUNNER_TEMP: root,
      FAIL: fail || '', NODE_AUTH_TOKEN: 'fixture', NPM_AUTH_TOKEN: 'fixture', GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture' },
    encoding: 'utf8', timeout: 10000,
  })
  assert.ok(!fs.readdirSync(root).some(s => s.startsWith('pnpm-config-')))
  const address = path.join(root, 'address')
  return { ...result, url: fs.existsSync(address) ? fs.readFileSync(address, 'utf8') : null }
}

test('the temporary registry is read-only, exact and closes on success, failure and cancellation', async t => {
  for (const [fail, status] of [[false, 0], [true, 42], ['interrupt', 1]]) {
    const result = frozen(t, { fail })
    assert.equal(result.status, status, result.stdout + result.stderr)
    assert.ok(result.url)
    await assert.rejects(fetch(result.url + '@navikt%2Fexample'))
  }
})

test('the registry and installer stay off for a changed integrity or tarball', t => {
  for (const key of ['integrity', 'tarball']) {
    const result = frozen(t, { mutate: dist => { dist[key] += '-changed' } })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /stemmer ikke med GitHub Packages/)
    assert.equal(result.url, null)
  }
})
