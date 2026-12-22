import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { install } from '../bin/install.mjs'
import { detect, render } from '../bin/render.mjs'

const ref = 'a'.repeat(40)
const config = { ref, profile: 'gradle' }
const yaml = text => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input: text }))
const frontmatter = source => yaml(source.split(/^---$/m)[1])
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'consumer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = name => join(root, '.github', name)
  const compiler = stage => {
    const dir = join(stage, '.github')
    const source = readFileSync(join(dir, 'workflows/dependenator.md'), 'utf8')
    const selector = 'navikt/dependenator/actions/automerge/selector'
    const sha = source.split(selector + '@')[1].slice(0, 40)
    const metadata = { strict: true, agent_id: 'copilot', agent_model: 'claude-sonnet-5.6' }
    const manifest = { threat_detection: { mode: 'enabled' }, actions: [{ repo: selector, sha, version: sha }] }
    writeFileSync(join(dir, 'aw/actions-lock.json'), '{"entries":{}}')
    writeFileSync(join(dir, 'workflows/dependenator.lock.yml'),
      '# gh-aw-metadata: ' + JSON.stringify(metadata) + '\n# gh-aw-manifest: ' + JSON.stringify(manifest) + '\n' + source)
  }
  return { root, file, compiler, run: (mode, settings, custom = compiler, approve = true) => install({ root, settings, mode, compiler: custom, approve }) }
}

test('nightly and manual triggers, fixed selector, same validation pins and explicit credit limits', () => {
  const generated = render(config)
  const caller = frontmatter(generated['dependenator.md'])
  const trigger = caller.on ?? caller.true // YAML 1.1
  assert.equal(caller.model, 'claude-sonnet-5.6')
  assert.equal(caller['max-ai-credits'], 300)
  assert.equal(caller['max-daily-ai-credits'], 1000)
  assert.equal(trigger.slash_command.name, 'dependenator')
  assert.equal(trigger.schedule[0].timezone, 'Europe/Oslo')
  const manual = frontmatter(render({ ...config, nightly: false })['dependenator.md'])
  assert.equal((manual.on ?? manual.true).schedule, undefined)
  assert.equal(trigger.steps[0].with['allow-queue'], 'true')
  assert.equal(caller.imports[0].with['allow-nais'], 'disabled')
  assert.equal(generated['dependenator-automerge.yaml'], undefined)
  const { validate, report } = yaml(generated['dependency-validation.yaml']).jobs
  for (const target of [trigger.steps[0], caller.imports[0], validate, report.steps[0]]) {
    assert.match(target.uses, new RegExp('^navikt/dependenator/.+@' + ref + '$'))
  }
  assert.equal(report.permissions.checks, undefined)
  assert.ok(Object.values(validate.permissions).every(p => p === 'read'))
})

test('preview needs no key, writes, compiler or agent', t => {
  const f = fixture(t)
  const settings = { ref, profile: 'off', automerge: 'preview' }
  const result = f.run('init', settings, () => assert.fail('unexpected compile'))
  const w = yaml(readFileSync(f.file('workflows/dependenator-automerge.yaml'), 'utf8'))
  assert.ok(result.files.every(name => !name.includes('dependenator.md')))
  assert.deepEqual(Object.keys(w.on ?? w.true), ['workflow_dispatch'])
  assert.deepEqual(w.concurrency, { group: 'dependenator-automerge-preview', 'cancel-in-progress': true })
  assert.deepEqual(w.permissions, {})
  assert.deepEqual(Object.keys(w.jobs), ['automerge'])
  const job = w.jobs.automerge
  assert.equal(job.uses, undefined, 'a nested write job fails permission checks even if it would be skipped')
  assert.match(job.if, /github.event.repository.default_branch/)
  assert.deepEqual(job.steps, [{ uses: 'navikt/dependenator/actions/automerge@' + ref, with: { preview: 'true' } }])
  assert.deepEqual(job.permissions, { actions: 'read', checks: 'read', contents: 'read', 'pull-requests': 'read', statuses: 'read' })
  assert.equal(job.environment, undefined)
  assert.doesNotMatch(JSON.stringify(w), /secrets|PRIVATE_KEY|checkout@|id-token|:write/)
  assert.doesNotThrow(() => f.run('check'))
})

test('live mode passes only the environment key and the workflow checks its owner', () => {
  const w = yaml(render({ ...config, automerge: 'enabled' })['dependenator-automerge.yaml'])
  assert.deepEqual(Object.keys(w.jobs), ['automerge'])
  assert.equal(w.jobs.automerge.uses, 'navikt/dependenator/.github/workflows/automerge.yaml@' + ref)
  assert.equal(w.jobs.automerge.if, undefined)
  assert.equal(w.jobs.automerge.permissions['id-token'], undefined)
  assert.equal(w.jobs.automerge.with.preview, false)
  assert.deepEqual(w.jobs.automerge.secrets, { DEPENDENATOR_APP_PRIVATE_KEY: '${{ secrets.DEPENDENATOR_APP_PRIVATE_KEY }}' })
  const reusable = yaml(readFileSync('.github/workflows/automerge.yaml', 'utf8'))
  const call = (reusable.on ?? reusable.true).workflow_call
  assert.equal(call.secrets.DEPENDENATOR_APP_PRIVATE_KEY.required, false)
  assert.equal(call.inputs.preview.default, true)
  assert.deepEqual(Object.keys(call.inputs), ['preview'])
  assert.equal(reusable.jobs.preview.environment, undefined)
  assert.equal(reusable.jobs.automerge.environment.name, 'dependenator-automerge')
  assert.deepEqual(reusable.jobs.automerge.steps[0].with, {
    preview: 'false', 'app-client-id': '${{ vars.DEPENDENATOR_APP_CLIENT_ID }}',
    'app-slug': '${{ vars.DEPENDENATOR_APP_SLUG }}', 'app-private-key': '${{ secrets.DEPENDENATOR_APP_PRIVATE_KEY }}',
  })
  for (const job of Object.values(reusable.jobs)) {
    for (const [scope, permission] of Object.entries(job.permissions)) {
      assert.ok([permission, 'write'].includes(w.jobs.automerge.permissions[scope]), 'missing permission ' + scope)
    }
  }
  assert.doesNotMatch(JSON.stringify(reusable), /checkout@|secrets: inherit/)
})

test('central automerge uses one pinned OIDC job and no secrets, variables or local fallback', t => {
  const f = fixture(t)
  const file = 'workflows/dependenator-automerge.yaml'
  const source = () => readFileSync(f.file(file), 'utf8')
  const local = yaml(render({ ...config, automerge: 'enabled' })['dependenator-automerge.yaml'])
  const noCompiler = () => assert.fail('unexpected compile')
  f.run('init', { ref, profile: 'off', automerge: 'central' }, noCompiler)
  const central = yaml(source())
  assert.deepEqual(central.permissions, {})
  assert.deepEqual(central.on ?? central.true, local.on ?? local.true)
  assert.equal((central.on ?? central.true).schedule[0].timezone, 'Europe/Oslo')
  assert.deepEqual(central.jobs, { automerge: {
    uses: 'navikt/dependenator/.github/workflows/automerge-app.yaml@' + ref,
    permissions: { 'id-token': 'write' },
  } })
  assert.deepEqual(f.run('sync', {}, noCompiler).files, [])
  f.run('check')
  f.run('sync', { automerge: 'preview' }, noCompiler)
  assert.doesNotMatch(source(), /id-token|secrets|automerge-app|schedule:/)
  f.run('sync', { automerge: 'enabled' }, noCompiler)
  assert.deepEqual(yaml(source()), local)
  f.run('sync', { automerge: 'central' }, noCompiler)
  assert.deepEqual(yaml(source()), central)
})

test('an older caller that chose an app at runtime requires an explicit migration', t => {
  const f = fixture(t)
  f.run('init', { ref, profile: 'off', automerge: 'enabled' })
  const file = 'workflows/dependenator-automerge.yaml'
  const source = readFileSync(f.file(file), 'utf8')
  const legacy = source.replace('  automerge:\n', "  automerge:\n    if: vars.DEPENDENATOR_AUTOMERGE == ''\n") +
    "\n  automerge_app:\n    if: vars.DEPENDENATOR_AUTOMERGE == 'true'\n" +
    '    permissions:\n      id-token: write\n    uses: navikt/dependenator/.github/workflows/automerge-app.yaml@' + ref + '\n'
  writeFileSync(f.file(file), legacy)
  writeFileSync(f.file('aw/dependenator.lock.json'), JSON.stringify({ [file]: createHash('sha256').update(legacy).digest('hex') }))
  assert.match(f.run('plan').conflicts.join(' '), /--automerge/)
  assert.throws(() => f.run('check'), /--automerge/)
  assert.throws(() => f.run('sync', { ref: 'b'.repeat(40) }), /--automerge/)
  assert.equal(readFileSync(f.file(file), 'utf8'), legacy)
  f.run('sync', { automerge: 'central' })
  assert.doesNotMatch(readFileSync(f.file(file), 'utf8'), /vars\.|secrets/)
  f.run('check')
})

test('pnpm monorepo preserves the command, Java and opted-in settings', () => {
  const command = 'pnpm test && (cd apps/api && ./gradlew test)'
  const files = render({ ref, profile: 'pnpm', command, gradleDirectory: 'apps/api', java: '21',
    nightly: true, allowNais: true, network: ['packages.confluent.io'] })
  const workflow = frontmatter(files['dependenator.md'])
  assert.equal(workflow.model, 'claude-sonnet-5.6')
  assert.ok((workflow.on ?? workflow.true).schedule.length)
  assert.equal(workflow.imports[0].with['allow-nais'], 'enabled')
  const job = yaml(files['dependency-validation.yaml']).jobs.validate
  assert.equal(job.with.command, command)
  assert.equal(job.with['java-version'], '21')
  assert.equal(job.with['gradle-directory'], 'apps/api')
})

test('no workflow injection or unbounded spend in generated settings', () => {
  for (const changes of [{ ref: 'main' }, { profile: 'pnpm' }, { profile: 'pnpm', command: '${{ github.token }}' },
    { java: '21\npermissions: write-all' }, { model: 'any' }, { mergePolicy: {} }, { credits: 301 }, { dailyCredits: 1001 }, { credits: -1 }, { dailyCredits: 0 }, { dailyCredits: 20 },
    { allowNais: 'false' }, { nightly: 'true' }, { automerge: 'true' }, { gradleDirectory: 'foo/../bad' }, { network: ['*'] }, { typo: true },
    { network: ['invalid-.test'] }, { instructions: '{{#runtime-import ./example.md}}' },
    { profile: 'pnpm', command: 'pnpm test\u2028build' }, { instructions: '<full commit SHA>' }]) {
    assert.throws(() => render({ ...config, ...changes }))
  }
})

test('detects common builds and falls back to manual verification for unknown projects', t => {
  const f = fixture(t)
  assert.equal(detect(f.root).profile, 'manual')
  writeFileSync(join(f.root, 'gradlew'), '')
  assert.equal(detect(f.root).profile, 'gradle')
  writeFileSync(join(f.root, 'pnpm-lock.yaml'), '')
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@11.3.0', scripts: { build: 'something', test: 'something' } }))
  assert.deepEqual(detect(f.root), { profile: 'pnpm', gradleDirectory: '.', command: 'pnpm run test && pnpm run build && ./gradlew test' })
  rmSync(join(f.root, 'gradlew'))
  for (const service of ['api', 'proxy']) {
    mkdirSync(join(f.root, 'apps', service), { recursive: true })
    writeFileSync(join(f.root, 'apps', service, 'gradlew'), '')
  }
  const detected = detect(f.root)
  assert.equal(detected.gradleDirectory, 'apps/api')
  assert.match(detected.command, /cd apps\/api.*gradlew test.*cd apps\/proxy.*gradlew test/)
  assert.doesNotThrow(() => render({ ...detected, ref }))
})

test('plan and failed compile leave no files, sync is repeatable, check detects drift', t => {
  const f = fixture(t)
  f.run('plan', config)
  assert.throws(() => f.run('init', config, () => { throw Error('failure') }), /failure/)
  assert.equal(existsSync(f.file('')), false)
  f.run('init', config)
  assert.deepEqual(f.run('sync').files, [])
  f.run('check')
  assert.throws(() => f.run('init', config))
  f.run('sync', { ref: 'b'.repeat(40), nightly: true })
  f.run('check')
  assert.equal(frontmatter(readFileSync(f.file('workflows/dependenator.md'), 'utf8')).model, 'claude-sonnet-5.6')
  const lock = f.file('workflows/dependenator.lock.yml')
  writeFileSync(lock, 'edited')
  assert.throws(() => f.run('sync'), /overskrive/)
  assert.throws(() => f.run('check'), /overskrive/)
  assert.equal(readFileSync(lock, 'utf8'), 'edited')
})

test('never overwrites existing workflows, follows symlinks or starts a second old workflow', t => {
  const f = fixture(t)
  mkdirSync(f.file('workflows'), { recursive: true })
  const original = f.file('workflows/dependency-validation.yaml')
  writeFileSync(original, 'my checks')
  assert.throws(() => f.run('init', config), /overskrive/)
  assert.equal(readFileSync(original, 'utf8'), 'my checks')
  rmSync(original)
  symlinkSync(f.file('unrelated'), original)
  assert.throws(() => f.run('init', config), /symlenke/)
  rmSync(original)
  writeFileSync(f.file('workflows/dependabot-copilot-fix.lock.yml'), 'old')
  assert.throws(() => f.run('init', config), /gamle/)
})

test('protects existing settings, unrelated action locks and live automerge on upgrade', t => {
  const f = fixture(t)
  mkdirSync(f.file('aw'), { recursive: true })
  mkdirSync(f.file('workflows'))
  const settings = f.file('dependenator.json')
  writeFileSync(settings, 'false')
  assert.throws(() => f.run('init', config), /finnes/)
  assert.throws(() => f.run('sync'), /JSON-objekt/)
  assert.equal(readFileSync(settings, 'utf8'), 'false')
  rmSync(settings)
  const lock = f.file('aw/actions-lock.json')
  for (const original of ['bad-json', '{"foo":true}', '{"entries":{},"data":"keep"}',
    JSON.stringify({ entries: { 'example/other@v1': { repo: 'example/other', version: 'v1', sha: ref } } })]) {
    writeFileSync(lock, original)
    assert.throws(() => f.run('init', config))
    assert.equal(readFileSync(lock, 'utf8'), original)
  }
  const live = { profile: 'off', ref, automerge: 'enabled' }
  writeFileSync(f.file('workflows/dependabot-automerge.yml'), 'existing')
  assert.match(f.run('plan', live).conflicts.join(' '), /automerge/)
  assert.throws(() => f.run('init', live), /automerge/)
})

test('switching off the agent lists removals and preserves the shared actions lock', t => {
  const f = fixture(t)
  f.run('init', { ref, profile: 'pnpm', command: 'pnpm test', nightly: true })
  const settings = { profile: 'off', automerge: 'preview' }
  const plan = f.run('plan', settings)
  assert.equal(plan.remove.length, 3)
  f.run('sync', settings)
  for (const name of plan.remove) assert.equal(existsSync(f.file(name)), false)
  assert.ok(existsSync(f.file('aw/actions-lock.json')))
  f.run('check')
})

test('first compilation and changed manifests require explicit approval, even on compiler success', t => {
  const f = fixture(t)
  assert.throws(() => f.run('init', config, f.compiler, false), /--approve[\s\S]*navikt\/dependenator/)
  assert.equal(existsSync(f.file('')), false)
  f.run('init', config)
  const previous = readFileSync(f.file('workflows/dependenator.lock.yml'), 'utf8')
  assert.deepEqual(f.run('sync', {}, f.compiler, false).files, [])
  assert.throws(() => f.run('sync', { ref: 'b'.repeat(40) }, f.compiler, false), /--approve/)
  assert.throws(() => f.run('sync', { ref: 'b'.repeat(40) }, () => {}), /gamle workflowen/)
  assert.equal(readFileSync(f.file('workflows/dependenator.lock.yml'), 'utf8'), previous)
  f.run('sync', { nightly: false }, f.compiler, false)
  f.run('check')
})

test('approval cannot disable strict mode, detection, model or immutable source checks', t => {
  const f = fixture(t)
  for (const [key, value] of [
    ['"strict":true', '"strict":false'], ['"mode":"enabled"', '"mode":"disabled"'],
    ['claude-sonnet-5.6', 'other'], [ref, 'b'.repeat(40)], ['"actions":[', '"actions":[{"repo":"other/action","sha":"main"},'],
    ['"actions":[', '"plugins":["example/plugin@main"],"actions":['],
    ['"actions":[', '"containers":[{"image":"example:latest"}],"actions":[']
  ]) {
    assert.throws(() => f.run('init', config, stage => {
      f.compiler(stage)
      const path = join(stage, '.github/workflows/dependenator.lock.yml')
      writeFileSync(path, readFileSync(path, 'utf8').replace(key, value))
    }))
    assert.equal(existsSync(f.file('')), false)
  }
  assert.throws(() => f.run('init', { ...config, ref: '0'.repeat(40) }), /commit-SHA/)
})

test('check validates action lock keys and rejects disagreement with compiled pins', t => {
  const f = fixture(t)
  f.run('init', config)
  const path = f.file('aw/actions-lock.json')
  const repo = 'navikt/dependenator/actions/automerge/selector'
  const pin = { repo, sha: 'b'.repeat(40), version: ref }
  writeFileSync(path, JSON.stringify({ entries: { other: pin } }))
  assert.throws(() => f.run('check'), /Ugyldig/)
  writeFileSync(path, JSON.stringify({ entries: { [repo + '@' + ref]: pin } }))
  assert.throws(() => f.run('check'), /action-pinne/)
})

test('detect only reads local regular files and requires a pinned pnpm version', t => {
  const f = fixture(t)
  const pkg = join(f.root, 'package.json')
  writeFileSync(join(f.root, 'pnpm-lock.yaml'), '')
  symlinkSync(join(f.root, 'external.json'), pkg)
  assert.throws(() => detect(f.root), /symlenke/)
  rmSync(pkg)
  const setVersion = packageManager => writeFileSync(pkg, JSON.stringify({ packageManager, scripts: { test: 't', build: 'b' } }))
  setVersion('pnpm@11.x')
  assert.equal(detect(f.root).profile, 'manual')
  setVersion('pnpm@11.3.0')
  symlinkSync(f.root, join(f.root, 'apps'))
  assert.throws(() => detect(f.root), /symlenke/)
  writeFileSync(pkg, 'not JSON, PRIVATE DATA')
  assert.throws(() => detect(f.root), error => !error.message.includes('PRIVATE DATA') && error.message.includes('package.json'))
})

test('rejects alternative workflow extensions and named or renamed automerge callers', t => {
  const f = fixture(t)
  mkdirSync(f.file('workflows'), { recursive: true })
  const alternative = f.file('workflows/dependency-validation.yml')
  writeFileSync(alternative, 'existing')
  assert.throws(() => f.run('init', config), /samme navn/)
  rmSync(alternative)
  const live = { profile: 'off', ref, automerge: 'enabled' }
  const other = f.file('workflows/local-name.yaml')
  for (const caller of [
    '  - uses: navikt/automerge-dependabot@v1',
    '    uses: "navikt/teamesyfo-github-actions-workflows/.github/workflows/dependabot-automerge-v2.yaml@v2"',
    '    uses: navikt/dependenator/.github/workflows/automerge.yaml@' + ref,
    '    uses: navikt/dependenator/.github/workflows/automerge-app.yaml@' + ref
  ]) {
    writeFileSync(other, caller)
    assert.throws(() => f.run('init', live), /automerge/)
    assert.throws(() => f.run('init', { ...live, automerge: 'central' }), /automerge/)
  }
  writeFileSync(other, '# uses: navikt/automerge-dependabot@v1')
  f.run('init', live)
  f.run('check')
})

test('an edit during compilation aborts the update', t => {
  const f = fixture(t)
  f.run('init', config)
  const path = f.file('dependenator.json')
  assert.throws(() => f.run('sync', { nightly: false }, stage => {
    f.compiler(stage)
    writeFileSync(path, 'external edit')
  }), /endret seg/)
  assert.equal(readFileSync(path, 'utf8'), 'external edit')
  assert.match(readFileSync(f.file('workflows/dependenator.md'), 'utf8'), /schedule:/)
})

test('direct migration preserves shared files and cannot run two live automerge workflows', t => {
  const f = fixture(t)
  mkdirSync(f.file('workflows'), { recursive: true })
  mkdirSync(f.file('aw'))
  const shared = f.file('aw/actions-lock.json')
  const ordinary = f.file('workflows/build.yaml')
  writeFileSync(shared, '{"entries":{}}')
  writeFileSync(ordinary, 'name: Build')
  const legacy = ['dependabot-copilot-fix.md', 'dependabot-copilot-fix.lock.yml', 'dependency-validation.yaml']
    .map(name => f.file('workflows/' + name))
  const oldMerge = f.file('workflows/dependabot-automerge.yaml')
  for (const path of [...legacy, oldMerge]) writeFileSync(path, 'old')
  const migration = { ...config, automerge: 'preview' }
  const plan = f.run('plan', migration)
  assert.match(plan.notice, /automerge/)
  assert.match(plan.conflicts.join(' '), /byggeprofil/)
  assert.throws(() => f.run('init', migration), /gamle/)
  for (const path of legacy) rmSync(path)
  f.run('init', migration)
  assert.equal(readFileSync(oldMerge, 'utf8'), 'old')
  assert.throws(() => f.run('sync', { automerge: 'enabled' }), /automerge/)
  assert.throws(() => f.run('sync', { automerge: 'central' }), /automerge/)
  rmSync(oldMerge)
  assert.equal(f.run('plan').notice, undefined)
  f.run('check')
  assert.equal(readFileSync(shared, 'utf8'), '{"entries":{}}')
  assert.equal(readFileSync(ordinary, 'utf8'), 'name: Build')
})
