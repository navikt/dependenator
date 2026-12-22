import { execFileSync } from 'node:child_process'
// Exercise the real import path from a local cache without publishing a release.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { compile, install } from '../bin/install.mjs'

const ref = 'a'.repeat(40)
const profiles = [
  { profile: 'gradle', automerge: 'central' },
  { profile: 'gradle-unittest', java: '21', allowNais: true },
  { profile: 'pnpm', command: 'pnpm run lint && pnpm test' },
  { profile: 'pnpm', command: 'pnpm test && (cd apps/api && ./gradlew test)', gradleDirectory: 'apps/api', allowNais: true },
  { profile: 'next', automerge: 'enabled' },
  { profile: 'next-demo', automerge: 'preview' },
  { profile: 'manual', nightly: false },
]

function compileLocal(root, approve) {
  const cache = join(root, '.github/aw/imports/navikt/dependenator', ref)
  mkdirSync(cache, { recursive: true })
  copyFileSync('.github/workflows/shared/dependenator.md', join(cache, '.github_workflows_shared_dependenator.md'))
  compile(root, approve)
}

for (const profile of profiles) {
  const root = mkdtempSync(join(tmpdir(), 'consumer-'))
  try {
    const args = { root, compiler: compileLocal }
    install({ ...args, mode: 'init', settings: { ...profile, ref }, approve: true })
    install({ ...args, mode: 'check' })
    assert.deepEqual(install({ ...args, mode: 'sync' }).files, [], 'same input must compile byte-for-byte')
    const lock = readFileSync(join(root, '.github/workflows/dependenator.lock.yml'), 'utf8')
    for (const marker of ['GH_AW_WORKFLOW_ID: "dependenator"', '/dependenator',
      'navikt/dependenator/.github/workflows/shared/dependenator.md@' + ref,
      'navikt/dependenator/actions/automerge/selector@' + ref, 'frozen-pnpm.cjs', 'GH_AW_MAX_DAILY_AI_CREDITS: "1000"',
      'id: checkout_guard', 'id: flyway_notes', 'dependenator-tools/flyway-notes.py',
      'id: review_context', 'ci-evidence.py', 'related-prs.js', 'advisories.js',
      'ALLOW_NAIS: ' + (profile.allowNais ? 'enabled' : 'disabled')]) assert.ok(lock.includes(marker), marker)
    assert.ok(lock.includes(JSON.stringify(JSON.stringify({ activationComments: 'false' }))),
      'the commit notice must be disabled without disabling the assessment')
    assert.ok(lock.indexOf('id: review_context') > lock.indexOf('id: install_tools'))
    assert.ok(lock.indexOf('id: review_context') < lock.indexOf('git checkout -B "$HEAD_REF" "$HEAD_SHA"'))
    assert.equal(/^  schedule:/m.test(lock), profile.nightly !== false)
    assert.doesNotMatch(lock, /checks: write|DEPENDENATOR_APP_PRIVATE_KEY|DEPENDENATOR_COMMENTS|dependenator-automerge\.nav\.no/)
    const dir = join(root, '.github/workflows')
    execFileSync('zizmor', ['--offline', dir], { stdio: 'inherit' })
    execFileSync('ruby', ['-ryaml', '-rjson', '-e', `
      jobs = YAML.safe_load(File.read(ARGV.fetch(0))).fetch('jobs')
      model = 'claude-sonnet-5.6'
      prices = { 'input' => 2e-6, 'output' => 1e-5, 'cache_read' => 1e-7, 'cache_write' => 2.5e-6 }
      info = jobs.fetch('activation').fetch('steps').find { |s| s['id'] == 'generate_aw_info' }.fetch('env')
      costs = JSON.parse(info.fetch('GH_AW_INFO_MODEL_COSTS'))
      rates = costs.dig('providers', 'github-copilot', 'models', model, 'cost')
      abort 'incorrect model pricing' unless rates && rates.transform_values { |v| Float(v) } == prices
      { 'agent' => 300, 'detection' => 200 }.each do |job, limit|
        step = jobs.fetch(job).fetch('steps').find { |s| s.dig('env', 'COPILOT_MODEL') }
        abort "unexpected model in #{job}" unless step && step.dig('env', 'COPILOT_MODEL') == model
        script = step.fetch('run')
        abort "missing credit limit in #{job}" unless script.include?('GH_AW_MAX_AI_CREDITS="' + limit.to_s + '"')
        abort "missing pricing in #{job}" unless script.include?(JSON.generate(JSON.generate(costs['providers']))[1...-1])
      end
      abort 'unexpected dispatch from finalize' if jobs.dig('finalize', 'permissions', 'actions') == 'write'
      agent = jobs.fetch('agent').fetch('permissions')
      abort 'missing read access' unless %w[actions contents checks pull-requests].all? { |key| agent[key] == 'read' }
      abort 'agent permissions' unless agent.select { |_, level| level == 'write' }.keys == ['copilot-requests']
      abort 'publisher' unless jobs.dig('safe_outputs', 'name') == 'safe_outputs'
      host = 'documentation.red-gate.com'
      domains = jobs.fetch('safe_outputs').fetch('steps').map { |s| s.dig('env', 'GH_AW_ALLOWED_DOMAINS') }.compact
      abort 'missing link filter' if domains.empty?
      domains.each do |value|
        allowed = value.split(',')
        abort 'unexpected link domain' unless allowed.include?('github.com') && (allowed & [host, 'localhost']).empty?
      end
      setup = jobs.fetch('agent').fetch('steps').map { |s| s['run'] }.compact.grep(/allowDomains/)
      abort 'unexpected network access to Flyway docs' unless setup.any? && setup.none? { |s| s.include?(host) }
      abort 'unverified push' unless jobs.dig('safe_outputs', 'if').include?("needs.head_guard.result == 'success'")
      guard = jobs.fetch('package_guard')
      abort 'privileged manifest check' unless guard.fetch('permissions') == { 'contents' => 'read', 'packages' => 'read' }
      steps = guard.fetch('steps')
      signature = steps.index { |s| s['id'] == 'signature' && s['if'].include?('steps.apply.outputs.override') }
      verify = steps.index { |s| s['id'] == 'check' && s['run'].include?('pnpm-override.js') }
      prepare = steps.index { |s| s['id'] == 'prepare' && s['run'].include?('dependenator-next-workspace.yaml') }
      abort 'missing override verification' unless signature && verify && prepare && signature < verify && verify < prepare
      abort 'missing package gate' unless jobs.dig('head_guard', 'needs').include?('package_guard')
      abort 'agent checkout' unless jobs.fetch('agent').fetch('steps').select { |s| s['uses'].to_s.start_with?('actions/checkout@') }.all? { |s| s.dig('with', 'persist-credentials') == false }
    `, join(dir, 'dependenator.lock.yml')], { stdio: 'inherit' })
    console.log('OK', profile.profile, profile.gradleDirectory ?? '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
