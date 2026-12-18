'use strict'

const { isIP } = require('node:net')

function transientUploadError(message) {
  if (typeof message !== 'string' || message.length > 300) return false
  if (/^getaddrinfo EAI_AGAIN [A-Za-z0-9.-]{1,253}$/.test(message)) return true
  if (/^(?:read|write) (?:ECONNRESET|ETIMEDOUT)$/.test(message)) return true
  const address = message.match(/^connect (?:ECONNRESET|ETIMEDOUT) ([a-fA-F0-9:.]+):443$/)
  return Boolean(address && isIP(address[1]))
}

// The failure comment is a hint. Verify its publisher and the GitHub jobs,
// including the skipped model, before spending a scheduled slot on this SHA.
async function activationRetry({ github, owner, repo, pull_number }, pull, analysis) {
  const { id, body, sha } = analysis
  const repository = pull.base.repo
  const [first, second] = body.split('\n', 2)
  const source = first.match(/^<!-- dependenator-uten-analyse ([1-9][0-9]*) -->$/)?.[1]
  const run_id = Number(source)
  if (!Number.isSafeInteger(run_id) || !Number.isSafeInteger(id) || !Number.isSafeInteger(repository.id) ||
      repository.full_name !== owner + '/' + repo || pull.head.repo?.id !== repository.id ||
      pull.number !== pull_number || sha !== pull.head.sha || !pull.issue_url ||
      second !== `<!-- dependenator-aktivering ${repository.id} ${pull_number} ${sha} -->`) return

  const api = { owner, repo }
  const target = { ...api, comment_id: id }
  const original = c => c.id === id && c.issue_url === pull.issue_url && c.body === body &&
    c.user?.login === 'github-actions[bot]' && c.user.id === 41898282 && c.performed_via_github_app?.id === 15368 &&
    c.created_at === c.updated_at
  try {
    const { data: comment } = await github.rest.issues.getComment(target)
    if (!original(comment)) return
    const { data: run } = await github.rest.actions.getWorkflowRun({ ...api, run_id })
    if (run.id !== run_id || run.event !== 'workflow_dispatch' || run.run_attempt !== 1 ||
        run.status !== 'completed' || run.conclusion !== 'failure' || run.actor?.id !== 41898282 ||
        run.triggering_actor?.id !== 41898282 ||
        run.head_repository?.id !== repository.id || run.head_branch !== pull.base.ref ||
        run.path !== '.github/workflows/dependenator.lock.yml' || !/^[a-f0-9]{40}$/.test(run.head_sha)) return
    const { data: { jobs, total_count } } = await github.rest.actions.listJobsForWorkflowRun({ ...api, run_id, per_page: 100 })
    if (jobs.length !== total_count ||
        jobs.some(j => j.name !== 'activation' && !['success', 'skipped'].includes(j.conclusion))) return
    const job = (name, conclusion) => {
      const matches = jobs.filter(j => j.name === name)
      const [j] = matches
      if (matches.length === 1 && j.run_id === run_id && j.run_attempt === 1 && j.head_sha === run.head_sha &&
          j.status === 'completed' && j.conclusion === conclusion) return j
    }
    const activation = job('activation', 'failure')
    const publisher = job('finalize', 'success')
    const created = Date.parse(comment.created_at)
    if (!activation || !Number.isSafeInteger(activation.id) || !publisher || !job('agent', 'skipped') ||
        !job('validated', 'success') || !(Date.parse(publisher.started_at) <= created &&
          created <= Date.parse(publisher.completed_at))) return
    const failed = activation.steps.filter(s => !['success', 'skipped'].includes(s.conclusion))
    if (failed.length !== 1 || failed[0].conclusion !== 'failure' ||
        !['Upload info artifact', 'Upload activation artifact'].includes(failed[0].name)) return
    // No job logs, no generic "failed" match, no user-controlled text in output.
    const { data: annotations } = await github.rest.checks.listAnnotations({ ...api, check_run_id: activation.id, per_page: 100 })
    const errors = annotations.filter(a => a.annotation_level === 'failure')
    if (annotations.length >= 100 || errors.length !== 1 || !transientUploadError(errors[0].message)) return
  } catch {
    // An unreadable run must neither enable a retry nor hold up the queue.
    return
  }

  const key = `${source}:${id}:${sha}`
  async function consume(run) {
    // Scheduled runs and dispatches share a concurrency group. In the dispatch,
    // consume the marker before setting pr_number, including if activation fails again.
    const { data: latest } = await github.rest.issues.getComment(target)
    if (!original(latest)) return false
    const { data: current } = await github.rest.pulls.get({ ...api, pull_number })
    if (current.state !== 'open' || current.head.sha !== sha || current.head.ref !== pull.head.ref ||
        current.base.ref !== pull.base.ref || current.head.repo?.id !== repository.id ||
        current.base.repo?.id !== repository.id || current.user?.login !== 'dependabot[bot]') return false
    const claimed = `<!-- dependenator-nytt-forsok ${key} ${run} -->\n` +
      `Dependenator prøver én gang til etter en nettverksfeil før vurderingen. [Se forsøket](https://github.com/${owner}/${repo}/actions/runs/${run})\n\n` +
      `<!-- dependenator-head ${sha} -->`
    const { data } = await github.rest.issues.updateComment({ ...target, body: claimed })
    return data.id === id && data.body === claimed
  }
  return { key, consume }
}

module.exports = { activationRetry }
