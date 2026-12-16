import { sign } from 'node:crypto'

const api = 'https://api.github.com'
const grants = {
  comments: { actions: 'read', pull_requests: 'read', issues: 'write' },
  automerge: { actions: 'read', checks: 'read', statuses: 'read', contents: 'write', pull_requests: 'write' },
}

function ensure(ok) {
  if (!ok) throw Error('GitHub bekreftet ikke app, installasjon eller jobb.')
}

function jwt({ appId, key }) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const data = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: appId, iat: now - 60, exp: now + 240 })
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')
}

function client(token, fetchImpl) {
  return async (method, path, body) => {
    const url = new URL(api + path)
    ensure(url.origin === api && path === url.pathname + url.search)
    const response = await fetchImpl(url.href, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'dependenator',
        'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(Error('GitHub avviste forespørselen.'), { status: response.status })
    }
    return response.status === 204 ? null : response.json()
  }
}

// Avvis også feil nøkkel i riktig miljø og senere utvidelser av appens rettigheter.
function permissions(actual, required) {
  ensure(actual && Object.entries(required).every(([key, value]) => actual[key] === value))
  ensure(Object.entries(actual).every(([key, value]) => value === (key === 'metadata' ? 'read' : required[key])))
}

export async function withInstallation(config, repository, perform, fetchImpl = fetch) {
  const { appId, slug, botId, capability, policy } = config
  const app = client(jwt(config), fetchImpl)
  const needed = grants[capability]
  const info = await app('GET', '/app')
  ensure(String(info.id) === appId && info.slug === slug && String(info.owner?.id) === policy.ownerId)
  permissions(info.permissions, needed)
  const installation = await app('GET', '/repos/' + repository.name + '/installation')
  ensure(Number.isSafeInteger(installation.id) && installation.id > 0 && String(installation.app_id) === appId &&
    installation.account?.login === 'navikt' && String(installation.account?.id) === policy.ownerId &&
    installation.target_type === 'Organization' && installation.suspended_at === null && installation.repository_selection === 'selected')
  permissions(installation.permissions, needed)
  const grant = await app('POST', '/app/installations/' + installation.id + '/access_tokens', {
    repository_ids: [Number(repository.id)], permissions: needed,
  })
  ensure(typeof grant.token === 'string' && grant.token.length > 0)
  const request = client(grant.token, fetchImpl)
  try {
    permissions(grant.permissions, needed)
    ensure((grant.repository_selection === undefined || grant.repository_selection === 'selected') &&
      grant.repositories?.length === 1 && String(grant.repositories[0].id) === repository.id &&
      grant.repositories[0].full_name === repository.name)
    const repo = await request('GET', '/repos/' + repository.name)
    ensure(String(repo.id) === repository.id && repo.full_name === repository.name && !repo.archived &&
      String(repo.owner.id) === policy.ownerId && repo.default_branch === repository.branch)
    const bot = await request('GET', '/users/' + encodeURIComponent(slug + '[bot]'))
    ensure(bot.type === 'Bot' && String(bot.id) === botId && bot.login === slug + '[bot]')
    return await perform(request)
  } finally {
    // Tokenet er begrenset til dette repoet og sendes aldri til workflowen.
    await request('DELETE', '/installation/token')
  }
}

export async function activeJob(request, repository, claims, capability) {
  const root = '/repos/' + repository.name
  const path = root + '/actions/runs/' + claims.run_id
  const run = await request('GET', path)
  const expected = capability === 'comments' ? 'dependency-validation.yaml' : 'dependenator-automerge.yaml'
  ensure(String(run.id) === claims.run_id && String(run.run_attempt) === claims.run_attempt &&
    run.path === '.github/workflows/' + expected && run.status === 'in_progress' &&
    run.event === claims.event_name && run.head_sha === claims.sha && run.head_branch === repository.branch &&
    String(run.head_repository?.id) === repository.id)
  const jobs = await request('GET', path + '/jobs?filter=latest&per_page=100')
  ensure(jobs.total_count === jobs.jobs.length)
  const current = jobs.jobs.filter(j => j.check_run_url === api + root + '/check-runs/' + claims.check_run_id)
  ensure(current.length === 1 && current[0].status === 'in_progress' && current[0].head_sha === claims.sha &&
    String(current[0].run_id) === claims.run_id && String(current[0].run_attempt) === claims.run_attempt)
  if (capability === 'automerge') {
    const branch = await request('GET', root + '/branches/' + encodeURIComponent(repository.branch))
    ensure(branch.protected === true && branch.commit?.sha === claims.sha)
  }
  return { run, jobs: jobs.jobs }
}
