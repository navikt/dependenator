const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sha = 'a'.repeat(40)

const jobs = file => JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e',
  'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])).fetch("jobs"))', path.join(__dirname, file)]))

test('the workflow keeps the matrix and step names used to link failed CodeQL jobs', () => {
  const caller = jobs('../../../templates/dependency-validation.yaml').validate
  assert.equal(caller.name ?? 'validate', 'validate')
  const scan = jobs('../../workflows/dependency-validation.yaml').scan
  assert.equal(scan.name, 'Sammenlign CodeQL')
  assert.deepEqual(Object.keys(scan.strategy.matrix), ['revision', 'language'])
  assert.deepEqual(scan.strategy.matrix.revision, ['base', 'head'])
  const build = scan.steps.find(step => step.name === 'Bygg testklasser for CodeQL')
  assert.equal(build.id, 'gradle')
  assert.ok(!build['continue-on-error'])
  assert.match(build.run, /^\.\/gradlew testClasses --no-build-cache --no-daemon\b/m)
  const diagnostic = scan.steps.find(step => step.name === 'Kotlin-versjonen er for ny for CodeQL')
  assert.equal(diagnostic.if, "failure() && steps.gradle.outcome == 'failure' && steps.gradle.outputs.unsupported == 'true'")
})

test('the Kotlin diagnostic passes through the Gradle status and sends only a fixed signal', t => {
  const build = jobs('../../workflows/dependency-validation.yaml').scan.steps.find(step => step.id === 'gradle')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeql-gradle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const output = path.join(dir, 'outputs')
  fs.writeFileSync(path.join(dir, 'gradlew'), '#!/bin/sh\nprintf "%s\\n" "$DIAGNOSTIC" >&2\nexit "$STATUS"\n', { mode: 0o755 })
  const diagnostic = '  > Kotlin version 2.5.0 is too recent. CodeQL currently supports versions below 2.4.30'
  for (const [text, status, expected] of [
    ['BUILD SUCCESSFUL', 0, ''],
    ['OutOfMemoryError in compileKotlin', 1, ''],
    [diagnostic + ' extra text', 1, ''],
    [diagnostic.replace('2.5.0', 'not a version'), 1, ''],
    [diagnostic, 17, 'unsupported=true\n'],
    [diagnostic + '\n' + diagnostic + '\nother=untrusted', 1, 'unsupported=true\n'],
  ]) {
    fs.writeFileSync(output, '')
    const result = spawnSync('bash', ['-c', build.run], {
      env: { ...process.env, GITHUB_OUTPUT: output, DIAGNOSTIC: text, STATUS: String(status) },
      cwd: dir, encoding: 'utf8',
    })
    assert.equal(result.status, status, result.stderr)
    assert.equal(result.stdout, text + '\n')
    assert.equal(fs.readFileSync(output, 'utf8'), expected)
  }
})

// Runs the script with a gh that answers with the given check runs.
function classify(checkRuns) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-scanning-'))
  fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify([{ check_runs: checkRuns }]))
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\ncat "${dir}/runs.json"\n`, { mode: 0o755 })
  try {
    return execFileSync('bash', [path.join(__dirname, 'code-scanning.sh')], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'navikt/app', HEAD_SHA: sha },
    }).toString().trim()
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
}

const codeql = (conclusion, title, summary = '') => ({
  name: 'CodeQL', app: { slug: 'github-advanced-security' }, head_sha: sha, status: 'completed', conclusion, output: { title, summary },
})

test('default setup that skipped the Dependabot PR leaves the analysis to the local scan', () => {
  assert.equal(classify([codeql('neutral', '2 configurations not found')]), 'absent')
  assert.equal(classify([codeql('neutral', '1 configuration not found')]), 'absent')
})

test('any other neutral or failed aggregate check fails', () => {
  assert.equal(classify([codeql('neutral', 'Analysis incomplete')]), 'failure')
  assert.equal(classify([codeql('failure', '2 configurations not found')]), 'failure')
  assert.equal(classify([codeql('neutral', '2 configurations not found'), codeql('failure', '1 new alert')]), 'failure')
})

test('a successful aggregate check and a missing check keep their meaning', () => {
  assert.equal(classify([codeql('success', 'No new alerts')]), 'success')
  assert.equal(classify([]), 'absent')
})

test('local CodeQL summaries bind each digest and count to the expected revision and language', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'findings-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const script = path.join(__dirname, 'findings.py')
  const file = name => path.join(dir, name)
  const base = 'b'.repeat(40)
  const env = { ...process.env, BASE_SHA: base, HEAD_SHA: sha, LANGUAGE: 'actions', TARGET: sha }
  const run = { tool: { driver: { name: 'CodeQL' } }, results: [{ ruleId: 'rule', message: {}, locations: [] }] }
  fs.writeFileSync(file('scan.sarif'), JSON.stringify({ runs: [run] }))
  const summary = JSON.parse(execFileSync('python3', ['-I', script, 'summarize', dir], { env }))
  const digest = Object.keys(summary.findings)[0]
  const head = file('dependency-scan-head-actions.json')
  const compare = () => spawnSync('python3', ['-I', script, 'compare', dir, '["actions"]'], { env, encoding: 'utf8' })
  fs.writeFileSync(file('dependency-scan-base-actions.json'), JSON.stringify({ ...summary, sha: base }))
  assert.notEqual(compare().status, 0)
  fs.writeFileSync(head, JSON.stringify(summary))
  assert.equal(compare().status, 0)
  for (const change of [{ sha: base }, { language: 'java-kotlin' }, { findings: { [digest]: -1 } },
    { findings: { [digest]: true } }, { findings: [] }, { findings: { name: 1 } }, { findings: { [digest]: 2 } }]) {
    fs.writeFileSync(head, JSON.stringify({ ...summary, ...change }))
    assert.notEqual(compare().status, 0)
  }
  fs.unlinkSync(head)
  fs.writeFileSync(file('other.json'), JSON.stringify(summary))
  fs.symlinkSync(file('other.json'), head)
  assert.notEqual(compare().status, 0)
})
