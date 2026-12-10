import test from 'node:test'
import assert from 'node:assert/strict'
import { GuardRuntime } from '../lib/runtime.js'
import { createHeapWatch } from '../lib/heap-watch.js'
import { createHostPressureWatch } from '../lib/host-pressure.js'

const M = 1048576
const usage = (mb) => ({ heapUsed: mb * M, heapTotal: 250 * M, heapLimit: 4096 * M, totalAvailableSize: 3500 * M, rss: 400 * M, external: 20 * M, arrayBuffers: 10 * M })

function telemetryRuntime() {
  const points = []
  const runtime = Object.create(GuardRuntime.prototype)
  Object.assign(runtime, {
    disposed: false, started: true, ticking: true, now: () => 100_000,
    deps: { memorySnapshot: () => usage(200) }, hostSampleAt: -Infinity,
    lastSample: { ts: 1, commitUsed: 80, commitLimit: 100 }, machine: { state: 'critical' },
    heapWatch: createHeapWatch(), hostPressureWatch: createHostPressureWatch(),
    blackbox: { push: point => { points.push(point); return true } },
    checkHeapPressure() {}, applyPressureBackoff() {},
  })
  return { runtime, points }
}

test('Host telemetry continues while restart evaluation is already awaiting', async () => {
  const { runtime, points } = telemetryRuntime()
  await runtime.tick()
  assert.equal(points.length, 1)
  assert.equal(points[0].heapUsed, 200 * M)
  assert.equal(points[0].heapLimit, 4096 * M)
  assert.equal(points[0].pct, null)
  assert.equal(points[0].state, 'unknown')
  assert.equal(runtime.ticking, true)
  await runtime.tick()
  assert.equal(points.length, 1, 'five-second throttle still applies')
})

test('fresh system telemetry remains separate from the allocated heap capacity', () => {
  const { runtime, points } = telemetryRuntime()
  runtime.lastSample.ts = 100_000
  runtime.recordHostSample(100_000)
  assert.equal(points[0].pct, 80)
  assert.equal(runtime.heapWatch.status().ratioPct, 4.9)
  assert.equal(runtime.heapWatch.status().capacityRatioPct, 80)
})

function snapshotRuntime(statfs) {
  const runtime = Object.create(GuardRuntime.prototype)
  let captures = 0
  Object.assign(runtime, {
    deps: { memorySnapshot: () => usage(200), statfs },
    rawConfig: { hostHeapGuard: true, hostHeapBudgetMb: 1024 },
    now: () => 100_000, lastSample: { ts: 100_000, commitUsed: 1, commitLimit: 20_000 * M },
    diagnosticBusy: false, machine: { state: 'normal' }, guardDir: 'unused', disposed: false,
    pluginUnavailable: () => null,
    pluginMemory: { inflight: null, takeSnapshot: async () => { captures += 1; return { ok: true, path: 'fixture' } } },
  })
  return { runtime, captures: () => captures }
}

test('snapshot refuses capture when guard is disposed during disk preflight', async () => {
  const setup = snapshotRuntime(async () => {
    setup.runtime.disposed = true
    setup.runtime.pluginMemory = null
    return { bavail: 10_000, bsize: M }
  })
  assert.equal((await setup.runtime.snapshotPlugins()).code, 'plugin-stopped')
  assert.equal(setup.captures(), 0)
  assert.equal(setup.runtime.diagnosticBusy, false)
})

test('snapshot rechecks current Host pressure after asynchronous disk preflight', async () => {
  const setup = snapshotRuntime(async () => {
    setup.runtime.deps.memorySnapshot = () => usage(1100)
    return { bavail: 10_000, bsize: M }
  })
  assert.equal((await setup.runtime.snapshotPlugins()).code, 'pressure-critical')
  assert.equal(setup.captures(), 0)
  assert.equal(setup.runtime.diagnosticBusy, false)
})

test('export reserves the diagnostic lane through profile writing and releases it on failure', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const setup = snapshotRuntime(async () => ({ bavail: 10_000, bsize: M }))
  const runtime = setup.runtime
  runtime.pluginMemory.exportProfile = async () => { await gate; throw new Error('export write failed') }
  const exporting = runtime.exportPluginProfile()
  assert.equal(runtime.heavyWorkBlocked().code, 'diagnostic-busy')
  assert.equal(runtime.heavyWorkBlocked(true), null, 'only export-owned sampling may bypass its lane reservation')
  assert.equal((await runtime.snapshotPlugins()).code, 'diagnostic-busy')
  assert.equal(setup.captures(), 0)
  release()
  await assert.rejects(exporting, /export write failed/)
  assert.equal(runtime.diagnosticBusy, false)
})
