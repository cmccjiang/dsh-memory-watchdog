import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { configSnapshot, readPluginConfig } from '../lib/config.js'
import { PACKAGE_NAME, PLUGIN_NAME, PLUGIN_VERSION } from '../lib/constants.js'
import { PluginMemory, normalizePluginConfig, assessPlugins } from '../lib/plugin-memory.js'
import { GuardRuntime } from '../lib/runtime.js'
import { createBundle } from '../lib/bundle.js'
import { SESSION_LOAD_DEFAULTS } from '../lib/session-load-policy.js'
import { hostGuardConfig } from '../lib/host-pressure.js'
import { importWithDshStubs, schemaStub } from './helpers/synthetic-dsh.js'

const sourceUrl = new URL('../lib/index.js', import.meta.url)
const main = await importWithDshStubs(sourceUrl, { '@deepseek-ai/schemastery': { default: schemaStub() } })
const expected = { enabled: true, sampling: false, sampleMinutes: 30, sampleSeconds: 5, leakMb: 32 }
const syntheticDir = join(tmpdir(), 'synthetic-memory-watchdog-not-written')
const memory = () => ({ heapUsed: 100 * 1024 ** 2, heapLimit: 4096 * 1024 ** 2 })

function runtime() {
  return new GuardRuntime({ ctx: {}, rawConfig: {}, supported: false, platform: 'synthetic',
    env: {}, now: () => 1000, deps: { guardDir: syntheticDir, probesDisabled: true, memorySnapshot: memory },
    processRef: { pid: 42, memoryUsage: () => ({ rss: 123 }) },
  })
}

test('schema, volatile reader and PluginMemory agree on conservative public defaults', () => {
  const defaults = Object.fromEntries(Object.entries(main.Config.fields).map(([key, value]) => [key, value.defaultValue]))
  assert.equal(main.name, PACKAGE_NAME)
  assert.deepEqual(normalizePluginConfig(), expected)
  assert.deepEqual(normalizePluginConfig(readPluginConfig()), expected)
  assert.deepEqual(normalizePluginConfig(readPluginConfig(defaults)), expected)
  assert.equal(defaults.pluginMemory, true)
  assert.equal(defaults.pluginSampling, false)
  assert.equal(defaults.pluginSampleMinutes, 30)
  assert.equal(defaults.pluginSampleSeconds, 5)
  assert.equal(defaults.pressureBackoff, true)
  assert.equal(defaults.autoRestart, false)
  assert.equal(defaults.resumeAfterCrash, false)
  assert.equal(defaults.hostHeapBudgetMb, 1024)
  assert.equal(hostGuardConfig().budgetMb, 1024)
  assert.equal(configSnapshot().pressureBackoff, true)
  assert.equal(configSnapshot().autoRestart, false)
  assert.equal(configSnapshot().resumeAfterCrash, false)
  assert.equal(SESSION_LOAD_DEFAULTS.coldLogMaxMb, 64)
  assert.equal(SESSION_LOAD_DEFAULTS.hostHeapBudgetMb, 1024)
})

test('periodic sampling requires explicit true, including volatile configuration', () => {
  for (const value of [undefined, null, false, 1, 'true']) {
    assert.equal(readPluginConfig({ pluginSampling: value }).pluginSampling, false)
    assert.equal(normalizePluginConfig({ pluginSampling: value }).sampling, false)
  }
  assert.equal(readPluginConfig({ pluginSampling: { get: () => true } }).pluginSampling, true)
  assert.equal(normalizePluginConfig(readPluginConfig({ pluginSampling: true })).sampling, true)
  assert.deepEqual(normalizePluginConfig(readPluginConfig({ pluginSampleMinutes: NaN, pluginSampleSeconds: Infinity })), expected)
})

test('default PluginMemory starts structural radar without scheduling heap work', async () => {
  const plugin = new PluginMemory({ dir: syntheticDir, now: () => 1000 })
  let installs = 0
  let schedules = 0
  plugin.radar = { install: () => { installs += 1 }, uninstall() {} }
  plugin.refreshInventory = async () => ({ plugins: [] })
  plugin.scheduleNext = () => { schedules += 1 }
  plugin.start()
  assert.equal(installs, 1)
  assert.equal(schedules, 0)
  assert.equal(plugin.timer, null)
  plugin.setPressurePaused(true)
  plugin.setPressurePaused(false)
  assert.equal(schedules, 0, 'pressure recovery cannot enable opt-in sampling')
  await plugin.stop()
})

test('runtime passes scoped self identity and reports public metadata without starting a guard', async (t) => {
  t.mock.method(PluginMemory.prototype, 'load', async () => true)
  t.mock.method(PluginMemory.prototype, 'start', function () { return this })
  const guard = runtime()
  await guard.startPluginMemory()
  assert.equal(guard.pluginMemory.ownPackage, '@cmccjiang/dsh-memory-watchdog')
  assert.deepEqual(guard.pluginMemory.config, expected)
  assert.equal(guard.status().plugin.name, '@cmccjiang/dsh-memory-watchdog')
  assert.equal(guard.status().plugin.version, '0.11.1-preview.1')
  const self = { key: PACKAGE_NAME, name: PACKAGE_NAME, kind: 'plugin' }
  const other = { key: '@example/plugin', name: '@example/plugin', kind: 'plugin' }
  const rows = assessPlugins({ ownPackage: guard.pluginMemory.ownPackage,
    inventory: [self, other], windows: [{ at: 1, totalBytes: 20, packages: [{ ...self, bytes: 10 }, { ...other, bytes: 10 }] }],
    radar: { packages: [{ ...self, timers: 1 }, { ...other, timers: 1 }] },
  })
  assert.deepEqual(rows.map(row => row.key), [other.key])
})

test('bundle metadata uses public package identity and download remains a filename slug', async () => {
  const bundle = await createBundle({ dir: syntheticDir, now: () => 1000,
    runtime: { status: () => ({ ok: true }), historyItems: () => [] },
  }).build()
  const data = JSON.parse(bundle.body)
  assert.equal(data.bundle.plugin, PACKAGE_NAME)
  assert.equal(data.status.plugin.name, PACKAGE_NAME)
  assert.equal(data.status.plugin.version, PLUGIN_VERSION)
  assert.ok(bundle.filename.startsWith(PLUGIN_NAME + '-diagnostics-'))
  assert.doesNotMatch(bundle.filename, /[/\\@]/)
})

test('client lazy module and keyed settings page match the scoped package and render the page view', async () => {
  const source = await readFile(new URL('../lib/client/index.js', import.meta.url), 'utf8')
  let registration
  runInNewContext(source, { window: { __ModuleLoader__: { load: value => { registration = value } } } })
  assert.equal(registration.id, PACKAGE_NAME)
  const react = { createElement: (type, props) => ({ type, props }) }
  const client = registration.factory(name => { assert.equal(name, 'react'); return react })
  const slots = []
  client.apply({
    effect: effect => effect(),
    locale: { register: () => () => {}, bind: () => key => key },
    slots: { inject: (name, callback) => callback(), register: (options, render) => { slots.push({ options, render }); return () => {} } },
  })
  const settings = slots.find(slot => slot.options.name === 'plugins.bundle.config' && slot.options.key === PACKAGE_NAME)
  assert.ok(settings, 'the host selects the config slot by the exact bundle package name')
  assert.ok(settings.render({ view: 'page' }), 'the real page owner view must render a card')
  assert.ok(settings.render(), 'absence of optional owner props must still render')
  assert.equal(settings.render({ view: 'summary' }), null)
  assert.equal(client.name, PACKAGE_NAME + '/client')
  assert.ok(client.buildDiagnostics({ plugin: { version: PLUGIN_VERSION } }).startsWith(PACKAGE_NAME + ' ' + PLUGIN_VERSION))
  assert.ok(source.includes('"/api/memory-watchdog.status"'))
  for (const filename of ['dsh-memory-watchdog-events.json', 'dsh-memory-watchdog-diagnostics.json', 'dsh-memory-watchdog.heapprofile']) {
    assert.ok(source.includes('"' + filename + '"'))
  }
})
