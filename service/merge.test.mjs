import test from 'node:test'
import assert from 'node:assert/strict'
import { automerge } from './merge.mjs'
import policy from '../actions/automerge/automerge.js'

const repository = { id: '123', name: 'navikt/demo', branch: 'main' }
const slug = 'dep-merge'
const head = 'a'.repeat(40)
const previous = 'b'.repeat(40)
const manifest = { filename: 'scripts/fixtures/ui/package.json', sha: 'c'.repeat(40), status: 'modified', additions: 1, deletions: 1 }
const tuesday = new Date('2026-11-24T09:00:00Z')
const saturday = new Date('2026-11-28T09:00:00Z')
const bot = { login: 'dependabot[bot]' }
const review = { id: 8, user: { login: slug + '[bot]' }, commit_id: head, state: 'APPROVED' }
const repo = { id: 123, full_name: repository.name, default_branch: 'main' }
const pull = {
  number: 1, state: 'open', user: bot, draft: false, mergeable: true, changed_files: 1,
  base: { ref: 'main', repo }, head: { ref: 'dependabot/npm_and_yarn/example-1.0.2', sha: head, repo },
}

function fixture(overrides = {}) {
  const calls = [], writes = [], reviews = []
  const data = { pulls: [pull], reads: [], update: 'patch', ...overrides }
  const status = { __typename: 'StatusContext', context: 'build', state: 'SUCCESS', isRequired: true }
  const contexts = { pageInfo: { hasNextPage: false }, nodes: [status] }
  const decision = {
    id: 'PR_1', headRefOid: head, baseRefName: 'main', state: 'OPEN', isDraft: false,
    isInMergeQueue: false, isMergeQueueEnabled: true,
    baseRef: { rules: { nodes: [], pageInfo: { hasNextPage: false } } },
    timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] },
    ...data.decision,
  }
  const request = async (method, path, body) => {
    calls.push(path)
    if (path === '/graphql' && method === 'POST') {
      if (body.query.includes('mutation ')) {
        writes.push(body.variables)
        if (data.queueFailure) return { errors: [{ message: 'sensitive' }], data: {} }
        return { data: { enqueuePullRequest: { mergeQueueEntry: { position: 1 } } } }
      }
      assert.deepEqual(body.variables, { owner: 'navikt', repo: 'demo', number: 1 })
      return { data: { repository: { pullRequest: decision, defaultBranchRef: { name: 'main' } } } }
    }
    assert.ok(path.startsWith('/repos/navikt/demo/'))
    const [resource, query] = path.slice('/repos/navikt/demo/'.length).split('?')
    const params = new URLSearchParams(query)
    const offset = (Number(params.get('page')) - 1) * 100
    if (method === 'GET') {
      switch (resource) {
        case 'pulls': return data.pulls.slice(offset, offset + 100)
        case 'pulls/1/reviews': return reviews.slice()
        case 'pulls/1': return data.reads.shift() ?? pull
        case 'pulls/1/files': return [data.devPatch ? manifest : { filename: 'package.json' }]
        case 'pulls/1/commits': return [{
          sha: head, author: bot, committer: { login: 'web-flow' }, parents: [{ sha: previous }],
          commit: { verification: { verified: true }, message:
            'Bump\n---\nupdated-dependencies:\n- dependency-name: example\n  dependency-version: 1.0.2\n  ' +
            (data.devPatch ? 'dependency-type: direct:development' : 'update-type: version-update:semver-' + data.update) + '\n...' },
        }]
        case 'commits/' + head: return { sha: head, parents: [{ sha: previous }], files: [manifest] }
        case 'contents/pnpm-workspace.yaml': {
          assert.equal(params.get('ref'), head)
          if (!data.workspace) throw Object.assign(Error('missing workspace'), { status: data.workspaceStatus ?? 404 })
          const bytes = Buffer.from(data.workspace)
          return { path: 'pnpm-workspace.yaml', sha: 'c'.repeat(40), type: 'file',
            encoding: 'base64', content: bytes.toString('base64'), size: bytes.length }
        }
        case 'contents/' + manifest.filename: {
          const ref = params.get('ref')
          const version = ref === head ? '1.0.2' : data.oldVersion ?? '1.0.1'
          const bytes = Buffer.from(JSON.stringify({ devDependencies: { example: version } }))
          return { path: manifest.filename, sha: ref === head ? manifest.sha : 'd'.repeat(40), type: 'file',
            encoding: 'base64', content: bytes.toString('base64'), size: bytes.length }
        }
        case 'commits/' + head + '/check-runs': {
          const checks = data.checks ?? [{ status: 'completed', conclusion: 'success' }]
          return { check_runs: checks.slice(offset, offset + 100), total_count: data.total ?? checks.length }
        }
        case 'commits/' + head + '/status': return { state: 'pending', total_count: 0, sha: head }
        case 'actions/runs':
          assert.equal(params.get('head_sha'), head)
          return { workflow_runs: [], total_count: 0 }
        case 'activity':
          assert.equal(params.get('direction'), 'desc')
          assert.equal(params.get('ref'), 'refs/heads/' + pull.head.ref)
          return [{ ref: params.get('ref'), after: head, activity_type: 'push', actor: bot }]
      }
    }
    writes.push({ resource, method, body })
    if (resource === 'pulls/1/reviews' && method === 'POST') {
      reviews.push(review)
      if (data.uncertain) throw Error('sensitive')
      return review
    }
    if (resource === 'pulls/1/reviews/8/dismissals' && method === 'PUT') {
      return { id: review.id, state: 'DISMISSED' }
    }
    throw Error('Uventet kall')
  }
  const run = (extra = {}) => automerge({ repository, repositories: [repository], slug, request, getTime: () => tuesday, ...extra })
  return { run, calls, writes }
}

test('Den delte policyen velger PR og gjentar kontrollene på serveren før godkjenning', async () => {
  const { run, calls, writes } = fixture()
  assert.deepEqual(await run(), { candidates: 1, enqueued: 1 })
  assert.equal(calls.filter(path => path.endsWith('/pulls/1')).length, 2)
  assert.equal(writes.length, 2)
  assert.equal(writes[0].body.event, 'APPROVE')
  assert.equal(writes[0].body.commit_id, head)
  assert.deepEqual(writes[1], { pullRequestId: 'PR_1', expectedHeadOid: head })
  assert.deepEqual(calls.filter(path => path.includes('/contents/')), ['/repos/navikt/demo/contents/pnpm-workspace.yaml?ref=' + head])
})

test('Kontrollerer pnpm-overstyringer på samme commit før godkjenning', async () => {
  for (const options of [{ workspace: 'overrides:\n  example: 1.0.1\n' }, { workspaceStatus: 403 }]) {
    const { run, writes } = fixture(options)
    assert.deepEqual(await run(), { candidates: 0, enqueued: 0 })
    assert.deepEqual(writes, [])
  }
  const { run, calls } = fixture({ workspace: 'overrides:\n  unrelated: 1.0.1\n' })
  assert.deepEqual(await run(), { candidates: 1, enqueued: 1 })
  assert.equal(calls.filter(p => p.includes('/contents/')).length, 1)
})

test('Ved ukjent type leses manifestene for commiten og dens forelder og pnpm-oppsettet på samme commit', async () => {
  const { run, calls, writes } = fixture({ devPatch: true })
  assert.deepEqual(await run(), { candidates: 1, enqueued: 1 })
  const base = '/repos/navikt/demo/'
  assert.deepEqual(calls.filter(path => path.includes('/contents/') || path === base + 'commits/' + head), [
    base + 'commits/' + head,
    base + 'contents/' + manifest.filename + '?ref=' + previous,
    base + 'contents/' + manifest.filename + '?ref=' + head,
    base + 'contents/pnpm-workspace.yaml?ref=' + head,
  ])
  assert.equal(calls.filter(path => path.endsWith('/pulls/1')).length, 2)
  assert.equal(calls.filter(path => path.includes('/check-runs?')).length, 2)
  // Én felles PR-liste og to like store sett med oppslag på hver sin commit.
  assert.ok(1 + 2 * (calls.length - 1) <= 74)
  assert.equal(writes[0].body.commit_id, head)
  assert.deepEqual(writes[1], { pullRequestId: 'PR_1', expectedHeadOid: head })
  for (const options of [{ oldVersion: '0.9.0' }, { checks: [{ status: 'completed', conclusion: 'failure' }] }]) {
    const blocked = fixture({ devPatch: true, ...options })
    assert.deepEqual(await blocked.run(), { candidates: 0, enqueued: 0 })
    assert.deepEqual(blocked.writes, [])
  }
})

test('Adapteren avviser flytende referanser og andre stier før API-kall', async t => {
  const { run, calls } = fixture()
  t.mock.method(policy, 'findMergeCandidates', async ({ github }) => {
    const { getCommit, getContent } = github.rest.repos
    for (const ref of ['main', head.slice(1), head + '&other', head + '/status', null]) {
      await assert.rejects(getCommit({ ref }), /Ufullstendig/)
      await assert.rejects(getContent({ ref, path: 'package.json' }), /Ufullstendig/)
      await assert.rejects(getContent({ ref, path: 'pnpm-workspace.yaml' }), /Ufullstendig/)
    }
    for (const path of ['../package.json', 'a/%2e%2e/package.json', '/package.json', 'x//package.json',
      '.github/package.json', 'package.json?ref=main', 'pkg#test/package.json', 'package-lock.json',
      'sub/pnpm-workspace.yaml', '../pnpm-workspace.yaml', 'pnpm-workspace.yaml?ref=main', 'pnpm-workspace.yml', null]) {
      await assert.rejects(getContent({ ref: head, path }), /Ufullstendig/)
    }
    return []
  })
  assert.deepEqual(await run(), { candidates: 0, enqueued: 0 })
  assert.deepEqual(calls, [])
})

test('Skal aldri vurdere repoer som ikke har meldt seg på automerge', async () => {
  const { run, calls } = fixture()
  await assert.rejects(run({ repositories: [] }))
  const external = { ...repository, name: 'outside/demo' }
  await assert.rejects(run({ repository: external, repositories: [external] }))
  assert.deepEqual(calls, [])
})

test('Helg, major og manglende merge-kø stopper før godkjenning', async () => {
  for (const input of [{ weekend: true }, { update: 'major' }, { decision: { isMergeQueueEnabled: false } }]) {
    const { run, writes } = fixture(input)
    const result = await run(input.weekend ? { getTime: () => saturday } : {})
    assert.deepEqual(result, { candidates: 0, enqueued: 0 })
    assert.deepEqual(writes, [])
  }
})

test('Henter samtlige sider og avviser en feil blant de siste sjekkene', async () => {
  const checks = Array(100).fill({ status: 'completed', conclusion: 'success' })
  checks.push({ status: 'completed', conclusion: 'failure' })
  const { run, calls, writes } = fixture({ checks })
  assert.deepEqual(await run(), { candidates: 0, enqueued: 0 })
  assert.ok(calls.some(path => path.endsWith('check-runs?per_page=100&page=2')))
  assert.deepEqual(writes, [])
})

test('Avbryter ved ufullstendig liste, feil repo-ID eller endret head', async () => {
  for (const input of [
    { total: 2 },
    { reads: [{ ...pull, base: { ...pull.base, repo: { ...repo, id: 777 } } }] },
    { reads: [pull, { ...pull, head: { ...pull.head, sha: previous } }] },
  ]) {
    const { run, writes } = fixture(input)
    await assert.rejects(run(), /Kontroller appens/)
    assert.deepEqual(writes, [])
  }
})

test('Trekker tilbake ved ukjent resultat fra GitHub uten å vise feildetaljer', async () => {
  for (const input of [{ uncertain: true }, { queueFailure: true }]) {
    const { run, writes } = fixture(input)
    await assert.rejects(run(), error => !error.message.includes('sensitive') && error.message.includes('Kontroller appens'))
    assert.equal(writes.at(-1).resource, 'pulls/1/reviews/8/dismissals')
    assert.equal(writes.at(-1).body.event, 'DISMISS')
  }
})

test('Begrenser antall API-kall også for et repo med mange oppdateringer', async () => {
  const { calls, run } = fixture({ pulls: Array.from({ length: 102 }, (_, i) => ({ ...pull, number: i + 1 })) })
  await assert.rejects(run(), /Kontroller appens/)
  assert.ok(calls.some(path => path.endsWith('per_page=100&page=2')))
  assert.equal(calls.filter(path => path.includes('/reviews?')).length, 2)
  assert.ok(calls.length <= 80)
})
