'use strict'

const { publication, analysisSource, verifyPublisher, openAtHead, HANDOFF } = require('./report')
const MANUAL = /^<!-- dependenator-ci ([1-9][0-9]*) ([0-9a-f]{40})(?: blocked)? -->$/
const NOTICE = /^<!-- dependenator-stale ([a-f0-9]{40}) ([a-f0-9]{40}) -->\n/

// A fix and a regenerated lockfile can both follow the commit analysed by
// the agent. Prefer the handoff over the original selection in that case.
function reportedHead({ lines, markers, initial, run }) {
  const manual = lines.filter(line => line.startsWith('<!-- dependenator-ci '))
  if (markers.length + manual.length > 1) return null
  const marker = markers.length ? markers[0].match(HANDOFF) : manual[0]?.match(MANUAL)
  if (!markers.length && !manual.length) return initial
  return marker?.[1] === run ? marker[2] : null
}

function notice(previous, current) {
  return `<!-- dependenator-stale ${previous} ${current} -->\n` +
    `> [!WARNING]\n> **Vurderingen gjelder en eldre commit.** Resultatet under gjelder \`${previous.slice(0, 12)}\`. ` +
    `PR-en har flyttet seg til \`${current.slice(0, 12)}\`. Sjekk siste diff og CI før du godkjenner.\n\n`
}

function mark(body, previous, current) {
  const match = body.match(NOTICE)
  if (match) {
    const old = notice(match[1], match[2])
    if (match[1] !== previous || !body.startsWith(old)) return body
    body = body.slice(old.length)
  }
  if (body.includes('<!-- dependenator-stale ')) return body
  return previous === current ? body : notice(previous, current) + body
}

// Only edit the most recent, verified assessment on this PR. Never change
// labels, readiness or permissions. Check both the comment and PR again
// after looking up provenance so a newer report wins.
async function refresh({ github, owner, repo, pull_number }, pull, repository) {
  const sha = pull.head.sha
  if (!repository?.id || repository.full_name !== owner + '/' + repo ||
      !pull.issue_url || !/^[a-f0-9]{40}$/.test(sha) ||
      !openAtHead(pull, repository.full_name, repository.default_branch, sha)) return
  const api = { owner, repo }
  const comments = await github.paginate(github.rest.issues.listComments, { ...api, issue_number: pull_number, per_page: 100 })
  const comment = comments.findLast(item => item.user?.login === 'github-actions[bot]' &&
    item.body?.trimEnd().split('\n').at(-1)?.startsWith('<!-- dependenator-head '))
  if (!comment || !Number.isSafeInteger(comment.id)) return
  const proof = publication(comment, pull, repository)
  const previous = proof && reportedHead(proof)
  if (!previous) return
  const body = mark(comment.body, previous, sha)
  if (body === comment.body || body.length > 65536) return
  const run = await analysisSource(github, api, repository, Number(proof.run))
  if (run.status !== 'completed') return
  await verifyPublisher(github, api, run, comment, proof.jobId)
  const target = { ...api, comment_id: comment.id }
  const { data: latest } = await github.rest.issues.getComment(target)
  if (latest.id !== comment.id || latest.body !== comment.body || latest.issue_url !== pull.issue_url) return
  const { data: current } = await github.rest.pulls.get({ ...api, pull_number })
  if (!openAtHead(current, repository.full_name, repository.default_branch, sha) ||
      current.issue_url !== pull.issue_url || current.head.ref !== pull.head.ref) return
  await github.rest.issues.updateComment({ ...target, body })
}

module.exports = { refresh }
