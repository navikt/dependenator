import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { render } from '../bin/render.mjs'
import { checkPolicy } from '../service/config.mjs'

const yaml = input => JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input }))
const read = path => readFileSync(path, 'utf8')
const ref = 'b'.repeat(40)

test('bare sentral automerge har tilgang til fellestjenesten', () => {
  const files = render({ ref, profile: 'gradle', automerge: 'central' })
  for (const name of ['dependenator.md', 'dependency-validation.yaml']) {
    assert.doesNotMatch(files[name], /id-token|automerge-app|APP_PRIVATE_KEY|DEPENDENATOR_COMMENTS/)
  }
  const workflow = yaml(read('.github/workflows/automerge-app.yaml'))
  assert.deepEqual(Object.keys(workflow.on ?? workflow.true), ['workflow_call'])
  assert.deepEqual(workflow.permissions, {})
  assert.deepEqual(Object.keys(workflow.jobs), ['automerge'])
  const job = workflow.jobs.automerge
  assert.deepEqual(job.permissions, { 'id-token': 'write' })
  assert.equal(job.environment.name, 'dependenator-automerge')
  assert.match(job.if, /github\.event\.repository\.default_branch/)
  assert.deepEqual(job.steps.map(({ name, ...rest }) => rest), [{ uses: '$/actions/app' }])
  const app = yaml(read('actions/app/action.yaml'))
  assert.equal(app.inputs, undefined)
  assert.equal(app.outputs, undefined)
  assert.deepEqual(checkPolicy(JSON.parse(read('service/policy.json'))).repositories, [])
})
