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
// Other missing types need review unless updatePolicy proves a dev patch. An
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
function dependabotEcosystem(pull, files) {
  const ecosystem = pull.head.ref.split('/')[1]
  if (!files.length || files.length >= MAX_LISTED_FILES ||
      (pull.changed_files !== undefined && pull.changed_files !== files.length)) return 'unconfirmed_files'
  const paths = files.flatMap((file) => [file.filename, file.previous_filename ?? file.filename])
  if (paths.some((path) => !path || typeof path !== 'string')) return 'unconfirmed_files'
  if (paths.some((path) => /^\.github\/workflows\/[^/]+\.lock\.ya?ml$/.test(path))) return 'compiled_workflow'
  if (ecosystem === 'github_actions') return paths.every(isActionFile) ? ecosystem : 'unconfirmed_files'
  return paths.some(isActionFile) ? 'unconfirmed_files' : ecosystem
}

// Dependabot sometimes omits update-type on a security update. Infer only a
// single, exact devDependency patch from blobs on the verified commit and its
// parent. Never use the PR title, an abbreviated patch or a moving branch.
const PIN = /^[1-9]\d{0,7}\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/
function exactDevPatch(before, after, { name, version }) {
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !PIN.test(version)) return false
  const old = JSON.parse(before)
  const next = JSON.parse(after)
  const prev = old?.devDependencies?.[name]
  if (typeof prev !== 'string' || !PIN.test(prev) || next?.devDependencies?.[name] !== version) return false
  const [major, minor, patch] = prev.split('.')
  const [a, b, c] = version.split('.')
  if (major !== a || minor !== b || Number(c) <= Number(patch)) return false
  // Reject ambiguous keys, escaped spellings and any other byte change.
  const key = JSON.stringify(name)
  const prefix = before.split(key)
  if (prefix.length !== 2 || before.includes('\\') || before.split('"devDependencies"').length !== 2) return false
  const value = prefix[1].match(/^\s*:\s*("[0-9.]+")/)
  if (value?.[1] !== JSON.stringify(prev)) return false
  return before.replace(key + value[0], key + value[0].replace(value[1], JSON.stringify(version))) === after
}

async function confirmedDevPatch({ github, owner, repo }, head, pull, dependency, listed) {
  const parent = head.parents?.[0]?.sha
  if (head.parents?.length !== 1 || !COMMIT_SHA.test(parent) || pull.changed_files !== 1 ||
      !github.rest.repos.getContent || !github.rest.repos.getCommit) return false
  try {
    const { data } = await github.rest.repos.getCommit({ owner, repo, ref: head.sha })
    const file = data.files?.[0]
    if (data.sha !== head.sha || data.parents?.length !== 1 || data.parents[0].sha !== parent ||
        data.files?.length !== 1 || file.filename !== listed.filename || file.sha !== listed.sha || file.status !== 'modified' ||
        file.previous_filename || file.additions !== 1 || file.deletions !== 1 ||
        !COMMIT_SHA.test(file.sha) || !/^(?:[a-zA-Z0-9_@-][a-zA-Z0-9._@-]*\/)*package\.json$/.test(file.filename)) return false
    const read = async ref => {
      const { data: blob } = await github.rest.repos.getContent({ owner, repo, ref, path: file.filename })
      if (blob.type !== 'file' || blob.path !== file.filename || blob.encoding !== 'base64' ||
          !Number.isSafeInteger(blob.size) || blob.size > 256 * 1024 || typeof blob.content !== 'string' ||
          (ref === head.sha && blob.sha !== file.sha)) throw Error('Unexpected manifest')
      const bytes = Buffer.from(blob.content, 'base64')
      if (bytes.length !== blob.size) throw Error('Incomplete manifest')
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    }
    const [before, after] = await Promise.all([read(parent), read(head.sha)])
    return exactDevPatch(before, after, dependency)
  } catch {
    return false
  }
}

// This policy also runs in the key-holding service. Recognise a small subset
// of pnpm's block mappings, never execute a parser from the consumer. Flow
// mappings, aliases, escaped keys and unknown selectors require review.
const WORKSPACE = 'pnpm-workspace.yaml'
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z][a-z0-9._-]*$/
function workspaceAllowsUpdate(text, dependencies) {
  const names = new Set(dependencies.map(d => d.name))
  if (dependencies.some(d => !PACKAGE.test(d.name)) || /[\x00-\x09\x0b\x0c\x0e-\x1f\u0085\u2028\u2029\uFEFF]|\r(?!\n)/.test(text)) return false
  const keys = new Set(), rules = new Set()
  const literal = s => s.match(/^"([^"\\]+)"$/)?.[1] ?? s.match(/^'([^']+)'$/)?.[1] ??
    (/^[a-zA-Z0-9_.^~-][a-zA-Z0-9_./@~^*<>=+-]*$/.test(s) ? s : null)
  let section, indent
  for (const raw of text.split(/\r?\n/)) {
    if (raw.length > 1024) return false
    const line = raw.replace(/(?:^| )#.*/, '').trimEnd()
    if (!line) continue
    if (section && section !== 'overrides' && /^ +- /.test(line) && literal(line.trim().slice(2))) continue
    const field = /^( *)([^ :][^:]*):(?: +(.+))?$/.exec(line)
    if (!field) return false
    const [, spaces, token, value] = field
    const key = literal(token)
    if (!key) return false
    if (!spaces) {
      if (!/^[a-zA-Z][\w-]*$/.test(key) || keys.has(key)) return false
      keys.add(key)
      section = key
      if (key === 'overrides') {
        if (value !== undefined) return false
        continue
      }
    } else if (!section || key === 'overrides') return false
    if (section !== 'overrides') {
      if (value && !literal(value) && !(value.startsWith('[') && value.endsWith(']') &&
          value.slice(1, -1).split(',').every(item => literal(item.trim())))) return false
      continue
    }
    indent ??= spaces
    if (indent !== spaces || rules.has(key) || !/^(?:-|[~^]?\d+(?:\.\d+){0,2})$/.test(literal(value ?? ''))) return false
    rules.add(key)
    const parts = key.split(/>(?=[a-z@])/)
    if (parts.length > 2) return false
    for (const part of parts) {
      const name = part.replace(/@[<>~=^]{0,2}\d[.0-9]*(?: [<>=]{1,2}\d[.0-9]*)?$/, '')
      if (!PACKAGE.test(name) || names.has(name)) return false
    }
  }
  return !keys.has('overrides') || rules.size > 0
}

async function clearWorkspace({ github, owner, repo }, ref, dependencies) {
  if (!COMMIT_SHA.test(ref)) return false
  let blob
  try {
    blob = (await github.rest.repos.getContent({ owner, repo, path: WORKSPACE, ref })).data
  } catch (error) {
    return error?.status === 404
  }
  if (blob?.type !== 'file' || blob.path !== WORKSPACE || blob.encoding !== 'base64' || !COMMIT_SHA.test(blob.sha) ||
      !Number.isSafeInteger(blob.size) || blob.size > 64 * 1024 || typeof blob.content !== 'string') return false
  const bytes = Buffer.from(blob.content, 'base64')
  if (bytes.length !== blob.size || bytes.toString('base64') !== blob.content.replaceAll(/\r?\n/g, '')) return false
  try {
    return workspaceAllowsUpdate(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), dependencies)
  } catch {
    return false
  }
}

async function updatePolicy(api, pull, head) {
  const message = head.commit.message
  const dependencies = parseUpdatedDependencies(message)
  const { github, owner, repo, pull_number } = api
  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number, per_page: 100 })
  const ecosystem = dependabotEcosystem(pull, files)
  let policy = classifyUpdate(dependencies, ecosystem)
  if (ecosystem !== 'npm_and_yarn') return policy
  const paths = files.flatMap(f => [f.filename, f.previous_filename].filter(Boolean))
  if (paths.some(path => /(?:^|\/)pnpm-workspace\.ya?ml$/.test(path))) {
    return { automerge: false, reason: 'pnpm workspace changes require review' }
  }
  if (!policy.automerge) {
    if (dependencies?.length !== 1 || Object.hasOwn(dependencies[0], 'updateType') || isSelf(dependencies[0].name)) return policy
    const metadata = message.slice(message.lastIndexOf(METADATA_START) + METADATA_START.length).split(METADATA_END)[0]
    if (!/^  dependency-type: direct:development$/m.test(metadata) || metadata.split('\n').length !== 3) return policy
    if (!await confirmedDevPatch(api, head, pull, dependencies[0], files[0])) return policy
    policy = { automerge: true, reason: 'one exact npm development patch verified against both manifests' }
  }
  if (paths.some(path => /(?:^|\/)package\.json$/.test(path)) && !await clearWorkspace(api, head.sha, dependencies)) {
    return { automerge: false, reason: 'could not rule out a pnpm override of the updated package' }
  }
  return policy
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
async function findMergeCandidates({ github, context, core, now = new Date(), expectedSlug, preview = false, wait = pause, refreshReports = false }) {
  const approver = preview ? null : approverLogin(expectedSlug)
  const { owner, repo } = context.repo
  const windowOpen = preview || isMergeWindowOpen(now)
  if (!windowOpen) core.info('The merge window is closed. This run merges no pull requests.')

  // Lists PRs on every base, so it also finds App approvals on retargeted PRs.
  const pulls = await github.paginate(github.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 })
  const candidates = []
  const pending = []
  async function inspect(number, expectedHeadSha) {
    const api = { github, owner, repo, pull_number: number }
    const log = (message) => core.info(`PR #${number}: ${message}`)
    try {
      const gates = await checkMergeGates({ api, core, approver, windowOpen, expectedHeadSha })
      if (preview && expectedHeadSha === undefined && gates.pendingHead) {
        pending.push({ number, headSha: gates.pendingHead })
      } else if (gates.ok) {
        candidates.push({ number, headSha: gates.headSha })
        log(`ready to merge commit ${gates.headSha}`)
      } else {
        log(`not ready: ${gates.reason}`)
      }
    } catch (error) {
      core.warning(`PR #${number}: evaluation failed: ${error.message}`)
    }
  }
  for (const pull of pulls.filter(isDependabotPullRequest)) {
    await inspect(pull.number)
    if (refreshReports && !preview && hasDependenatorLabel(pull)) {
      await refreshReport({ github, owner, repo, pull_number: pull.number }, pull, context.payload?.repository, core)
    }
  }
  // GitHub recomputes mergeability asynchronously after a base change. In preview,
  // wait once for the whole batch, then repeat all gates against the original head.
  if (pending.length) {
    await wait(MERGEABILITY_PAUSE_MS)
    for (const { number, headSha } of pending) await inspect(number, headSha)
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
    if (pull.mergeable === false) return blocked('has a merge conflict')
    return { ...blocked('GitHub has not computed mergeability yet'), pendingHead: pull.mergeable === null ? headSha : undefined }
  }

  const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number, per_page: 100 })
  const provenance = checkProvenance({ headSha, commits })
  if (!provenance.ok) return provenance
  const policy = await updatePolicy(api, pull, commits[0])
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
  const ownerReview = codeOwnerBlocker(state)
  if (ownerReview) return blocked(ownerReview)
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

// A CODEOWNERS file can request optional reviews. Wait for the request only
// when an active ruleset requires it. GitHub still enforces all reviews.
function codeOwnerBlocker(state) {
  if (state.reviewDecision === 'CHANGES_REQUESTED') return 'a reviewer has requested changes'
  if (state.reviewDecision === 'APPROVED') return null
  const rules = state.baseRef?.rules
  const reviews = state.reviewRequests
  const incomplete = 'GitHub did not confirm all code owner requirements'
  if (rules?.pageInfo?.hasNextPage !== false || !Array.isArray(rules.nodes)) return incomplete
  for (const rule of rules.nodes) {
    if (!rule?.type) return incomplete
    if (rule.type !== 'PULL_REQUEST') continue
    const enforcement = rule.repositoryRuleset?.enforcement
    const required = rule.parameters?.requireCodeOwnerReview
    if (enforcement === 'DISABLED' || enforcement === 'EVALUATE') continue
    if (enforcement !== 'ACTIVE' || typeof required !== 'boolean') return incomplete
    if (!required) continue
    if (reviews?.pageInfo?.hasNextPage !== false || !Array.isArray(reviews.nodes) ||
        reviews.nodes.some(r => typeof r?.asCodeOwner !== 'boolean')) return incomplete
    if (reviews.nodes.some(r => r.asCodeOwner)) return 'waiting for required code owner review'
  }
  return null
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
        reviewDecision
        reviewRequests(first: 100) {
          pageInfo { hasNextPage }
          nodes { asCodeOwner }
        }
        baseRef {
          rules(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              type
              repositoryRuleset { enforcement }
              parameters { ... on PullRequestParameters { requireCodeOwnerReview } }
            }
          }
        }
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
const RED_TRIGGER = 'CI feilet på head-commiten'
const RED_CI_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure'])

// Runs before Dependenator spends AI credits. With a PR number it
// checks that PR and sets the outputs that the agent uses. Without one it starts
// one workflow, oldest first within each priority. A PR qualifies when
// CI is red on its head, or when the automerge policy leaves the update for a
// human. The newest Copilot review of the same update, if any, is context.
async function selectDependenatorCandidate({ github, context, core, requested, instruction = '', defaultBranch, workflowFile, allowQueue = false, wait = pause, now = new Date() }) {
  const { owner, repo } = context.repo
  // Selection is the only source of the PR checkout. Never accept a caller override.
  if (context.eventName === 'workflow_dispatch' && context.payload?.inputs?.aw_context) {
    core.setFailed('Dependenator velger selv hvilken PR som skal vurderes. La aw_context stå tom.')
    return
  }
  if (context.eventName === 'issue_comment') {
    await startDependenatorFromCommand({ github, context, core, defaultBranch, workflowFile })
    return
  }
  const fromSelector = context.eventName === 'schedule' || context.actor === GITHUB_ACTIONS_LOGIN
  const retryRequest = context.payload?.inputs?.retry || ''
  if (retryRequest && (!allowQueue || context.eventName !== 'workflow_dispatch' || !fromSelector ||
      instruction || !requested || !Number.isSafeInteger(context.runId) ||
      typeof retryRequest !== 'string' || !/^[1-9]\d*:[1-9]\d*:[a-f0-9]{40}$/.test(retryRequest))) {
    return core.setFailed('Bare nattkjøringen kan prøve en avbrutt aktivering på nytt.')
  }
  // Only a scheduled run may select a new item. Dispatches always name one PR.
  if (!requested && (!allowQueue || context.eventName !== 'schedule' || instruction)) {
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
    const resets = await maintainAnalysedPullRequests({ github, core, owner, repo, defaultBranch, pulls: open, wait, now, repository: context.payload?.repository })
    if (resets.length > 0) core.setOutput('resets', JSON.stringify(resets))
    numbers = open.map((pull) => pull.number)
  }
  let selected
  for (const number of numbers) {
    const api = { github, owner, repo, pull_number: number }
    const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: number })
    if (retryRequest && !retryRequest.endsWith(':' + pull.head.sha)) return core.info('PR-en har flyttet seg.')
    // Only explicit instructions can bypass a previous assessment. A retry
    // must qualify under the same policy as the original scheduled analysis.
    const { reason, trigger, detail, reviewId, previousFix, workflow, retry } = instruction
      ? await assessInstructedPullRequest({ api, pull, defaultBranch })
      : await assessDependenatorCandidate({ api, core, pull, defaultBranch, wait, allowRetry: !requested || Boolean(retryRequest), repository: !requested && context.payload?.repository })
    if (reason) {
      core.info(`PR #${number} hoppes over: ${reason}.`)
      continue
    }
    if (!requested) {
      // Hints affect queue order only. They never grant approval or bypass CI.
      const security = pull.labels?.some(label => /^(?:security|security[- ]update|sikkerhet)$/i.test(label.name)) ||
        pull.body?.includes('You can disable automated security fix PRs for this repo')
      if (!security && workflow) {
        const { reportUnchangedWorkflow } = require('./selector/unchanged-workflow.js')
        if (await reportUnchangedWorkflow({ api, pull, workflow, core })) continue
      }
      const rank = security ? 0 : trigger === RED_TRIGGER || previousFix ? 1 : 2
      if (!selected || rank < selected.rank) selected = { number, rank, trigger, detail, retry }
      if (rank === 0) break
      continue
    }
    if (retryRequest && (retry?.key !== retryRequest || !await retry.consume(context.runId))) {
      return core.info('Forrige aktiveringsfeil kunne ikke bekreftes eller er allerede fulgt opp.')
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
  if (!selected) return core.info('Ingen Dependabot-PR kvalifiserer.')
  const { number, trigger, detail, retry } = selected
  core.info(`PR #${number} kvalifiserer (${trigger}; ${detail}). Starter workflowen for den.`)
  await github.rest.actions.createWorkflowDispatch({
    owner, repo, workflow_id: workflowFile, ref: defaultBranch,
    inputs: { 'pr-number': String(number), ...(retry && { retry: retry.key }) },
  })
}

const LOST_FIX_TRIGGER = 'Dependabot har laget PR-en på nytt uten den tidligere rettelsen'
const REBASED_TRIGGER = 'Dependabot har rebaset PR-en etter forrige vurdering, som ikke gjorde den klar for review'

async function assessDependenatorCandidate({ api, core, pull, defaultBranch, wait = pause, allowRetry = false, repository }) {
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
  let rebased
  let retry
  if (labelled) {
    const analysed = await assessAnalysedPullRequest({ api, pull, head, allowRetry })
    if (analysed.reason) return { reason: analysed.reason }
    retry = analysed.retry
    previousFix = analysed.previousFix ?? null
    rebased = analysed.rebased
    // After a reset the PR keeps its conflict until Dependabot rebases it. An
    // analysis of that head could not be merged.
    if (previousFix || rebased) {
      const current = await readWithMergeability(api, wait)
      if (current.head.sha !== pull.head.sha) return { reason: 'PR-en endret seg under valget' }
      if (current.mergeable_state === 'dirty') return { reason: 'venter på at Dependabot løser konflikten med standardbranchen' }
      if (rebased && current.draft !== true) return { reason: 'utkastet har endret status under valget' }
      pull = current
    }
  }
  const checks = await readChecks({ api, headSha: pull.head.sha })
  const redCi = hasFailedCi(checks)
  if (checks.checkRuns.some(job => job.status !== 'completed') ||
      checks.workflowRuns.some(run => run.status !== 'completed') ||
      (checks.combinedStatus.total_count > 0 && checks.combinedStatus.state === 'pending')) {
    return { reason: 'venter på at CI blir ferdig' }
  }
  if (rebased) {
    // A red check after the rebase most likely fails as in the last
    // assessment, for example CodeQL before it supports a new Kotlin version.
    if (redCi) return { reason: 'CI er rød etter rebasen' }
    if (summarizeChecks(checks).state !== 'success') return { reason: 'venter på at CI blir ferdig etter rebasen' }
  }
  const policy = await updatePolicy(api, pull, head)
  // Automerge skips drafts. A retry still needs to finish the assessment if
  // the failing PR check turned green after validated made the PR a draft.
  if (!redCi && policy.automerge && !previousFix && !rebased && !(retry && pull.draft)) {
    return { reason: `oppdateringen oppfyller versjonsreglene for automerge (${policy.reason})` }
  }
  if (!(await confirmedPush(api, pull.head, DEPENDABOT_LOGIN))) {
    return { reason: 'kan ikke bekrefte at Dependabot satte siste commit' }
  }
  if (repository?.id && rebased && policy.automerge && validationHandoff(rebased.body)?.verdict === 'ready') {
    const { schedule, externalFailure } = require('../dependency-validation-report/retry')
    if (externalFailure(rebased.body)) {
      try {
        if (await schedule({ api, pull, repository, core, analysis: rebased })) {
          return { reason: 'egen validering etter rebase, se siste kontroll på PR-en' }
        }
        return { reason: 'kunne ikke bekrefte at utkastet kan valideres etter rebase, kontroller PR-en manuelt' }
      } catch {
        core.warning(`PR #${pull_number}: Kunne ikke bekrefte ny validering etter rebase. Beholder utkastet.`)
        return { reason: 'avventer bekreftelse av rebase' }
      }
    }
  }
  const reviewIds = await findCopilotReviewsOfUpdate({ api, pull, head })
  // Only the nightly selector uses this hint. The approval policy stays closed
  // for updates from either workflow repository, even for identical files.
  let workflow
  if (!labelled && !reviewIds.length && !policy.automerge && pull.head.ref.startsWith('dependabot/github_actions/') &&
      summarizeChecks(checks).state === 'success') {
    const dependencies = parseUpdatedDependencies(head.commit.message)
    if (dependencies?.length === 1 && isSelf(dependencies[0].name)) workflow = dependencies[0]
  }
  // The trigger goes into the agent's prompt. It is a fixed text, because the
  // policy reason quotes the commit message, which is upstream data.
  let trigger = 'oppdateringen krever menneskelig vurdering'
  if (redCi) trigger = RED_TRIGGER
  if (rebased) trigger = REBASED_TRIGGER
  if (previousFix) trigger = LOST_FIX_TRIGGER
  return {
    trigger,
    detail: policy.reason,
    workflow,
    retry,
    reviewId: reviewIds.length > 0 ? Math.max(...reviewIds) : null,
    previousFix,
  }
}

function hasDependenatorLabel(pull) {
  return Boolean(pull.labels?.some((label) => label.name === DEPENDENATOR_LABEL))
}

// finalize marks the analysis comment with the head it analysed. A PR with the
// label is analysed again only when Dependabot has changed the update since,
// replaced a fix, or the earlier activation failed before the agent started.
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

// The comments from the workflow with a head marker on their last line, oldest first.
async function listAnalyses({ github, owner, repo, pull_number }) {
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pull_number, per_page: 100 })
  return comments
    .filter((comment) => comment.user?.login === GITHUB_ACTIONS_LOGIN)
    .map((comment) => ({ id: comment.id, body: comment.body ?? '', sha: lastNonBlankLine(comment.body)?.match(ANALYSED_HEAD)?.[1] }))
    .filter((analysis) => analysis.sha)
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

async function assessAnalysedPullRequest({ api, pull, head, allowRetry }) {
  const analyses = await listAnalyses(api)
  const analysis = analyses.at(-1)
  if (allowRetry && analysis?.sha === head.sha && analysis.body.includes('<!-- dependenator-aktivering ') &&
      analyses.filter(item => item.sha === head.sha).length === 1) {
    const { activationRetry } = require('./selector/activation-failure.js')
    const retry = await activationRetry(api, pull, analysis)
    if (retry) return { retry }
  }
  if (!analysis || analysis.sha === head.sha) return { reason: 'har allerede etiketten dependenator' }
  if (analysis.body.includes(`<!-- dependenator-revalidated ${analysis.sha} ${head.sha} -->`)) {
    return { reason: 'den nye commiten har allerede fått en egen validering' }
  }
  const previousFix = await lostFix(api, latestHandoff(analyses))
  if (previousFix) return { previousFix }
  const commit = await getCommitIfExists(api, analysis.sha)
  const key = updateKey(parseUpdatedDependencies(head.commit.message))
  if (commit && key && updateKey(parseUpdatedDependencies(commit.commit.message)) === key) {
    // The PR stayed a draft. The rebased head may now pass when the analysis
    // recommended review, for example after a conflict, or when CI was red on
    // the analysed head, for example because a CI tool did not yet support the
    // update. Other assessments stay as they are until the update changes.
    if (pull.draft && (validationHandoff(analysis.body)?.verdict === 'ready' || (hasFailedCi(await readChecks({ api, headSha: analysis.sha }))))) return { rebased: analysis }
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

// Only the selector and the active repository workflow call this helper.
// The central service and read-only preview do not write comments.
async function refreshReport(api, pull, repository, core) {
  if (!repository || !hasDependenatorLabel(pull)) return
  try {
    await require('../dependency-validation-report/stale').refresh(api, pull, repository)
  } catch {
    core.warning(`PR #${api.pull_number}: Kunne ikke kontrollere om vurderingen gjelder siste commit.`)
  }
}

// Runs in the scheduled selection, before any AI. Keeps analysed PRs moving
// without a new analysis. A failure on one PR is a warning, so it does not stop
// the selection. Returns the PRs that the job reset_conflicts should set back
// to Dependabot's commit, because the selector has no write access to code.
async function maintainAnalysedPullRequests({ github, core, owner, repo, defaultBranch, pulls, wait, repository, now = new Date() }) {
  const resets = []
  for (const listed of pulls.filter(hasDependenatorLabel)) {
    const api = { github, owner, repo, pull_number: listed.number }
    try {
      const pull = await readWithMergeability(api, wait)
      if (dependenatorPullRequestProblem(pull, defaultBranch, { allowDraft: true })) continue
      await refreshReport(api, pull, repository, core)
      if (pull.mergeable_state === 'dirty') {
        const reset = await handleConflict({ api, core, pull, defaultBranch, now })
        if (reset && resets.length < MAX_RESETS) resets.push(reset)
      } else if (pull.draft) {
        if (pull.mergeable === true) await remindAfterReset({ api, core, pull, now, defaultBranch, conflict: false })
        await validateAgain({ api, core, pull, defaultBranch })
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
async function validateAgain({ api, core, pull, defaultBranch }) {
  const { github, owner, repo, pull_number } = api
  const analysis = await latestAnalysis(api)
  const handoff = analysis && validationHandoff(analysis.body)
  if (!handoff || handoff.head !== pull.head.sha || handoff.verdict !== 'ready') return
  const lines = analysis.body.split('\n')
  if (!lines.some((line) => line.startsWith('<!-- dependency-validation-result '))) return
  const checksLine = lines.find((line) => line.startsWith('- Kontroll av publiserte GitHub-sjekker og statuser: '))
  if (!checksLine || checksLine.endsWith(': bestått')) return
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
