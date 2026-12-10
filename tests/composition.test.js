import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

test('real base and web bundle composition disables the original provider and bounds queries', {
  skip: process.env.DSH_SESSION_LOAD_INTEGRATION !== '1' && 'Run with the installed Electron APIs',
}, async () => {
  const install = process.env.DSH_INSTALL_DIR
  assert.ok(install, 'integration needs the installed DSH package anchor')
  const req = createRequire(join(install, 'package.json'))
  const load = specifier => import(pathToFileURL(req.resolve(specifier)).href)
  const include = await load('@deepseek-ai/cordis-plugin-include')
  const loader = await load('@deepseek-ai/cordis-plugin-loader')
  const yaml = req('js-yaml')
  const parse = text => yaml.load(text, { schema: include.entryListSchema })
  const base = parse(await readFile(join(dirname(install), 'dsh-base', 'cordis.patch.yml'), 'utf8'))
  const web = parse(await readFile(join(dirname(install), 'dsh-web-app', 'cordis.patch.yml'), 'utf8'))
  const candidate = parse(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))
  const warnings = []
  const warn = (...args) => warnings.push(args)
  const baseRows = include.applyEntryPatches([], base, warn)
  const webRows = include.applyEntryPatches(baseRows, web, warn)
  assert.ok(webRows.length > 100, 'use the entire actual installed composition, not synthetic live IDs')
  assert.ok(webRows.some(row => row.id === 'session-persistence-jsonl' && row.disabled !== true))
  const rows = include.applyEntryPatches(webRows, candidate, warn)
  assert.deepEqual(warnings, [])
  const original = rows.find(row => row.id === 'session-persistence-jsonl')
  assert.equal(original.name, '@deepseek-ai/dsh-session-persistence-jsonl')
  assert.equal(original.disabled, true)
  const query = rows.find(row => row.id === 'session-query-sqlite')
  assert.deepEqual(query.config, {
    path: ':memory:', openAt: 'never', persistedReadConcurrency: 1, preparedSessionCacheSize: 1,
  })
  const facade = rows.filter(row => row.name === '@cmccjiang/dsh-memory-watchdog/persistence' && row.disabled !== true)
  assert.equal(facade.length, 1)
  assert.equal(rows.filter(row => row.name === '@cmccjiang/dsh-memory-watchdog' && row.disabled !== true).length, 1)
  const syntheticHome = join('synthetic-profile', '.dsh')
  const expectedRoot = join(syntheticHome, 'sessions')
  assert.equal(loader.interpolate({ dshHomePath: name => join(syntheticHome, name) }, facade[0].config.root), expectedRoot)
  // Regression: management display entry IDs are not bundle patch row IDs.
  const badPatches = candidate.map(patch => patch.insert ? patch : { ...patch, id: `include:${patch.id}` })
  const badWarnings = []
  const badRows = include.applyEntryPatches(webRows, badPatches, (...args) => badWarnings.push(args))
  assert.equal(badRows.find(row => row.id === 'session-persistence-jsonl').disabled, undefined)
  assert.equal(badWarnings.length, 2)
})
