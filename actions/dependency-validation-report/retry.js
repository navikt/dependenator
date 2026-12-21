'use strict'

const { isDeepStrictEqual } = require('node:util')
const { update, greenPush, CURRENT } = require('./rebase')
const { classifyUpdate, parseUpdatedDependencies } = require('../automerge/automerge')

// An old assessment never certifies another commit. This permits one fresh
// validation, limited to a draft left by this run after failing external CI.
const HISTORY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        state headRefOid isDraft mergeable reviewDecision
        timelineItems(last: 2, itemTypes: [CONVERT_TO_DRAFT_EVENT, READY_FOR_REVIEW_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes {
            __typename
            ... on ConvertToDraftEvent { actor { login } createdAt }
            ... on HeadRefForcePushedEvent { actor { login } beforeCommit { oid } afterCommit { oid } }
          }
        }
      }
    }
  }`

function externalFailure(body) {
  const section = body.split('<!-- /dependency-validation-result -->')[0]
  return /^<!-- dependency-validation-result [1-9]\d* [1-9]\d* -->$/m.test(section) &&
    !body.includes('<!-- dependenator-revalidated ') &&
    section.includes('\n| Bygg og tester | ✅ bestått |\n') &&
    section.includes('\n| Code Scanning | ✅ bestått |\n') &&
    ['Test av kjørende app', 'Deploy til dev med etterkontroll'].every(name => {
      const lines = section.split('\n').filter(line => line.startsWith('| ' + name + ' | '))
      return lines.length === 1 && ['✅ bestått', '— ikke kjørt'].some(status => lines[0].startsWith('| ' + name + ' | ' + status))
    }) &&
    section.includes('\n- Kontroll av publiserte GitHub-sjekker og statuser: feilet\n')
}

async function stillDraft(api, previous, current, job) {
  const { owner, repo, pull_number: number, github } = api
  const { repository } = await github.graphql(HISTORY, { owner, repo, number })
  const pr = repository.pullRequest
  const [draft, push] = pr?.timelineItems?.nodes ?? []
  const at = Date.parse(draft?.createdAt)
  return pr?.state === 'OPEN' && pr.isDraft === true && pr.headRefOid === current &&
    pr.mergeable === 'MERGEABLE' && pr.reviewDecision !== 'CHANGES_REQUESTED' &&
    draft?.__typename === 'ConvertToDraftEvent' && draft.actor?.login === 'github-actions' &&
    Date.parse(job.started_at) <= at && at <= Date.parse(job.completed_at) &&
    push?.__typename === 'HeadRefForcePushedEvent' && push.actor?.login === 'dependabot' &&
    push.beforeCommit?.oid === previous && push.afterCommit?.oid === current
}

function sameBump(before, after) {
  if (!before || !after || before.parent === after.parent || before.message !== after.message) return false
  const deps = parseUpdatedDependencies(after.message)
  if (deps?.length !== 1 || !classifyUpdate(deps, 'npm_and_yarn').automerge) return false
  if (isDeepStrictEqual(before.files, after.files)) {
    return [...after.files.keys()].every(name => !name.startsWith('.github/') && !name.includes('/.github/'))
  }
  // A sibling update on main may already contain part of the lockfile diff.
  // Keep the exact manifest edit. Never call this an identical diff.
  const pair = files => files.size === 2 && files.has('package.json') && files.has('pnpm-lock.yaml')
  return pair(before.files) && pair(after.files) &&
    isDeepStrictEqual(before.files.get('package.json'), after.files.get('package.json'))
}

async function recovery(api, pull, comment, repository, run) {
  const { owner, repo, github } = api
  const { assessment, publication, verifyPublisher } = require('./report')
  const proof = publication(comment, pull, repository)
  const previous = proof?.initial
  const current = pull.head.sha
  if (!previous || previous === current || !externalFailure(comment.body) || pull.draft !== true ||
      pull.mergeable !== true || pull.commits !== 1 || pull.auto_merge || !pull.labels?.some(l => l.name === 'dependenator') ||
      run.status !== 'completed' || run.conclusion !== 'success' || run.run_attempt !== 1 ||
      proof.run !== String(run.id) || assessment(comment, pull, {
        EXPECTED_HEAD: previous, ANALYSIS_RUN: proof.run,
      }, repository)?.verdict !== 'ready') return
  await verifyPublisher(github, { owner, repo }, run, comment, proof.jobId)
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
    owner, repo, run_id: run.id, attempt_number: 1, per_page: 100,
  })
  const jobs = data.jobs.filter(j => j.name === 'validated')
  const [job] = jobs
  if (data.jobs.length !== data.total_count || jobs.length !== 1 || job.run_id !== run.id ||
      job.run_attempt !== 1 || job.head_sha !== run.head_sha || job.conclusion !== 'success' ||
      !await stillDraft(api, previous, current, job)) return
  const read = async ref => update(await github.rest.repos.getCommit({ owner, repo, ref }), ref)
  const before = await read(previous)
  const after = await read(current)
  if (!sameBump(before, after)) return
  const { data: base } = await github.rest.repos.compareCommitsWithBasehead({
    owner, repo, basehead: before.parent + '...' + after.parent, per_page: 1,
  })
  if (base.status !== 'ahead' || base.behind_by !== 0 || !(base.ahead_by > 0) ||
      base.base_commit?.sha !== before.parent || base.merge_base_commit?.sha !== before.parent) return
  return { previous, current, job, run: proof.run, jobId: proof.jobId }
}

async function schedule({ api, pull, repository, core, analysis }) {
  const { github, owner, repo, pull_number: number } = api
  const { analysisSource, openAtHead, publication } = require('./report')
  const { data: comment } = await github.rest.issues.getComment({ owner, repo, comment_id: analysis.id })
  const proof = publication(comment, pull, repository)
  if (!proof || comment.id !== analysis.id || comment.body !== analysis.body ||
      !openAtHead(pull, repository.full_name, repository.default_branch, pull.head.sha)) return false
  const run = await analysisSource(github, { owner, repo }, repository, Number(proof.run))
  const verified = await recovery(api, pull, comment, repository, run)
  if (!verified) return false
  const { previous, current } = verified
  const { repository: state } = await github.graphql(CURRENT, { owner, repo, number })
  if (!greenPush(state.pullRequest, previous, current, true)) return false
  const workflow_id = 'dependency-validation.yaml'
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    owner, repo, workflow_id, event: 'workflow_dispatch', created: '>=' + run.created_at, per_page: 100,
  })
  if (runs.some(item => item.display_title?.includes('#' + number + ' · ' + current))) return true
  await github.rest.actions.createWorkflowDispatch({
    owner, repo, workflow_id, ref: repository.default_branch,
    inputs: { 'pr-number': String(number), 'head-sha': current, 'analysis-run': proof.run, 'comment-id': String(comment.id) },
  })
  core.info('PR #' + number + ' har grønn CI etter rebase. Validerer ' + current + ' på nytt.')
  return true
}

module.exports = { schedule, recovery, stillDraft, sameBump, externalFailure }
