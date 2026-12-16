'use strict'

const DEPENDABOT_LOGIN = 'dependabot[bot]'
const AUTOMERGEABLE_UPDATE_TYPES = new Set(['version-update:semver-patch', 'version-update:semver-minor'])
const COMMIT_SHA = /^[0-9a-f]{40}$/
// Neither side of a migration may approve a change to the code that uses the App key.
const WORKFLOW_REPOSITORIES = ['navikt/teamesyfo-github-actions-workflows', 'navikt/dependenator']
// GitHub lists at most this many files of a pull request.
const MAX_LISTED_FILES = 3000
const GREEN_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])
const OSLO_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Oslo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  hourCycle: 'h23',
})

const METADATA_START = '\n---\nupdated-dependencies:\n'
const METADATA_END = /\n\.\.\.(\n|$)/
const METADATA_FIELDS = { 'dependency-name': 'name', 'dependency-version': 'version', 'update-type': 'updateType' }
const YAML_NULL = /^(null|Null|NULL|~)?$/

// Returns null for an empty or YAML null value, so a required field without
// content counts as missing.
function scalarValue(value) {
  const trimmed = value.trim()
  const quoted = /^(["'])(.*)\1$/.exec(trimmed)
  if (quoted) return quoted[2].trim() === '' ? null : quoted[2]
  return YAML_NULL.test(trimmed) ? null : trimmed
}

// Reads the YAML block that Dependabot appends to its commit message. Only the
// last block counts, because the release notes above it may quote other blocks.
// A line it does not understand, a repeated field or an entry without a name
// or a version gives null, so the update needs a manual review.
function parseUpdatedDependencies(message) {
  const start = message.lastIndexOf(METADATA_START)
  if (start === -1) return null
  const rest = message.slice(start + METADATA_START.length)
  const end = rest.search(METADATA_END)
  if (end === -1) return null

  const dependencies = []
  let keys = null
  for (const line of rest.slice(0, end).split('\n')) {
    if (line.trim() === '') continue
    const entry = /^(- |  )([a-z-]+):(.*)$/.exec(line)
    if (!entry) return null
    const [, indent, key, value] = entry
    if (indent === '- ') {
      dependencies.push({})
      keys = new Set()
    }
    if (!keys || keys.has(key)) return null
    keys.add(key)
    const field = METADATA_FIELDS[key]
    if (field) dependencies[dependencies.length - 1][field] = scalarValue(value)
  }
  if (dependencies.length === 0 || dependencies.some((dependency) => !dependency.name || !dependency.version)) {
    return null
  }
  return dependencies
}

function isSelf(name) {
  const lowerName = name.toLowerCase()
  return WORKFLOW_REPOSITORIES.some((repo) => lowerName === repo || lowerName.startsWith(`${repo}/`))
}

// One policy for every ecosystem, shared by automerge and the selector:
// automerge only when every dependency in the update is a patch or a minor
// update, or a GitHub action that moves to a new commit. Dependabot gives no
// update type for an action pinned to a commit without a version comment.
// Everything else, also any other missing update type, needs a review. An
// update of this repository always needs a review, because the pin decides
// which code runs with the App key.
function classifyUpdate(dependencies, ecosystem) {
  if (!dependencies?.length) {
    return { automerge: false, reason: 'the commit has no Dependabot metadata' }
  }
  // An individual action pin in a compiled workflow can drift from its
  // source and action lock. Even a patch must be recompiled and reviewed.
  if (ecosystem === 'unconfirmed_files') return { automerge: false, reason: 'the file list does not confirm the update' }
  if (ecosystem === 'compiled_workflow') return { automerge: false, reason: 'a generated workflow requires review' }
  const self = dependencies.find((dependency) => isSelf(dependency.name))
  if (self) return { automerge: false, reason: `${self.name} is from the repository that holds this workflow` }
  const isActionCommitUpdate = (dependency) =>
    ecosystem === 'github_actions' && !dependency.updateType && COMMIT_SHA.test(dependency.version)
  const blocking = dependencies.find(
    (dependency) => !AUTOMERGEABLE_UPDATE_TYPES.has(dependency.updateType) && !isActionCommitUpdate(dependency),
  )
  if (blocking) {
    return {
      automerge: false,
      reason: `${blocking.name ?? 'a dependency'} has update type ${blocking.updateType ?? 'unknown'}`,
    }
  }
  return { automerge: true, reason: 'all updates are patch, minor or GitHub Actions commit updates' }
}

// Check both names of a rename, regardless of the branch naming convention.
// A partial diff or mixed Actions update cannot establish which code will run.
async function dependabotEcosystem({ github, owner, repo, pull_number }, pull) {
  const ecosystem = pull.head.ref.split('/')[1]
  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number, per_page: 100 })
  if (!files.length || files.length >= MAX_LISTED_FILES ||
      (pull.changed_files !== undefined && pull.changed_files !== files.length)) return 'unconfirmed_files'
  const paths = files.flatMap((file) => [file.filename, file.previous_filename ?? file.filename])
  if (paths.some((path) => !path || typeof path !== 'string')) return 'unconfirmed_files'
  if (paths.some((path) => /^\.github\/workflows\/[^/]+\.lock\.ya?ml$/.test(path))) return 'compiled_workflow'
  if (ecosystem === 'github_actions') return paths.every(isActionFile) ? ecosystem : 'unconfirmed_files'
  return paths.some(isActionFile) ? 'unconfirmed_files' : ecosystem
}

function isActionFile(path) {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || /(^|\/)action\.ya?ml$/.test(path)
}

// Check the PR's single commit. The branch activity is checked separately
// because GitHub also signs commits created by other actors.
function checkProvenance({ headSha, commits }) {
  if (commits.length !== 1) {
    return { ok: false, reason: `the PR has ${commits.length} commits, expected 1` }
  }
  const [commit] = commits
  if (commit.sha !== headSha) return { ok: false, reason: 'the commit is not the PR head' }
  if (commit.author?.login !== DEPENDABOT_LOGIN) return { ok: false, reason: 'the commit author is not Dependabot' }
  if (commit.committer?.login !== 'web-flow') return { ok: false, reason: 'the committer is not GitHub' }
  if (commit.commit?.verification?.verified !== true) return { ok: false, reason: 'the commit signature is not verified' }
  return { ok: true, reason: 'one verified Dependabot commit' }
}

// A workflow can run again for the same commit, for example when a PR is
// reopened. A cancelled run then stops counting when the same workflow has a
// newer run for the same event and branch, and the newer run's own result
// counts. Any other failure still blocks; re-running it replaces its result.
function withoutReplacedCancellations(workflowRuns) {
  const sameContext = (a, b) => a.workflow_id === b.workflow_id && a.event === b.event && a.head_branch === b.head_branch
  return workflowRuns.filter(
    (run) =>
      run.conclusion !== 'cancelled' ||
      !workflowRuns.some((newer) => sameContext(newer, run) && newer.run_number > run.run_number),
  )
}

function summarizeChecks({ checkRuns, combinedStatus, workflowRuns: allWorkflowRuns }) {
  const workflowRuns = withoutReplacedCancellations(allWorkflowRuns)
  const failedRun = checkRuns.find((run) => run.status === 'completed' && !GREEN_CONCLUSIONS.has(run.conclusion))
  if (failedRun) return { state: 'blocked', reason: `check "${failedRun.name}" concluded ${failedRun.conclusion}` }
  const failedWorkflow = workflowRuns.find(
    (run) => run.status === 'completed' && !GREEN_CONCLUSIONS.has(run.conclusion),
  )
  if (failedWorkflow) {
    return { state: 'blocked', reason: `workflow "${failedWorkflow.name}" concluded ${failedWorkflow.conclusion}` }
  }
  const hasStatuses = combinedStatus.total_count > 0
  if (hasStatuses && ['failure', 'error'].includes(combinedStatus.state)) {
    return { state: 'blocked', reason: `the commit status is ${combinedStatus.state}` }
  }

  const runningCheck = checkRuns.find((run) => run.status !== 'completed')
  if (runningCheck) return { state: 'pending', reason: `check "${runningCheck.name}" is ${runningCheck.status}` }
  const runningWorkflow = workflowRuns.find((run) => run.status !== 'completed')
  if (runningWorkflow) return { state: 'pending', reason: `workflow "${runningWorkflow.name}" is ${runningWorkflow.status}` }
  if (hasStatuses && combinedStatus.state !== 'success') {
    return { state: 'pending', reason: `the commit status is ${combinedStatus.state}` }
  }

  const succeeded = checkRuns.some((run) => run.conclusion === 'success') || (hasStatuses && combinedStatus.state === 'success')
  if (!succeeded) return { state: 'blocked', reason: 'no check has succeeded' }
  return { state: 'success', reason: 'all checks are green' }
}

const PASSING_REQUIRED_RESULTS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
// Match AppSec's event policy. A manual or scheduled run with the same name
// does not prove that PR checks ran. Other Apps have no Actions workflow run.
const REQUIRED_EVENTS = new Set(['push', 'pull_request', 'pull_request_review', 'pull_request_target', 'deployment', 'deployment_status'])

// The repository decides which checks are required. A required check that has
// not started yet is missing from the list, so GitHub still enforces it when
// the workflow merges.
function summarizeRequiredChecks({ headSha, commit }) {
  if (commit?.oid !== headSha) return { state: 'blocked', reason: 'the required checks are not for the head commit' }
  const contexts = commit.statusCheckRollup?.contexts
  if (contexts?.pageInfo?.hasNextPage) return { state: 'blocked', reason: 'the head commit has more than 100 checks' }
  const required = (contexts?.nodes ?? []).filter((node) => node.isRequired === true)
  if (required.length === 0) return { state: 'blocked', reason: 'no required check has reported' }
  let succeeded = false
  for (const node of required) {
    if (node.__typename === 'CheckRun') {
      const suite = node.checkSuite
      const slug = suite?.app?.slug
      if (!slug || (slug === 'github-actions' && !REQUIRED_EVENTS.has(suite.workflowRun?.event))) {
        return { state: 'blocked', reason: 'required check has no eligible source' }
      }
    } else if (node.__typename !== 'StatusContext') {
      return { state: 'blocked', reason: 'unknown required check type' }
    }
    const result = node.__typename === 'CheckRun' && node.status === 'COMPLETED' ? node.conclusion : (node.state ?? node.status)
    if (result === 'SUCCESS') succeeded = true
    if (!PASSING_REQUIRED_RESULTS.has(result)) {
      return { state: 'blocked', reason: `required check "${node.name ?? node.context}" is ${String(result).toLowerCase()}` }
    }
  }
  if (!succeeded) return { state: 'blocked', reason: 'no required check has succeeded' }
  return { state: 'success', reason: 'all required checks passed' }
}

// Approvals and queue entries use Oslo business hours. Merges pause on weekends, 1 May, 17 May and 24 December to 1 January.
function isMergeWindowOpen(date) {
  const parts = Object.fromEntries(OSLO_DATE.formatToParts(date).map((part) => [part.type, part.value]))
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false
  const monthDay = `${parts.month}-${parts.day}`
  if (monthDay === '05-01' || monthDay === '05-17') return false
  if (monthDay >= '12-24' || monthDay === '01-01') return false
  return parts.hour >= '07' && parts.hour < '16'
}

// The expected identity is configuration from the protected environment.
// Never infer it from the token returned by the token creation step.
function approverLogin(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw Error('Set DEPENDENATOR_APP_SLUG to the expected GitHub App slug.')
  return slug + '[bot]'
}

// The merge queue runs the required checks on the result of the merge, so it is
// the only path the workflow merges through.
const NO_MERGE_QUEUE = 'the default branch has no merge queue; merge the PR by hand'
const HEAD_UPDATES = new Set(['branch_creation', 'push', 'force_push'])
const DECISIVE_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])
const SHA = /^[0-9a-f]{40}$/

// Each reviewer's latest decisive review counts, as in branch protection.
function hasChangesRequested(reviews) {
  const latestByUser = new Map()
  for (const review of reviews) {
    if (review.user && DECISIVE_REVIEW_STATES.has(review.state)) latestByUser.set(review.user.login, review.state)
  }
  return [...latestByUser.values()].includes('CHANGES_REQUESTED')
}

function isAppApproval(review, login) {
  return login && review?.user?.login === login && review.state === 'APPROVED'
}

function isDependabotPullRequest(pull) {
  return (
    pull.user?.login === DEPENDABOT_LOGIN &&
    pull.head.ref.startsWith('dependabot/') &&
    pull.head.repo?.full_name === pull.base.repo.full_name
  )
}

// Runs with GITHUB_TOKEN and never approves. The output lists each pull request
// that is ready to merge, bound to the head commit that passed every gate.
async function findMergeCandidates({ github, context, core, now = new Date(), expectedSlug, preview = false }) {
  const approver = preview ? null : approverLogin(expectedSlug)
  const { owner, repo } = context.repo
  const windowOpen = preview || isMergeWindowOpen(now)
  if (!windowOpen) core.info('The merge window is closed. This run merges no pull requests.')

  // Lists PRs on every base, so it also finds App approvals on retargeted PRs.
  const pulls = await github.paginate(github.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 })
  const candidates = []
  for (const pull of pulls.filter(isDependabotPullRequest)) {
    const api = { github, owner, repo, pull_number: pull.number }
    const log = (message) => core.info(`PR #${pull.number}: ${message}`)
    try {
      const gates = await checkMergeGates({ api, core, approver, windowOpen })
      if (gates.ok) {
        candidates.push({ number: pull.number, headSha: gates.headSha })
        log(`ready to merge commit ${gates.headSha}`)
      } else {
        log(`not ready: ${gates.reason}`)
      }
    } catch (error) {
      core.warning(`PR #${pull.number}: evaluation failed: ${error.message}`)
    }
  }
  core.setOutput('candidates', JSON.stringify(candidates))
  return candidates
}

function targetsDefaultBranch(pull) {
  return pull.base.ref === pull.base.repo.default_branch
}

// Read reviews before the PR so that cleanup compares each approval with a
// fresh head and base. Run the same gates again before the App approves.
async function checkMergeGates({ api, core, approver, expectedHeadSha, windowOpen = true }) {
  const { github, owner, repo, pull_number } = api
  const blocked = (reason) => ({ ok: false, reason })
  const reviews = await github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number, per_page: 100 })
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number })
  if (pull.state !== 'open') return blocked('the PR is not open')
  if (!isDependabotPullRequest(pull)) return blocked('the PR is not a same-repository Dependabot update')
  if (approver && !(await dismissStaleApprovals({ api, core, pull, approvals: reviews.filter((review) => isAppApproval(review, approver)) }))) {
    return blocked('a stale approval could not be dismissed')
  }
  if (!targetsDefaultBranch(pull)) return blocked('the PR does not target the default branch')
  if (!windowOpen) return blocked('the merge window is closed')
  if (pull.draft !== false) return blocked('the PR is a draft')
  if (pull.auto_merge) return blocked('GitHub auto-merge is already enabled')
  const headSha = pull.head.sha
  if (expectedHeadSha !== undefined && headSha !== expectedHeadSha) return blocked('the head commit changed')
  if (hasChangesRequested(reviews)) return blocked('a reviewer has requested changes')
  if (pull.mergeable !== true) {
    return blocked(pull.mergeable === false ? 'has a merge conflict' : 'GitHub has not computed mergeability yet')
  }

  const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number, per_page: 100 })
  const provenance = checkProvenance({ headSha, commits })
  if (!provenance.ok) return provenance
  const dependencies = parseUpdatedDependencies(commits[0].commit.message)
  const policy = classifyUpdate(dependencies, await dependabotEcosystem(api, pull))
  if (!policy.automerge) return blocked(policy.reason)
  const checks = summarizeChecks(await readChecks({ api, headSha }))
  if (checks.state !== 'success') return blocked(checks.reason)
  const state = await readQueueAndRequiredChecks({ api })
  if (state.isMergeQueueEnabled !== true) return blocked(NO_MERGE_QUEUE)
  if (state.isInMergeQueue !== false) return blocked('the PR is already in the merge queue')
  const removal = queueRemovalProblem({ headSha, timelineItems: state.timelineItems })
  if (removal) {
    for (const review of reviews) {
      if (isAppApproval(review, approver) && review.commit_id === headSha) {
        await dismissApproval({ api, core, reviewId: review.id, message: 'The merge queue entry could not be retained.' })
      }
    }
    return blocked(removal)
  }
  const required = summarizeRequiredChecks({ headSha, commit: state.commits.nodes[0]?.commit })
  if (required.state !== 'success') return blocked(required.reason)
  if (!(await confirmedPush(api, pull.head, DEPENDABOT_LOGIN))) {
    return blocked('the latest branch activity does not confirm that Dependabot set the PR head')
  }
  return { ok: true, headSha, reason: `${checks.reason} and ${required.reason}`, reviews }
}

async function confirmedPush({ github, owner, repo }, head, expectedActor) {
  const ref = `refs/heads/${head.ref}`
  // Filtering by actor or event type could hide a more recent change to the ref.
  const { data } = await github.rest.repos.listActivities({ owner, repo, ref, direction: 'desc', per_page: 1 })
  const [latest] = data
  return (
    latest?.ref === ref &&
    latest.after === head.sha &&
    latest.actor?.login === expectedActor &&
    HEAD_UPDATES.has(latest.activity_type)
  )
}

// GitHub removes a PR from the merge queue when the queue checks fail or a
// maintainer removes it, while the checks on its head can stay green. A head
// that has been in the queue must not return to it, but a new head may. The
// timeline records when the PR was added to and removed from the queue, and
// each force push with the heads before and after it. Dependabot changes the
// head only by force-pushing, so the head at an addition is the head after the
// force push before it. A head that is force-pushed while the PR is still in
// the queue counts as added as well, and so does a head that the timeline shows
// removed without an addition. A push without force leaves no event, so
// when the heads around a segment with an addition differ, the added commit is
// unknown. The timeline does not show the head before the first force push, so
// the first segment is assumed to end with the head it started with.
function queueRemovalProblem({ headSha, timelineItems }) {
  if (timelineItems.pageInfo.hasPreviousPage) {
    return 'the PR has more than 100 merge queue and force-push events; merge it by hand'
  }
  const firstPush = timelineItems.nodes.find((event) => event.__typename === 'HeadRefForcePushedEvent')
  let head = firstPush ? firstPush.beforeCommit?.oid : headSha
  let added = false
  let queued = false
  const endSegment = (endHead) => {
    if (!added) return null
    if (!head || endHead !== head) {
      return 'GitHub does not tell which commit was added to the merge queue; merge the PR by hand'
    }
    if (head === headSha) {
      return 'the head commit was removed from the merge queue; push a new commit, for example with "@dependabot rebase", or add the PR to the queue by hand'
    }
    return null
  }
  for (const event of timelineItems.nodes) {
    if (event.__typename === 'AddedToMergeQueueEvent') {
      added = queued = true
    } else if (event.__typename === 'RemovedFromMergeQueueEvent') {
      added = true
      queued = false
    } else {
      const problem = endSegment(event.beforeCommit?.oid)
      if (problem) return problem
      head = event.afterCommit?.oid
      added = queued
    }
  }
  return endSegment(headSha)
}

// Withdraw stale approvals even if repository settings also dismiss them.
// Return false if GitHub still needs a person to revoke an approval.
async function dismissStaleApprovals({ api, core, pull, approvals }) {
  let dismissedAll = true
  for (const review of approvals) {
    const message = staleApprovalMessage({ pull, review })
    if (message && !(await dismissApproval({ api, core, reviewId: review.id, message }))) dismissedAll = false
  }
  return dismissedAll
}

function staleApprovalMessage({ pull, review }) {
  if (!targetsDefaultBranch(pull)) return 'The PR no longer targets the default branch.'
  if (pull.draft) return 'The approved PR is now a draft.'
  if (pull.auto_merge) return 'Automatic merge was enabled outside this workflow.'
  if (review.commit_id !== pull.head.sha) return 'The approved commit is no longer the head.'
  return null
}

async function dismissApproval({ api, core, reviewId, message }) {
  const { github, owner, repo, pull_number } = api
  try {
    await github.rest.pulls.dismissReview({ owner, repo, pull_number, review_id: reviewId, message })
    return true
  } catch (error) {
    core.warning(`PR #${pull_number}: could not dismiss approval ${reviewId}: ${error.message}`)
    core.setFailed('An App approval could not be withdrawn. Review PR #' + pull_number + ' before merging.')
    return false
  }
}

async function readChecks({ api, headSha }) {
  const { github, owner, repo } = api
  const checkRuns = await github.paginate(github.rest.checks.listForRef, { owner, repo, ref: headSha, per_page: 100 })
  const { data: combinedStatus } = await github.rest.repos.getCombinedStatusForRef({ owner, repo, ref: headSha })
  const workflowRuns = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
    owner,
    repo,
    head_sha: headSha,
    per_page: 100,
  })
  return { checkRuns, combinedStatus, workflowRuns }
}

async function readQueueAndRequiredChecks({ api }) {
  const { github, owner, repo, pull_number } = api
  const { repository } = await github.graphql(QUEUE_AND_REQUIRED_CHECKS_QUERY, { owner, repo, number: pull_number })
  return repository.pullRequest
}

const MERGE_QUEUE_HISTORY = `
        timelineItems(
          itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]
          last: 100
        ) {
          pageInfo { hasPreviousPage }
          nodes {
            __typename
            ... on HeadRefForcePushedEvent { beforeCommit { oid } afterCommit { oid } }
          }
        }`

const QUEUE_AND_REQUIRED_CHECKS_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        isInMergeQueue
        isMergeQueueEnabled
        ${MERGE_QUEUE_HISTORY}
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 100) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun {
                      name status conclusion isRequired(pullRequestNumber: $number)
                      checkSuite { app { slug } workflowRun { event } }
                    }
                    ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`

const PULL_REQUEST_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      defaultBranchRef { name }
      pullRequest(number: $number) {
        id
        state
        isDraft
        reviewDecision
        autoMergeRequest { enabledAt }
        headRefOid
        baseRefName
        isInMergeQueue
        isMergeQueueEnabled
        ${MERGE_QUEUE_HISTORY}
      }
    }
  }`

const ENQUEUE_MUTATION = `
  mutation ($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
      mergeQueueEntry { position }
    }
  }`

// Approves and merges only the exact commit that findMergeCandidates selected,
// after a fresh check of every gate. github is GITHUB_TOKEN; appGithub is the
// App, whose approval counts as the required review. A failed or uncertain
// review change needs human attention. Other failures wait for the next run.
async function approveAndMerge({ github, appGithub, appSlug, expectedSlug, context, core, candidates, getTime = () => new Date() }) {
  const approver = approverLogin(expectedSlug)
  if (appSlug !== expectedSlug) {
    core.setFailed(`The App token belongs to "${appSlug}", but the workflow expects ${approver}.`)
    return
  }
  if (!Array.isArray(candidates)) {
    core.setFailed('The list of pull requests to merge is not an array.')
    return
  }
  const { owner, repo } = context.repo
  const windowOpen = () => isMergeWindowOpen(getTime())
  for (const candidate of candidates) {
    if (!Number.isInteger(candidate?.number) || !SHA.test(candidate?.headSha ?? '')) {
      core.warning(`Skipped an invalid candidate: ${JSON.stringify(candidate)}`)
      continue
    }
    const api = { github, owner, repo, pull_number: candidate.number }
    try {
      await approveAndMergePullRequest({ api, appGithub, core, approver, headSha: candidate.headSha, windowOpen })
    } catch (error) {
      core.warning(`PR #${candidate.number}: not merged: ${error.message}`)
    }
  }
}

async function approveAndMergePullRequest({ api, appGithub, core, approver, headSha, windowOpen }) {
  const { owner, repo, pull_number } = api
  const gates = await checkMergeGates({ api, core, approver, expectedHeadSha: headSha })
  if (!gates.ok) throw new Error(gates.reason)
  if (!windowOpen()) throw new Error('the merge window is closed')

  const approvals = gates.reviews.filter((review) => isAppApproval(review, approver) && review.commit_id === headSha)
  if (approvals.length === 0) {
    try {
      const { data: approval } = await appGithub.rest.pulls.createReview({
        owner,
        repo,
        pull_number,
        event: 'APPROVE',
        commit_id: headSha,
        body: `Approved automatically for commit ${headSha}: an untouched Dependabot update that the policy allows, ${gates.reason}.`,
      })
      if (!isAppApproval(approval, approver) || approval.commit_id !== headSha || !Number.isSafeInteger(approval.id)) {
        throw new Error('GitHub did not confirm the App approval of the selected commit')
      }
      approvals.push(approval)
    } catch (error) {
      // A timeout can happen after GitHub saved the review. Reconcile by
      // identity and SHA, and surface the uncertainty even if the read is empty.
      core.setFailed('Approval failed for PR #' + pull_number + '. Verify the App review before merging.')
      const reviews = await api.github.paginate(api.github.rest.pulls.listReviews, { owner, repo, pull_number, per_page: 100 })
      for (const review of reviews) {
        if (isAppApproval(review, approver) && review.commit_id === headSha) {
          await dismissApproval({ api, core, reviewId: review.id, message: 'The approval response could not be confirmed.' })
        }
      }
      throw error
    }
    core.info(`PR #${pull_number}: approved commit ${headSha}`)
  }

  try {
    await mergePullRequest({ github: appGithub, core, approver, owner, repo, number: pull_number, headSha, windowOpen })
  } catch (error) {
    for (const approval of approvals) {
      await dismissApproval({ api, core, reviewId: approval.id, message: 'The merge failed after approval.' })
    }
    throw error
  }
}

async function mergePullRequest({ github, core, approver, owner, repo, number, headSha, windowOpen }) {
  const { repository } = await github.graphql(PULL_REQUEST_QUERY, { owner, repo, number })
  const pull = repository.pullRequest
  const blocker =
    (pull.state !== 'OPEN' && 'the PR is not open') ||
    (pull.isDraft !== false && 'the PR is a draft') ||
    (pull.autoMergeRequest && 'GitHub auto-merge is already enabled') ||
    (pull.reviewDecision === 'CHANGES_REQUESTED' && 'a reviewer has requested changes') ||
    (pull.headRefOid !== headSha && 'the head changed after approval') ||
    (pull.baseRefName !== repository.defaultBranchRef.name && 'the PR does not target the default branch')
  if (blocker) throw new Error(blocker)
  if (pull.isMergeQueueEnabled !== true) throw new Error(NO_MERGE_QUEUE)
  if (typeof pull.isInMergeQueue !== 'boolean') throw new Error('GitHub did not confirm the queue state')
  if (pull.isInMergeQueue) {
    core.info(`PR #${number}: already in the merge queue`)
    return
  }
  // Someone can add the PR to the queue, and GitHub remove it, while this run approves.
  // This read and the addition below are separate requests, and GitHub can make the
  // addition depend only on the head commit, so a short window remains.
  const removal = queueRemovalProblem({ headSha, timelineItems: pull.timelineItems })
  if (removal) throw new Error(removal)

  if (!windowOpen()) throw new Error('the merge window is closed')
  core.info(`PR #${number}: requesting merge queue entry for commit ${headSha} as ${approver}`)
  const result = await github.graphql(ENQUEUE_MUTATION, { pullRequestId: pull.id, expectedHeadOid: headSha })
  if (!result?.enqueuePullRequest?.mergeQueueEntry) throw new Error('GitHub did not confirm the merge queue entry')
  core.info(`PR #${number}: added commit ${headSha} to the merge queue`)
}

const COPILOT_REVIEWER = 'copilot-pull-request-reviewer[bot]'
// GitHub lists a pending request as the user Copilot and the review as the bot.
const COPILOT_LOGINS = new Set(['Copilot', COPILOT_REVIEWER])

function updateKey(dependencies) {
  return dependencies?.map(({ name, version }) => `${name}@${version}`).sort().join('\n') ?? null
}

// GitHub answers 422 for a commit it no longer has, for example after cleanup.
async function getCommitIfExists({ github, owner, repo }, ref) {
  try {
    return (await github.rest.repos.getCommit({ owner, repo, ref })).data
  } catch (error) {
    if (error.status === 404 || error.status === 422) return null
    throw error
  }
}

// Dependenator uses the head ref in shell commands, so only
// characters that Dependabot uses in branch names are allowed.
const DEPENDABOT_BRANCH = /^dependabot\/[A-Za-z0-9._/@+-]+$/
const DEPENDENATOR_LABEL = 'dependenator'
const RED_CI_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure'])

// Runs before Dependenator spends AI credits. With a PR number it
// checks that PR and sets the outputs that the agent uses. Without one it starts
// the workflow for the oldest Dependabot PR that qualifies. A PR qualifies when
// CI is red on its head, or when the automerge policy leaves the update for a
// human. The newest Copilot review of the same update, if any, is context.
async function selectDependenatorCandidate({
  github, context, core, requested, instruction = '', defaultBranch, workflowFile, allowQueue = false,
  wait = pause, now = new Date(), commentApp = process.env.DEPENDENATOR_COMMENTS,
}) {
  const { owner, repo } = context.repo
  if (context.eventName === 'issue_comment') {
    await startDependenatorFromCommand({ github, context, core, defaultBranch, workflowFile })
    return
  }
  const publisher = commentApp?.match(/^([1-9][0-9]*):([1-9][0-9]*):([a-z0-9][a-z0-9-]{0,99})$/)
  if (commentApp && (!publisher || !Number.isSafeInteger(Number(publisher[1])) || !Number.isSafeInteger(Number(publisher[2])))) {
    return core.setFailed('Ugyldig DEPENDENATOR_COMMENTS. Forventet app-ID:bot-ID:slug.')
  }
  const fromSelector = context.eventName === 'schedule' || context.actor === GITHUB_ACTIONS_LOGIN
  if (!requested && (!allowQueue || !fromSelector || instruction)) {
    return core.setFailed('Oppgi et PR-nummer. Bare den aktiverte tidsplanen kan starte køen.')
  }
  if (requested && (!/^[1-9][0-9]*$/.test(requested) || !Number.isSafeInteger(Number(requested)))) {
    core.setFailed('pr-number must be a number')
    return
  }
  // A manual dispatch is the same explicit request as a bare slash command.
  if (requested && context.eventName === 'workflow_dispatch' && !fromSelector && !instruction) {
    instruction = 'Analyser PR-en på nytt.'
  }
  let numbers = [Number(requested)]
  if (!requested) {
    const open = (await github.paginate(github.rest.pulls.list, { owner, repo, state: 'open', sort: 'created', direction: 'asc', per_page: 100 }))
      .filter((pull) => pull.user?.login === DEPENDABOT_LOGIN)
    const resets = await maintainAnalysedPullRequests({ github, core, owner, repo, publisher, defaultBranch, pulls: open, wait, now })
    if (resets.length > 0) core.setOutput('resets', JSON.stringify(resets))
    numbers = open.map((pull) => pull.number)
  }
  for (const number of numbers) {
    const api = { github, owner, repo, publisher, pull_number: number }
    const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: number })
    // A team member asked for this run with /dependenator, so the PR qualifies
    // even when the agent has handled it before.
    const { reason, trigger, detail, reviewId, previousFix } = instruction
      ? await assessInstructedPullRequest({ api, pull, defaultBranch })
      : await assessDependenatorCandidate({ api, pull, defaultBranch, wait })
    if (reason) {
      core.info(`PR #${number} hoppes over: ${reason}.`)
      continue
    }
    if (!requested) {
      core.info(`PR #${number} kvalifiserer (${trigger}; ${detail}). Starter workflowen for den.`)
      await github.rest.actions.createWorkflowDispatch({
        owner,
        repo,
        workflow_id: workflowFile,
        ref: defaultBranch,
        inputs: { 'pr-number': String(number) },
      })
      return
    }
    core.info(`PR #${number} kvalifiserer på commit ${pull.head.sha} (${trigger}; ${detail}).`)
    core.setOutput('pr_number', String(number))
    core.setOutput('head_ref', pull.head.ref)
    core.setOutput('head_sha', pull.head.sha)
    core.setOutput('trigger', trigger)
    core.setOutput('review_id', reviewId ? String(reviewId) : '')
    if (previousFix) core.setOutput('previous_fix', previousFix)
    return
  }
  core.info('Ingen Dependabot-PR kvalifiserer.')
}

const LOST_FIX_TRIGGER = 'Dependabot har laget PR-en på nytt uten den tidligere rettelsen'
const REBASED_TRIGGER = 'Dependabot har rebaset PR-en etter forrige vurdering, som ikke gjorde den klar for review'

async function assessDependenatorCandidate({ api, pull, defaultBranch, wait = pause }) {
  // In automatic mode an analysed PR stays a draft until the validation has
  // passed, so the label decides whether a draft can be analysed again.
  const labelled = hasDependenatorLabel(pull)
  const reason = dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft: labelled })
  if (reason) return { reason }
  const { github, owner, repo, pull_number } = api
  const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number, per_page: 100 })
  if (commits.some((commit) => commit.author?.login !== DEPENDABOT_LOGIN)) {
    return { reason: 'har commits fra andre enn Dependabot' }
  }
  // The PR and its commits are two reads. A rebase between them would let the
  // checks and reviews below judge a head commit that nobody has checked.
  const head = commits.find((commit) => commit.sha === pull.head.sha)
  if (!head) return { reason: `head-commiten ${pull.head.sha} er ikke blant commitene, PR-en endret seg under valget` }
  if (!checkProvenance({ headSha: pull.head.sha, commits }).ok) {
    return { reason: 'kan ikke bekrefte én verifisert Dependabot-commit' }
  }
  let previousFix = null
  let rebased = false
  if (labelled) {
    const analysed = await assessAnalysedPullRequest({ api, pull, head })
    if (analysed.reason) return { reason: analysed.reason }
    previousFix = analysed.previousFix ?? null
    rebased = Boolean(analysed.rebased)
    // After a reset the PR keeps its conflict until Dependabot rebases it. An
    // analysis of that head could not be merged.
    if (previousFix || rebased) {
      const current = await readWithMergeability(api, wait)
      if (current.head.sha !== pull.head.sha) return { reason: 'PR-en endret seg under valget' }
      if (current.mergeable_state === 'dirty') return { reason: 'venter på at Dependabot løser konflikten med standardbranchen' }
    }
  }
  const checks = await readChecks({ api, headSha: pull.head.sha })
  const redCi = hasFailedCi(checks)
  if (rebased) {
    // A red check after the rebase most likely fails as in the last
    // assessment, for example CodeQL before it supports a new Kotlin version.
    if (redCi) return { reason: 'CI er rød etter rebasen' }
    if (summarizeChecks(checks).state !== 'success') return { reason: 'venter på at CI blir ferdig etter rebasen' }
  }
  const policy = classifyUpdate(parseUpdatedDependencies(head.commit.message), await dependabotEcosystem(api, pull))
  // Automerge skips drafts, so a rebased draft needs a new assessment also
  // when the policy would allow automerge.
  if (!redCi && policy.automerge && !previousFix && !rebased) return { reason: `oppdateringen oppfyller versjonsreglene for automerge (${policy.reason})` }
  if (!(await confirmedPush(api, pull.head, DEPENDABOT_LOGIN))) {
    return { reason: 'kan ikke bekrefte at Dependabot satte siste commit' }
  }
  const reviewIds = await findCopilotReviewsOfUpdate({ api, pull, head })
  // The trigger goes into the agent's prompt. It is a fixed text, because the
  // policy reason quotes the commit message, which is upstream data.
  let trigger = 'oppdateringen krever menneskelig vurdering'
  if (redCi) trigger = 'CI feilet på head-commiten'
  if (rebased) trigger = REBASED_TRIGGER
  if (previousFix) trigger = LOST_FIX_TRIGGER
  return {
    trigger,
    detail: policy.reason,
    reviewId: reviewIds.length > 0 ? Math.max(...reviewIds) : null,
    previousFix,
  }
}

function hasDependenatorLabel(pull) {
  return Boolean(pull.labels?.some((label) => label.name === DEPENDENATOR_LABEL))
}

// finalize marks the analysis comment with the head it analysed. A PR with the
// label is analysed again only when Dependabot has changed the update since,
// or when Dependabot has replaced the agent's fix with a commit of its own.
// Only a marker that is the whole last non-blank line counts, the same rule as
// in finalize. The agent writes the text above it, so other markers are not trusted.
const ANALYSED_HEAD = /^<!-- dependenator-head ([0-9a-f]{40}) -->$/
// night_validation writes this line when it hands the assessment to the
// validation. It removes such lines from the agent's text first.
const VALIDATION_HANDOFF = /^<!-- dependency-validation ([1-9][0-9]*) ([0-9a-f]{40}) (ready|manual) -->$/
const GITHUB_ACTIONS_LOGIN = 'github-actions[bot]'
function lastNonBlankLine(text) {
  return (text ?? '').split('\n').map((line) => line.trim()).filter(Boolean).at(-1)
}

// En App-kommentar beholder ID-en når en ny vurdering erstatter den gamle.
// Bind vurdert head, overlevert head og rapport til samme, entydige versjon.
function appAnalysis({ id, body, updated_at }) {
  const lines = body.split('\n')
  const status = lines[0].match(/^<!-- dependenator-status ([1-9][0-9]*) ([1-9][0-9]*) ([1-9][0-9]*) -->$/)
  const sha = lastNonBlankLine(body)?.match(ANALYSED_HEAD)?.[1]
  if (!status || !sha || !Number.isSafeInteger(id) || id <= 0 ||
      !status.slice(1).every(value => Number.isSafeInteger(Number(value))) ||
      validationHandoff(body)?.run !== status[1]) return null
  const unique = prefix => lines.filter(line => line.startsWith(prefix)).length === 1
  if (!unique('<!-- dependenator-status ') || !unique('<!-- dependenator-head ') ||
      !unique('<!-- dependency-validation-result ') || !unique('<!-- /dependency-validation-result')) return null
  const start = lines.indexOf('<!-- dependency-validation-result ' + status[2] + ' ' + status[3] + ' -->')
  const end = lines.indexOf('<!-- /dependency-validation-result -->')
  if (start <= lines.findIndex(line => VALIDATION_HANDOFF.test(line)) || end <= start + 1 ||
      lines.some(line => line.startsWith('<!-- gh-aw-execution:'))) return null
  return { id, body, sha, run: Number(status[1]), updatedAt: updated_at, result: lines.slice(start + 1, end) }
}

async function listAnalyses({ github, owner, repo, pull_number, publisher }) {
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pull_number, per_page: 100 })
  const legacy = comments
    .filter((comment) => comment.user?.login === GITHUB_ACTIONS_LOGIN && !comment.body?.startsWith('<!-- dependenator-status '))
    .map((comment) => ({ id: comment.id, body: comment.body ?? '', sha: lastNonBlankLine(comment.body)?.match(ANALYSED_HEAD)?.[1] }))
    .filter((analysis) => analysis.sha)
  if (!publisher) return legacy

  const [, appId, botId, slug] = publisher
  const own = comments.filter(c => c.user?.login === slug + '[bot]' && c.user.id === Number(botId) &&
    c.performed_via_github_app?.id === Number(appId) && c.body?.startsWith('<!-- dependenator-status '))
  if (own.length === 0) return legacy
  // Uklare data skal aldri føre til ny validering eller tilbakestilling fra et eldre resultat.
  const current = own.length === 1 && appAnalysis(own[0])
  if (!current) return []
  for (const entry of legacy) {
    const run = validationHandoff(entry.body)?.run ?? entry.body.match(/^<!-- dependenator-uten-analyse ([1-9][0-9]*) -->$/m)?.[1]
    entry.run = Number.isSafeInteger(Number(run)) ? Number(run) : 0
  }
  // Behold opprinnelig rekkefølge for gamle kommentarer uten kjørings-ID.
  return [...legacy, current].sort((a, b) => a.run - b.run)
}

async function latestAnalysis(api) {
  return (await listAnalyses(api)).at(-1)
}

// The newest analysis that was handed to validation. A later analysis that
// failed has no handoff, so a retry still finds the fix before it.
function latestHandoff(analyses) {
  return analyses.filter((analysis) => validationHandoff(analysis.body)).at(-1)
}

// The head that night_validation sent to validation. It differs from the
// analysed head when the agent pushed a fix.
function validationHandoff(body) {
  const lines = body.split('\n').filter((line) => line.startsWith('<!-- dependency-validation '))
  const match = lines.length === 1 ? lines[0].match(VALIDATION_HANDOFF) : null
  return match && { run: match[1], head: match[2], verdict: match[3] }
}

// Called for a labelled PR whose commits are all from Dependabot. A fix on the
// head that was sent to validation is then gone, for example after
// @dependabot recreate. The fix is everything on top of the newest Dependabot
// commit below that head, also when an earlier /dependenator analysed a head
// that already had a fix. A merge commit or a long history gives no fix, so a
// change from the default branch is not passed on as the agent's fix.
const LOST_FIX_DEPTH = 20
async function lostFix(api, analysis) {
  const handoff = analysis && validationHandoff(analysis.body)
  if (!handoff) return null
  let sha = handoff.head
  for (let depth = 0; depth < LOST_FIX_DEPTH; depth++) {
    const commit = await getCommitIfExists(api, sha)
    if (!commit) return null
    if (commit.author?.login === DEPENDABOT_LOGIN) return sha === handoff.head ? null : `${sha}...${handoff.head}`
    if (commit.parents?.length !== 1) return null
    sha = commit.parents[0].sha
  }
  return null
}

async function assessAnalysedPullRequest({ api, pull, head }) {
  const analyses = await listAnalyses(api)
  const analysis = analyses.at(-1)
  if (!analysis || analysis.sha === head.sha) return { reason: 'har allerede etiketten dependenator' }
  const previousFix = await lostFix(api, latestHandoff(analyses))
  if (previousFix) return { previousFix }
  const commit = await getCommitIfExists(api, analysis.sha)
  const key = updateKey(parseUpdatedDependencies(head.commit.message))
  if (commit && key && updateKey(parseUpdatedDependencies(commit.commit.message)) === key) {
    // The PR stayed a draft. The rebased head may now pass when the analysis
    // recommended review, for example after a conflict, or when CI was red on
    // the analysed head, for example because a CI tool did not yet support the
    // update. Other assessments stay as they are until the update changes.
    if (pull.draft && (validationHandoff(analysis.body)?.verdict === 'ready' || (hasFailedCi(await readChecks({ api, headSha: analysis.sha }))))) return { rebased: true }
    return { reason: 'har allerede etiketten dependenator, og Dependabot har ikke endret oppdateringen' }
  }
  return {}
}

// The selector and automerge inspect the same sources. A cancellation, a
// pending approval or an absent required check is not a reason to spend credits.
function hasFailedCi({ checkRuns, workflowRuns, combinedStatus }) {
  const failed = (run) => run.status === 'completed' && RED_CI_CONCLUSIONS.has(run.conclusion)
  return checkRuns.some(failed) || workflowRuns.some(failed) ||
    (combinedStatus.total_count > 0 && ['failure', 'error'].includes(combinedStatus.state))
}

async function assessInstructedPullRequest({ api, pull, defaultBranch }) {
  const reason = dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft: true })
  if (reason) return { reason }
  const assessment = { trigger: 'et teammedlem ba om en vurdering', detail: 'instruks', reviewId: null }
  if (!hasDependenatorLabel(pull)) return assessment
  const { github, owner, repo, pull_number } = api
  const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number, per_page: 100 })
  if (commits.some((commit) => commit.author?.login !== DEPENDABOT_LOGIN)) return assessment
  const previousFix = await lostFix(api, latestHandoff(await listAnalyses(api)))
  return previousFix ? { ...assessment, previousFix } : assessment
}

const RECREATE_COMMAND = '@dependabot recreate'
const VALIDATION_WORKFLOW = 'dependency-validation.yaml'
const MERGEABILITY_READS = 4
const MERGEABILITY_PAUSE_MS = 3000

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// GitHub computes mergeability in the background. The first read after a
// change to the PR or the default branch has mergeable null, and a conflict
// shows only in a later read.
async function readWithMergeability({ github, owner, repo, pull_number }, wait) {
  for (let read = 1; ; read++) {
    const { data } = await github.rest.pulls.get({ owner, repo, pull_number })
    if (data.mergeable !== null || read === MERGEABILITY_READS) return data
    await wait(MERGEABILITY_PAUSE_MS)
  }
}

// Runs in the scheduled selection, before any AI. Keeps analysed PRs moving
// without a new analysis. A failure on one PR is a warning, so it does not stop
// the selection. Returns the PRs that the job reset_conflicts should set back
// to Dependabot's commit, because the selector has no write access to code.
async function maintainAnalysedPullRequests({ github, core, owner, repo, publisher, defaultBranch, pulls, wait, now = new Date() }) {
  const resets = []
  for (const listed of pulls.filter(hasDependenatorLabel)) {
    const api = { github, owner, repo, publisher, pull_number: listed.number }
    try {
      const pull = await readWithMergeability(api, wait)
      if (dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft: true })) continue
      if (pull.mergeable_state === 'dirty') {
        const reset = await handleConflict({ api, core, pull, defaultBranch, now })
        if (reset && resets.length < MAX_RESETS) resets.push(reset)
      } else if (pull.draft) {
        if (pull.mergeable === true) await remindAfterReset({ api, core, pull, now, defaultBranch, conflict: false })
        await validateAgain({ api, core, pull, defaultBranch, now })
      }
    } catch (error) {
      core.warning(`PR #${listed.number}: ${error.message}`)
    }
  }
  return resets
}

const MAX_RESETS = 10
const RESET_MARKER = /^<!-- dependenator-reset ([0-9a-f]{40}) ([0-9a-f]{40}) -->$/
const RESET_PATIENCE_MS = 2 * 24 * 60 * 60 * 1000

// Dependabot stops rebasing a PR once someone else has pushed to it, and it
// ignores @dependabot recreate from github-actions[bot]. When the agent's fix
// can be found again, the PR is set back to Dependabot's own commit. Dependabot
// then resolves the conflict as for any of its PRs, and the selector analyses
// the new head with the lost fix as a starting point. Otherwise a person is
// asked to follow up, for example when a reset would discard a change from a
// person.
async function handleConflict({ api, core, pull, defaultBranch, now }) {
  const { github, owner, repo, pull_number } = api
  const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number, per_page: 100 })
  if (commits.every((commit) => commit.author?.login === DEPENDABOT_LOGIN)) {
    await remindAfterReset({ api, core, pull, now, defaultBranch, conflict: true })
    return null
  }
  const { target, blocker, manual } = await resetTarget({ api, pull, commits })
  if (target) {
    core.info(`PR #${pull_number} har konflikt. Setter den tilbake til Dependabots commit ${target}, så Dependabot kan løse konflikten.`)
    return { number: pull_number, ref: pull.head.ref, head: pull.head.sha, target }
  }
  const head = commits.find((commit) => commit.sha === pull.head.sha)
  const since = Date.parse(head?.commit?.committer?.date)
  if (!Number.isFinite(since)) return null
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pull_number, per_page: 100 })
  const marker = `<!-- dependenator-refresh ${pull.head.sha} -->`
  const explained = comments.some(
    (comment) => comment.user?.login === GITHUB_ACTIONS_LOGIN && Date.parse(comment.created_at) >= since && comment.body?.split('\n').includes(marker),
  )
  if (explained) return null
  const body = [
    marker,
    `PR-en har konflikt med \`${defaultBranch}\`. ${blocker}`,
    '',
    manual
      ? 'Løs konflikten manuelt og ta vare på eksisterende commits før en ny vurdering med `/dependenator`.'
      : `Løs konflikten, eller kommenter \`${RECREATE_COMMAND}\` og deretter \`/dependenator\` for en ny vurdering.`,
  ]
  await github.rest.issues.createComment({ owner, repo, issue_number: pull_number, body: body.join('\n') })
  core.info(`PR #${pull_number} har konflikt. Ba et menneske følge opp.`)
  return null
}

// The commit to reset to, or why a reset would lose something that the
// selector cannot give back.
async function resetTarget({ api, pull, commits }) {
  if (commits.some((commit) => ![DEPENDABOT_LOGIN, GITHUB_ACTIONS_LOGIN].includes(commit.author?.login))) {
    return { manual: true, blocker: 'Den har endringer fra et menneske eller en annen bidragsyter.' }
  }
  const analysis = latestHandoff(await listAnalyses(api))
  const fix = validationHandoff(analysis?.body ?? '')?.head === pull.head.sha && (await lostFix(api, analysis))
  const target = fix && fix.split('...')[0]
  if (!target || !commits.some((commit) => commit.sha === target)) {
    return { blocker: 'Workflowen kan ikke finne Copilot-rettelsen igjen etter en ny PR fra Dependabot.' }
  }
  const updates = commits.filter((commit) => commit.author?.login === DEPENDABOT_LOGIN)
  if (!checkProvenance({ headSha: target, commits: updates }).ok || commits[0]?.sha !== target ||
      commits.at(-1)?.sha !== pull.head.sha || !(await confirmedPush(api, pull.head, GITHUB_ACTIONS_LOGIN))) {
    return { manual: true, blocker: 'Kan ikke bekrefte historikken fra Dependabot og GitHub Actions.' }
  }
  return { target }
}

// The job reset_conflicts writes the reset marker. Dependabot rebases a PR
// whose own commit has a conflict. If it has not done so after two days, for
// example because it stops rebasing PRs that are older than 30 days, a person
// is asked once to request it. When Dependabot's commit has no conflict, only
// the fix had one, and Dependabot will not rebase on its own. A person is then
// asked at once, because the fix would conflict again on the same commit.
async function remindAfterReset({ api, core, pull, now, defaultBranch, conflict }) {
  const { github, owner, repo, pull_number } = api
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pull_number, per_page: 100 })
  const own = comments.filter((comment) => comment.user?.login === GITHUB_ACTIONS_LOGIN)
  const reset = own.findLast((comment) => comment.body?.split('\n').some((line) => line.match(RESET_MARKER)?.[2] === pull.head.sha))
  if (!reset || (conflict && now.getTime() - Date.parse(reset.created_at) < RESET_PATIENCE_MS)) return
  const marker = `<!-- dependenator-refresh ${pull.head.sha} -->`
  if (own.some((comment) => comment.body?.split('\n').includes(marker))) return
  const reason = conflict
    ? 'Dependabot har ikke løst konflikten to døgn etter at workflowen satte PR-en tilbake til Dependabots commit.'
    : `Konflikten med \`${defaultBranch}\` lå i Copilot-rettelsen, ikke i Dependabots commit. Dependabot rebaser derfor ikke PR-en selv.`
  const body = [marker, reason, '', `Kommenter \`@dependabot rebase\`. Copilot legger deretter inn rettelsen på nytt oppå siste \`${defaultBranch}\`.`]
  await github.rest.issues.createComment({ owner, repo, issue_number: pull_number, body: body.join('\n') })
  core.info(`PR #${pull_number} trenger en rebase fra Dependabot etter tilbakestillingen. Ba et menneske be om den.`)
}

// An assessment that the validation could not confirm because CI was red or
// still running stays a draft. When every check on the same head has turned
// green since, the validation runs once more. The report decides as before.
async function validateAgain({ api, core, pull, defaultBranch, now }) {
  const { github, owner, repo, pull_number } = api
  const analysis = await latestAnalysis(api)
  const handoff = analysis && validationHandoff(analysis.body)
  if (!handoff || handoff.head !== pull.head.sha || handoff.verdict !== 'ready') return
  const lines = analysis.result ?? analysis.body.split('\n')
  if (!analysis.result && !lines.some((line) => line.startsWith('<!-- dependency-validation-result '))) return
  const checkLines = lines.filter((line) => line.startsWith('- Kontroll av publiserte GitHub-sjekker og statuser: '))
  if (!checkLines.length || (analysis.result && checkLines.length !== 1) || checkLines[0].endsWith(': bestått')) return
  if (api.publisher) {
    // Ved overgang fra Actions eller utløpt lagringstid må vurderingen lages på nytt.
    const age = analysis.updatedAt == null ? 0 : now - Date.parse(analysis.updatedAt)
    if (!analysis.result || !Number.isFinite(age) || age >= 29 * 24 * 60 * 60 * 1000) {
      return core.info('PR #' + pull_number + ': Mangler et ferskt vurderingsgrunnlag for appen. Start en ny vurdering med /dependenator.')
    }
  }
  const checks = await readChecks({ api, headSha: pull.head.sha })
  if (summarizeChecks(checks).state !== 'success') return
  const { checkRuns: runs, combinedStatus: combined } = checks
  const statuses = combined.statuses ?? []
  if (statuses.some((status) => status.state !== 'success')) return
  const times = [...runs.map((run) => run.completed_at), ...statuses.map((status) => status.updated_at)]
    .map(Date.parse)
    .filter(Number.isFinite)
  if (times.length === 0) return
  const changed = new Date(Math.max(...times)).toISOString()
  const validations = await github.paginate(github.rest.actions.listWorkflowRuns, {
    owner, repo, workflow_id: VALIDATION_WORKFLOW, event: 'workflow_dispatch', created: `>=${changed}`, per_page: 100,
  })
  if (validations.some((run) => run.display_title?.includes(`#${pull_number} · ${pull.head.sha}`))) return
  await github.rest.actions.createWorkflowDispatch({
    owner,
    repo,
    workflow_id: VALIDATION_WORKFLOW,
    ref: defaultBranch,
    inputs: { 'pr-number': String(pull_number), 'head-sha': pull.head.sha, 'analysis-run': handoff.run, 'comment-id': String(analysis.id) },
  })
  core.info(`PR #${pull_number}: CI er grønn etter forrige validering. Validerer ${pull.head.sha} på nytt.`)
}

const DEPENDENATOR_COMMAND = /^\/dependenator(?:\s+([\s\S]*))?$/
const MAX_INSTRUCTION_LENGTH = 4000

// Runs when someone comments on a PR. Starts the workflow with the text after
// /dependenator as an instruction, when the author can write to the repository.
async function startDependenatorFromCommand({ github, context, core, defaultBranch, workflowFile }) {
  const { owner, repo } = context.repo
  const { issue, comment } = context.payload
  // An edited comment would start the same request again.
  if (context.payload.action !== 'created') return core.info('Bare nye kommentarer kan starte /dependenator.')
  const match = comment?.body?.trim().match(DEPENDENATOR_COMMAND)
  if (!match) return core.info('Kommentaren starter ikke med /dependenator.')
  if (!issue?.pull_request) return core.info('/dependenator gjelder bare PR-er.')
  const login = comment.user?.login
  if (!login || comment.user.type !== 'User' || login !== context.actor) {
    return core.info('Bare en personlig kommentar fra forfatteren kan starte /dependenator.')
  }
  const { data: access } = await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login })
  if (!['admin', 'write'].includes(access.permission)) {
    return core.info(`Kommentar ${comment.id}: forfatteren har ikke skrivetilgang til repoet.`)
  }
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: issue.number })
  const reason = dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft: true })
  if (reason) return core.info(`PR #${issue.number} hoppes over: ${reason}.`)
  const text = (match[1] ?? '').trim() || 'Analyser PR-en på nytt.'
  const instruction = `Fra @${login}: ${text}`.slice(0, MAX_INSTRUCTION_LENGTH)
  core.info(`Kommentar ${comment.id} ba om /dependenator på PR #${issue.number}. Starter workflowen.`)
  await github.rest.actions.createWorkflowDispatch({
    owner,
    repo,
    workflow_id: workflowFile,
    ref: defaultBranch,
    inputs: { 'pr-number': String(issue.number), instruction },
  })
}

function dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft = false } = {}) {
  if (pull.state !== 'open') return 'er ikke åpen'
  if (pull.user?.login !== DEPENDABOT_LOGIN) return 'er ikke opprettet av Dependabot'
  if (pull.draft && !allowDraft) return 'er et utkast'
  if (pull.base.ref !== defaultBranch) return 'går ikke mot standardbranchen'
  if (pull.head.repo?.full_name !== pull.base.repo.full_name) return 'kommer fra en fork'
  if (!DEPENDABOT_BRANCH.test(pull.head.ref)) return 'har et uventet branchnavn'
  return null
}

// Copilot reviews of the head commit, or of an earlier Dependabot commit with
// the same update. A rebase by Dependabot moves the same update to a new commit.
async function findCopilotReviewsOfUpdate({ api, pull, head }) {
  const { github, owner, repo, pull_number } = api
  const reviews = (await github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number, per_page: 100 })).filter(
    (review) => COPILOT_LOGINS.has(review.user?.login) && review.commit_id && review.state !== 'PENDING',
  )
  const key = updateKey(parseUpdatedDependencies(head.commit.message))
  const sameUpdate = new Map([[pull.head.sha, true]])
  const ids = []
  for (const review of reviews) {
    if (!sameUpdate.has(review.commit_id)) {
      sameUpdate.set(review.commit_id, Boolean(key) && (await hasUpdate(api, review.commit_id, key)))
    }
    if (sameUpdate.get(review.commit_id)) ids.push(review.id)
  }
  return ids
}

async function hasUpdate(api, sha, key) {
  const commit = await getCommitIfExists(api, sha)
  return commit?.author?.login === DEPENDABOT_LOGIN && updateKey(parseUpdatedDependencies(commit.commit.message)) === key
}

module.exports = {
  parseUpdatedDependencies,
  classifyUpdate,
  checkProvenance,
  summarizeChecks,
  summarizeRequiredChecks,
  isMergeWindowOpen,
  findMergeCandidates,
  approveAndMerge,
  selectDependenatorCandidate,
}
