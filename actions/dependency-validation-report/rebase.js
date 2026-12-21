'use strict'

const { isDeepStrictEqual } = require('node:util')
const { checkProvenance, parseUpdatedDependencies, summarizeRequiredChecks } = require('../automerge/automerge')

// Query the force-push and the checks together, including required checks
// that were skipped or came from another workflow event.
const CURRENT = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        state headRefOid isDraft mergeable reviewDecision
        timelineItems(last: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes {
            ... on HeadRefForcePushedEvent { actor { login } beforeCommit { oid } afterCommit { oid } }
          }
        }
        commits(last: 1) {
          totalCount
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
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

function greenPush(pr, previous, current, draft = false) {
  const push = pr?.timelineItems?.nodes?.[0]
  const commit = pr?.commits?.nodes?.[0]?.commit
  const rollup = commit?.statusCheckRollup
  return pr?.state === 'OPEN' && pr.headRefOid === current && pr.isDraft === draft &&
    pr.mergeable === 'MERGEABLE' && pr.reviewDecision !== 'CHANGES_REQUESTED' &&
    push?.actor?.login === 'dependabot' && push.beforeCommit?.oid === previous && push.afterCommit?.oid === current &&
    pr.commits?.totalCount === 1 && rollup?.state === 'SUCCESS' && rollup.contexts?.pageInfo?.hasNextPage === false &&
    Array.isArray(rollup.contexts.nodes) &&
    rollup.contexts.nodes.every(node => !node?.isRequired || (node.conclusion ?? node.state) === 'SUCCESS') &&
    rollup.contexts.nodes.every(node =>
      node?.__typename === 'StatusContext' ? node.state === 'SUCCESS' :
        node?.__typename === 'CheckRun' && node.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(node.conclusion)) &&
    summarizeRequiredChecks({ headSha: current, commit }).state === 'success' &&
    rollup.contexts.nodes.some(node => node.status === 'COMPLETED' && node.conclusion === 'SUCCESS' &&
      node.checkSuite?.app?.slug === 'github-actions' && ['pull_request', 'push'].includes(node.checkSuite.workflowRun?.event))
}

// Ignore only unchanged context lines. Keep exact file names, hunk positions,
// whitespace and order of every insertion and deletion. Reject partial diffs.
function edits(file) {
  if (!file || file.status !== 'modified' || file.previous_filename || file.truncated ||
      typeof file.filename !== 'string' || !file.filename || typeof file.patch !== 'string' ||
      file.patch.length > 512 * 1024 || file.patch.includes('\uFFFD')) return null
  let before = 0, after = 0, added = 0, removed = 0
  const result = []
  for (const line of file.patch.split('\n')) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (header) {
      if (before || after) return null
      before = Number(header[1] ?? 1)
      after = Number(header[2] ?? 1)
    } else if (line.startsWith('+')) {
      added++
      if (--after < 0) return null
    } else if (line.startsWith('-')) {
      removed++
      if (--before < 0) return null
    } else if (!line.startsWith(' ') || --before < 0 || --after < 0) return null
    result.push(line.startsWith(' ') ? ' ' : line)
  }
  if (before || after || (!added && !removed) || added !== file.additions || removed !== file.deletions) return null
  return result
}

function update({ data, headers }, sha) {
  if (!data || headers?.link || data.truncated || data.parents?.length !== 1 ||
      !/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(data.parents[0]?.sha) ||
      typeof data.commit?.message !== 'string' ||
      !checkProvenance({ headSha: sha, commits: [data] }).ok || !Array.isArray(data.files) ||
      !data.files.length || data.files.length > 20 || !parseUpdatedDependencies(data.commit.message)) return null
  const files = new Map()
  let additions = 0, deletions = 0
  for (const file of data.files) {
    const changes = edits(file)
    if (!changes || files.has(file.filename)) return null
    files.set(file.filename, changes)
    additions += file.additions
    deletions += file.deletions
  }
  if (data.stats?.additions !== additions || data.stats.deletions !== deletions) return null
  return { parent: data.parents[0].sha, message: data.commit.message, files }
}

async function unchangedRebase({ github, owner, repo, pull_number }, previous, current, alreadyNoted) {
  try {
    const { repository } = await github.graphql(CURRENT, { owner, repo, number: pull_number })
    if (!greenPush(repository.pullRequest, previous, current)) return false
    // Both revisions are immutable. Recheck CI, but skip reading the same
    // patches if the existing notice is already exactly the desired result.
    if (alreadyNoted) return true
    const read = async ref => update(await github.rest.repos.getCommit({ owner, repo, ref }), ref)
    const before = await read(previous)
    if (!before) return false
    const after = await read(current)
    if (!after || before.parent === after.parent || before.message !== after.message || !isDeepStrictEqual(before.files, after.files)) return false
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      owner, repo, basehead: before.parent + '...' + after.parent, per_page: 1,
    })
    return data.status === 'ahead' && data.behind_by === 0 && data.ahead_by > 0 &&
      data.base_commit?.sha === before.parent && data.merge_base_commit?.sha === before.parent
  } catch {
    return false
  }
}

// Called by the read-only validation job. The reporting job cannot read checks.
async function rebaseSource(github, repo, number, current) {
  const { repository } = await github.graphql(CURRENT, { ...repo, number })
  const pr = repository.pullRequest
  const previous = pr?.timelineItems?.nodes?.[0]?.beforeCommit?.oid
  if (/^[0-9a-f]{40}$/.test(previous) && previous !== current && greenPush(pr, previous, current, true)) return previous
}

module.exports = { rebaseSource, update, greenPush, CURRENT, unchangedRebase }
