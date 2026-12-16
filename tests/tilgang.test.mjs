import test from 'node:test'
import assert from 'node:assert/strict'
import { access } from '../bin/tilgang.mjs'

test('Tilgangslisten gjelder riktig eier, rolle og uforanderlige utgivelser', () => {
  const repo = { owner: { id: 11848947 }, full_name: 'navikt/demo', id: 42, default_branch: 'master' }
  const release = { tag_name: 'v0.1.1', immutable: true }
  const sha = 'a'.repeat(40)
  const get = path => ({
    'repos/navikt/demo': repo, 'repos/navikt/dependenator/releases/tags/v0.1.1': release,
    'repos/navikt/dependenator/commits/refs%2Ftags%2Fv0.1.1': { sha },
  })[path]
  const args = ['comments', 'navikt/demo', 'v0.1.1']
  assert.deepEqual(access(args, get), { ownerId: '11848947', releases: [sha],
    repositories: [{ name: 'navikt/demo', branch: 'master', id: '42', comments: true, automerge: false }] })
  assert.equal(access(['automerge', 'navikt/demo'], get).repositories[0].automerge, true)
  assert.throws(() => access(['comments', 'other/demo'], get))
  assert.throws(() => access(['both', 'navikt/demo'], get))
  assert.throws(() => access(['comments', 'navikt/demo', 'main'], get))
  release.immutable = false
  assert.throws(() => access(args, get))
  repo.owner.id++
  assert.throws(() => access(['comments', 'navikt/demo'], get))
})
