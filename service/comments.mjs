import { createHash } from 'node:crypto'
import { summary, updateBody } from '../actions/dependency-validation-report/report.js'

const title = /^Avhengighetskontroll #([1-9][0-9]*) · ([0-9a-f]{40}) · ([1-9][0-9]*)$/
const marker = /^<!-- dependenator-status ([1-9][0-9]*) ([1-9][0-9]*) ([1-9][0-9]*) -->$/
const newer = (a, b) => a.some((part, i) => BigInt(part) > BigInt(b[i]) && a.slice(0, i).every((x, j) => x === b[j]))

function check(ok) {
  if (!ok) throw Error('Kunne ikke bekrefte grunnlaget for vurderingen.')
}

async function findOwn(request, issue, config) {
  let found
  for (let page = 1; page <= 10; page++) {
    const batch = await request('GET', issue + '/comments?per_page=100&page=' + page)
    check(Array.isArray(batch))
    for (const comment of batch) {
      if (String(comment.user?.id) !== config.botId || comment.user.login !== config.slug + '[bot]' ||
          String(comment.performed_via_github_app?.id) !== config.appId ||
          !comment.body?.startsWith('<!-- dependenator-status ')) continue
      const previous = marker.exec(comment.body.split('\n', 1)[0])
      check(!found && previous && Number.isSafeInteger(comment.id) && comment.id > 0 &&
        comment.issue_url === 'https://api.github.com' + issue)
      found = { comment, order: previous.slice(1) }
    }
    if (batch.length < 100) return found
  }
  throw Error('For mange kommentarer til å avgjøre siste status.')
}

function job(jobs, name, run, sha) {
  const matches = jobs.filter(job => job.name === name)
  check(matches.length === 1 && matches[0].head_sha === sha && String(matches[0].run_id) === run &&
    matches[0].status === 'completed')
  return matches[0]
}

// Behandle filen som ubetrodd inntil GitHub har bekreftet riktig kjøring, jobb og innhold.
async function verifiedReview({ request, root, repository, review, analysis, number, sha }) {
  const path = root + '/actions/runs/' + analysis
  const source = await request('GET', path)
  check(String(source.id) === analysis && source.path === '.github/workflows/dependenator.lock.yml' &&
    source.event === 'workflow_dispatch' && source.head_branch === repository.branch &&
    String(source.head_repository?.id) === repository.id && /^[0-9a-f]{40}$/.test(source.head_sha))
  const jobs = await request('GET', path + '/attempts/1/jobs?per_page=100')
  check(jobs.total_count === jobs.jobs.length)
  const successful = name => {
    const value = job(jobs.jobs, name, analysis, source.head_sha)
    check(value.conclusion === 'success' && value.run_attempt === 1)
    return value
  }
  for (const name of ['agent', 'detection', 'package_guard', 'head_guard', 'safe_outputs']) successful(name)
  const publisher = successful('app_review')
  const files = await request('GET', path + '/artifacts?name=dependenator-review.json')
  const [file] = files.artifacts
  check(files.total_count === 1 && files.artifacts.length === 1 && file.name === 'dependenator-review.json' &&
    file.expired === false && Date.parse(publisher.started_at) <= Date.parse(file.created_at) &&
    Date.parse(file.created_at) < Date.parse(publisher.completed_at) + 1000 &&
    Buffer.isBuffer(review) && review.length <= 65536 &&
    file.digest === 'sha256:' + createHash('sha256').update(review).digest('hex'))
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(review))
  check(data.analysis === analysis && data.number === number && data.head === sha &&
    typeof data.initial === 'string' && /^[a-f0-9]{40}$/.test(data.initial) && Object.keys(data).length === 5 &&
    typeof data.body === 'string' && data.body.trim() && Buffer.byteLength(data.body) <= 40000 &&
    !data.body.includes('<!--') && !data.body.includes('\0'))
  const body = data.body.replace(/\r\n?/g, '\n').trim()
  const verdicts = body.split('\n').filter(line => line.startsWith('**Vurdering:**'))
  const ready = verdicts.length === 1 && verdicts[0] === '**Vurdering:** Klar for review etter grønn validering.'
  return { body, initial: data.initial, verdict: ready ? 'ready' : 'manual' }
}

function results(jobs, claims, sha) {
  const validation = name => job(jobs, 'validate / ' + name, claims.run_id, claims.sha)
  const selected = validation('Kontroller PR og velg analyser')
  const build = validation('Bygg og test')
  const verdict = validation('Vurder valideringen')
  const step = (parent, name) => {
    const steps = parent.steps?.filter(s => s.name === name) ?? []
    return steps.length === 1 && steps[0].status === 'completed' ? steps[0].conclusion : 'missing'
  }
  const complete = [selected, build, verdict].every(j => j.conclusion === 'success') &&
    step(verdict, 'Bekreft at PR-en fortsatt har samme head') === 'success'
  return {
    EXPECTED_HEAD: sha, VALIDATED_HEAD: complete ? sha : '', VALIDATION_RESULT: complete ? 'success' : 'failure',
    BUILD_RESULT: step(build, 'Bygg og test den validerte PR-committen'),
    SMOKE_RESULT: step(build, 'Start demoserveren og sjekk beredskap og skjema'),
    SCAN_RESULT: step(verdict, 'Kontroller CodeQL-resultat og åpne varsler på PR-en'),
    CHECKS_RESULT: step(verdict, 'Kontroller publiserte sjekker og statuser på PR-committen'),
    DEPLOY_RESULT: 'skipped',
  }
}

export async function publish({ request, repository, config, run, jobs, claims, review }) {
  const match = title.exec(run.display_title)
  check(match && [match[1], match[3]].every(id => Number.isSafeInteger(Number(id))))
  const [, number, sha, analysis] = match
  const ref = claims.job_workflow_sha
  check(run.referenced_workflows?.some(w => w.sha === ref &&
    w.path === 'navikt/dependenator/.github/workflows/dependency-validation.yaml@' + ref))
  const root = '/repos/' + repository.name
  const issue = root + '/issues/' + number
  const url = 'https://github.com/' + repository.name + '/actions/runs/'
  const current = async () => {
    const pr = await request('GET', root + '/pulls/' + number)
    check(String(pr.number) === number && pr.user?.login === 'dependabot[bot]' && pr.user.id === 49699333 &&
      String(pr.base.repo?.id) === repository.id && pr.base.ref === repository.branch &&
      String(pr.head.repo?.id) === repository.id && pr.head.ref.startsWith('dependabot/') &&
      pr.issue_url === 'https://api.github.com' + issue)
    return pr.state === 'open' && pr.head.sha === sha ? pr : null
  }
  if (!await current()) return { status: 'outdated' }
  const order = [analysis, claims.run_id, claims.run_attempt]
  const prior = await findOwn(request, issue, config)
  if (prior && newer(prior.order, order)) return { status: 'outdated' }
  const assessed = await verifiedReview({ request, root, repository, review, analysis, number, sha })
  const env = results(jobs, claims, sha)
  // En nyere vurdering kan allerede være bestilt uten at den har skrevet kommentaren ennå.
  const query = root + '/actions/workflows/dependency-validation.yaml/runs?event=workflow_dispatch&branch=' +
    encodeURIComponent(repository.branch) + '&created=' + encodeURIComponent('>=' + run.created_at) + '&per_page=100'
  const later = await request('GET', query)
  check(later.total_count === later.workflow_runs.length)
  if (later.workflow_runs.some(candidate => {
    const other = title.exec(candidate.display_title)
    return other && other[1] === number && other[2] === sha &&
      newer([other[3], String(candidate.id)], order)
  })) return { status: 'outdated' }
  const approvals = await request('GET', root + '/actions/runs?head_sha=' + sha + '&status=action_required&per_page=100')
  const waiting = approvals.workflow_runs.some(item => item.event === 'pull_request')
  const validationUrl = url + claims.run_id + '/attempts/' + claims.run_attempt
  if (prior) {
    const latest = await request('GET', root + '/issues/comments/' + prior.comment.id)
    check(latest.body === prior.comment.body && latest.id === prior.comment.id)
  }
  const pull = await current()
  if (!pull) return { status: 'outdated' }
  const result = summary(env, assessed, validationUrl, {
    waiting, conflict: pull.mergeable === false || pull.mergeable_state === 'dirty', unknown: pull.mergeable == null,
  })
  const heading = result.ready ? 'Klar for review' : 'Trenger oppfølging'
  const text = [
    '<!-- dependenator-status ' + order.join(' ') + ' -->\n### Dependenator · ' + heading,
    assessed.body,
    '[Vurderingskjøring](' + url + analysis + ')',
    '<!-- dependency-validation ' + analysis + ' ' + sha + ' ' + assessed.verdict + ' -->',
    '<!-- dependenator-head ' + assessed.initial + ' -->',
  ].join('\n\n')
  const body = updateBody(text, result.body, claims.run_id, claims.run_attempt)
  if (prior?.comment.body === body) return { status: 'unchanged' }
  const dest = prior ? root + '/issues/comments/' + prior.comment.id : issue + '/comments'
  const saved = await request(prior ? 'PATCH' : 'POST', dest, { body })
  check(String(saved.user?.id) === config.botId && String(saved.performed_via_github_app?.id) === config.appId &&
    saved.body === body && saved.issue_url === pull.issue_url)
  return { status: prior ? 'updated' : 'created' }
}
