const { changeSummary, NONE, UNKNOWN } = require('./changes')

const BOT_ID = 41898282
const ACTIONS_APP_ID = 15368
const PROFILES = new Set(['next-demo', 'next', 'gradle', 'gradle-unittest', 'pnpm'])
const SHA = /^[0-9a-f]{40}$/
const NUMBER = /^[1-9][0-9]*$/
const HANDOFF = /^<!-- dependency-validation ([0-9]+) ([0-9a-f]{40}) (ready|manual) -->$/
const STOPPED = /^<!-- dependenator-uten-analyse ([1-9][0-9]*)(?: ([0-9a-f]{40}))? -->$/m
const HEAD_MARKER = /^<!-- dependenator-head ([0-9a-f]{40}) -->$/
const STATUS = new Map([
  ['success', 'bestått'], ['failure', 'feilet'], ['cancelled', 'avbrutt'], ['skipped', 'ikke kjørt'],
])
const SCAN_LANGUAGES = [
  ['actions', 'GitHub Actions'], ['javascript-typescript', 'JavaScript/TypeScript'], ['java-kotlin', 'Java/Kotlin'],
]

function positive(value) {
  return typeof value === 'string' && NUMBER.test(value) && Number.isSafeInteger(Number(value))
}

function openAtHead(pull, repo, branch, sha) {
  return pull.state === 'open' && pull.user?.login === 'dependabot[bot]' &&
    pull.head.repo?.full_name === repo && pull.base.repo?.full_name === repo &&
    pull.base.ref === branch && pull.head.ref.startsWith('dependabot/') && pull.head.sha === sha
}

function publication(comment, pull, repository) {
  if (comment.user?.id !== BOT_ID || comment.user?.login !== 'github-actions[bot]' ||
      comment.performed_via_github_app?.id !== ACTIONS_APP_ID || comment.issue_url !== pull.issue_url) return null
  const lines = comment.body.trimEnd().split('\n')
  const initial = lines.at(-1).match(HEAD_MARKER)?.[1]
  const provenance = lines.filter(line => line.startsWith('<!-- gh-aw-execution: '))
  const markers = lines.filter(line => line.startsWith('<!-- dependency-validation '))
  if (!initial || lines.filter(line => HEAD_MARKER.test(line)).length !== 1 || provenance.length !== 1) return null
  const raw = provenance[0].match(/^<!-- gh-aw-execution: (\{.*\}) -->$/)
  if (!raw) return null
  let data
  try { data = JSON.parse(raw[1]) } catch { return null }
  if (data?.version !== 1 || data.repository !== repository.full_name || data.repo_id !== String(repository.id) ||
      data.aw_workflow_id !== 'dependenator' || !positive(data.run_id) ||
      data.run_attempt !== '1' || data.publishing_job?.key !== 'safe_outputs' ||
      !positive(data.publishing_job.check_run_id)) return null
  return { initial, lines, markers, run: data.run_id, jobId: Number(data.publishing_job.check_run_id) }
}

function assessment(comment, pull, env, repository) {
  const proof = publication(comment, pull, repository)
  if (!proof || proof.run !== env.ANALYSIS_RUN || proof.markers.length !== 1) return null
  const { initial, lines, markers, jobId } = proof
  const marker = markers[0].match(HANDOFF)
  if (!marker || marker[1] !== env.ANALYSIS_RUN || marker[2] !== env.EXPECTED_HEAD) return null
  const statements = lines.filter(line => line.startsWith('**Vurdering:**'))
  if (marker[3] === 'ready' && (statements.length !== 1 ||
      statements[0] !== '**Vurdering:** Klar for review etter grønn validering.')) return null
  return { initial, verdict: marker[3], jobId }
}

async function analysisSource(github, api, repository, runId) {
  const analysisRun = (await github.rest.actions.getWorkflowRun({ ...api, run_id: runId })).data
  if (analysisRun.id !== runId || !SHA.test(analysisRun.head_sha) ||
      analysisRun.event !== 'workflow_dispatch' || analysisRun.path !== '.github/workflows/dependenator.lock.yml' ||
      analysisRun.head_branch !== repository.default_branch || analysisRun.head_repository?.id !== repository.id) {
    throw Error('Vurderingen er ikke fra forventet workflow på default-branchen.')
  }
  return analysisRun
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

// Only GitHub's job metadata for this attempt. A failed scan can run PR code,
// so never quote logs, annotations, artifact content or URLs from the jobs.
async function pairedScanFailures(github, context, attempt) {
  if (!SHA.test(context.sha)) return []
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
    ...context.repo, run_id: context.runId, attempt_number: attempt, per_page: 100,
  })
  if (!Array.isArray(data?.jobs) || data.jobs.length !== data.total_count || data.jobs.length > 100) return []
  // The workflow_dispatch SHA is the default branch commit. The verdict
  // separately verifies the PR commit checked out by the matrix jobs.
  function completed(revision, language) {
    const name = `validate / Sammenlign CodeQL (${revision}, ${language})`
    const matches = data.jobs.filter(job => job?.name === name)
    const [job] = matches
    if (matches.length === 1 && job.run_id === context.runId && job.run_attempt === attempt &&
        job.head_sha === context.sha && job.status === 'completed' && ['success', 'failure'].includes(job.conclusion) &&
        Number.isSafeInteger(job.id) && job.id > 0) return job
  }
  function finishedStep(job, name, conclusion) {
    if (!Array.isArray(job.steps)) return false
    const steps = job.steps.filter(step => step?.name === name)
    return steps.length === 1 && steps[0].status === 'completed' && steps[0].conclusion === conclusion
  }
  const pairs = []
  for (const [language, label] of SCAN_LANGUAGES) {
    const base = completed('base', language)
    const head = completed('head', language)
    if (!base || !head || base.id === head.id) continue
    const failed = [base, head].filter(job => job.conclusion === 'failure')
    const gradle = failed.filter(job => language === 'java-kotlin' && finishedStep(job, 'Bygg testklasser for CodeQL', 'failure'))
    // Gradle runs PR code. Treat its version diagnostic as a hint only.
    const kotlin = gradle.filter(job => finishedStep(job, 'Kotlin-versjonen er for ny for CodeQL', 'success'))
      .map(job => job === base ? 'felles stamfar' : 'PR-commiten').join(' og ')
    if (failed.length === 2 || kotlin) pairs.push({ label, base: base.id, head: head.id, gradle: gradle.length === 2, kotlin })
  }
  return pairs
}

// conflict: GitHub has found that the PR cannot be merged into the default branch.
function summary(env, assessed, runUrl, { conflict = false, unknown = false, waiting = false, scanFailures = [], changes } = {}) {
  const correction = env.VALIDATED_HEAD !== env.EXPECTED_HEAD ? UNKNOWN :
    assessed.initial === env.VALIDATED_HEAD ? NONE : changes ?? UNKNOWN
  const build = env.BUILD_RESULT
  const scan = env.SCAN_RESULT
  const smoke = env.SMOKE_RESULT
  const deploy = env.DEPLOY_RESULT
  const complete = env.VALIDATED_HEAD === env.EXPECTED_HEAD && env.VALIDATION_RESULT === 'success' &&
    build === 'success' && scan === 'success' && env.CHECKS_RESULT === 'success' &&
    (smoke === 'success' || (smoke === 'skipped' && env.PROFILE !== 'next-demo')) &&
    (deploy === 'success' || deploy === 'skipped')
  const ready = complete && assessed.verdict === 'ready' && !conflict && !unknown
  let status
  if (env.VALIDATED_HEAD !== env.EXPECTED_HEAD) {
    status = '⚠️ **Commit ikke bekreftet** · Kontroller siste commit og start valideringen på nytt.'
  } else if (scan === 'failure' && scanFailures.length) {
    const jobUrl = id => new URL('../job/' + id, runUrl).href
    const kotlin = scanFailures.find(pair => pair.kotlin)?.kotlin
    status = [
      '⚠️ **Valideringen er ufullstendig** · ' + (kotlin
        ? `Byggloggen melder at Kotlin-versjonen er for ny for CodeQL på ${kotlin}.`
        : 'CodeQL-jobbene feilet både på felles stamfar og på PR-commiten.'),
      '',
      ...scanFailures.map(({ label, base, head, gradle, kotlin }) =>
        `- **${label}** · [Felles stamfar](${jobUrl(base)}) · [PR-commit](${jobUrl(head)})` +
        (gradle && !kotlin ? ' · Begge stoppet under `./gradlew testClasses`. Sjekk om CodeQL støtter Kotlin-versjonen.' : '')),
      '',
      kotlin
        ? 'Sjekk versjonsgrensen under `./gradlew testClasses`. Oppdater til en Dependenator-versjon med støtte og kjør valideringen på nytt. Kotlin-analysen mangler fortsatt.'
        : 'Feilene kan ha ulike årsaker. Sammenlign loggene og kjør valideringen på nytt etter retting.',
    ].join('\n')
  } else if (!complete) {
    status = '⚠️ **Valideringen er ufullstendig** · Åpne kjøringen og sjekk hva som stoppet før review.'
  } else if (conflict) {
    status = '⚠️ **Må oppdateres** · PR-en har konflikt med default-branchen. Løs konflikten og valider på nytt.'
  } else if (unknown) {
    status = '⏳ **Venter på GitHub** · GitHub har ikke bekreftet at PR-en kan flettes. Kjør valideringen på nytt når statusen er klar.'
  } else if (assessed.verdict !== 'ready') {
    status = '🔎 **Trenger manuell oppfølging** · Kontrollene besto. Avklar funnene i vurderingen før review.'
  } else if (waiting) {
    const target = Number.isSafeInteger(waiting)
      ? '[kjøringen i Actions](' + new URL('../../' + waiting, runUrl).href + ')'
      : 'kjøringen i Actions'
    status = '⏳ **PR-CI venter på godkjenning** · Les diffen og godkjenn ' + target + '. Valideringen erstatter ingen påkrevde sjekker.'
  } else if (correction.state === 'unknown') {
    status = '🔎 **Gjennomgå endringene manuelt** · Kontrollene besto. Sjekk diffen før godkjenning.'
  } else {
    status = correction.state === 'none'
      ? '✅ **Klar for review** · Kontrollene besto uten kodeendring. Se gjennom oppgraderingen før godkjenning.'
      : '✅ **Klar for review** · Kontrollene besto etter rettelsen. Se gjennom endringene før godkjenning.'
  }
  const result = value => STATUS.get(value) ?? 'mangler resultat'
  const display = value => {
    const symbol = value === 'success' ? '✅' : value === 'skipped' ? '—' : '⚠️'
    return `${symbol} ${result(value)}`
  }
  // The external check also succeeds when nothing has reported yet.
  const published = env.CHECKS_RESULT === 'success'
    ? (waiting ? '⏳ PR-CI venter på godkjenning' : 'Ingen registrerte feil')
    : display(env.CHECKS_RESULT)
  const table = [
    '| Kontroll i valideringen | Resultat |', '| --- | --- |',
    `| Bygg og tester | ${display(build)} |`,
    `| Publiserte PR-sjekker og statuser | ${published} |`,
    `| Code Scanning | ${display(scan)} |`,
    `| Test av kjørende app | ${display(smoke)}${smoke === 'skipped' && env.PROFILE !== 'next-demo' && build === 'success' ? ' (ingen oppstartstest konfigurert)' : ''} |`,
    `| Deploy til dev med etterkontroll | ${display(deploy)}${deploy === 'skipped' ? ' (utenfor denne valideringen)' : ''} |`,
  ]
  const details = complete && !waiting
    ? ['<details>', '<summary>Vis alle kontroller</summary>', '', ...table, '', '</details>']
    : table
  const body = [
    '## <img src="https://raw.githubusercontent.com/navikt/dependenator/c042f2cec988fc46d433a718a4cfe558b9c88921/docs/assets/dependenator.png" width="36" height="36" align="absmiddle" alt=""> Dependenator', '', status, '',
    `[Se valideringen](${runUrl}) · ${env.VALIDATED_HEAD === env.EXPECTED_HEAD ? 'Commit' : 'Forespurt commit'} \`${env.EXPECTED_HEAD.slice(0, 12)}\``,
    '', correction.line, '',
    ...(env.SCAN_SCOPE === 'workflow-pin' && env.VALIDATED_HEAD === env.EXPECTED_HEAD
      ? ['**CodeQL** · Bare SHA-pinnen i ett workflow-kall er endret. Den ekstra analysen gjelder GitHub Actions. Gjennomgå også den nye versjonen av den delte arbeidsflyten.', ''] : []),
    ...details,
    // Velgeren bruker denne linjen ved ny validering når PR-sjekkene blir grønne.
    '<!--', `- Kontroll av publiserte GitHub-sjekker og statuser: ${result(env.CHECKS_RESULT)}`, '-->',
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
    if (pending < 0 || pendingEnd < pending || lines.lastIndexOf('<!-- dependency-validation-pending -->') !== pending ||
        lines.lastIndexOf('<!-- /dependency-validation-pending -->') !== pendingEnd) throw Error('Ugyldig ventestatus i kommentaren.')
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
  // The report owns this field. Never repeat a claim from the assessment.
  const analysis = lines.filter(line => !/\*\*Endret av Dependenator:?\*\*/i.test(line))
  return [`${prefix}${run} ${attempt} -->\n${text}\n${end}`, analysis.join('\n').trim(), last].join('\n\n')
}

// PR workflows may wait for approval after a bot push. Give the reviewer
// the next step, but never create a check on behalf of another workflow.
async function awaitingApproval(github, api, head) {
  const { data } = await github.rest.actions.listWorkflowRunsForRepo({
    ...api, head_sha: head, status: 'action_required', per_page: 100,
  })
  const pending = data.workflow_runs.filter(run => run.event === 'pull_request')
  if (!pending.length) return false
  const [run] = pending
  if (pending.length === 1 && run.head_sha === head && run.conclusion === 'action_required' &&
      Number.isSafeInteger(run.id) && run.id > 0) return run.id
  return true
}

async function report({ github, context, env, info }) {
  const repository = context.payload.repository
  const run = String(context.runId)
  if (context.eventName !== 'workflow_dispatch' || context.ref !== `refs/heads/${repository.default_branch}`) {
    throw Error('Rapporten krever en manuell workflow på default-branchen.')
  }
  if (![env.PR_NUMBER, env.ANALYSIS_RUN, env.COMMENT_ID, run, env.GITHUB_RUN_ATTEMPT].every(positive) ||
      !SHA.test(env.EXPECTED_HEAD) || !PROFILES.has(env.PROFILE)) throw Error('Ugyldige rapportparametere.')
  const api = { ...context.repo }
  const prApi = { ...api, pull_number: Number(env.PR_NUMBER) }
  const commentApi = { ...api, comment_id: Number(env.COMMENT_ID) }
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
  const analysisRun = await analysisSource(github, api, repository, Number(env.ANALYSIS_RUN))
  const comment = (await github.rest.issues.getComment(commentApi)).data
  let assessed = assessment(comment, pull, env, repository)
  let retry
  // Independently check the bot dispatch and the original draft after a rebase.
  // Never transfer a verdict to another SHA based on a comment alone.
  if (!assessed && env.GITHUB_ACTOR_ID === String(BOT_ID) && context.actor === 'github-actions[bot]' && env.VALIDATED_HEAD === env.EXPECTED_HEAD &&
      env.GITHUB_RUN_ATTEMPT === '1' && comment.id === Number(env.COMMENT_ID)) {
    retry = await require('./retry').recovery({ github, ...prApi }, pull, comment, repository, analysisRun)
    if (retry && env.VALIDATION_RESULT === 'success' && env.REBASE_FROM !== retry.previous) {
      return info('Mangler bekreftelse på påkrevde sjekker etter rebase. Beholder utkastet.')
    }
    if (retry) assessed = { initial: retry.current, verdict: 'ready', jobId: retry.jobId }
  }
  if (comment.id !== Number(env.COMMENT_ID) || !assessed) throw Error('Fant ingen bekreftet vurdering av denne PR-commiten.')
  if (!retry) await verifyPublisher(github, api, analysisRun, comment, assessed.jobId)
  // A second assessment can request manual follow-up on the same commit.
  // An older validation must not undo that decision or promote its own result.
  async function superseded() {
    const comments = await github.paginate(github.rest.issues.listComments, { ...api, issue_number: Number(env.PR_NUMBER), per_page: 100 })
    return comments.some(candidate => {
      if (candidate.id === Number(env.COMMENT_ID) || candidate.user?.id !== BOT_ID ||
          candidate.user.login !== 'github-actions[bot]' || candidate.issue_url !== pull.issue_url) return false
      if (retry && candidate.id > comment.id && candidate.body.trimEnd().split('\n').at(-1)?.startsWith('<!-- dependenator-head ')) return true
      // Også en stoppet analyse kan kreve manuell oppfølging uten å ha bestilt validering.
      const stopped = candidate.body.match(STOPPED)
      if (stopped && positive(stopped[1]) && BigInt(stopped[1]) > BigInt(env.ANALYSIS_RUN)) {
        const initial = candidate.body.trimEnd().split('\n').at(-1).match(HEAD_MARKER)?.[1]
        if (initial && (stopped[2] ?? initial) === env.EXPECTED_HEAD) return true
      }
      const marker = candidate.body.split('\n').map(line => line.match(HANDOFF)).find(Boolean)
      return marker && positive(marker[1]) && BigInt(marker[1]) > BigInt(env.ANALYSIS_RUN) &&
        assessment(candidate, pull, { ...env, ANALYSIS_RUN: marker[1] }, repository)
    })
  }
  if (await superseded()) return info('En nyere vurdering gjelder samme commit.')
  const url = `${context.serverUrl}/${repository.full_name}/actions/runs/${run}/attempts/${env.GITHUB_RUN_ATTEMPT}`
  const latest = await current()
  if (!same(latest)) return info('PR-head endret seg før rapportering.')
  const options = { conflict: latest.mergeable === false || latest.mergeable_state === 'dirty', unknown: latest.mergeable == null }
  if (env.VALIDATED_HEAD === env.EXPECTED_HEAD && assessed.initial !== env.VALIDATED_HEAD) {
    options.changes = await changeSummary({ github, repo: api, initial: assessed.initial, head: env.VALIDATED_HEAD })
  }
  if (env.SCAN_RESULT === 'failure' && env.VALIDATED_HEAD === env.EXPECTED_HEAD) {
    try {
      options.scanFailures = await pairedScanFailures(github, context, Number(env.GITHUB_RUN_ATTEMPT))
    } catch {
      info('Kunne ikke hente jobbene for CodeQL-sammenligningen. Viser samlet resultat.')
    }
  }
  const { ready } = summary(env, assessed, url, options)
  if (ready) options.waiting = await awaitingApproval(github, api, env.EXPECTED_HEAD)
  const original = retry ? require('./stale').unmarked(comment.body, retry.previous) : comment.body
  if (!original) return info('Ukjent merknad i vurderingen. Beholder utkastet.')
  function render(reportOptions) {
    let text = summary(env, assessed, url, reportOptions).body
    if (retry) {
      text += `\n\n**Ny validering etter rebase** · Kontrollene over gjelder \`${retry.current.slice(0, 12)}\`. ` +
        `Den opprinnelige vurderingen under gjelder \`${retry.previous.slice(0, 12)}\`. Sjekk også endringer i låsfilen.` +
        `\n<!-- dependenator-revalidated ${retry.previous} ${retry.current} -->`
    }
    return updateBody(original, text, run, env.GITHUB_RUN_ATTEMPT)
  }
  const updated = render(options)
  if (updated === null) return info('En nyere validering har allerede rapportert.')
  const currentComment = (await github.rest.issues.getComment(commentApi)).data
  if (currentComment.body !== comment.body) return info('Vurderingen ble endret under rapportering.')
  const beforeToggle = await current()
  if (!same(beforeToggle)) return info('PR-head endret seg før oppdatering av draft-status.')
  const canMerge = pr => pr.mergeable === true && pr.mergeable_state !== 'dirty'
  const promote = ready && canMerge(beforeToggle)
  const blocked = pr => render({
    ...options,
    conflict: pr.mergeable === false || pr.mergeable_state === 'dirty', unknown: pr.mergeable == null,
  })
  const body = ready && !promote ? blocked(beforeToggle) : updated
  if (retry && (!beforeToggle.draft || !await require('./retry').stillDraft({ github, ...prApi }, retry.previous, retry.current, retry.job))) {
    return info('Utkastet har endret seg. Beholder gjeldende status.')
  }
  if (body !== comment.body) await github.rest.issues.updateComment({ ...commentApi, body })
  if (beforeToggle.draft === !promote) return
  if (promote && await superseded()) return info('En nyere vurdering har overtatt før review.')
  const beforeMutation = await current()
  if (!same(beforeMutation)) return info('PR-head endret seg etter rapportering.')
  if (promote && !canMerge(beforeMutation)) {
    await github.rest.issues.updateComment({ ...commentApi, body: blocked(beforeMutation) })
    return
  }
  if (retry && (options.waiting || !beforeMutation.draft || beforeMutation.auto_merge ||
      !beforeMutation.labels?.some(l => l.name === 'dependenator') ||
      !await require('./retry').stillDraft({ github, ...prApi }, retry.previous, retry.current, retry.job))) return
  if (await changeDraft(beforeMutation, !promote) && promote) {
    const after = await current()
    if (after.state === 'open' && (!same(after) || !canMerge(after))) {
      await changeDraft(after, true)
      if (same(after)) await github.rest.issues.updateComment({ ...commentApi, body: blocked(after) })
    }
  }
}
module.exports = { assessment, report, summary, updateBody, publication, analysisSource, verifyPublisher, openAtHead, HANDOFF }
