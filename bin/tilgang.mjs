// For driftsansvarlig. Skriver bare et komplett forslag til DEPENDENATOR_POLICY til stdout.
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { checkPolicy } from '../service/config.mjs'

function github(path) {
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', path], { encoding: 'utf8' }))
}

export function access([role, ...args], get = github) {
  const names = args.filter(value => /^navikt\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value))
  const tags = args.filter(value => /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value))
  if (!['comments', 'automerge'].includes(role) || !names.length || names.length + tags.length !== args.length) {
    throw Error('Bruk node bin/tilgang.mjs comments|automerge navikt/repo [navikt/repo ...] [vX.Y.Z ...]')
  }
  const ownerId = '11848947'
  const repositories = names.sort().map(name => {
    const data = get('repos/' + name)
    if (String(data.owner.id) !== ownerId || data.full_name !== name || data.archived || data.fork) {
      throw Error('Ugyldig konsumentrepo.')
    }
    return { id: String(data.id), name, branch: data.default_branch, comments: role === 'comments', automerge: role === 'automerge' }
  })
  const releases = tags.map(tag => {
    const release = get('repos/navikt/dependenator/releases/tags/' + tag)
    if (release.tag_name !== tag || !release.immutable || release.draft || release.prerelease) {
      throw Error('Kontroller at utgivelsen er publisert og uforanderlig.')
    }
    return get('repos/navikt/dependenator/commits/refs%2Ftags%2F' + tag).sha
  })
  return checkPolicy({ ownerId, repositories, releases })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(access(process.argv.slice(2))))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
