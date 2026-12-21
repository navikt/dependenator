'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { changeSummary } = require('./changes')

const unconfirmed = {
  state: 'unknown',
  line: '**Endret av Dependenator** · PR-en har fått en ny commit. Endringene kunne ikke bekreftes. Kontroller diffen i PR-en.',
}

const repo = { owner: 'navikt', repo: 'test' }
const initial = 'a'.repeat(40)
const head = 'b'.repeat(40)
const basehead = initial + '...' + head
const first = `<https://api.github.com/repositories/23/compare/${basehead}?per_page=3&page=1>; rel="first"`

async function summarize(link, overrides) {
  const github = { request: async () => ({
    headers: { link },
    data: {
      status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
      base_commit: { sha: initial }, merge_base_commit: { sha: initial },
      commits: [{ sha: head, parents: [{ sha: initial }], author: { id: 41898282, login: 'github-actions[bot]' } }],
      files: ['build.gradle.kts', 'gradle/libs.versions.toml'].map(filename =>
        ({ filename, sha: 'c'.repeat(40), status: 'modified' })),
      ...overrides,
    },
  }) }
  return changeSummary({ github, repo, initial, head })
}

test('a single first-page link is normal even when GitHub returns just one fix', async () => {
  const summary = await summarize(first)
  assert.equal(summary.state, 'changed')
  assert.deepEqual(await summarize(first.replace('per_page=3&page=1', 'page=1&per_page=3')), summary)
  assert.equal(summary.line, '**Endret av Dependenator** · `build.gradle.kts`, `gradle/libs.versions.toml` · [Se rettelsen](https://github.com/navikt/test/compare/' + basehead + ')')
})

test('only an unambiguous first page of the requested comparison can carry a link', async () => {
  const next = first.replace('page=1', 'page=2').replace('"first"', '"next"')
  for (const link of [
    next, first + ', ' + next, next + ', ' + first, first + ', ' + first,
    first.replace('page=1', 'page=2'), first.replace('per_page=3', 'per_page=1'),
    first.replace(basehead, head + '...' + initial), first.replace('api.github.com', 'example.org'),
    first.replace('page=1', 'page=1&page=2'), [first], null,
  ]) assert.deepEqual(await summarize(link), unconfirmed)
  for (const overrides of [{ truncated: true }, { total_commits: 2 }, { commits: [] }, { files: [] }]) {
    assert.deepEqual(await summarize(first, overrides), unconfirmed)
  }
})

function removal(filename, lines) {
  return {
    filename, sha: 'c'.repeat(40), status: 'modified', additions: 0, deletions: lines.length, changes: lines.length,
    patch: ['@@ -2,' + (lines.length + 1) + ' +2,1 @@', ' ', ...lines.map(line => '-' + line)].join('\n'),
  }
}

function gradleFiles() {
  return [
    removal('build.gradle.kts', [
      '  // irrelevant: never display this',
      '  checkPlatform(',
      '      bom = libs.netty.bom,',
      '      expectedKtorVersion = "3.6.2",',
      '  )',
      'fun DependencyHandler.checkPlatform(',
      '    bom: Provider<MinimalExternalModuleDependency>,',
      '    expectedKtorVersion: String,',
      ') {',
      '    val currentKtorVersion = libs.versions.ktor.get()',
      '    check(currentKtorVersion == expectedKtorVersion) {',
      '        "never display this"',
      '    }',
      '    add("implementation", platform(bom))',
      '}',
    ]),
    removal('gradle/libs.versions.toml', [
      'netty = "4.2.22.Final"',
      'netty-bom = { module = "io.netty:netty-bom", version.ref = "netty" }',
    ]),
  ]
}

test('describe a removed Netty platform and its Ktor guard only from matching deleted code and catalog entries', async () => {
  const result = await summarize(first, { files: gradleFiles() })
  assert.equal(result.state, 'changed')
  assert.match(result.line, /Fjernet den eksplisitte Netty-BOM-en og versjonskontrollen for Ktor · `build.gradle.kts`, `gradle\/libs.versions.toml`/)
  assert.doesNotMatch(result.line, /never display|expectedKtorVersion|4\.2\.22/)
})

test('incomplete patches, unrelated dependencies, misleading context and partial removals use line counts', async () => {
  for (const alter of [
    ([build]) => { build.patch = undefined },
    ([build]) => { build.patch = build.patch.replace('check(current', '// check(current') },
    ([build]) => { build.patch = build.patch.replace('checkPlatform(', 'otherFunction(') },
    ([build]) => { build.patch = build.patch.replace('bom: Provider', 'fun other(bom: Provider') },
    ([build]) => { build.patch = build.patch.replace('platform(bom)', 'platform(other)') },
    ([build]) => { build.patch = build.patch.replace('-      bom =', '       bom =') },
    ([build]) => { build.patch += '\n+never display this' },
    ([, catalog]) => { catalog.patch = catalog.patch.replace('io.netty:netty-bom', 'io.netty:netty-plugin') },
    ([, catalog]) => { catalog.patch = catalog.patch.replace('version.ref = "netty"', 'version.ref = "other"') },
    ([, catalog]) => { catalog.filename = 'gradle/other.toml' },
  ]) {
    const files = gradleFiles()
    alter(files)
    const result = await summarize(first, { files })
    assert.match(result.line, /Fjernet 17 linjer · `build.gradle.kts`,/)
    assert.doesNotMatch(result.line, /Netty|Ktor|never display/)
  }
})

test('summarize verified line counts without guessing the purpose of an arbitrary patch', async () => {
  for (const [additions, deletions, expected] of [
    [0, 1, 'Fjernet 1 linje'], [1, 0, 'La til 1 linje'], [1, 5, 'La til 1 linje og fjernet 5 linjer'],
    [12, 1, 'La til 12 linjer og fjernet 1 linje'],
  ]) {
    const file = { ...removal('src/app.ts', ['do not display']), additions, deletions, changes: additions + deletions }
    const result = await summarize(first, { files: [file] })
    assert.ok(result.line.includes(expected + ' · `src/app.ts`'))
    assert.doesNotMatch(result.line, /do not display/)
  }
  for (const invalid of [{ additions: -1 }, { deletions: '1' }, { changes: 2 }, { additions: Number.MAX_SAFE_INTEGER }]) {
    const result = await summarize(first, { files: [{ ...removal('src/app.ts', ['secret text']), ...invalid }] })
    assert.doesNotMatch(result.line, /linje|secret text/)
  }
})

test('other BOMs, guards and project paths use a generic explanation without leaking identifiers', async () => {
  const files = gradleFiles()
  for (const file of files) {
    file.patch = file.patch.replaceAll('netty', 'internal').replaceAll('Ktor', 'Other').replaceAll('ktor', 'other')
      .replace('check(', 'require(').replaceAll('checkPlatform(', 'useBom(')
    file.filename = 'subproject/' + file.filename
  }
  const { line } = await summarize(first, { files })
  assert.match(line, /Fjernet den eksplisitte BOM-en og versjonskontrollen · /)
  assert.doesNotMatch(line, /internal|Netty|Ktor|Other|useBom/)
})
