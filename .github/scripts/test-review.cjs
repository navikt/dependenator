const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const { Script } = require('node:vm')

const file = path.join(__dirname, '../workflows/shared/dependenator.md')
const job = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e',
  'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]).split(/^---\\s*$/, 3)[1]).fetch("jobs").fetch("app_review"))', file]))
const [setup, download, prepare, upload] = job.steps
const script = new Script(prepare.run.split("node - <<'NODE'\n")[1].split('\nNODE')[0])
const initial = '1'.repeat(40)
const pushed = '2'.repeat(40)
const final = '3'.repeat(40)
const ready = '**Vurdering:** Klar for review etter grønn validering.'
const comment = { type: 'add_comment', item_number: 17, body: 'En @bruker forklarte endringen.\n' + ready }
const push = { PUSH_REQUESTED: 'true', PUSHED: pushed }

function extract({ items = [comment], env = {}, clean = body => body.replace('@bruker', 'navngitt person') } = {}) {
  const context = {
    Buffer,
    process: { env: {
      RUNNER_TEMP: '/runner', GITHUB_RUN_ID: '77', NUMBER: '17', INITIAL: initial, PUSH_REQUESTED: 'false',
      PUSH_FAILURES: '0', PUSHED: '', FINAL: '', TREE: '', LOCK_RESULT: 'skipped', GITHUB_REPOSITORY: 'navikt/demo', ...env,
    } },
    require(name) {
      if (name === 'node:path') return path
      if (name === '/runner/gh-aw/actions/symlink_guard.cjs') return {
        readGuardedFile(source, limit) {
          assert.equal(source, '/runner/dependenator-agent/agent_output.json')
          assert.ok(limit > 0 && limit <= 2 * 1024 * 1024)
          return Buffer.from(JSON.stringify({ items }))
        },
      }
      if (name === '/runner/gh-aw/actions/sanitize_content.cjs') return {
        sanitizeContent(body, { maxMentions, maxBotMentions }) {
          // gh-aw kaller core.info også i en vanlig node-prosess.
          context.core.info('Ikke logg fritekst.')
          assert.equal(maxMentions, 0)
          assert.equal(maxBotMentions, 0)
          return clean(body)
        },
      }
      assert.equal(name, 'node:fs')
      return {
        writeFileSync(dest, data, options) {
          assert.equal(dest, '/runner/dependenator-review.json')
          assert.equal(options.flag, 'wx')
          assert.equal(options.mode, 0o600)
          assert.equal(context.result, undefined)
          context.result = JSON.parse(data)
        },
      }
    },
  }
  script.runInNewContext(context)
  return context.result
}

test('vurderingen har bare lesetilgang og krever fullførte kontroller før overlevering', () => {
  assert.deepEqual(job.permissions, { actions: 'read' })
  for (const key of ['activation', 'validated', 'agent', 'detection', 'package_guard', 'head_guard', 'safe_outputs']) {
    assert.ok(job.needs.includes(key) && job.if.includes('needs.' + key + ".result == 'success'"))
  }
  assert.ok(job.if.includes("github.run_attempt == '1'") && job.if.includes("vars.DEPENDENATOR_COMMENTS != ''"))
  assert.ok(job.if.includes("needs.validated.outputs.ci_start == 'automatic'"))
  assert.match(setup.uses, /^github\/gh-aw-actions\/setup@[a-f0-9]{40}$/)
  assert.equal(download.with.name, 'agent')
  assert.equal(download.with['run-id'], undefined)
  assert.equal(download.with['digest-mismatch'], 'error')
  assert.equal(upload.with.path, '${{ runner.temp }}/dependenator-review.json')
  assert.equal(upload.with.archive, false)
  assert.equal(upload.with['retention-days'], 30)
  assert.equal(upload.with['if-no-files-found'], 'error')
})

test('bare renset tekst og identifikatorer følger riktig commit ved uendret PR, push og lockfil', () => {
  const body = 'En navngitt person forklarte endringen.\n' + ready
  for (const [env, head] of [[{}, initial], [push, pushed],
    [{ ...push, TREE: '4'.repeat(40), FINAL: final, LOCK_RESULT: 'success' }, final]]) {
    assert.deepEqual(extract({ env }), { number: '17', initial, head, analysis: '77', body })
  }
  const manual = '**Vurdering:** Trenger manuell oppfølging.'
  assert.equal(extract({ items: [{ type: 'add_comment', pr_number: '17', body: manual }] }).body, manual)
})

test('avviser manglende bevis for push eller lockfil', () => {
  for (const env of [{ PUSH_REQUESTED: 'true' }, { PUSHED: pushed }, { ...push, PUSH_FAILURES: '1' },
    { ...push, TREE: initial }, { ...push, LOCK_RESULT: 'failure' }, { FINAL: final },
    { ...push, TREE: initial, LOCK_RESULT: 'success' }, { INITIAL: 'feil' }, { NUMBER: '0' }, { GITHUB_RUN_ID: '' }]) {
    assert.throws(() => extract({ env }), /Ugyldig vurdering/)
  }
})

test('avviser feil mål, tvetydig avsendertekst og data som ikke skal inn i vurderingen', () => {
  for (const change of [{ item_number: 20 }, { pr: 18 }, { comment_id: 23 }, { repo: 'navikt/annet' },
    { target: 'status' }, { body: '' }, { body: 'ø'.repeat(20001) }, { body: '<!-- dependenator-head -->' },
    { body: [ready] }]) {
    assert.throws(() => extract({ items: [{ ...comment, ...change }] }), /Ugyldig vurdering/)
  }
  for (const items of [[], [comment, comment], null]) assert.throws(() => extract({ items }), /Ugyldig vurdering/)
  assert.throws(() => extract({ clean: () => '<!-- dependenator-status -->' }), /Ugyldig vurdering/)
  assert.throws(() => extract({ items: [{ ...comment, body: 'Manuell' }], clean: () => ready }), /Ugyldig vurdering/)
})
