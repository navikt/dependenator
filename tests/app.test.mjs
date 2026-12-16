import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { render } from '../bin/render.mjs'
import { checkPolicy } from '../service/config.mjs'

const yaml = input => JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input }))
const read = path => readFileSync(path, 'utf8')
const ref = 'b'.repeat(40)

test('Sentral publisering er isolert fra PR-kode og vanlige tilganger', () => {
  const files = render({ ref, profile: 'gradle', automerge: 'enabled' })
  const validation = yaml(files['dependency-validation.yaml']).jobs
  assert.deepEqual(Object.keys(validation).filter(key => validation[key].permissions['id-token']), ['publish'])
  assert.equal(validation.publish.needs, 'validate')
  assert.deepEqual(validation.report.needs, ['validate', 'publish'])
  assert.match(validation.report.if, /needs.publish.result == 'success'/)
  assert.match(validation.report.if, /needs.publish.outputs.published == 'true'/)
  assert.match(validation.publish.if, /vars.DEPENDENATOR_COMMENTS != ''/)
  const merge = yaml(files['dependenator-automerge.yaml']).jobs
  assert.equal(merge.automerge.if, "vars.DEPENDENATOR_AUTOMERGE == ''")
  assert.equal(merge.automerge_app.if, "vars.DEPENDENATOR_AUTOMERGE == 'true'")
  for (const [job, file, role] of [[validation.publish, 'publish', 'comments'], [merge.automerge_app, 'automerge-app', 'automerge']]) {
    assert.equal(job.uses, 'navikt/dependenator/.github/workflows/' + file + '.yaml@' + ref)
    assert.equal(job.secrets, undefined)
    assert.equal(job.with, undefined)
    assert.deepEqual(job.permissions, { 'id-token': 'write', ...(role === 'comments' ? { actions: 'read' } : {}) })
    const workflow = yaml(read('.github/workflows/' + file + '.yaml'))
    assert.deepEqual(Object.keys(workflow.on ?? workflow.true), ['workflow_call'])
    assert.equal(Object.keys(workflow.jobs).length, 1)
    const task = Object.values(workflow.jobs)[0]
    assert.deepEqual(task.permissions, job.permissions)
    assert.equal(task.steps.at(-1).uses, '$/actions/app')
    assert.equal(task.steps.at(-1).with.capability, role)
    if (role === 'comments') {
      const { uses, with: inputs } = task.steps[0]
      assert.match(uses, /^actions\/download-artifact@[a-f0-9]{40}$/)
      assert.equal(inputs.name, 'dependenator-review.json')
      assert.equal(inputs['skip-decompress'], true)
      assert.equal(inputs['digest-mismatch'], 'error')
    }
    if (role === 'automerge') assert.equal(task.environment.name, 'dependenator-automerge')
  }
  const preview = render({ ref, profile: 'off', automerge: 'preview' })
  assert.doesNotMatch(preview['dependenator-automerge.yaml'], /id-token|secrets|automerge-app/)
  checkPolicy(JSON.parse(read('service/policy.json')))
})
