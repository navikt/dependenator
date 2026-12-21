'use strict'

const { unchangedRebase } = require('./rebase')
const { assessment, publication, analysisSource, verifyPublisher, openAtHead, HANDOFF } = require('./report')
const MANUAL = /^<!-- dependenator-ci ([1-9][0-9]*) ([0-9a-f]{40})(?: blocked)? -->$/
const NOTICE = /^<!-- dependenator-stale ([a-f0-9]{40}) ([a-f0-9]{40}) -->\n/

// A fix and a regenerated lockfile can both follow the commit analysed by
// the agent. Prefer the handoff over the original selection in that case.
function reportedHead({ lines, markers, initial, run }) {
  // For display only. The original handoff remains tied to the old assessment.
  const checked = lines.filter(line => line.startsWith('<!-- dependenator-revalidated '))
  if (checked.length) {
    const match = checked[0].match(/^<!-- dependenator-revalidated ([a-f0-9]{40}) ([a-f0-9]{40}) -->$/)
    const i = lines.indexOf(checked[0])
    return checked.length === 1 && match?.[1] === initial && markers.length === 1 &&
      markers[0] === `<!-- dependency-validation ${run} ${initial} ready -->` &&
      i > 0 && lines[i + 1] === '<!-- /dependency-validation-result -->' ? match[2] : null
  }
  const manual = lines.filter(line => line.startsWith('<!-- dependenator-ci '))
  if (markers.length + manual.length > 1) return null
  const marker = markers.length ? markers[0].match(HANDOFF) : manual[0]?.match(MANUAL)
  if (!markers.length && !manual.length) return initial
  return marker?.[1] === run ? marker[2] : null
}

function notice(previous, current, unchanged = false) {
  const marker = `<!-- dependenator-stale ${previous} ${current} -->\n`
  if (unchanged) return marker +
    `> [!NOTE]\n> **Oppgraderingen er uendret etter rebase.** Dependabot har oppdatert grenen. ` +
    `CI besto på \`${current.slice(0, 12)}\`. Vurderingen og valideringen under gjelder \`${previous.slice(0, 12)}\`.\n\n`
  return marker +
    `> [!WARNING]\n> **Vurderingen gjelder en eldre commit.** Resultatet under gjelder \`${previous.slice(0, 12)}\`. ` +
    `PR-en har flyttet seg til \`${current.slice(0, 12)}\`. Sjekk siste diff og CI før du godkjenner.\n\n`
}

function unmarked(body, previous) {
  const match = body.match(NOTICE)
  if (match) {
    const old = [false, true].map(type => notice(match[1], match[2], type)).find(text => body.startsWith(text))
    if (match[1] !== previous || !old) return
    body = body.slice(old.length)
  }
  if (!body.includes('<!-- dependenator-stale ')) return body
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
  const original = unmarked(comment.body, previous)
  if (!original) return
  let body = original
  if (previous !== sha) {
    // Do not soften a failed, manual or still pending assessment, or one
    // where an additional fix was part of the original validation.
    const eligible = proof.initial === previous && !pull.draft &&
      assessment(comment, pull, { ANALYSIS_RUN: proof.run, EXPECTED_HEAD: previous }, repository)?.verdict === 'ready' &&
      /^<!-- dependency-validation-result [1-9]\d* [1-9]\d* -->\n## [^\n]+\n\n✅ \*\*Klar for review\*\* · Kontrollene besto uten kodeendring\./.test(original)
    const unchanged = eligible && await unchangedRebase({ github, owner, repo, pull_number }, previous, sha,
      comment.body.startsWith(notice(previous, sha, true)))
    body = notice(previous, sha, unchanged) + original
  }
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

module.exports = { refresh, unmarked }
