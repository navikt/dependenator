import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { alerts } from '../bin/alerts.mjs'

function cli(args, env = process.env) {
  return spawnSync(process.execPath, ['bin/dependenator.mjs', ...args], { env, encoding: 'utf8' })
}

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('nightly plan gives schedule advice without managing the consumer file', t => {
  const dir = temp(t)
  mkdirSync(join(dir, '.github'))
  const file = join(dir, '.github/dependabot.yml')
  const body = '# custom\nversion: 2\nupdates: []\n'
  writeFileSync(file, body)
  const args = ['plan', '--repo', dir, '--ref', 'a'.repeat(40)]
  const result = cli(args)
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Europe\/Oslo.*03\.23.*05\.23/)
  assert.doesNotMatch(result.stdout, /custom/)
  assert.doesNotMatch(cli([...args, '--no-nightly']).stdout, /Europe\/Oslo/)
  assert.equal(readFileSync(file, 'utf8'), body)
})

const repo = 'navikt/demo'
function page(nodes, totalCount = nodes.length, hasNextPage = false) {
  return { data: { repository: { nameWithOwner: repo, vulnerabilityAlerts: {
    nodes, totalCount, pageInfo: { hasNextPage },
  } } } }
}
const alert = (number, dependabotUpdate, severity = 'HIGH') => ({
  number, dependabotUpdate, securityVulnerability: { severity },
})

test('alerts scans every page, sorts by severity and omits only open linked PRs', () => {
  const pages = [
    page([alert(1, { pullRequest: { state: 'OPEN' } }), alert(2, null, 'LOW')], 5, true),
    page([alert(3, { pullRequest: { state: 'CLOSED' } }),
      alert(4, { error: { errorType: 'security_update_not_possible' } }, 'CRITICAL'),
      alert(5, { error: { errorType: 'dependency_not_found' } })], 5),
  ]
  const { reports, errors } = alerts([repo, repo], () => pages)
  assert.deepEqual(errors, [])
  assert.equal(reports.length, 1)
  assert.match(reports[0], /4 av 5/)
  assert.deepEqual([...reports[0].matchAll(/\/security\/dependabot\/(\d+)/g)].map(m => m[1]), ['4', '3', '5', '2'])
  assert.match(reports[0], /Kritisk .*ingen mulig sikker oppgradering/)
  assert.match(reports[0], /fant ikke avhengigheten/)
})

test('an incomplete or unauthorized response never becomes an empty report', () => {
  const a = alert(1, null)
  for (const pages of [[], [page([], 2)], [page([a], 1, true)], [page([a, a])],
    [{ ...page([]), errors: [{ message: 'private' }] }], [{ data: { repository: null } }],
    [page([{ number: 1 }])], [page([alert('private', null)])]]) {
    const { reports, errors } = alerts([repo], () => pages)
    assert.deepEqual(reports, [])
    assert.equal(errors.length, 1)
    assert.doesNotMatch(errors[0], /private/)
  }
  const mixed = alerts([repo, 'navikt/other'], name => {
    if (name !== repo) throw Error('private')
    return [page([])]
  })
  assert.match(mixed.reports[0], /0 av 0/)
  assert.match(mixed.errors[0], /navikt\/other/)
  assert.doesNotMatch(mixed.errors[0], /private/)
})

test('only fixed labels and numeric links are printed for unknown error codes and severities', () => {
  const { reports } = alerts([repo], () => [page([alert(2, { error: { errorType: 'private' } }, 'private')])])
  assert.doesNotMatch(reports[0], /private/)
  assert.match(reports[0], /Ukjent .*https:\/\/github\.com\/navikt\/demo\/security\/dependabot\/2/)
})

test('alerts validates every name before reading and refuses CI and installer flags', () => {
  let calls = 0
  for (const names of [[], ['other/demo'], [repo, 'navikt/../repo'], ['navikt/repo\n'], ['navikt/-f=arg']]) {
    assert.throws(() => alerts(names, () => { calls++ }), /Bruk alerts/)
  }
  assert.equal(calls, 0)
  const args = ['alerts', repo]
  assert.match(cli(args, { GITHUB_ACTIONS: 'true' }).stderr, /utenfor CI/)
  assert.match(cli(args, { CI: 'true' }).stderr, /utenfor CI/)
  assert.match(cli([...args, '--approve'], {}).stderr, /bare reponavn/)
})
