import { execFileSync } from 'node:child_process'

const query = `query($name: String!, $endCursor: String) {
  repository(owner: "navikt", name: $name) {
    nameWithOwner
    vulnerabilityAlerts(first: 100, after: $endCursor, states: OPEN) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        securityVulnerability { severity }
        dependabotUpdate { pullRequest { state } error { errorType } }
      }
    }
  }
}`

function github(repo) {
  // Use the local gh account. Do not forward workflow tokens or debug output.
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_DEBUG']) delete env[key]
  return JSON.parse(execFileSync('gh', [
    'api', '--hostname', 'github.com', 'graphql', '--paginate', '--slurp',
    '-f', 'query=' + query, '-f', 'name=' + repo.slice('navikt/'.length),
  ], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }))
}

const levels = new Map([
  ['CRITICAL', 'Kritisk'], ['HIGH', 'Høy'], ['MODERATE', 'Middels'], ['LOW', 'Lav'],
])

function reason(update) {
  const state = update?.pullRequest?.state
  if (state === 'MERGED') return 'PR flettet, varselet er fortsatt åpent'
  if (state === 'CLOSED') return 'PR lukket uten fletting'
  switch (update?.error?.errorType) {
    case 'security_update_not_possible': return 'Dependabot fant ingen mulig sikker oppgradering'
    case 'security_update_dependency_not_found':
    case 'dependency_not_found': return 'Dependabot fant ikke avhengigheten'
    default: return 'Ingen åpen PR knyttet til varselet'
  }
}

function summarize(repo, pages) {
  // Do not report a clean repository on denied access or incomplete pagination.
  const total = pages[0]?.data?.repository?.vulnerabilityAlerts?.totalCount
  const seen = new Set()
  const missing = []
  for (const [i, page] of pages.entries()) {
    const repository = page.data?.repository
    const alerts = repository?.vulnerabilityAlerts
    if (page.errors?.length || repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
        !Array.isArray(alerts?.nodes) || alerts.totalCount !== total ||
        alerts.pageInfo?.hasNextPage !== (i + 1 < pages.length)) throw Error()
    for (const node of alerts.nodes) {
      if (!Number.isSafeInteger(node.number) || node.number <= 0 || seen.has(node.number) ||
          !Object.hasOwn(node, 'dependabotUpdate')) throw Error()
      seen.add(node.number)
      if (node.dependabotUpdate?.pullRequest?.state !== 'OPEN') missing.push(node)
    }
  }
  if (seen.size !== total) throw Error()
  const order = [...levels.keys()]
  const rank = node => levels.has(node.securityVulnerability?.severity) ? order.indexOf(node.securityVulnerability.severity) : order.length
  missing.sort((a, b) => rank(a) - rank(b))
  return [
    repo + ' · ' + missing.length + ' av ' + total + ' åpne varsler mangler kobling til en åpen sikkerhets-PR',
    ...missing.map(node => {
      const severity = levels.get(node.securityVulnerability?.severity) ?? 'Ukjent'
      return '  ' + severity + ' · ' + reason(node.dependabotUpdate) +
        ' · https://github.com/' + repo + '/security/dependabot/' + node.number
    }),
  ].join('\n')
}

export function alerts(repos, request = github) {
  if (!repos.length || repos.some(repo => !/^navikt\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(repo))) {
    throw Error('Bruk alerts navikt/repo [navikt/repo ...]')
  }
  const reports = []
  const errors = []
  for (const repo of new Set(repos)) {
    try {
      reports.push(summarize(repo, request(repo)))
    } catch {
      // gh may include private response data in both stderr and thrown errors.
      errors.push('Kunne ikke lese alle varsler for ' + repo + '. Sjekk gh-konto, lesetilgang og nettverk.')
    }
  }
  return { reports, errors }
}
