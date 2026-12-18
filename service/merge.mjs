import policy from '../actions/automerge/automerge.js'

// En utvikleravhengighet kan kreve tre filoppslag og ett commit-oppslag.
// Hold av kapasitet til ny kontroll og eventuell opprydding etter godkjenning.
const BATCH_SIZE = 2
const HALF_HOUR = 30 * 60 * 1000

function check(condition) {
  if (!condition) throw Error('Ufullstendig grunnlag for automerge.')
}

function id(value) {
  check(Number.isSafeInteger(value) && value > 0)
  return value
}

function commit(value) {
  check(typeof value === 'string' && /^[0-9a-f]{40}$/.test(value))
  return value
}

// Roter mellom åpne oppdateringer. En blokkert PR skal ikke holde igjen resten.
function batch(pulls, time) {
  const updates = pulls.filter(p => p.user?.login === 'dependabot[bot]' &&
    p.head?.ref?.startsWith('dependabot/') && p.head.repo?.full_name === p.base?.repo?.full_name)
  check(new Set(updates.map(p => id(p.number))).size === updates.length)
  if (updates.length <= BATCH_SIZE) return updates
  const first = (Math.floor(time.getTime() / HALF_HOUR) * BATCH_SIZE) % updates.length
  return updates.slice(first).concat(updates.slice(0, first)).slice(0, BATCH_SIZE)
}

// Begrens adapteren til kallene den delte policyen bruker. Ingen URL, GraphQL,
// PR-nummer eller commit fra HTTP-forespørselen til tjenesten videresendes.
function client({ request, repository, result, now }) {
  const base = '/repos/' + repository.name
  const started = performance.now()
  let calls = 0
  let confirming = false
  function call(method, path, body, cleanup = false) {
    // Hold av tid og kall til å finne og trekke tilbake en usikker godkjenning.
    check(++calls <= (cleanup ? 80 : 74) && performance.now() - started < (cleanup ? 50_000 : 35_000))
    return request(method, path, body)
  }

  // Gjenbruk bare innhold med full commit-SHA i denne ene kjøringen.
  const snapshots = new Map()
  async function snapshot(path) {
    if (!snapshots.has(path)) snapshots.set(path, call('GET', base + path))
    return { data: await snapshots.get(path) }
  }

  async function pages(path, params = {}, field, cleanup = false) {
    const items = []
    let expected
    for (let page = 1; page <= 30; page++) {
      const query = new URLSearchParams({ ...params, per_page: 100, page })
      const data = await call('GET', base + path + '?' + query, undefined, cleanup)
      const part = field ? data[field] : data
      check(Array.isArray(part) && part.length <= 100)
      if (field) {
        expected ??= data.total_count
        check(Number.isSafeInteger(expected) && data.total_count === expected)
      }
      items.push(...part)
      if (part.length < 100 || items.length === expected) {
        check(!field || items.length === expected)
        return items
      }
    }
    throw Error('For mange resultater til sikker vurdering.')
  }

  const pull = number => '/pulls/' + id(number)
  return {
    paginate: (list, args) => list(args),
    rest: {
      pulls: {
        list: async () => batch(await pages('/pulls', { state: 'open' }), now),
        listCommits: ({ pull_number }) => pages(pull(pull_number) + '/commits'),
        listFiles: ({ pull_number }) => pages(pull(pull_number) + '/files'),
        listReviews: ({ pull_number }) => pages(pull(pull_number) + '/reviews', {}, undefined, confirming),
        get: async ({ pull_number }) => {
          const data = await call('GET', base + pull(pull_number))
          const target = data.base.repo
          check(data.number === pull_number && target.full_name === repository.name &&
            String(target.id) === repository.id && target.default_branch === repository.branch &&
            data.head.repo?.id === target.id)
          return { data }
        },
        createReview: async ({ pull_number, event, commit_id, body }) => {
          check(event === 'APPROVE')
          confirming = true
          const data = await call('POST', base + pull(pull_number) + '/reviews', { event, commit_id: commit(commit_id), body })
          return { data }
        },
        dismissReview: async ({ pull_number, review_id, message }) => {
          const path = base + pull(pull_number) + '/reviews/' + id(review_id) + '/dismissals'
          const data = await call('PUT', path, { message, event: 'DISMISS' }, true)
          check(data.id === review_id && data.state === 'DISMISSED')
        },
      },
      actions: {
        listWorkflowRunsForRepo: ({ head_sha }) => pages('/actions/runs', { head_sha: commit(head_sha) }, 'workflow_runs'),
      },
      checks: {
        listForRef: ({ ref }) => pages('/commits/' + commit(ref) + '/check-runs', {}, 'check_runs'),
      },
      repos: {
        getCommit: async ({ ref }) => snapshot('/commits/' + commit(ref)),
        getContent: async ({ ref, path }) => {
          check(typeof path === 'string' && path.length <= 4096 &&
            (path === 'pnpm-workspace.yaml' || /^(?:[A-Za-z0-9_@-][A-Za-z0-9._@-]*\/)*package\.json$/.test(path)))
          return snapshot('/contents/' + path + '?ref=' + commit(ref))
        },
        getCombinedStatusForRef: async ({ ref }) => {
          const data = await call('GET', base + '/commits/' + commit(ref) + '/status')
          check(data.sha === ref && Number.isSafeInteger(data.total_count) && data.total_count >= 0)
          return { data }
        },
        listActivities: async ({ ref }) => {
          const query = new URLSearchParams({ ref, direction: 'desc', per_page: 1 })
          return { data: await call('GET', base + '/activity?' + query) }
        },
      },
    },
    graphql: async (query, variables) => {
      confirming = false
      const response = await call('POST', '/graphql', { query, variables })
      check(!response.errors?.length && response.data)
      if (response.data.enqueuePullRequest?.mergeQueueEntry) result.enqueued++
      return response.data
    },
  }
}

export async function automerge({ request, repository, repositories, slug, getTime = () => new Date() }) {
  check(repositories.includes(repository) && /^navikt\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(repository.name))
  const [owner, repo] = repository.name.split('/')
  const result = { candidates: 0, enqueued: 0 }
  const now = getTime()
  const github = client({ request, repository, result, now })
  let failed = false
  const fail = () => { failed = true }
  // Ikke send GitHub-feil, PR-tekst eller annen brukerdata tilbake til arbeidsflyten.
  const core = { info() {}, setOutput() {}, warning: fail, setFailed: fail }
  const args = { github, core, context: { repo: { owner, repo } }, expectedSlug: slug }
  try {
    const candidates = await policy.findMergeCandidates({ ...args, now })
    result.candidates = candidates.length
    for (const candidate of candidates) {
      if (failed) break
      await policy.approveAndMerge({ ...args, appGithub: github, appSlug: slug, candidates: [candidate], getTime })
    }
  } catch {
    failed = true
  }
  if (failed) throw Error('Kunne ikke bekrefte automerge. Kontroller appens godkjenninger og merge-køen.')
  return result
}
