'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const {
  parseUpdatedDependencies,
  classifyUpdate,
  checkProvenance,
  summarizeChecks,
  summarizeRequiredChecks,
  isMergeWindowOpen,
} = require('./automerge')

const HEAD = 'a'.repeat(40)
const PR_SUITE = { app: { slug: 'github-actions' }, workflowRun: { event: 'pull_request' } }

function dependabotMessage(...entries) {
  const yaml = entries
    .map((entry) =>
      [
        `- dependency-name: ${entry.name}`,
        `  dependency-version: ${entry.version}`,
        '  dependency-type: direct:production',
        entry.updateType ? `  update-type: ${entry.updateType}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n')
  return [
    'chore(deps): bump things',
    '',
    'Bumps things.',
    '---',
    'updated-dependencies:',
    yaml,
    '...',
    '',
    'Signed-off-by: dependabot[bot] <support@github.com>',
  ].join('\n')
}

const PATCH = 'version-update:semver-patch'
const MINOR = 'version-update:semver-minor'
const MAJOR = 'version-update:semver-major'
const ACTION_SHA = '427e29c94d911626a023a76f402f6dcae1f840b7'

describe('parseUpdatedDependencies', () => {
  it('reads every dependency in a grouped update and strips quotes', () => {
    const message = dependabotMessage(
      { name: '"@navikt/ds-css"', version: '8.22.1', updateType: MINOR },
      { name: 'jsdom', version: '31.0.0', updateType: MAJOR },
    )
    assert.deepEqual(parseUpdatedDependencies(message), [
      { name: '@navikt/ds-css', version: '8.22.1', updateType: MINOR },
      { name: 'jsdom', version: '31.0.0', updateType: MAJOR },
    ])
  })

  it('uses the last metadata block when the body quotes an earlier one', () => {
    const quoted = dependabotMessage({ name: 'quoted', version: '1.0.0', updateType: PATCH })
    const real = dependabotMessage({ name: 'real', version: '2.0.0', updateType: MAJOR })
    assert.deepEqual(parseUpdatedDependencies(`${quoted}\n${real}`), [
      { name: 'real', version: '2.0.0', updateType: MAJOR },
    ])
  })

  it('returns null without a metadata block', () => {
    assert.equal(parseUpdatedDependencies('chore: bump\n\nNo metadata here.'), null)
  })

  const malformed = [
    ['a line it does not recognise', '- dependency-name: a\n  update-type: version-update:semver-patch\n    nested: value'],
    ['an entry without a name', '- dependency-name: a\n- update-type: version-update:semver-patch'],
    ['an entry without a version', '- dependency-name: a\n  update-type: version-update:semver-patch'],
    ['a blank quoted name', '- dependency-name: "  "\n  dependency-version: 1.0.0\n  update-type: version-update:semver-patch'],
    ['a null version', '- dependency-name: a\n  dependency-version: null\n  update-type: version-update:semver-patch'],
    ['a tilde name', '- dependency-name: ~\n  dependency-version: 1.0.0\n  update-type: version-update:semver-patch'],
    ['a field before the first entry', '  update-type: version-update:semver-patch\n- dependency-name: a\n  dependency-version: 1.0.0'],
    [
      'an entry with two update types',
      '- dependency-name: a\n  dependency-version: 2.0.0\n  update-type: version-update:semver-major\n  update-type: version-update:semver-patch',
    ],
  ]
  for (const [name, block] of malformed) {
    it(`returns null for a block with ${name}`, () => {
      assert.equal(parseUpdatedDependencies(`chore: bump\n---\nupdated-dependencies:\n${block}\n...\n`), null)
    })
  }
})

describe('classifyUpdate', () => {
  const commitUpdate = { version: ACTION_SHA, updateType: null }
  const cases = [
    ['patch and minor updates', [{ updateType: PATCH }, { updateType: MINOR }], 'npm_and_yarn', true],
    ['a group with one major update', [{ updateType: PATCH }, { updateType: MAJOR }], 'npm_and_yarn', false],
    ['an update without update type', [{ updateType: undefined }], 'npm_and_yarn', false],
    ['an update without metadata', null, 'npm_and_yarn', false],
    ['an empty list', [], 'npm_and_yarn', false],
    ['a GitHub Actions update to a new commit', [commitUpdate], 'github_actions', true],
    ['a GitHub Actions group with a commit and a patch update', [commitUpdate, { updateType: PATCH }], 'github_actions', true],
    ['a GitHub Actions update to a tag without update type', [{ version: 'v2', updateType: null }], 'github_actions', false],
    ['a new product pin', [{ ...commitUpdate, name: 'Navikt/Dependenator/actions/automerge' }], 'github_actions', false],
    ['a patch of the product', [{ name: 'navikt/dependenator', updateType: PATCH }], 'github_actions', false],
    ['a commit update outside GitHub Actions', [commitUpdate], 'gitsubmodule', false],
    [
      'a commit update of the repository that holds this workflow',
      [{ ...commitUpdate, name: 'Navikt/teamesyfo-github-actions-workflows/.github/workflows/automerge.yaml' }],
      'github_actions',
      false,
    ],
  ]
  for (const [name, dependencies, ecosystem, expected] of cases) {
    it(`${name} -> automerge ${expected}`, () => {
      const named = dependencies?.map((dependency) => ({ name: 'left-pad', ...dependency }))
      assert.equal(classifyUpdate(named, ecosystem).automerge, expected)
    })
  }
})

describe('checkProvenance', () => {
  const dependabotCommit = {
    sha: HEAD,
    author: { login: 'dependabot[bot]' },
    committer: { login: 'web-flow' },
    commit: { verification: { verified: true } },
  }
  const cases = [
    ['one verified Dependabot commit', [dependabotCommit], true],
    ['an extra commit', [dependabotCommit, { ...dependabotCommit, sha: 'b'.repeat(40) }], false],
    ['an unverified commit', [{ ...dependabotCommit, commit: { verification: { verified: false } } }], false],
    ['another author', [{ ...dependabotCommit, author: { login: 'someone' } }], false],
    ['another committer', [{ ...dependabotCommit, committer: { login: 'someone' } }], false],
    ['a commit that is not the head', [{ ...dependabotCommit, sha: 'c'.repeat(40) }], false],
  ]
  for (const [name, commits, expected] of cases) {
    it(`${name} -> ok ${expected}`, () => {
      assert.equal(checkProvenance({ headSha: HEAD, commits }).ok, expected)
    })
  }
})

describe('summarizeChecks', () => {
  const run = (status, conclusion) => ({ name: 'ci', status, conclusion })
  const workflowRun = (runNumber, conclusion, { event = 'pull_request', branch = 'dependabot/npm/a' } = {}) => ({
    name: 'ci',
    workflow_id: 7,
    run_number: runNumber,
    event,
    head_branch: branch,
    status: 'completed',
    conclusion,
  })
  const noStatus = { state: 'pending', total_count: 0 }
  const cases = [
    ['all checks green', [run('completed', 'success'), run('completed', 'skipped')], noStatus, [], 'success'],
    ['a check still running', [run('completed', 'success'), run('in_progress', null)], noStatus, [], 'pending'],
    ['a failed check', [run('completed', 'success'), run('completed', 'failure')], noStatus, [], 'blocked'],
    ['a completed check with unknown result', [run('completed', 'success'), run('completed', null)], noStatus, [], 'blocked'],
    ['a workflow with an unknown result', [run('completed', 'success')], noStatus, [workflowRun(1, 'unknown')], 'blocked'],
    ['only neutral checks', [run('completed', 'neutral')], noStatus, [], 'blocked'],
    ['a pending commit status', [run('completed', 'success')], { state: 'pending', total_count: 1 }, [], 'pending'],
    ['a failed commit status', [run('completed', 'success')], { state: 'failure', total_count: 1 }, [], 'blocked'],
    ['a queued workflow run', [run('completed', 'success')], noStatus, [{ status: 'queued' }], 'pending'],
    [
      'a workflow that failed to start',
      [run('completed', 'success')],
      noStatus,
      [{ name: 'ci', status: 'completed', conclusion: 'startup_failure' }],
      'blocked',
    ],
    [
      'a cancelled workflow run that a newer run of the same workflow, event and branch replaced',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(2, 'success'), workflowRun(1, 'cancelled')],
      'success',
    ],
    [
      'a newer failed workflow run after a successful one',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(1, 'success'), workflowRun(2, 'failure')],
      'blocked',
    ],
    [
      'a workflow run that failed to start before a newer successful run',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(1, 'startup_failure'), workflowRun(2, 'success')],
      'blocked',
    ],
    [
      'a cancelled workflow run after an older successful run',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(1, 'success'), workflowRun(2, 'cancelled')],
      'blocked',
    ],
    [
      'a cancelled workflow run and a newer run for another event',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(2, 'success', { event: 'push' }), workflowRun(1, 'cancelled')],
      'blocked',
    ],
    [
      'a cancelled workflow run and a newer run on another branch',
      [run('completed', 'success')],
      noStatus,
      [workflowRun(2, 'success', { branch: 'main' }), workflowRun(1, 'cancelled')],
      'blocked',
    ],
  ]
  for (const [name, checkRuns, combinedStatus, workflowRuns, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      assert.equal(summarizeChecks({ checkRuns, combinedStatus, workflowRuns }).state, expected)
    })
  }
})

describe('summarizeRequiredChecks', () => {
  const checkRun = (status, conclusion, isRequired = true) => ({
    __typename: 'CheckRun',
    name: 'Merge gate',
    checkSuite: PR_SUITE,
    status,
    conclusion,
    isRequired,
  })
  const status = (state) => ({ __typename: 'StatusContext', context: 'ci', state, isRequired: true })
  const commit = (nodes, { oid = HEAD, hasNextPage = false } = {}) => ({
    oid,
    statusCheckRollup: { contexts: { pageInfo: { hasNextPage }, nodes } },
  })
  const cases = [
    ['a passed required check', commit([checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'FAILURE', false)]), 'success'],
    ['only skipped and neutral required checks', commit([checkRun('COMPLETED', 'SKIPPED'), checkRun('COMPLETED', 'NEUTRAL')]), 'blocked'],
    ['a successful and a skipped required check', commit([checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'SKIPPED')]), 'success'],
    ['an external CI app', commit([{ ...checkRun('COMPLETED', 'SUCCESS'), checkSuite: { app: { slug: 'external' } } }]), 'success'],
    ['an unknown CI app', commit([{ ...checkRun('COMPLETED', 'SUCCESS'), checkSuite: {} }]), 'blocked'],
    ...['workflow_dispatch', 'schedule', 'workflow_run', undefined].map((event) => [
      'an ineligible workflow source ' + event,
      commit([{ ...checkRun('COMPLETED', 'SUCCESS'), checkSuite: { ...PR_SUITE, workflowRun: { event } } }]),
      'blocked',
    ]),
    ['a passed required commit status', commit([status('SUCCESS')]), 'success'],
    ['no required check', commit([checkRun('COMPLETED', 'SUCCESS', false)]), 'blocked'],
    ['no checks at all', { oid: HEAD, statusCheckRollup: null }, 'blocked'],
    ['a running required check', commit([checkRun('IN_PROGRESS', null)]), 'blocked'],
    ['a failed required check', commit([checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'FAILURE')]), 'blocked'],
    ['a pending required commit status', commit([status('PENDING')]), 'blocked'],
    ['more checks than one page', commit([checkRun('COMPLETED', 'SUCCESS')], { hasNextPage: true }), 'blocked'],
    ['checks for another commit', commit([checkRun('COMPLETED', 'SUCCESS')], { oid: 'b'.repeat(40) }), 'blocked'],
  ]
  for (const [name, headCommit, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      assert.equal(summarizeRequiredChecks({ headSha: HEAD, commit: headCommit }).state, expected)
    })
  }
})

describe('isMergeWindowOpen', () => {
  const cases = [
    ['an ordinary Tuesday', '2026-11-24T09:00:00Z', true],
    ['a Saturday', '2026-11-28T09:00:00Z', false],
    ['1 May on a Friday', '2026-05-01T09:00:00Z', false],
    ['17 May on a Monday', '2027-05-17T09:00:00Z', false],
    ['00:30 on 18 May in Oslo, still 17 May in UTC', '2027-05-17T22:30:00Z', false],
    ['23 December', '2026-12-23T09:00:00Z', true],
    ['24 December', '2026-12-24T09:00:00Z', false],
    ['1 January on a Friday', '2027-01-01T09:00:00Z', false],
    ['00:30 on 2 January in Oslo, still 1 January in UTC', '2026-01-01T23:30:00Z', false],
  ]
  for (const [name, iso, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      assert.equal(isMergeWindowOpen(new Date(iso)), expected)
    })
  }

  for (const [name, iso, expected] of [
    ['06:59:59 CET', '2026-11-24T05:59:59Z', false],
    ['07:00 CET', '2026-11-24T06:00:00Z', true],
    ['15:59:59 CET', '2026-11-24T14:59:59Z', true],
    ['16:00 CET', '2026-11-24T15:00:00Z', false],
    ['06:59 CEST', '2026-06-01T04:59:00Z', false],
    ['07:00 CEST', '2026-06-01T05:00:00Z', true],
    ['16:00 CEST', '2026-06-01T14:00:00Z', false],
    ['03:00 on Saturday', '2026-11-28T02:00:00Z', false],
    ['03:00 on 1 May', '2026-05-01T01:00:00Z', false],
  ]) {
    it(`window at ${name} -> ${expected}`, () => {
      assert.equal(isMergeWindowOpen(new Date(iso)), expected)
    })
  }
})

const { findMergeCandidates, approveAndMerge } = require('./automerge')

const APP = 'sample-team-merge[bot]'
const ACTIONS = 'github-actions[bot]'
const TUESDAY = new Date('2026-11-24T09:00:00Z')
const SATURDAY = new Date('2026-11-28T09:00:00Z')

function dependabotPr(overrides = {}) {
  const sha = overrides.sha ?? HEAD
  const head = overrides.head ?? { sha, ref: 'dependabot/npm_and_yarn/left-pad-1.0.1', repo: { full_name: 'navikt/app' } }
  const updateType = overrides.updateType ?? PATCH
  const message = overrides.message ?? dependabotMessage({ name: 'left-pad', version: '1.0.1', updateType })
  return {
    number: 1,
    node_id: 'PR_1',
    draft: false,
    state: 'open',
    mergeable: true,
    user: { login: 'dependabot[bot]' },
    head,
    activities: [
      { ref: `refs/heads/${head.ref}`, after: head.sha, activity_type: 'branch_creation', actor: { login: 'dependabot[bot]' } },
    ],
    base: { ref: 'main', repo: { full_name: 'navikt/app', default_branch: 'main' } },
    commits: [
      {
        sha,
        author: { login: 'dependabot[bot]' },
        committer: { login: 'web-flow' },
        commit: { message, verification: { verified: true } },
      },
    ],
    reviews: [],
    requested_reviewers: [],
    checkRuns: [{ name: 'build', status: 'completed', conclusion: 'success' }],
    combinedStatus: { state: 'pending', total_count: 0 },
    workflowRuns: [],
    rollupContexts: [
      { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true, checkSuite: PR_SUITE },
    ],
    isInMergeQueue: false,
    isMergeQueueEnabled: true,
    queueEvents: [],
    moreQueueEvents: false,
    files: [{ filename: 'package.json' }],
    ...overrides,
  }
}

const ACTION_MANIFESTS = [{ filename: '.github/workflows/build.yaml' }, { filename: '.github/actions/setup/action.yml' }]
const actionCommitUpdate = (files) => ({
  head: { ...dependabotPr().head, ref: 'dependabot/github_actions/actions/checkout-6.0.0' },
  message: dependabotMessage({ name: 'nais/deploy/actions/deploy', version: ACTION_SHA }),
  files,
})

const added = { __typename: 'AddedToMergeQueueEvent' }
const removed = { __typename: 'RemovedFromMergeQueueEvent' }
const forcePush = (before, after) => ({
  __typename: 'HeadRefForcePushedEvent',
  beforeCommit: before && { oid: before },
  afterCommit: after && { oid: after },
})

// A small in-memory GitHub that records every write and who made it. Each
// client acts as one identity, so tests can tell GITHUB_TOKEN from the App.
function fakeGitHub({
  pulls,
  onApprove,
  failMergeQueueLookup = false,
  failEnqueue = false,
  missingQueueEntry = false,
  failDismissal = false,
  failReviewRequest = false,
}) {
  const byNumber = new Map(pulls.map((pr) => [pr.number, pr]))
  const pr = (number) => byNumber.get(number)
  const noChecks = { checkRuns: [], combinedStatus: { state: 'pending', total_count: 0 }, workflowRuns: [] }
  const byHead = (sha) => pulls.find((p) => p.head.sha === sha) ?? noChecks
  const writes = { approvals: [], dismissals: [], enqueues: [], reviewRequests: [], dispatches: [], comments: [] }
  const activityReads = []
  let reviewId = 100

  const client = (login) => ({
    paginate: async (method, params) => {
      const { data } = await method(params)
      return Array.isArray(data) ? data : (data.check_runs ?? data.workflow_runs)
    },
    graphql: async (query, variables) => {
      if (query.includes('enqueuePullRequest')) {
        if (failEnqueue) throw new Error('The pull request cannot enter the merge queue')
        if (missingQueueEntry) return { enqueuePullRequest: { mergeQueueEntry: null } }
        writes.enqueues.push({ by: login, ...variables })
        return { enqueuePullRequest: { mergeQueueEntry: { position: 1 } } }
      }
      const p = pr(variables.number)
      const timelineItems = {
        pageInfo: { hasPreviousPage: p.moreQueueEvents },
        nodes: p.queueEvents.slice(-100),
      }
      if (query.includes('statusCheckRollup')) {
        assert.match(query, /on PullRequestParameters \{ requireCodeOwnerReview \}/)
        assert.match(query, /nodes \{ asCodeOwner \}/)
        const contexts = { pageInfo: { hasNextPage: false }, nodes: p.rollupContexts }
        const commit = { oid: p.head.sha, statusCheckRollup: { contexts } }
        return {
          repository: {
            pullRequest: {
              isInMergeQueue: p.isInMergeQueue,
              isMergeQueueEnabled: p.isMergeQueueEnabled,
              reviewDecision: p.reviewDecision,
              reviewRequests: { nodes: p.ownerRequests ?? [], pageInfo: { hasNextPage: !!p.moreRequests } },
              baseRef: { rules: { nodes: p.rules ?? [], pageInfo: { hasNextPage: !!p.moreRules } } },
              timelineItems,
              commits: { nodes: [{ commit }] },
            },
          },
        }
      }
      if (failMergeQueueLookup) throw new Error('GraphQL is unavailable')
      return {
        repository: {
          pullRequest: {
            id: p.node_id,
            state: p.state.toUpperCase(),
            isDraft: p.draft,
            reviewDecision: p.reviewDecision,
            autoMergeRequest: p.auto_merge,
            headRefOid: p.head.sha,
            baseRefName: p.base.ref,
            isInMergeQueue: p.isInMergeQueue,
            isMergeQueueEnabled: p.isMergeQueueEnabled,
            timelineItems,
          },
          defaultBranchRef: { name: 'main' },
        },
      }
    },
    rest: {
      issues: {
        listComments: async ({ issue_number }) => ({ data: pr(issue_number).issueComments ?? [] }),
        createComment: async ({ issue_number, body }) => {
          writes.comments.push({ by: login, number: issue_number, body })
          const comment = { user: { login }, body, created_at: new Date().toISOString() }
          pr(issue_number).issueComments = [...(pr(issue_number).issueComments ?? []), comment]
          return { data: comment }
        },
      },
      repos: {
        getContent: async () => { throw Object.assign(Error('missing workspace'), { status: 404 }) },
        getCollaboratorPermissionLevel: async ({ username }) => ({
          data: { permission: { maintainer: 'write', reader: 'read', admin: 'admin' }[username] ?? 'none' },
        }),
        listActivities: async (params) => {
          activityReads.push({ by: login, ...params })
          const pull = pulls.find((item) => params.ref === `refs/heads/${item.head.ref}`)
          if (!pull) return { data: [] }
          if (pull.activities instanceof Error) throw pull.activities
          return { data: pull.activities.slice(0, params.per_page) }
        },
        getCombinedStatusForRef: async ({ ref }) => ({ data: byHead(ref).combinedStatus }),
        // pastCommits holds commits that a force push has removed from the PR.
        getCommit: async ({ ref }) => {
          const commit = pulls.flatMap((p) => [...p.commits, ...(p.pastCommits ?? [])]).find((c) => c.sha === ref)
          if (commit instanceof Error) throw commit
          if (!commit) throw Object.assign(new Error(`No commit found for SHA: ${ref}`), { status: 422 })
          return { data: commit }
        },
      },
      checks: {
        listForRef: async ({ ref }) => {
          // pastCheckRuns holds the checks of an earlier head, keyed by SHA.
          const runs = pulls.find((p) => p.head.sha === ref)?.checkRuns ?? pulls.map((p) => p.pastCheckRuns?.[ref]).find(Boolean) ?? noChecks.checkRuns
          return { data: { total_count: runs.length, check_runs: runs } }
        },
      },
      actions: {
        listWorkflowRunsForRepo: async ({ head_sha }) => ({ data: { workflow_runs: byHead(head_sha).workflowRuns } }),
        listWorkflowRuns: async ({ workflow_id, created }) => ({
          data: {
            workflow_runs: pulls
              .flatMap((p) => p.validationRuns ?? [])
              .filter((run) => workflow_id === 'dependency-validation.yaml' && run.created_at >= created.replace(/^>=/, '')),
          },
        }),
        createWorkflowDispatch: async (params) => {
          writes.dispatches.push({ by: login, ...params })
          return { data: {} }
        },
      },
      pulls: {
        // listedAs holds fields that were out of date when the PR was listed.
        list: async ({ base }) => ({
          data: pulls
            .filter((p) => p.state === 'open')
            .map((p) => (p.listedAs ? { ...p, ...p.listedAs } : p))
            .filter((p) => !base || p.base.ref === base),
        }),
        // readsAs holds fields for the next reads, for example before GitHub
        // has computed mergeability.
        get: async ({ pull_number }) => {
          const next = pr(pull_number).readsAs?.shift()
          return { data: next ? { ...pr(pull_number), ...next } : pr(pull_number) }
        },
        listCommits: async ({ pull_number }) => ({ data: pr(pull_number).commits }),
        listFiles: async ({ pull_number }) => ({ data: pr(pull_number).files }),
        listReviews: async ({ pull_number }) => ({ data: [...pr(pull_number).reviews] }),
        getReview: async ({ pull_number, review_id }) => ({
          data: pr(pull_number).reviews.find((r) => r.id === review_id),
        }),
        listCommentsForReview: async ({ pull_number, review_id }) => ({
          data: pr(pull_number).reviews.find((r) => r.id === review_id).comments ?? [],
        }),
        createReview: async ({ pull_number, event, commit_id }) => {
          writes.approvals.push({ by: login, number: pull_number, event, commit_id })
          const review = { id: reviewId++, user: { login }, state: 'APPROVED', commit_id }
          pr(pull_number).reviews.push(review)
          onApprove?.(pr(pull_number))
          return { data: review }
        },
        dismissReview: async ({ pull_number, review_id }) => {
          if (failDismissal === true || failDismissal === review_id) {
            throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 })
          }
          writes.dismissals.push({ by: login, number: pull_number, review_id })
          pr(pull_number).reviews.find((r) => r.id === review_id).state = 'DISMISSED'
          return { data: {} }
        },
        requestReviewers: async ({ pull_number, reviewers }) => {
          if (failReviewRequest === pull_number) {
            throw Object.assign(new Error('Reviews may only be requested from collaborators'), { status: 422 })
          }
          writes.reviewRequests.push({ by: login, number: pull_number, reviewers })
          return { data: {} }
        },
      },
    },
  })

  return { writes, activityReads, actions: client(ACTIONS), app: client(APP) }
}

function fakeCore() {
  const core = { outputs: {}, warnings: [], logs: [], failures: [] }
  core.info = (message) => core.logs.push(message)
  core.warning = (message) => core.warnings.push(message)
  core.setFailed = (message) => core.failures.push(message)
  core.setOutput = (name, value) => {
    core.outputs[name] = value
  }
  return core
}

const scheduled = { repo: { owner: 'navikt', repo: 'app' }, eventName: 'schedule' }

async function find(pulls, { now = TUESDAY, context = scheduled, ...options } = {}) {
  const fake = fakeGitHub({ pulls, ...options })
  const core = fakeCore()
  await findMergeCandidates({ expectedSlug: 'sample-team-merge', github: fake.actions, context, core, now })
  return { writes: fake.writes, core, candidates: JSON.parse(core.outputs.candidates) }
}

const ownerRule = { type: 'PULL_REQUEST', repositoryRuleset: { enforcement: 'ACTIVE' },
  parameters: { requireCodeOwnerReview: true } }
const awaitingOwner = { reviewDecision: 'REVIEW_REQUIRED', rules: [ownerRule], ownerRequests: [{ asCodeOwner: true }] }

describe('findMergeCandidates', () => {
  it('waits for a required code owner in preview and before giving the App a candidate', async () => {
    const pull = dependabotPr(awaitingOwner)
    const fake = fakeGitHub({ pulls: [pull] })
    const core = fakeCore()
    assert.deepEqual(await findMergeCandidates({ github: fake.actions, context: scheduled, core, preview: true }), [])
    assert.deepEqual((await find([pull])).candidates, [])
    assert.deepEqual(fake.writes.approvals, [])
    assert.deepEqual(fake.writes.enqueues, [])
  })

  it('does not turn an optional request, an inactive rule or a completed review into a requirement', async () => {
    for (const override of [
      { rules: [{ ...ownerRule, parameters: { requireCodeOwnerReview: false } }] },
      { rules: [{ ...ownerRule, repositoryRuleset: { enforcement: 'EVALUATE' } }] },
      { rules: [{ ...ownerRule, parameters: null, repositoryRuleset: { enforcement: 'DISABLED' } }] },
      { ownerRequests: [{ asCodeOwner: false }] }, { reviewDecision: 'APPROVED' },
    ]) {
      assert.equal((await find([dependabotPr({ ...awaitingOwner, ...override })])).candidates.length, 1)
    }
  })

  it('does not approve with missing or truncated code owner requirements', async () => {
    for (const override of [{ moreRules: true }, { moreRequests: true }, { ownerRequests: [{}] },
      { reviewDecision: 'CHANGES_REQUESTED' },
      { rules: [{ ...ownerRule, repositoryRuleset: { enforcement: 'UNKNOWN' } }] },
      { rules: [{ ...ownerRule, parameters: null }] }]) {
      const { candidates } = await find([dependabotPr({ ...awaitingOwner, ownerRequests: [], ...override })])
      assert.deepEqual(candidates, [])
    }
  })

  it('gives GitHub one shared pause in preview and rechecks only undecided PRs', async () => {
    const pending = { mergeable: null }
    const pulls = [
      dependabotPr({ readsAs: [pending] }),
      dependabotPr({ number: 2, mergeable: null }),
      dependabotPr({ number: 3, mergeable: false }),
      dependabotPr({ number: 4, draft: true, mergeable: null }),
    ]
    const fake = fakeGitHub({ pulls })
    const reads = []
    const pauses = []
    const get = fake.actions.rest.pulls.get
    fake.actions.rest.pulls.get = args => { reads.push(args.pull_number); return get(args) }
    const candidates = await findMergeCandidates({ github: fake.actions, context: scheduled,
      core: fakeCore(), preview: true, wait: async ms => pauses.push(ms) })
    assert.deepEqual(candidates, [{ number: 1, headSha: HEAD }])
    assert.deepEqual(reads, [1, 2, 3, 4, 1, 2])
    assert.deepEqual(pauses, [3000])
    assert.deepEqual(Object.values(fake.writes).flat(), [])
  })

  it('never reports a replaced head or a newly rejected PR after waiting', async () => {
    for (const change of [
      pull => { pull.head = { ...pull.head, sha: 'b'.repeat(40) } },
      pull => { pull.reviews.push({ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED' }) },
    ]) {
      const pull = dependabotPr({ readsAs: [{ mergeable: null }] })
      const fake = fakeGitHub({ pulls: [pull] })
      const core = fakeCore()
      const candidates = await findMergeCandidates({ github: fake.actions, context: scheduled, core,
        preview: true, wait: async () => change(pull) })
      assert.deepEqual(candidates, [])
      assert.match(core.logs.at(-1), /head commit changed|reviewer has requested changes/)
      assert.deepEqual(Object.values(fake.writes).flat(), [])
    }
  })

  it('does not wait or promote an unknown merge status in live mode', async () => {
    const pull = dependabotPr({ readsAs: [{ mergeable: null }] })
    const fake = fakeGitHub({ pulls: [pull] })
    const core = fakeCore()
    const candidates = await findMergeCandidates({ github: fake.actions, context: scheduled, core,
      now: TUESDAY, expectedSlug: 'sample-team-merge', wait: async () => assert.fail('unexpected retry') })
    assert.deepEqual(candidates, [])
    assert.deepEqual(core.warnings, [])
    assert.deepEqual(Object.values(fake.writes).flat(), [])
  })

  it('previews eligible PRs without credentials and never dismisses stale approvals', async () => {
    const fake = fakeGitHub({ pulls: [dependabotPr({ reviews: [
      { id: 19, state: 'APPROVED', user: { login: APP }, commit_id: 'b'.repeat(40) },
    ] })] })
    const args = { github: fake.actions, context: scheduled, core: fakeCore(), now: TUESDAY }
    await assert.rejects(findMergeCandidates(args), /APP_SLUG/)
    const result = await findMergeCandidates({ ...args, preview: true })
    assert.deepEqual(result, [{ number: 1, headSha: HEAD }])
    assert.deepEqual(Object.values(fake.writes).flat(), [])
  })

  it('selects an eligible update with its head commit, without approving it', async () => {
    const { writes, candidates } = await find([dependabotPr()])
    assert.deepEqual(candidates, [{ number: 1, headSha: HEAD }])
    assert.deepEqual(writes.approvals, [])
  })

  for (const type of ['push', 'force_push']) {
    it(`selects a head updated by a Dependabot ${type}`, async () => {
      const pull = dependabotPr()
      pull.activities[0].activity_type = type
      const { candidates } = await find([pull])
      assert.deepEqual(candidates, [{ number: 1, headSha: HEAD }])
    })
  }

  const [creation] = dependabotPr().activities
  const invalidActivities = [
    ['a newer push by another actor', [{ ...creation, activity_type: 'push', actor: { login: 'maintainer' } }, creation]],
    ['an unknown actor', [{ ...creation, actor: null }]],
    ['an update to a different commit', [{ ...creation, after: 'b'.repeat(40) }]],
    ['an update to a different ref', [{ ...creation, ref: 'refs/heads/main' }]],
    ['a branch deletion', [{ ...creation, activity_type: 'branch_deletion' }]],
    ['a merge on the branch', [{ ...creation, activity_type: 'pr_merge' }]],
    ['an unknown activity type', [{ ...creation, activity_type: 'other' }]],
    ['no activity', []],
    ['an unavailable activity log', new Error('Activity unavailable')],
  ]
  for (const [name, activities] of invalidActivities) {
    it(`does not select a PR with ${name}`, async () => {
      const { candidates } = await find([dependabotPr({ activities })])
      assert.deepEqual(candidates, [])
    })
  }

  const extraCommit = { ...dependabotPr().commits[0], sha: 'b'.repeat(40) }
  const actionsBranch = { ...dependabotPr().head, ref: 'dependabot/github_actions/actions/checkout-6.0.0' }
  const notSelected = [
    ['a semver-major update', { updateType: MAJOR }],
    ['a patch without files', { files: [] }],
    ['a patch with a partial list of files', { changed_files: 2 }],
    ['a generated workflow under another ecosystem', { files: [{ filename: '.github/workflows/manual.lock.yaml' }] }],
    ['a patch that moves a generated workflow', { files: [{ filename: 'index.js', previous_filename: '.github/workflows/manual.lock.yml' }] }],
    ['an Actions patch with non-workflow changes', { head: actionsBranch, files: [{ filename: 'package.json' }] }],
    ['a patch to a generated workflow', { updateType: PATCH, head: actionsBranch, files: [{ filename: '.github/workflows/agent.lock.yml' }] }],
    ['a semver-major GitHub Actions update', { updateType: MAJOR, head: actionsBranch }],
    ['a draft', { draft: true }],
    ['a PR with native auto-merge enabled', { auto_merge: { enabled_at: '2026-12-10' } }],
    ['an extra commit', { commits: [...dependabotPr().commits, extraCommit] }],
    ['a PR from a fork', { head: { ...dependabotPr().head, repo: { full_name: 'someone/app' } } }],
    ['a PR opened by someone else', { user: { login: 'someone' } }],
    ['a merge conflict', { mergeable: false }],
    ['a PR whose mergeability GitHub has not computed', { mergeable: null }],
    ['a PR that is already in the merge queue', { isInMergeQueue: true }],
    ['a PR whose default branch has no merge queue', { isMergeQueueEnabled: false }],
    ['a failed check', { checkRuns: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }],
    ['a PR without a required check', { rollupContexts: [{ ...dependabotPr().rollupContexts[0], isRequired: false }] }],
    ['a requested change', { reviews: [{ id: 1, user: { login: 'someone' }, state: 'CHANGES_REQUESTED', commit_id: HEAD }] }],
  ]
  for (const [name, overrides] of notSelected) {
    it(`does not select ${name}`, async () => {
      const { core, candidates } = await find([dependabotPr(overrides)])
      assert.deepEqual(candidates, [])
      assert.deepEqual(core.warnings, [])
    })
  }

  // Such an update has no update type, and a repository can rename Dependabot branches.
  const actionCommitFiles = [
    ['changes only workflows and action manifests', ACTION_MANIFESTS, true],
    ['also changes another file', [...ACTION_MANIFESTS, { filename: 'package.json' }], false],
    ['renames another file to a workflow', [{ filename: '.github/workflows/build.yaml', previous_filename: 'build.sh' }], false],
    ['changes more files than GitHub lists', Array(3000).fill(ACTION_MANIFESTS[0]), false],
  ]
  for (const [name, files, expected] of actionCommitFiles) {
    it(`${expected ? 'selects' : 'does not select'} a GitHub Actions commit update that ${name}`, async () => {
      const { candidates } = await find([dependabotPr(actionCommitUpdate(files))])
      assert.deepEqual(candidates, expected ? [{ number: 1, headSha: HEAD }] : [])
    })
  }

  it('does not select a PR on a scheduled run outside the merge window', async () => {
    const { candidates } = await find([dependabotPr()], { now: SATURDAY })
    assert.deepEqual(candidates, [])
  })

  it('only a preview can inspect candidates outside business hours', async () => {
    const context = { ...scheduled, eventName: 'workflow_dispatch' }
    const pull = dependabotPr()
    assert.deepEqual((await find([pull], { now: SATURDAY, context })).candidates, [])
    const fake = fakeGitHub({ pulls: [pull] })
    assert.equal((await findMergeCandidates({ github: fake.actions, context, core: fakeCore(), preview: true, now: SATURDAY })).length, 1)
  })

  const other = 'c'.repeat(40)
  const moved = 'd'.repeat(40)
  const wasRemoved = 'removed from the merge queue'
  const unknown = 'does not tell which commit was added'
  const queueHistories = [
    ['left the merge queue at its head', [forcePush(other, HEAD), added, removed], wasRemoved],
    ['entered the merge queue before any force push', [added, removed], wasRemoved],
    ['left the merge queue without an addition in the timeline', [removed], wasRemoved],
    ['brought a removed head back by force push', [added, removed, forcePush(HEAD, other), forcePush(other, HEAD)], wasRemoved],
    ['was still in the merge queue when its head was force-pushed', [forcePush(other, moved), added, forcePush(moved, HEAD)], wasRemoved],
    ['entered the merge queue at a head GitHub does not name', [added, removed, forcePush(null, HEAD)], unknown],
    ['entered the merge queue after a force push to a head GitHub does not name', [forcePush(other, null), added, removed, forcePush(moved, HEAD)], unknown],
    [
      'moved its head without force after it entered the merge queue',
      [forcePush(other, moved), added, removed, forcePush(HEAD, other), forcePush(other, HEAD)],
      unknown,
    ],
    ['moved its head without force after it last entered the merge queue', [forcePush(other, moved), added, removed], unknown],
    ['has a new head after it left the merge queue', [added, removed, forcePush(other, HEAD)], null],
    ['has a new head after an old head entered the merge queue twice', [forcePush(other, moved), added, removed, added, removed, forcePush(moved, HEAD)], null],
  ]
  for (const [name, queueEvents, reason] of queueHistories) {
    const outcome = reason ? `does not select it because it was ${reason === unknown ? 'unknown' : 'removed'}` : 'selects it'
    it(`${outcome} when a PR ${name}`, async () => {
      const { core, candidates } = await find([dependabotPr({ queueEvents })])
      if (!reason) return assert.deepEqual(candidates, [{ number: 1, headSha: HEAD }])
      assert.deepEqual(candidates, [])
      assert.ok(core.logs.some((log) => log.includes(reason)), core.logs.join('\n'))
    })
  }

  it('withdraws the App approval when the same commit was removed from the queue', async () => {
    const reviews = [
      { id: 4, user: { login: 'maintainer' }, state: 'APPROVED', commit_id: HEAD },
      { id: 5, user: { login: APP }, state: 'APPROVED', commit_id: HEAD },
    ]
    const { writes, candidates } = await find([dependabotPr({ queueEvents: [added, removed], reviews })])
    assert.deepEqual(candidates, [])
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 5 }])
  })

  it('does not select a PR with more merge queue events than one page', async () => {
    const { core, candidates } = await find([dependabotPr({ queueEvents: [forcePush(other, HEAD)], moreQueueEvents: true })])
    assert.deepEqual(candidates, [])
    assert.ok(core.logs.some((log) => log.includes('more than 100 merge queue')))
  })

  it('skips a PR that was listed on the default branch but now targets another', async () => {
    const approval = { id: 5, user: { login: APP }, state: 'APPROVED', commit_id: HEAD }
    const release = { ref: 'release', repo: { full_name: 'navikt/app', default_branch: 'main' } }
    const main = dependabotPr().base
    const pull = dependabotPr({ updateType: MAJOR, base: release, reviews: [approval], listedAs: { base: main } })
    const { writes, candidates } = await find([pull])
    assert.deepEqual(candidates, [])
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 5 }])
  })

  it('dismisses every App approval on a PR that no longer targets the default branch, and skips it', async () => {
    const approval = (id) => ({ id, user: { login: APP }, state: 'APPROVED', commit_id: HEAD })
    const human = { id: 6, user: { login: 'someone' }, state: 'APPROVED', commit_id: HEAD }
    const base = { ref: 'release', repo: { full_name: 'navikt/app', default_branch: 'main' } }
    const reviews = [approval(5), human, approval(8)]
    const { writes, candidates } = await find([dependabotPr({ updateType: MAJOR, base, reviews })])
    assert.deepEqual(candidates, [])
    assert.deepEqual(writes.dismissals, [
      { by: ACTIONS, number: 1, review_id: 5 },
      { by: ACTIONS, number: 1, review_id: 8 },
    ])
  })

  it('keeps an App approval when the PR targets the default branch again after it was listed', async () => {
    const approval = { id: 5, user: { login: APP }, state: 'APPROVED', commit_id: HEAD }
    const release = { ref: 'release', repo: { full_name: 'navikt/app', default_branch: 'main' } }
    const { writes } = await find([dependabotPr({ reviews: [approval], listedAs: { base: release } })])
    assert.deepEqual(writes.dismissals, [])
  })

  const staleApproval = { id: 7, user: { login: APP }, state: 'APPROVED', commit_id: 'e'.repeat(40) }

  it('dismisses an earlier App approval of a commit that is no longer the head', async () => {
    const { writes } = await find([dependabotPr({ updateType: MAJOR, reviews: [{ ...staleApproval }] })])
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 7 }])
  })

  it('does not select a PR when it cannot dismiss a stale App approval', async () => {
    const { core, candidates } = await find([dependabotPr({ reviews: [{ ...staleApproval }] })], {
      failDismissal: true,
    })
    assert.deepEqual(candidates, [])
    assert.equal(core.warnings.length, 1)
  })
})

describe('approveAndMerge', () => {
  const candidate = [{ number: 1, headSha: HEAD }]

  async function run(pulls, candidates, { appSlug = 'sample-team-merge', context = scheduled, getTime = () => TUESDAY, ...options } = {}) {
    const fake = fakeGitHub({ pulls, ...options })
    const core = fakeCore()
    await approveAndMerge({ expectedSlug: 'sample-team-merge', github: fake.actions, appGithub: fake.app, appSlug, context, core, candidates, getTime })
    return { writes: fake.writes, core }
  }

  it('rechecks a code owner requirement added after selection before approving', async () => {
    const { writes, core } = await run([dependabotPr(awaitingOwner)], candidate)
    assert.deepEqual(writes.approvals, [])
    assert.deepEqual(writes.enqueues, [])
    assert.match(core.warnings.join('\n'), /waiting for required code owner review/)
  })

  it('approves the head commit as the App and adds it to the merge queue', async () => {
    const { writes, core } = await run([dependabotPr()], candidate)
    assert.deepEqual(writes.approvals, [{ by: APP, number: 1, event: 'APPROVE', commit_id: HEAD }])
    assert.deepEqual(writes.enqueues, [{ by: APP, pullRequestId: 'PR_1', expectedHeadOid: HEAD }])
    assert.ok(core.logs.includes(`PR #1: requesting merge queue entry for commit ${HEAD} as ${APP}`))
  })

  it('withdraws an approval when GitHub saved it but the response was lost', async () => {
    const onApprove = () => { throw new Error('request timed out') }
    const { writes, core } = await run([dependabotPr()], candidate, { onApprove })
    assert.equal(core.failures.length, 1)
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 100 }])
    assert.deepEqual(writes.enqueues, [])
  })

  it('does not approve again when the App has already approved the head commit', async () => {
    const approval = { id: 5, user: { login: APP }, state: 'APPROVED', commit_id: HEAD }
    const { writes } = await run([dependabotPr({ reviews: [approval] })], candidate)
    assert.deepEqual(writes.approvals, [])
    assert.equal(writes.enqueues.length, 1)
  })

  it('dismisses all existing App approvals of the current head when GitHub refuses the queue entry', async () => {
    const approval = (id, login) => ({ id, user: { login }, state: 'APPROVED', commit_id: HEAD })
    const humanApproval = approval(6, 'maintainer')
    const pull = dependabotPr({ reviews: [approval(5, APP), humanApproval, approval(7, APP)] })
    const { writes, core } = await run([pull], candidate, { failEnqueue: true })
    assert.deepEqual(writes.approvals, [])
    assert.deepEqual(writes.enqueues, [])
    assert.deepEqual(writes.dismissals, [
      { by: ACTIONS, number: 1, review_id: 5 },
      { by: ACTIONS, number: 1, review_id: 7 },
    ])
    assert.equal(humanApproval.state, 'APPROVED')
    assert.match(core.warnings.join('\n'), /cannot enter the merge queue/)
  })

  it('continues withdrawing App approvals when GitHub refuses one dismissal', async () => {
    const reviews = [5, 7].map((id) => ({ id, user: { login: APP }, state: 'APPROVED', commit_id: HEAD }))
    const { writes, core } = await run([dependabotPr({ reviews })], candidate, { failEnqueue: true, failDismissal: 5 })
    assert.match(core.warnings.join('\n'), /could not dismiss approval 5/)
    assert.match(core.failures.join('\n'), /could not be withdrawn/)
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 7 }])
  })

  it('stops approval when the window closes after selection, even on a manual run', async () => {
    for (const eventName of ['schedule', 'workflow_dispatch']) {
      const context = { ...scheduled, eventName }
      const { writes } = await run([dependabotPr()], candidate, { context, getTime: () => SATURDAY })
      assert.deepEqual(writes.approvals, [])
    }
  })

  it('withdraws the approval when the window closes before the queue request', async () => {
    const times = [TUESDAY, new Date('2026-11-24T15:00:00Z')]
    const { writes } = await run([dependabotPr()], candidate, { getTime: () => times.shift() })
    assert.equal(writes.approvals.length, 1)
    assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 100 }])
    assert.deepEqual(writes.enqueues, [])
  })

  for (const [name, overrides] of [
    ['a PR opened by a maintainer', { user: { login: 'maintainer' } }],
    ['a major npm update', { updateType: MAJOR }],
  ]) {
    it(`rejects a well-formed candidate for ${name} before requesting a merge`, async () => {
      const { writes, core } = await run([dependabotPr(overrides)], candidate)
      assert.deepEqual(writes.approvals, [])
      assert.deepEqual(writes.enqueues, [])
      assert.equal(core.logs.some((line) => line.includes('requesting merge queue entry')), false)
    })
  }

  const changedSinceFind = [
    ['the head changed', { sha: 'b'.repeat(40) }, 'the head commit changed'],
    ['the PR was closed', { state: 'closed' }, 'the PR is not open'],
    ['the PR became a draft', { draft: true }, 'the PR is a draft'],
    [
      'the base branch changed',
      { base: { ref: 'release', repo: { full_name: 'navikt/app', default_branch: 'main' } } },
      'the PR does not target the default branch',
    ],
    [
      'the PR got another commit below the head',
      { commits: [{ ...dependabotPr().commits[0], sha: 'b'.repeat(40) }, ...dependabotPr().commits] },
      'the PR has 2 commits, expected 1',
    ],
    ['a check failed', { checkRuns: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }, 'concluded failure'],
    ['a reviewer requested changes', { reviews: [{ id: 1, user: { login: 'someone' }, state: 'CHANGES_REQUESTED' }] }, 'requested changes'],
    ['the PR left the merge queue', { queueEvents: [added, removed] }, 'removed from the merge queue'],
    ['the merge queue was turned off', { isMergeQueueEnabled: false }, 'has no merge queue'],
  ]
  for (const [name, overrides, reason] of changedSinceFind) {
    it(`neither approves nor merges when ${name} after the PR was selected`, async () => {
      const { writes, core } = await run([dependabotPr(overrides)], candidate)
      assert.deepEqual(writes.approvals, [])
      assert.deepEqual(writes.enqueues, [])
      assert.equal(core.warnings.length, 1)
      assert.match(core.warnings[0], new RegExp(`not merged: .*${reason}`))
    })
  }

  const mergeFailures = [
    ['GitHub refuses the queue entry', { failEnqueue: true }, 'cannot enter the merge queue'],
    ['a review blocks the PR during approval', { onApprove: (pr) => (pr.reviewDecision = 'CHANGES_REQUESTED') }, 'a reviewer has requested changes'],
    ['GitHub auto-merge was enabled during approval', { onApprove: (pr) => (pr.auto_merge = {}) }, 'auto-merge is already enabled'],
    ['GitHub returns no queue entry', { missingQueueEntry: true }, 'did not confirm the merge queue entry'],
    ['the head moves during the approval', { onApprove: (pr) => (pr.head = { ...pr.head, sha: 'd'.repeat(40) }) }, 'the head changed after approval'],
    ['it cannot tell whether the branch has a merge queue', { failMergeQueueLookup: true }, 'GraphQL is unavailable'],
    ['the merge queue is turned off during the approval', { onApprove: (pr) => (pr.isMergeQueueEnabled = false) }, 'has no merge queue'],
    [
      'the PR enters and leaves the merge queue during the approval',
      { onApprove: (pr) => pr.queueEvents.push(added, removed) },
      'removed from the merge queue',
    ],
  ]
  for (const [name, options, reason] of mergeFailures) {
    it(`dismisses its new approval when ${name}`, async () => {
      const { writes, core } = await run([dependabotPr()], candidate, options)
      assert.deepEqual(writes.enqueues, [])
      assert.deepEqual(writes.dismissals, [{ by: ACTIONS, number: 1, review_id: 100 }])
      assert.equal(core.warnings.length, 1)
      assert.match(core.warnings[0], new RegExp(`not merged: .*${reason}`))
      const requestedQueueEntry = core.logs.includes(`PR #1: requesting merge queue entry for commit ${HEAD} as ${APP}`)
      assert.equal(requestedQueueEntry, Boolean(options.failEnqueue || options.missingQueueEntry))
    })
  }

  it('keeps its approval and does not enqueue again when the PR enters the merge queue during the run', async () => {
    const onApprove = (pr) => (pr.isInMergeQueue = true)
    const { writes } = await run([dependabotPr()], candidate, { onApprove })
    assert.equal(writes.approvals.length, 1)
    assert.deepEqual(writes.enqueues, [])
    assert.deepEqual(writes.dismissals, [])
  })

  it('fails on a list that is not an array', async () => {
    const { writes, core } = await run([dependabotPr()], { number: 1, headSha: HEAD })
    assert.deepEqual(writes.approvals, [])
    assert.equal(core.failures.length, 1)
  })

  const invalid = [
    ['an entry without a full SHA', { number: 1, headSha: 'abc' }],
    ['an entry without a number', { number: '1', headSha: HEAD }],
  ]
  for (const [name, entry] of invalid) {
    it(`skips ${name}`, async () => {
      const { writes, core } = await run([dependabotPr()], [entry])
      assert.deepEqual(writes.approvals, [])
      assert.deepEqual(writes.enqueues, [])
      assert.deepEqual(core.warnings, [`Skipped an invalid candidate: ${JSON.stringify(entry)}`])
    })
  }

  it('fails when the App token belongs to another App', async () => {
    const { writes, core } = await run([dependabotPr()], candidate, { appSlug: 'another-app' })
    assert.deepEqual(writes.approvals, [])
    assert.equal(core.failures.length, 1)
  })

  it('checks the latest activity on the exact branch in both steps and merges the selected head', async () => {
    const pull = dependabotPr()
    const fake = fakeGitHub({ pulls: [pull] })
    const core = fakeCore()
    const expectedRead = { by: ACTIONS, owner: 'navikt', repo: 'app', ref: `refs/heads/${pull.head.ref}`, direction: 'desc', per_page: 1 }
    await findMergeCandidates({ expectedSlug: 'sample-team-merge', github: fake.actions, context: scheduled, core, now: TUESDAY })
    const candidates = JSON.parse(core.outputs.candidates)
    assert.deepEqual(fake.activityReads, [expectedRead])
    await approveAndMerge({
      github: fake.actions,
      appGithub: fake.app,
      expectedSlug: 'sample-team-merge',
      appSlug: 'sample-team-merge',
      context: scheduled,
      core,
      candidates,
      getTime: () => TUESDAY,
    })
    assert.deepEqual(fake.activityReads, [expectedRead, expectedRead])
    assert.deepEqual(fake.writes.enqueues, [{ by: APP, pullRequestId: 'PR_1', expectedHeadOid: HEAD }])
  })

  it('withholds approval when the same SHA returns to the branch through another actor after selection', async () => {
    const pull = dependabotPr()
    const fake = fakeGitHub({ pulls: [pull] })
    const core = fakeCore()
    const candidates = await findMergeCandidates({ expectedSlug: 'sample-team-merge', github: fake.actions, context: scheduled, core, now: TUESDAY })
    assert.deepEqual(candidates, [{ number: 1, headSha: HEAD }])
    pull.activities.unshift({ ...pull.activities[0], activity_type: 'force_push', actor: { login: 'maintainer' } })
    await approveAndMerge({
      github: fake.actions,
      appGithub: fake.app,
      expectedSlug: 'sample-team-merge',
      appSlug: 'sample-team-merge',
      context: scheduled,
      core,
      candidates,
      getTime: () => TUESDAY,
    })
    assert.deepEqual(fake.writes.approvals, [])
    assert.deepEqual(fake.writes.enqueues, [])
  })
})

describe('selectDependenatorCandidate', () => {
  const { selectDependenatorCandidate } = require('./automerge')
  const COPILOT = 'copilot-pull-request-reviewer[bot]'
  const OLDER = 'e'.repeat(40)
  const review = ({ id = 7, commitId = HEAD, state = 'COMMENTED' } = {}) => ({
    id,
    user: { login: COPILOT },
    state,
    commit_id: commitId,
  })
  const major = (overrides) => dependabotPr({ updateType: MAJOR, ...overrides })
  // A PR that Dependenator has labelled, with the marker that finalize adds to
  // the analysis comment. Comments by others with the marker do not count.
  const analysed = (sha, overrides = {}) =>
    major({
      labels: [{ name: 'dependenator' }],
      issueComments: [
        { user: { login: ACTIONS }, body: `### Analyse\n<!-- dependenator-head ${sha} -->` },
        { user: { login: 'someone' }, body: `<!-- dependenator-head ${'f'.repeat(40)} -->` },
      ],
      ...overrides,
    })
  const red = { checkRuns: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }
  const earlierCommit = (version, extra = {}) => ({
    sha: OLDER,
    author: { login: 'dependabot[bot]' },
    commit: { message: dependabotMessage({ name: 'left-pad', version, updateType: MAJOR }) },
    ...extra,
  })

  async function select(pulls, { requested = '1', instruction = '', context = scheduled, now, allowQueue = true, ...options } = {}) {
    const fake = fakeGitHub({ pulls, ...options })
    const core = fakeCore()
    const pauses = []
    await selectDependenatorCandidate({
      github: fake.actions,
      context,
      core,
      requested,
      instruction,
      allowQueue,
      defaultBranch: 'main',
      workflowFile: 'dependenator.lock.yml',
      wait: async (ms) => pauses.push(ms),
      ...(now && { now }),
    })
    return { writes: fake.writes, core, pauses }
  }

  // Fixed texts: the trigger goes into the agent's prompt.
  const humanTrigger = 'oppdateringen krever menneskelig vurdering'
  const redTrigger = 'CI feilet på head-commiten'
  const qualifying = [
    ['a major update without a review', major(), humanTrigger, ''],
    ['a major update with a Copilot review', major({ reviews: [review()] }), humanTrigger, '7'],
    [
      'a major update that Copilot reviewed before a rebase',
      major({ reviews: [review({ commitId: OLDER })], pastCommits: [earlierCommit('1.0.1')] }),
      humanTrigger,
      '7',
    ],
    ['the newest of several reviews', major({ reviews: [review(), review({ id: 8 })] }), humanTrigger, '8'],
    [
      'a major update with a review of an earlier version',
      major({ reviews: [review({ commitId: OLDER })], pastCommits: [earlierCommit('1.0.0')] }),
      humanTrigger,
      '',
    ],
    ['a major update with only a pending review', major({ reviews: [review({ state: 'PENDING' })] }), humanTrigger, ''],
    ['an update without Dependabot metadata', dependabotPr({ message: 'Bump left-pad from 1.0.0 to 2.0.0' }), humanTrigger, ''],
    [
      'a major update with a review of a commit that no longer exists',
      major({ reviews: [review({ commitId: OLDER })] }),
      humanTrigger,
      '',
    ],
    ['a patch with green checks but a failing status', dependabotPr({ combinedStatus: { total_count: 1, state: 'failure' } }), redTrigger, ''],
    ['a patch with a failed workflow', dependabotPr({ workflowRuns: [{ status: 'completed', conclusion: 'failure' }] }), redTrigger, ''],
    ['a patch update with red CI', dependabotPr(red), redTrigger, ''],
    ['a major update with red CI', major(red), redTrigger, ''],
    ['a major update with red CI and a Copilot review', major({ ...red, reviews: [review()] }), redTrigger, '7'],
    [
      'an analysed PR that Dependabot moved to another version',
      analysed(OLDER, { pastCommits: [earlierCommit('1.0.0')] }),
      humanTrigger,
      '',
    ],
    ['an analysed PR whose analysed commit no longer exists', analysed(OLDER), humanTrigger, ''],
    [
      'an analysed PR where a newer bot comment quotes the head marker after text on the last line',
      analysed(OLDER, {
        pastCommits: [earlierCommit('1.0.0')],
        issueComments: [
          { user: { login: ACTIONS }, body: `### Analyse\n\n<!-- dependenator-head ${OLDER} -->` },
          { user: { login: ACTIONS }, body: `Sitat: <!-- dependenator-head ${HEAD} -->` },
        ],
      }),
      humanTrigger,
      '',
    ],
  ]
  for (const [name, pull, trigger, reviewId] of qualifying) {
    it(`selects ${name}`, async () => {
      const { core } = await select([pull])
      assert.deepEqual(core.outputs, {
        pr_number: '1',
        head_ref: pull.head.ref,
        head_sha: HEAD,
        trigger,
        review_id: reviewId,
      })
      assert.deepEqual(core.failures, [])
    })
  }

  const skipped = [
    ['an unsigned major update', major({ commits: [{ ...major().commits[0], commit: { verification: { verified: false } } }] })],
    ['a major update restored by someone else', major({ activities: [{ ...major().activities[0], actor: { login: 'maintainer' } }] })],
    ['a major update with no activity evidence', major({ activities: [] })],
    ['a patch update that qualifies for automerge', dependabotPr()],
    ['a minor update that qualifies for automerge', dependabotPr({ updateType: MINOR })],
    ['a GitHub Actions update to a new commit', dependabotPr(actionCommitUpdate(ACTION_MANIFESTS))],
    [
      'a maintainer commit on top',
      major({
        ...red,
        commits: [...major().commits, { sha: OLDER, author: { login: 'maintainer' }, commit: { message: 'Fix' } }],
      }),
    ],
    ['a PR with the label dependenator', major({ ...red, labels: [{ name: 'dependenator' }] })],
    ['an analysed PR whose head is unchanged', analysed(HEAD)],
    ['an analysed PR that Dependabot rebased with the same update', analysed(OLDER, { pastCommits: [earlierCommit('1.0.1')] })],
    [
      'an analysed PR whose only marker is not on the last line',
      analysed(HEAD, {
        issueComments: [{ user: { login: ACTIONS }, body: `<!-- dependenator-head ${OLDER} -->\nTekst etter` }],
        pastCommits: [earlierCommit('1.0.0')],
      }),
    ],
    [
      'an analysed PR whose comment also quotes a marker for another commit',
      analysed(HEAD, { issueComments: [{ user: { login: ACTIONS }, body: `Se <!-- dependenator-head ${OLDER} --> her\n\n<!-- dependenator-head ${HEAD} -->` }] }),
    ],
    ['a draft', major({ ...red, draft: true })],
    ['a PR opened by someone else', major({ ...red, user: { login: 'someone' } })],
    ['a PR from a fork', major({ ...red, head: { ...major().head, repo: { full_name: 'someone/app' } } })],
    ['a PR on another base', major({ ...red, base: { ...major().base, ref: 'release' } })],
    ['a closed PR', major({ ...red, state: 'closed' })],
    ['a PR with an unexpected branch name', major({ ...red, head: { ...major().head, ref: 'dependabot/npm/$(id)' } })],
  ]
  for (const [name, pull] of skipped) {
    it(`skips ${name}`, async () => {
      const { core, writes } = await select([pull])
      assert.deepEqual(core.outputs, {})
      assert.deepEqual(writes.dispatches, [])
      assert.deepEqual(core.failures, [])
    })
  }
  // Dependabot rebases between the two reads: the PR shows a new head, and the
  // commit list still shows the old commit.
  it('skips a PR whose head is not in the commit list', async () => {
    const moved = 'd'.repeat(40)
    const pull = major({ ...red, reviews: [review({ commitId: moved })] })
    const { core, writes } = await select([{ ...pull, head: { ...pull.head, sha: moved } }])
    assert.deepEqual(core.outputs, {})
    assert.deepEqual(writes.dispatches, [])
    assert.match(core.logs.join('\n'), /PR #1 hoppes over: head-commiten .* er ikke blant commitene/)
  })

  it('stops when GitHub fails to return an earlier commit', async () => {
    const outage = Object.assign(new Error('Server Error'), { status: 500, sha: OLDER })
    const pull = major({ reviews: [review({ commitId: OLDER })], pastCommits: [outage] })
    await assert.rejects(select([pull]), /Server Error/)
  })

  it('rejects caller-supplied checkout context before selecting a PR', async () => {
    const { core, writes } = await select([major()], {
      context: { ...scheduled, eventName: 'workflow_dispatch', payload: { inputs: { aw_context: '{}' } } },
    })
    assert.match(core.failures[0], /aw_context/)
    assert.deepEqual(core.outputs, {})
    assert.deepEqual(Object.values(writes).flat(), [])
  })

  it('rejects a queue request outside an enabled schedule', async () => {
    for (const options of [
      { allowQueue: false },
      { context: { ...scheduled, eventName: 'workflow_dispatch', actor: 'maintainer' } },
      { context: { ...scheduled, eventName: 'workflow_dispatch', actor: 'github-actions[bot]' } },
    ]) {
      const { core, writes } = await select([major()], { ...options, requested: '' })
      assert.equal(core.failures.length, 1)
      assert.deepEqual(Object.values(writes).flat(), [])
    }
  })

  it('handles one manual PR even when the queue is disabled and the PR is labelled', async () => {
    const { core, writes } = await select([analysed(HEAD)], {
      context: { ...scheduled, eventName: 'workflow_dispatch', actor: 'maintainer' }, allowQueue: false,
    })
    assert.equal(core.outputs.pr_number, '1')
    assert.deepEqual(writes.dispatches, [])
  })

  it('prefers security work, then red CI, before routine major upgrades', async () => {
    const first = major()
    const failed = { ...major({ sha: 'b'.repeat(40), ...red }), number: 2 }
    const security = { ...major({ sha: 'c'.repeat(40) }), number: 3, labels: [{ name: 'security' }] }
    // Distinct ref names are essential for the latest-activity check.
    for (const pr of [first, failed, security]) {
      pr.head.ref += '-' + pr.number
      pr.activities[0].ref = 'refs/heads/' + pr.head.ref
    }
    for (const pulls of [[first, failed], [first, failed, security]]) {
      const { writes } = await select(pulls, { requested: '' })
      assert.deepEqual(writes.dispatches.map(d => d.inputs['pr-number']), [String(pulls.length)])
    }
    const pending = major({ workflowRuns: [{ status: 'in_progress' }] })
    assert.deepEqual((await select([pending], { requested: '' })).writes.dispatches, [])
  })

  function workspace(text) {
    const bytes = Buffer.from(text)
    return { type: 'file', path: 'pnpm-workspace.yaml', sha: 'd'.repeat(40),
      encoding: 'base64', content: bytes.toString('base64'), size: bytes.length }
  }

  it('sends green updates with a matching or unverifiable pnpm override to review, not the merge queue', async () => {
    const message = dependabotMessage(
      { name: 'jsdom', version: '29.1.2', updateType: PATCH },
      { name: '"@org/ui"', version: '1.2.0', updateType: MINOR })
    const settings = [
      "packages: ['apps/*']", 'allowBuilds:', '  esbuild: true', 'minimumReleaseAge: 4320',
      'packageExtensions:', '  "@org/app@1.0.0":', '    peerDependenciesMeta:', '      react-router:', '        optional: true',
    ].join('\n') + '\n'
    const other = 'overrides:\n  postcss: 8.5.23\n  "ws@>=8.0.0 <8.21.0": "^8.21.0"\n  parent>other: "-"\n'
    for (const [content, permit] of [
      [settings, true], [other + settings, true], [settings + other, true],
      [settings + 'overrides:\n  jsdom: 29.1.1 # temporary\n', false],
      ['"overrides":\n  "@org/ui": 1.1.0\n', false],
      ['overrides:\n  jsdom@<30: 29.1.1\n', false],
      ['overrides:\n  "@org/foo@0.6.3>@org/ui": "-"\n', false],
      ['overrides:\n  left-pad: 2.3.4\n  "left-pad": 3.2.1\n', false],
      ['overrides: { jsdom: 29.1.1 }', false], ['overrides:\n  "jsd\\u006fm": 1.2.3', false],
      ['overrides:\n  other: 1.2.3\noverrides:\n  other: 4.5.6', false],
      ['aliases: &pins\n  jsdom: 1.2.3\noverrides: *pins', false],
      ['overrides:\n  other: something-unexpected', false], ['bad YAML', false],
      [Object.assign(Error('hidden'), { status: 404 }), true],
      [Object.assign(Error('hidden'), { status: 403 }), false], [Error('hidden'), false],
      [{ ...workspace(settings), type: 'symlink' }, false], [{ ...workspace(settings), path: 'other' }, false],
      [{ ...workspace(settings), size: 4 }, false], [{ ...workspace(settings), sha: 'short' }, false],
      [{ ...workspace(settings), content: workspace(settings).content + '?' }, false],
      [workspace([0xff]), false], [workspace('a'.repeat(65537)), false],
    ]) {
      const fake = fakeGitHub({ pulls: [dependabotPr({ message })] })
      const github = fake.actions
      const reads = []
      github.rest.repos.getContent = async args => {
        reads.push(args)
        if (content instanceof Error) throw content
        return { data: typeof content === 'string' ? workspace(content) : content }
      }
      const core = fakeCore()
      const candidates = await findMergeCandidates({ github, context: scheduled, core, preview: true })
      await selectDependenatorCandidate({ github, context: scheduled, core, requested: '', allowQueue: true,
        defaultBranch: 'main', workflowFile: 'dependenator.lock.yml' })
      assert.deepEqual(reads, Array(2).fill({ owner: 'navikt', repo: 'app', ref: HEAD, path: 'pnpm-workspace.yaml' }))
      assert.deepEqual([candidates.length, fake.writes.dispatches.length], permit ? [1, 0] : [0, 1], String(content))
    }
  })

  it('always reviews a changed, moved or removed workspace declaration', async () => {
    for (const file of [{ filename: 'pnpm-workspace.yaml' }, { filename: 'pnpm-workspace.yaml', status: 'removed' },
      { filename: 'renamed.yaml', previous_filename: 'pnpm-workspace.yaml' }]) {
      const pull = dependabotPr({ files: [file] })
      const { writes } = await select([pull], { requested: '' })
      assert.equal(writes.dispatches.length, 1)
      const fake = fakeGitHub({ pulls: [pull] })
      const result = await findMergeCandidates({ github: fake.actions, context: scheduled, core: fakeCore(), preview: true })
      assert.deepEqual(result, [])
    }
  })

  it('confirms an exact dev patch even without update-type, with all merge gates intact', async () => {
    const parent = 'b'.repeat(40)
    const file = { status: 'modified', additions: 1, deletions: 1, filename: 'fixtures/example/package.json', sha: 'c'.repeat(40) }
    const name = 'vite'
    const before = '{"name":"fixture","devDependencies":{"vite":"7.3.7"}}'
    const after = before.replace('7.3.7', '7.3.8')
    const message = dependabotMessage({ name, version: '7.3.8' }).replace('direct:production', 'direct:development')
    async function run({ old = before, next = after, change = {}, source = parent, root = false, pin, ...overrides } = {}) {
      const listed = root ? { ...file, filename: 'package.json' } : file
      const pull = dependabotPr({ files: [listed], changed_files: 1, message, ...overrides })
      pull.commits[0].parents = [{ sha: parent }]
      const fake = fakeGitHub({ pulls: [pull] })
      const github = fake.actions
      github.rest.repos.getCommit = async ({ ref }) => ({ data: { sha: ref, parents: [{ sha: source }], files: [{ ...listed, ...change }] } })
      github.rest.repos.getContent = async ({ ref, path }) => {
        if (path === 'pnpm-workspace.yaml') {
          if (!pin) throw Object.assign(Error('missing workspace'), { status: 404 })
          return { data: workspace('overrides:\n  ' + pin + ': 7.3.7\n') }
        }
        assert.ok([parent, HEAD].includes(ref))
        const text = ref === HEAD ? next : old
        return { data: { type: 'file', path, sha: file.sha, encoding: 'base64', size: text.length,
          content: Buffer.from(text).toString('base64') } }
      }
      const core = fakeCore()
      const candidates = await findMergeCandidates({ github, context: scheduled, core, preview: true })
      await selectDependenatorCandidate({ github, context: scheduled, core, requested: '', allowQueue: true,
        defaultBranch: 'main', workflowFile: 'dependenator.lock.yml' })
      return [candidates.length, fake.writes.dispatches.length]
    }
    assert.deepEqual(await run(), [1, 0])
    for (const root of [true, false]) {
      assert.deepEqual(await run({ root, pin: 'vite' }), [0, 1])
      assert.deepEqual(await run({ root, pin: 'other' }), [1, 0])
    }
    for (const invalid of [
      { next: after.replace('fixture', 'other') }, { next: after.replace('7.3.8', '7.3.9') },
      { next: 'unavailable' }, { changed_files: 2 }, { change: { status: 'added' } },
      { source: HEAD }, { change: { sha: HEAD } }, { change: { filename: 'different/package.json' } },
      { change: { filename: '../package.json' } }, { change: { additions: 2 } },
      { old: before.replace('7.3.7', '7.2.9') }, { old: before.replace('7.3.7', '7.3.9') },
      { old: before.replace('7.3.7', '^7.3.7') }, { old: before.replace('7.3.7', '7.3.7-rc.1') },
      { old: before.replace('devDependencies', 'dependencies'), next: after.replace('devDependencies', 'dependencies') },
      { old: before.replace('fixture', 'vite'), next: after.replace('fixture', 'vite') },
      { message: message.replace('development', 'production') },
      { message: message.replace('\n...', '\n  update-type: null\n...') },
    ]) assert.deepEqual(await run(invalid), [0, 1], JSON.stringify(invalid))
    assert.deepEqual(await run(red), [0, 1])
    assert.deepEqual(await run({ rollupContexts: [] }), [0, 0])
    assert.deepEqual(await run({ activities: [] }), [0, 0])
  })

  it('starts the workflow for the oldest qualifying PR when no PR is given', async () => {
    const skippedPull = dependabotPr({ head: { ...dependabotPr().head, ref: 'dependabot/npm_and_yarn/other-1.0.1' } })
    const first = { ...major({ sha: 'b'.repeat(40) }), number: 2 }
    const second = { ...major({ sha: 'c'.repeat(40) }), number: 3 }
    const { core, writes } = await select([skippedPull, first, second], { requested: '' })
    assert.deepEqual(writes.dispatches, [
      {
        by: ACTIONS,
        owner: 'navikt',
        repo: 'app',
        workflow_id: 'dependenator.lock.yml',
        ref: 'main',
        inputs: { 'pr-number': '2' },
      },
    ])
    assert.deepEqual(core.outputs, {})
  })

  describe('after an earlier analysis', () => {
    const FIXED = '9'.repeat(40)
    const RERUN = '7'.repeat(40)
    const lostFixTrigger = 'Dependabot har laget PR-en på nytt uten den tidligere rettelsen'
    // night_validation hands the head after the agent's push to the validation.
    const assessment = (initial, final) => ({
      id: 77,
      user: { login: ACTIONS },
      body: `### Analyse\n\n<!-- dependency-validation 500 ${final} ready -->\n\n<!-- dependenator-head ${initial} -->`,
    })
    const onTop = (sha, parent) => ({ sha, author: { login: ACTIONS }, parents: [{ sha: parent }], commit: { message: 'Fiks' } })
    const recreated = (final, initial = OLDER) =>
      analysed(OLDER, {
        draft: true,
        pastCommits: [earlierCommit('1.0.1'), onTop(FIXED, OLDER), onTop(RERUN, FIXED)],
        issueComments: [assessment(initial, final)],
      })

    it('analyses a recreated draft again when Dependabot replaced the earlier fix', async () => {
      const pull = recreated(FIXED)
      const { core } = await select([pull])
      assert.deepEqual(core.outputs, {
        pr_number: '1',
        head_ref: pull.head.ref,
        head_sha: HEAD,
        trigger: lostFixTrigger,
        review_id: '',
        previous_fix: `${OLDER}...${FIXED}`,
      })
    })

    it('finds the whole fix when /dependenator analysed a head that already had it', async () => {
      const { core } = await select([recreated(RERUN, RERUN)])
      assert.equal(core.outputs.previous_fix, `${OLDER}...${RERUN}`)
    })

    it('waits with the lost fix until Dependabot has resolved the conflict', async () => {
      const { core } = await select([{ ...recreated(FIXED), mergeable: false, mergeable_state: 'dirty' }])
      assert.deepEqual(core.outputs, {})
      assert.match(core.logs.join('\n'), /venter på at Dependabot løser konflikten/)
    })

    const rebasedTrigger = 'Dependabot har rebaset PR-en etter forrige vurdering, som ikke gjorde den klar for review'

    it('analyses a draft again when Dependabot rebased the same update and CI is green', async () => {
      const { core } = await select([recreated(OLDER)])
      assert.equal(core.outputs.trigger, rebasedTrigger)
      assert.equal(core.outputs.previous_fix, undefined)
    })

    it('analyses a rebased draft again also when automerge could merge the update', async () => {
      const pull = recreated(OLDER)
      const minor = { ...pull.commits[0], commit: { ...pull.commits[0].commit, message: dependabotMessage({ name: 'left-pad', version: '1.0.1', updateType: MINOR }) } }
      const { core } = await select([{ ...pull, commits: [minor], pastCommits: [{ ...earlierCommit('1.0.1'), commit: minor.commit }] }])
      assert.equal(core.outputs.trigger, rebasedTrigger)
    })

    const waiting = [
      ['CI is red', { checkRuns: [{ name: 'Analyze', status: 'completed', conclusion: 'failure' }] }, /CI er rød etter rebasen/],
      ['CI is still running', { checkRuns: [{ name: 'build', status: 'in_progress', conclusion: null }] }, /venter på at CI blir ferdig/],
      ['a status is pending', { combinedStatus: { total_count: 1, state: 'pending' } }, /venter på at CI blir ferdig/],
      ['CI has not started', { checkRuns: [] }, /venter på at CI blir ferdig/],
      ['the rebase left a conflict', { mergeable: false, mergeable_state: 'dirty' }, /venter på at Dependabot løser konflikten/],
    ]
    for (const [name, overrides, reason] of waiting) {
      it(`waits with a rebased draft when ${name}`, async () => {
        const { core } = await select([{ ...recreated(OLDER), ...overrides }])
        assert.deepEqual(core.outputs, {})
        assert.match(core.logs.join('\n'), reason)
      })
    }

    it('skips a rebased PR that an assessment already made ready', async () => {
      const { core } = await select([{ ...recreated(OLDER), draft: false }])
      assert.deepEqual(core.outputs, {})
    })

    it('leaves a rebased draft alone when the analysis asked for manual follow-up with green CI', async () => {
      const pull = recreated(OLDER)
      pull.issueComments[0].body = pull.issueComments[0].body.replace(' ready -->', ' manual -->')
      const { core } = await select([pull])
      assert.deepEqual(core.outputs, {})
    })

    it('analyses a rebased draft again when CI was red on the analysed head and is green now', async () => {
      const pull = recreated(OLDER)
      pull.issueComments[0].body = pull.issueComments[0].body.replace(' ready -->', ' manual -->')
      pull.pastCheckRuns = { [OLDER]: [{ name: 'Analyze (java-kotlin)', status: 'completed', conclusion: 'failure' }] }
      const { core } = await select([pull])
      assert.equal(core.outputs.trigger, rebasedTrigger)
    })

    it('keeps the lost fix for /dependenator after a new analysis failed', async () => {
      const pull = recreated(FIXED)
      pull.issueComments.push({ id: 78, user: { login: ACTIONS }, body: `<!-- dependenator-uten-analyse 600 -->\nFeilet.\n\n<!-- dependenator-head ${HEAD} -->` })
      const scheduled = await select([pull])
      assert.deepEqual(scheduled.core.outputs, {})
      const { core } = await select([pull], { instruction: 'Prøv igjen' })
      assert.equal(core.outputs.previous_fix, `${OLDER}...${FIXED}`)
    })

    it('passes the lost fix along with /dependenator', async () => {
      const { core } = await select([recreated(FIXED)], { instruction: 'Gjør rettelsen på nytt' })
      assert.equal(core.outputs.trigger, 'et teammedlem ba om en vurdering')
      assert.equal(core.outputs.previous_fix, `${OLDER}...${FIXED}`)
    })
  })

  describe('keeping analysed PRs moving', () => {
    const FIX = 'c'.repeat(40)
    const HUMAN = '8'.repeat(40)
    const humanCommit = (files) => ({ sha: HUMAN, author: { login: 'maintainer' }, parents: [{ sha: HEAD }], commit: { message: 'Kjør CI' }, files })
    // The agent's fix on top, sent to validation as in automatic mode.
    const conflicted = ({ human, handoff = FIX } = {}) => {
      const pull = major({ labels: [{ name: 'dependenator' }], draft: true, mergeable_state: 'dirty' })
      const agentFix = {
        sha: FIX,
        author: { login: ACTIONS },
        parents: [{ sha: human ? HUMAN : HEAD }],
        commit: { message: 'Fiks', committer: { date: '2026-12-01T00:00:00Z' } },
      }
      const analysis = {
        id: 77,
        user: { login: ACTIONS },
        created_at: '2026-12-01T01:00:00Z',
        body: ['### Analyse', ...(handoff ? [`<!-- dependency-validation 500 ${handoff} ready -->`] : []), `<!-- dependenator-head ${HEAD} -->`].join('\n'),
      }
      const commits = [...pull.commits, ...(human ? [human] : []), agentFix]
      const activities = [{ ...pull.activities[0], activity_type: 'push', after: FIX, actor: { login: ACTIONS } }]
      return { ...pull, head: { ...pull.head, sha: FIX }, activities, commits, issueComments: [analysis] }
    }
    const written = (writes) => writes.comments.map((comment) => comment.body)

    // Dependabot ignores @dependabot recreate from github-actions[bot] and does
    // not rebase a PR with commits from others. The selector plans a reset to
    // Dependabot's commit instead, which the job reset_conflicts carries out.
    const plansReset = ({ core, writes }) => {
      assert.deepEqual(JSON.parse(core.outputs.resets), [{ number: 1, ref: 'dependabot/npm_and_yarn/left-pad-1.0.1', head: FIX, target: HEAD }])
      assert.deepEqual(writes.comments, [])
      assert.deepEqual(writes.dispatches, [])
    }

    it('plans a reset to Dependabot’s commit when the fix can be found again', async () => {
      plansReset(await select([conflicted()], { requested: '' }))
    })

    it('reads the PR again until GitHub has computed the conflict', async () => {
      const pull = conflicted()
      const unknown = { mergeable: null, mergeable_state: 'unknown' }
      pull.mergeable = false
      pull.readsAs = [unknown, unknown]
      const result = await select([pull], { requested: '' })
      plansReset(result)
      assert.deepEqual(result.pauses, [3000, 3000])
    })

    const kept = [
      ['would discard an empty commit', conflicted({ human: humanCommit([]) }), /endringer fra et menneske/],
      ['cannot confirm the last pusher', { ...conflicted(), activities: [] }, /Kan ikke bekrefte historikken/],
      ['would discard changes from a person', conflicted({ human: humanCommit([{ filename: 'src/a.ts' }]) }), /endringer fra et menneske/],
      ['cannot find the fix again, as in the manual modes', conflicted({ handoff: null }), /kan ikke finne Copilot-rettelsen/],
      ['validated another head than the current one', conflicted({ handoff: HEAD }), /kan ikke finne Copilot-rettelsen/],
    ]
    for (const [name, pull, reason] of kept) {
      it(`asks a person once to resolve a conflict when a reset ${name}`, async () => {
        const { writes, core } = await select([pull], { requested: '' })
        assert.equal(core.outputs.resets, undefined)
        assert.equal(writes.comments.length, 1)
        assert.ok(writes.comments[0].body.startsWith(`<!-- dependenator-refresh ${FIX} -->\n`))
        assert.match(writes.comments[0].body, reason)
        assert.match(writes.comments[0].body, /Løs konflikten/)
        if (pull.commits.some((commit) => commit.author.login === 'maintainer')) {
          assert.doesNotMatch(writes.comments[0].body, /@dependabot recreate/)
        }
        const again = await select([pull], { requested: '' })
        assert.deepEqual(again.writes.comments, [])
      })
    }

    describe('after a reset', () => {
      // The job reset_conflicts set the branch back from FIX to Dependabot's commit.
      const reset = (created_at) => {
        const pull = major({ labels: [{ name: 'dependenator' }], draft: true, mergeable: false, mergeable_state: 'dirty' })
        const comment = { user: { login: ACTIONS }, created_at, body: `<!-- dependenator-reset ${FIX} ${HEAD} -->\nPR-en fikk konflikt.` }
        return { ...pull, issueComments: [comment] }
      }
      const now = new Date('2026-12-10T12:00:00Z')

      it('waits for Dependabot to resolve the conflict', async () => {
        const { writes, core } = await select([reset('2026-12-09T12:00:00Z')], { requested: '', now })
        assert.deepEqual(writes.comments, [])
        assert.equal(core.outputs.resets, undefined)
      })

      it('asks a person once for a rebase when Dependabot has not resolved it in two days', async () => {
        const pull = reset('2026-12-08T11:59:59Z')
        const first = await select([pull], { requested: '', now })
        assert.equal(first.writes.comments.length, 1)
        assert.ok(written(first.writes)[0].startsWith(`<!-- dependenator-refresh ${HEAD} -->\n`))
        assert.match(written(first.writes)[0], /Kommenter `@dependabot rebase`/)
        const again = await select([pull], { requested: '', now })
        assert.deepEqual(again.writes.comments, [])
      })

      it('leaves a conflict that no reset caused to Dependabot', async () => {
        const pull = { ...reset('2026-12-01T00:00:00Z'), issueComments: [] }
        const { writes } = await select([pull], { requested: '', now })
        assert.deepEqual(writes.comments, [])
      })

      it('asks a person for a rebase at once when only the fix had the conflict', async () => {
        const pull = { ...reset('2026-12-10T11:00:00Z'), mergeable: true, mergeable_state: 'blocked' }
        const first = await select([pull], { requested: '', now })
        assert.equal(first.writes.comments.length, 1)
        assert.match(written(first.writes)[0], /lå i Copilot-rettelsen/)
        assert.match(written(first.writes)[0], /Kommenter `@dependabot rebase`/)
        const again = await select([pull], { requested: '', now })
        assert.deepEqual(again.writes.comments, [])
      })
    })

    const validated = (checks = 'feilet', overrides = {}) =>
      analysed(HEAD, {
        draft: true,
        issueComments: [
          {
            id: 77,
            user: { login: ACTIONS },
            body: [
              '### Analyse',
              '<!-- dependency-validation 500 ' + HEAD + ' ready -->',
              '<!-- dependency-validation-result 600 1 -->',
              '- Bygg og tester: bestått',
              `- Kontroll av publiserte GitHub-sjekker og statuser: ${checks}`,
              '<!-- /dependency-validation-result -->',
              `<!-- dependenator-head ${HEAD} -->`,
            ].join('\n'),
          },
        ],
        checkRuns: [{ name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-12-14T08:00:00Z' }],
        combinedStatus: { state: 'success', statuses: [] },
        ...overrides,
      })

    const validationRun = (created_at) => ({ display_title: `Avhengighetskontroll #1 · ${HEAD} · 500`, created_at })

    it('validates the same head again when CI has turned green since a failed check', async () => {
      const { writes } = await select([validated('feilet', { validationRuns: [validationRun('2026-12-14T07:59:59.000Z')] })], { requested: '' })
      assert.deepEqual(writes.dispatches, [
        {
          by: ACTIONS,
          owner: 'navikt',
          repo: 'app',
          workflow_id: 'dependency-validation.yaml',
          ref: 'main',
          inputs: { 'pr-number': '1', 'head-sha': HEAD, 'analysis-run': '500', 'comment-id': '77' },
        },
      ])
    })

    const unchanged = [
      ['the checks passed in the last validation', validated('bestått')],
      ['a workflow is still red', validated('feilet', { workflowRuns: [{ status: 'completed', conclusion: 'failure' }] })],
      ['a commit status is still red', validated('feilet', { combinedStatus: { total_count: 1, state: 'failure' } })],
      ['a check is still running', validated('feilet', { checkRuns: [{ name: 'build', status: 'in_progress', conclusion: null }] })],
      ['a check is still red', validated('feilet', { checkRuns: [{ name: 'build', status: 'completed', conclusion: 'failure', completed_at: '2026-12-14T08:00:00Z' }] })],
      ['a validation has started since CI turned green', validated('feilet', { validationRuns: [validationRun('2026-12-14T08:00:00.000Z')] })],
    ]
    for (const [name, pull] of unchanged) {
      it(`does not validate again when ${name}`, async () => {
        const { writes } = await select([pull], { requested: '' })
        assert.deepEqual(writes.dispatches, [])
      })
    }
  })

  describe('with an instruction from /dependenator', () => {
    const instructionTrigger = 'et teammedlem ba om en vurdering'
    const handled = () =>
      major({
        draft: true,
        labels: [{ name: 'dependenator' }],
        commits: [...major().commits, { sha: HEAD, author: { login: 'github-actions[bot]' }, commit: { message: 'Fix' } }],
      })
    const comment = (body, login = 'maintainer', number = 1, isPullRequest = true, action = 'created') => ({
      repo: { owner: 'navikt', repo: 'app' },
      eventName: 'issue_comment',
      actor: login,
      payload: {
        action,
        issue: { number, ...(isPullRequest ? { pull_request: {} } : {}) },
        comment: { id: 99, body, user: { login, type: 'User' } },
      },
    })

    it('selects a PR that the agent has already handled', async () => {
      const pull = handled()
      const { core } = await select([pull], { instruction: 'Fjern ubrukt import' })
      assert.deepEqual(core.outputs, {
        pr_number: '1',
        head_ref: pull.head.ref,
        head_sha: HEAD,
        trigger: instructionTrigger,
        review_id: '',
      })
    })

    it('still skips a PR that is not from Dependabot', async () => {
      const { core } = await select([major({ user: { login: 'someone' } })], { instruction: 'Gjør noe' })
      assert.deepEqual(core.outputs, {})
    })

    const commentCases = [
      ['a command from someone with write access', '/dependenator Fjern ubrukt import', 'maintainer', 'Fra @maintainer: Fjern ubrukt import'],
      ['a command from an admin', '/dependenator', 'admin', 'Fra @admin: Analyser PR-en på nytt.'],
      ['a command from someone without write access', '/dependenator Gjør noe', 'reader', null],
      ['a comment without the command', 'Bra jobba /dependenator', 'maintainer', null],
      ['a command with a similar name', '/dependenator-extra Gjør noe', 'maintainer', null],
      ['the previous command', '/copilot-fix Gjør noe', 'maintainer', null],
      ['a multiline instruction', '/dependenator\nFjern importen.\nOppdater testen.', 'maintainer', 'Fra @maintainer: Fjern importen.\nOppdater testen.'],
    ]
    for (const [name, body, login, instruction] of commentCases) {
      it(`${instruction ? 'starts the workflow for' : 'ignores'} ${name}`, async () => {
        const { writes, core } = await select([handled()], { requested: '', context: comment(body, login) })
        const expected = instruction
          ? [
              {
                by: ACTIONS,
                owner: 'navikt',
                repo: 'app',
                workflow_id: 'dependenator.lock.yml',
                ref: 'main',
                inputs: { 'pr-number': '1', instruction },
              },
            ]
          : []
        assert.deepEqual(writes.dispatches, expected)
        assert.deepEqual(core.outputs, {})
        assert.deepEqual(core.failures, [])
      })
    }

    it('limits the whole instruction to 4000 characters', async () => {
      const { writes } = await select([handled()], { requested: '', context: comment(`/dependenator ${'x'.repeat(5000)}`) })
      assert.equal(writes.dispatches[0].inputs.instruction.length, 4000)
      assert.ok(writes.dispatches[0].inputs.instruction.startsWith('Fra @maintainer: x'))
    })

    it('does not log who wrote the command', async () => {
      const { core } = await select([handled()], { requested: '', context: comment('/dependenator Gjør noe', 'reader') })
      assert.doesNotMatch(core.logs.join('\n'), /reader/)
    })

    it('only accepts new commands from the same human actor', async () => {
      const bot = comment('/dependenator')
      bot.payload.comment.user.type = 'Bot'
      for (const context of [bot, { ...comment('/dependenator'), actor: 'other' }]) {
        const { writes } = await select([handled()], { requested: '', context })
        assert.deepEqual(writes.dispatches, [])
      }
    })

    it('ignores an edited command', async () => {
      const { writes } = await select([handled()], {
        requested: '',
        context: comment('/dependenator Gjør noe', 'maintainer', 1, true, 'edited'),
      })
      assert.deepEqual(writes.dispatches, [])
    })

    it('ignores a command on an issue', async () => {
      const { writes } = await select([handled()], { requested: '', context: comment('/dependenator Gjør noe', 'maintainer', 1, false) })
      assert.deepEqual(writes.dispatches, [])
    })

    it('ignores a command on a PR that is not from Dependabot', async () => {
      const { writes } = await select([major({ user: { login: 'someone' } })], {
        requested: '',
        context: comment('/dependenator Gjør noe'),
      })
      assert.deepEqual(writes.dispatches, [])
    })
  })

  it('rejects a PR number that is not a number', async () => {
    const { core, writes } = await select([major(red)], { requested: '1; rm' })
    assert.deepEqual(core.failures, ['pr-number must be a number'])
    assert.deepEqual(core.outputs, {})
    assert.deepEqual(writes.dispatches, [])
  })
})

describe('live automerge entry point', () => {
  it('accepts only fresh runs on the exact default branch', () => {
    const { execFileSync, spawnSync } = require('node:child_process')
    const mode = execFileSync('ruby', [
      '-ryaml', '-e', 'print YAML.load_file(ARGV.first)["runs"]["steps"].find { |step| step["id"] == "mode" }.fetch("run")',
      require('node:path').join(__dirname, 'action.yaml'),
    ], { encoding: 'utf8' })
    const defaults = {
      PREVIEW: 'false', DEFAULT_BRANCH: 'main', GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: '/dev/null',
    }
    const run = (changes) => spawnSync('bash', ['-c', mode], { env: { PATH: process.env.PATH, ...defaults, ...changes } }).status
    assert.equal(run({}), 0)
    assert.equal(run({ GITHUB_EVENT_NAME: 'workflow_dispatch' }), 0)
    for (const changes of [
      { GITHUB_REF: 'refs/heads/MAIN' }, { GITHUB_REF: 'refs/tags/main' },
      { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_EVENT_NAME: 'pull_request_target' }, { PREVIEW: 'yes' },
    ]) assert.equal(run(changes), 1)
  })
})
