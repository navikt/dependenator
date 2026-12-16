const BOT_ID = 41898282
const ACTIONS_APP_ID = 15368
const PROFILES = new Set(['next-demo', 'next', 'gradle', 'gradle-unittest', 'pnpm'])
const SHA = /^[0-9a-f]{40}$/
const NUMBER = /^[1-9][0-9]*$/
const HANDOFF = /^<!-- dependency-validation ([0-9]+) ([0-9a-f]{40}) (ready|manual) -->$/
const HEAD_MARKER = /^<!-- dependenator-head ([0-9a-f]{40}) -->$/
const STATUS = new Map([
  ['success', 'bestått'], ['failure', 'feilet'], ['cancelled', 'avbrutt'], ['skipped', 'ikke kjørt'],
])

function positive(value) {
  return typeof value === 'string' && NUMBER.test(value) && Number.isSafeInteger(Number(value))
}

function openAtHead(pull, repo, branch, sha) {
  return pull.state === 'open' && pull.user?.login === 'dependabot[bot]' &&
    pull.head.repo?.full_name === repo && pull.base.repo?.full_name === repo &&
    pull.base.ref === branch && pull.head.ref.startsWith('dependabot/') && pull.head.sha === sha
}

function assessment(comment, pull, env, repository) {
  if (comment.user?.id !== BOT_ID || comment.user?.login !== 'github-actions[bot]' ||
      comment.performed_via_github_app?.id !== ACTIONS_APP_ID || comment.issue_url !== pull.issue_url) return null
  const lines = comment.body.trimEnd().split('\n')
  const provenance = lines.filter(line => line.startsWith('<!-- gh-aw-execution: '))
  if (provenance.length !== 1) return null
  const raw = provenance[0].match(/^<!-- gh-aw-execution: (\{.*\}) -->$/)
  if (!raw) return null
  let data
  try { data = JSON.parse(raw[1]) } catch { return null }
  if (data?.version !== 1 || data.repository !== repository.full_name || data.repo_id !== String(repository.id) ||
      data.aw_workflow_id !== 'dependenator' || data.run_id !== env.ANALYSIS_RUN ||
      data.run_attempt !== '1' || data.publishing_job?.key !== 'safe_outputs' ||
      !positive(data.publishing_job.check_run_id)) return null
  const result = handoff(lines, env)
  return result && { ...result, jobId: Number(data.publishing_job.check_run_id) }
}

function handoff(lines, env) {
  const initial = lines.at(-1).match(HEAD_MARKER)?.[1]
  const markers = lines.filter(line => line.startsWith('<!-- dependency-validation '))
  if (!initial || lines.filter(line => HEAD_MARKER.test(line)).length !== 1 || markers.length !== 1) return null
  const marker = markers[0].match(HANDOFF)
  if (!marker || marker[1] !== env.ANALYSIS_RUN || marker[2] !== env.EXPECTED_HEAD) return null
  const statements = lines.filter(line => line.startsWith('**Vurdering:**'))
  if (marker[3] === 'ready' && (statements.length !== 1 ||
      statements[0] !== '**Vurdering:** Klar for review etter grønn validering.')) return null
  return { initial, verdict: marker[3] }
}

// GitHub Actions is shared by all workflows in the repository. Check the
// actual publisher and its time window rather than trusting a comment marker.
async function verifyPublisher(github, api, analysisRun, comment, jobId) {
  const { data: job } = await github.request('GET /repos/{owner}/{repo}/actions/jobs/{job_id}', { ...api, job_id: jobId })
  const created = Date.parse(comment.created_at)
  if (job.id !== jobId || job.run_id !== analysisRun.id || job.run_attempt !== 1 ||
      job.name !== 'safe_outputs' || job.head_sha !== analysisRun.head_sha ||
      job.status !== 'completed' || job.conclusion !== 'success' ||
      !(Date.parse(job.started_at) <= created && created <= Date.parse(job.completed_at))) {
    throw Error('Kunne ikke bekrefte jobben som publiserte vurderingen.')
  }
}

// conflict: GitHub has found that the PR cannot be merged into the default branch.
function summary(env, assessed, runUrl, { conflict = false, unknown = false, waiting = false } = {}) {
  const build = env.BUILD_RESULT
  const scan = env.SCAN_RESULT
  const smoke = env.SMOKE_RESULT
  const deploy = env.DEPLOY_RESULT
  const complete = env.VALIDATED_HEAD === env.EXPECTED_HEAD && env.VALIDATION_RESULT === 'success' &&
    build === 'success' && scan === 'success' && env.CHECKS_RESULT === 'success' &&
    (smoke === 'success' || (smoke === 'skipped' && env.PROFILE !== 'next-demo')) &&
    (deploy === 'success' || deploy === 'skipped')
  const ready = complete && assessed.verdict === 'ready' && !conflict && !unknown
  let conclusion
  if (!complete) conclusion = 'Valideringen er ufullstendig eller har feilet. Gjennomgå kjøringen før review.'
  else if (assessed.verdict !== 'ready') conclusion = 'De automatiske kontrollene besto. Vurderingen over krever manuell oppfølging.'
  else if (conflict) conclusion = 'De automatiske kontrollene besto, men PR-en har konflikt med default-branchen og må oppdateres før review.'
  else if (unknown) conclusion = 'GitHub har ikke bekreftet at PR-en kan flettes. Kjør valideringen på nytt når statusen er klar.'
  else if (assessed.initial === env.EXPECTED_HEAD) conclusion = 'Vurdert som trygg å ta til review uten kodeendring. De planlagte kontrollene besto på denne commiten.'
  else conclusion = 'Endringene er klare til menneskelig review. De planlagte kontrollene besto på denne commiten.'
  const result = value => STATUS.get(value) ?? 'mangler resultat'
  const note = ready && waiting
    ? ['Vanlig PR-CI venter på godkjenning. Gjennomgå diffen og godkjenn kjøringen i Actions. Valideringen erstatter ingen påkrevde sjekker.', '']
    : []
  const body = [
    '### Validering', '', conclusion, '', ...note,
    `- Bygg og tester: ${result(build)}`,
    `- Kontroll av publiserte GitHub-sjekker og statuser: ${result(env.CHECKS_RESULT)}`,
    `- Code Scanning: ${result(scan)}`,
    `- Test av kjørende applikasjon: ${result(smoke)}`,
    `- Deploy til dev med etterkontroll: ${result(deploy)}`, '',
    `[Valideringskjøring](${runUrl}) · Commit \`${env.EXPECTED_HEAD}\``,
  ].join('\n')
  return { ready, body }
}

// Replace only our section. The selector expects its head marker on the last line.
function updateBody(body, text, run, attempt) {
  const lines = body.trimEnd().split('\n')
  const last = lines.pop()
  if (!HEAD_MARKER.test(last ?? '')) throw Error('Mangler sluttmarkør i vurderingen.')
  const pending = lines.indexOf('<!-- dependency-validation-pending -->')
  const pendingEnd = lines.indexOf('<!-- /dependency-validation-pending -->')
  if (pending !== -1 || pendingEnd !== -1) {
    if (pending < 0 || pendingEnd < pending) throw Error('Ugyldig ventestatus i kommentaren.')
    lines.splice(pending, pendingEnd - pending + 1)
  }
  const prefix = '<!-- dependency-validation-result '
  const end = '<!-- /dependency-validation-result -->'
  const starts = lines.filter(line => line.startsWith(prefix))
  const ends = lines.filter(line => line === end)
  if (starts.length !== ends.length || starts.length > 1) throw Error('Ugyldig valideringsdel i kommentaren.')
  if (starts.length === 1) {
    const saved = starts[0].match(/^<!-- dependency-validation-result ([1-9][0-9]*) ([1-9][0-9]*) -->$/)
    const start = lines.indexOf(starts[0])
    const finish = lines.indexOf(end)
    if (!saved || finish < start) throw Error('Ugyldig markør for valideringen.')
    if (BigInt(saved[1]) > BigInt(run) || (saved[1] === run && BigInt(saved[2]) > BigInt(attempt))) return null
    lines.splice(start, finish - start + 1)
  }
  return [lines.join('\n').trimEnd(), `${prefix}${run} ${attempt} -->\n${text}\n${end}`, last].join('\n\n')
}

// PR workflows may wait for approval after a bot push. Give the reviewer
// the next step, but never create a check on behalf of another workflow.
async function awaitingApproval(github, api, head) {
  const { data } = await github.rest.actions.listWorkflowRunsForRepo({
    ...api, head_sha: head, status: 'action_required', per_page: 100,
  })
  return data.workflow_runs.some(run => run.event === 'pull_request')
}

// Appen oppdaterer én kommentar. Tidspunktet den ble opprettet kan høre til
// en tidligere vurdering. Kontroller derfor både avsender og siste kjøring.
async function appReport({ github, api, env, pull, run, info, current, same, changeDraft }) {
  const app = /^([1-9][0-9]*):([1-9][0-9]*):([a-z0-9][a-z0-9-]{0,99})$/.exec(env.DEPENDENATOR_COMMENTS)
  if (!app || !positive(app[1]) || !positive(app[2])) throw Error('Ugyldig appidentitet.')
  const own = c => c.user?.id === Number(app[2]) && c.user.login === app[3] + '[bot]' &&
    c.performed_via_github_app?.id === Number(app[1]) && c.issue_url === pull.issue_url &&
    c.body?.startsWith('<!-- dependenator-status ')
  const comments = await github.paginate(github.rest.issues.listComments, { ...api, issue_number: Number(env.PR_NUMBER), per_page: 100 })
  const matches = comments.filter(own)
  const comment = matches[0]
  if (matches.length !== 1 || !positive(String(comment.id)) ||
      (env.COMMENT_ID !== 'app' && String(comment.id) !== env.COMMENT_ID)) {
    throw Error('Fant ikke én bekreftet kommentar fra Dependenator.')
  }
  const lines = comment.body.trimEnd().split('\n')
  const order = /^<!-- dependenator-status ([0-9]+) ([0-9]+) ([0-9]+) -->$/.exec(lines[0])
  if (!order || !order.slice(1).every(positive)) throw Error('Ugyldig kjøringsmarkør.')
  const [, analysis, validation, attempt] = order
  for (const [saved, expected] of [[analysis, env.ANALYSIS_RUN], [validation, run], [attempt, env.GITHUB_RUN_ATTEMPT]]) {
    if (saved === expected) continue
    if (Number(saved) > Number(expected)) return info('En nyere vurdering eller validering er publisert.')
    break
  }
  // En omkjøring av bare rapportjobben bruker resultatet fra publiseringsforsøket.
  const assessed = handoff(lines, env)
  const marker = lines.findIndex(l => HANDOFF.test(l))
  const start = lines.indexOf(`<!-- dependency-validation-result ${run} ${attempt} -->`)
  const end = lines.indexOf('<!-- /dependency-validation-result -->')
  if (analysis !== env.ANALYSIS_RUN || validation !== run || !assessed ||
      lines.filter(l => l.startsWith('<!-- dependenator-status ')).length !== 1 ||
      lines.filter(l => l.startsWith('<!-- dependency-validation-result ')).length !== 1 ||
      lines.filter(l => l.startsWith('<!-- /dependency-validation-result')).length !== 1 ||
      lines.filter(l => l.startsWith('<!-- dependenator-head ')).length !== 1 ||
      lines.some(l => l.startsWith('<!-- gh-aw-execution:')) ||
      start <= marker || end <= start + 1 ||
      (assessed.verdict === 'ready' && lines.findIndex(l => l.startsWith('**Vurdering:**')) >= marker)) {
    throw Error('Ugyldig vurdering eller resultat for denne kjøringen.')
  }

  const latest = (await github.rest.issues.getComment({ ...api, comment_id: comment.id })).data
  if (latest.id !== comment.id || !own(latest) || latest.body !== comment.body) return info('Vurderingen er endret.')
  const before = await current()
  if (!same(before)) return info('PR-head er endret.')
  const canMerge = pr => pr.mergeable === true && pr.mergeable_state !== 'dirty'
  const promote = lines[1] === '### Dependenator · Klar for review' && summary(env, assessed, '').ready && canMerge(before)
  if (await changeDraft(before, !promote) && promote) {
    const after = await current()
    if (after.state === 'open' && (!same(after) || !canMerge(after))) await changeDraft(after, true)
  }
}

async function report({ github, context, env, info }) {
  const repository = context.payload.repository
  const run = String(context.runId)
  if (context.eventName !== 'workflow_dispatch' || context.ref !== `refs/heads/${repository.default_branch}`) {
    throw Error('Rapporten krever en manuell workflow på default-branchen.')
  }
  const app = Boolean(env.DEPENDENATOR_COMMENTS)
  if (![env.PR_NUMBER, env.ANALYSIS_RUN, run, env.GITHUB_RUN_ATTEMPT].every(positive) ||
      !(positive(env.COMMENT_ID) || (app && env.COMMENT_ID === 'app')) ||
      !SHA.test(env.EXPECTED_HEAD) || !PROFILES.has(env.PROFILE)) throw Error('Ugyldige rapportparametere.')
  const api = { ...context.repo }
  const prApi = { ...api, pull_number: Number(env.PR_NUMBER) }
  const current = async () => (await github.rest.pulls.get(prApi)).data
  const same = p => openAtHead(p, repository.full_name, repository.default_branch, env.EXPECTED_HEAD)
  const changeDraft = async (pull, draft) => {
    if (pull.draft === draft) return false
    const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'
    await github.graphql(`mutation($id: ID!) { ${mutation}(input: {pullRequestId: $id}) { pullRequest { id } } }`, { id: pull.node_id })
    return true
  }
  const pull = await current()
  if (!same(pull)) return info('PR-en er lukket eller har byttet commit.')
  const analysisRun = (await github.rest.actions.getWorkflowRun({ ...api, run_id: Number(env.ANALYSIS_RUN) })).data
  if (analysisRun.id !== Number(env.ANALYSIS_RUN) || !SHA.test(analysisRun.head_sha) ||
      analysisRun.event !== 'workflow_dispatch' || analysisRun.path !== '.github/workflows/dependenator.lock.yml' ||
      analysisRun.head_branch !== repository.default_branch || analysisRun.head_repository?.id !== repository.id) {
    throw Error('Vurderingen er ikke fra forventet workflow på default-branchen.')
  }
  if (app) return appReport({ github, api, env, pull, run, info, current, same, changeDraft })
  const commentApi = { ...api, comment_id: Number(env.COMMENT_ID) }
  const comment = (await github.rest.issues.getComment(commentApi)).data
  const assessed = assessment(comment, pull, env, repository)
  if (comment.id !== Number(env.COMMENT_ID) || !assessed) throw Error('Fant ingen bekreftet vurdering av denne PR-commiten.')
  await verifyPublisher(github, api, analysisRun, comment, assessed.jobId)
  // A second assessment can request manual follow-up on the same commit.
  // An older validation must not undo that decision or promote its own result.
  const comments = await github.paginate(github.rest.issues.listComments, { ...api, issue_number: Number(env.PR_NUMBER), per_page: 100 })
  for (const candidate of comments) {
    if (candidate.id === Number(env.COMMENT_ID) || candidate.user?.id !== BOT_ID) continue
    const marker = candidate.body.split('\n').map(line => line.match(HANDOFF)).find(Boolean)
    if (marker && positive(marker[1]) && BigInt(marker[1]) > BigInt(env.ANALYSIS_RUN) &&
        assessment(candidate, pull, { ...env, ANALYSIS_RUN: marker[1] }, repository)) {
      return info('En nyere vurdering gjelder samme commit.')
    }
  }
  const url = `${context.serverUrl}/${repository.full_name}/actions/runs/${run}/attempts/${env.GITHUB_RUN_ATTEMPT}`
  const latest = await current()
  if (!same(latest)) return info('PR-head endret seg før rapportering.')
  const options = { conflict: latest.mergeable === false || latest.mergeable_state === 'dirty', unknown: latest.mergeable == null }
  const { ready } = summary(env, assessed, url, options)
  if (ready) options.waiting = await awaitingApproval(github, api, env.EXPECTED_HEAD)
  const updated = updateBody(comment.body, summary(env, assessed, url, options).body, run, env.GITHUB_RUN_ATTEMPT)
  if (updated === null) return info('En nyere validering har allerede rapportert.')
  const currentComment = (await github.rest.issues.getComment(commentApi)).data
  if (currentComment.body !== comment.body) return info('Vurderingen ble endret under rapportering.')
  const beforeToggle = await current()
  if (!same(beforeToggle)) return info('PR-head endret seg før oppdatering av draft-status.')
  const canMerge = pr => pr.mergeable === true && pr.mergeable_state !== 'dirty'
  const promote = ready && canMerge(beforeToggle)
  const blocked = pr => updateBody(comment.body, summary(env, assessed, url, {
    conflict: pr.mergeable === false || pr.mergeable_state === 'dirty', unknown: pr.mergeable == null,
  }).body, run, env.GITHUB_RUN_ATTEMPT)
  const body = ready && !promote ? blocked(beforeToggle) : updated
  if (body !== comment.body) await github.rest.issues.updateComment({ ...commentApi, body })
  if (beforeToggle.draft === !promote) return
  const beforeMutation = await current()
  if (!same(beforeMutation)) return info('PR-head endret seg etter rapportering.')
  if (promote && !canMerge(beforeMutation)) {
    await github.rest.issues.updateComment({ ...commentApi, body: blocked(beforeMutation) })
    return
  }
  if (await changeDraft(beforeMutation, !promote) && promote) {
    const after = await current()
    if (after.state === 'open' && (!same(after) || !canMerge(after))) {
      await changeDraft(after, true)
      if (same(after)) await github.rest.issues.updateComment({ ...commentApi, body: blocked(after) })
    }
  }
}
module.exports = { assessment, report, summary, updateBody, verifyPublisher }
