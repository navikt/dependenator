import test from 'node:test'
import assert from 'node:assert/strict'
import { access } from '../bin/tilgang.mjs'

test('Tilgangslisten gjelder riktig eier og uforanderlige utgivelser', () => {
  const repo = { owner: { id: 11848947 }, full_name: 'navikt/demo', id: 42, default_branch: 'master' }
  const release = { tag_name: 'v0.1.1', immutable: true }
  const sha = 'a'.repeat(40)
  const get = path => ({
    'repos/navikt/demo': repo, 'repos/navikt/dependenator/releases/tags/v0.1.1': release,
    'repos/navikt/dependenator/commits/refs%2Ftags%2Fv0.1.1': { sha },
  })[path]
  const args = ['navikt/demo', 'v0.1.1']
  assert.deepEqual(access(args, get), { ownerId: '11848947', releases: [sha],
    repositories: [{ name: 'navikt/demo', branch: 'master', id: '42' }] })
  assert.deepEqual(access(['navikt/demo'], get).releases, [])
  for (const invalid of [[], ['other/demo'], ['navikt/demo', 'navikt/demo'], ['navikt/demo', 'main'],
    ['v0.1.1'], ['navikt/demo', 'v1.0.0-beta'], ['navikt/demo', '--help']]) {
    assert.throws(() => access(invalid, get))
  }
  for (const flag of ['fork', 'archived']) {
    assert.throws(() => access(['navikt/demo'], () => ({ ...repo, [flag]: true })))
  }
  for (const flag of ['prerelease', 'draft']) {
    assert.throws(() => access(args, path => get(path) === release ? { ...release, [flag]: true } : get(path)))
  }
  release.immutable = false
  assert.throws(() => access(args, get))
  repo.owner.id++
  assert.throws(() => access(['navikt/demo'], get))
})
