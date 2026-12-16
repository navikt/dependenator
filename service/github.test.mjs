import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { test } from 'node:test'
import { activeJob, withInstallation } from './github.mjs'

const api = 'https://api.github.com'
const root = '/repos/navikt/demo'
const repository = { id: '12', name: 'navikt/demo', branch: 'main', comments: true, automerge: true }
const owner = { login: 'navikt', id: 24 }
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const comments = { actions: 'read', pull_requests: 'read', issues: 'write' }
const automerge = { actions: 'read', checks: 'read', statuses: 'read', contents: 'write', pull_requests: 'write' }
const revoke = 'DELETE /installation/token'

function installation(capability = 'comments') {
  const permissions = capability === 'comments' ? comments : automerge
  const slug = 'demo-' + capability
  const config = { appId: '3', slug, botId: '4', capability, policy: { ownerId: '24' }, key: privateKey }
  const app = { id: 3, slug, owner, permissions: { ...permissions, metadata: 'read' } }
  const install = { id: 5, app_id: 3, account: owner, target_type: 'Organization', suspended_at: null,
    repository_selection: 'selected', permissions }
  const repo = { id: 12, full_name: repository.name, default_branch: 'main', owner, archived: false }
  const grant = { token: 'test', permissions, repositories: [repo], repository_selection: 'selected' }
  const bot = { id: 4, login: slug + '[bot]', type: 'Bot' }
  const calls = []
  const responses = new Map([
    ['GET /app', app], ['GET ' + root + '/installation', install],
    ['POST /app/installations/5/access_tokens', grant], ['GET ' + root, repo],
    ['GET /users/' + encodeURIComponent(bot.login), bot], [revoke, null],
  ])

  async function fetchImpl(url, options) {
    assert.ok(url.startsWith(api + '/'))
    assert.equal(options.redirect, 'error')
    const route = options.method + ' ' + url.slice(api.length)
    assert.ok(responses.has(route), route)
    const auth = options.headers.authorization
    if (calls.length < 3) {
      const [header, payload, proof] = auth.slice('Bearer '.length).split('.')
      assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(proof, 'base64url')))
      const { iss, iat, exp } = JSON.parse(Buffer.from(payload, 'base64url'))
      assert.equal(iss, config.appId)
      assert.ok(exp > iat && exp - iat <= 600)
    } else assert.equal(auth, 'Bearer test')
    if (options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), { repository_ids: [12], permissions })
    }
    calls.push(route)
    const data = responses.get(route)
    return data instanceof Response ? data : data === null ? new Response(null, { status: 204 }) : Response.json(data)
  }

  const run = (operation = () => 'ok') => withInstallation(config, repository, operation, fetchImpl)
  return { run, app, install, grant, repo, bot, calls, responses }
}

test('ber bare om ett repo og rettighetene til den valgte appen', async () => {
  for (const role of ['comments', 'automerge']) {
    const { run, calls, responses, grant } = installation(role)
    if (role === 'automerge') delete grant.repository_selection
    assert.equal(await run(), 'ok')
    assert.deepEqual(calls, [...responses.keys()])
  }
})

test('avviser feil app, feil organisasjon og for vid installasjon før utstedelse', async () => {
  const wrongRole = installation('automerge')
  wrongRole.app.permissions = comments
  await assert.rejects(wrongRole.run(), /GitHub bekreftet ikke/)
  assert.deepEqual(wrongRole.calls, ['GET /app'])
  for (const change of [
    f => { f.app.slug = 'demo-automerge' }, f => { f.app.owner = { id: 13 } },
    f => { f.app.permissions = automerge }, f => { f.install.permissions = { ...comments, contents: 'write' } },
    f => { f.install.app_id = 10 }, f => { f.install.repository_selection = 'all' },
    f => { f.install.suspended_at = '2026-01-01' }, f => { f.install.account = { login: 'other', id: 24 } },
  ]) {
    const f = installation()
    change(f)
    await assert.rejects(f.run(), /GitHub bekreftet ikke/)
    assert.ok(f.calls.every(route => route.startsWith('GET ')))
  }
})

test('sperrer feil omfang, repo og bot og trekker tokenet tilbake', async () => {
  for (const change of [
    f => { f.grant.repositories = [] }, f => { f.grant.repositories.push({ id: 99 }) },
    f => { f.grant.repositories = [{ id: 22, full_name: repository.name }] },
    f => { f.grant.repository_selection = 'all' }, f => { f.grant.permissions = { ...comments, metadata: 'write' } },
    f => { f.grant.permissions = { ...comments, pull_requests: 'write' } }, f => { f.grant.permissions = {} },
    f => { f.repo.archived = true }, f => { f.repo.default_branch = 'old' },
    f => { f.bot.id = 5 }, f => { f.bot.type = 'User' }, f => { f.bot.login = 'other[bot]' },
  ]) {
    const f = installation()
    change(f)
    await assert.rejects(f.run(() => assert.fail('Ugyldig tilgang')), /GitHub bekreftet ikke/)
    assert.equal(f.calls.at(-1), revoke)
  }
})

test('trekker tilbake også ved avbrutt operasjon og skjuler svartekst ved API-feil', async () => {
  const f = installation()
  await assert.rejects(f.run(async () => { throw Error('avbrutt') }), /avbrutt/)
  assert.equal(f.calls.at(-1), revoke)
  const bad = installation()
  bad.responses.set('GET ' + root, new Response('privat', { status: 403 }))
  await assert.rejects(bad.run(), { status: 403, message: 'GitHub avviste forespørselen.' })
  assert.equal(bad.calls.at(-1), revoke)
  const failed = installation()
  failed.responses.set(revoke, new Response(null, { status: 500 }))
  await assert.rejects(failed.run(), { status: 500 })
})

function job(capability = 'comments') {
  const merge = capability === 'automerge'
  const path = root + '/actions/runs/45'
  const claims = { sha: 'a'.repeat(40), run_id: '45', run_attempt: '1', check_run_id: '22',
    event_name: merge ? 'schedule' : 'workflow_dispatch' }
  const run = { id: 45, run_attempt: 1, head_sha: claims.sha, head_branch: 'main', status: 'in_progress',
    path: '.github/workflows/' + (merge ? 'dependenator-automerge.yaml' : 'dependency-validation.yaml'),
    event: claims.event_name, head_repository: { id: 12 } }
  const current = { id: 22, run_id: 45, run_attempt: 1, head_sha: claims.sha, status: 'in_progress',
    check_run_url: api + root + '/check-runs/22' }
  const jobs = { total_count: 1, jobs: [current] }
  const branch = { protected: true, commit: { sha: claims.sha } }
  async function request(method, url) {
    assert.equal(method, 'GET')
    if (url === path) return run
    if (url === path + '/jobs?filter=latest&per_page=100') return jobs
    if (merge && url === root + '/branches/main') return branch
    assert.fail(url)
  }
  return { run, jobs, current, branch, check: () => activeJob(request, repository, claims, capability) }
}

test('binder en aktiv jobb til signert kjøring, forsøk og commit', async () => {
  const f = job()
  assert.deepEqual(await f.check(), { run: f.run, jobs: f.jobs.jobs })
  for (const change of [
    f => { f.run.path = 'other' }, f => { f.run.status = 'completed' }, f => { f.run.head_repository.id++ },
    f => { f.run.run_attempt++ }, f => { f.run.event = 'push' }, f => { f.run.head_branch = 'dev' },
    f => { f.jobs.total_count++ }, f => { f.jobs.jobs.push(f.current); f.jobs.total_count++ },
    f => { f.current.check_run_url += '0' }, f => { f.current.run_id++ }, f => { f.current.run_attempt++ },
    f => { f.current.status = 'completed' }, f => { f.current.head_sha = 'b'.repeat(40) },
  ]) {
    const other = job()
    change(other)
    await assert.rejects(other.check(), /GitHub bekreftet ikke/)
  }
})

test('automerge krever beskyttet standardgren med uendret commit', async () => {
  await job('automerge').check()
  const unprotected = job('automerge')
  unprotected.branch.protected = false
  await assert.rejects(unprotected.check())
  const newer = job('automerge')
  newer.branch.commit.sha = 'd'.repeat(40)
  await assert.rejects(newer.check())
})
