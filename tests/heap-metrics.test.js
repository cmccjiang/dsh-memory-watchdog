import test from 'node:test'
import assert from 'node:assert/strict'
import v8 from 'node:v8'
import { memorySnapshot } from '../lib/heap-sampler.js'
import { classifyCrashTrail, createHeapWatch } from '../lib/heap-watch.js'

const MiB = 1024 * 1024
const sample = (at, heapUsed, heapLimit = 4192 * MiB) => ({
  at, pct: 60, rss: 500 * MiB, heapUsed, heapTotal: 210 * MiB,
  heapLimit, totalAvailableSize: 3000 * MiB, external: 20 * MiB, arrayBuffers: 5 * MiB,
})

test('memorySnapshot preserves compatibility fields and reports V8 limit and available size', () => {
  const snapshot = memorySnapshot()
  for (const key of ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'malloced', 'peakMalloced']) {
    assert.equal(typeof snapshot[key], 'number', key)
    assert.ok(Number.isFinite(snapshot[key]), key)
  }
  assert.equal(snapshot.heapLimit, v8.getHeapStatistics().heap_size_limit)
  assert.ok(snapshot.totalAvailableSize > 0)
  assert.ok(snapshot.totalAvailableSize <= snapshot.heapLimit)
})

test('200/210 MiB allocated capacity is not near a 4192 MiB heap ceiling', () => {
  const watch = createHeapWatch()
  for (let at = 1; at <= 3; at += 1) watch.record(sample(at, 200 * MiB))
  const status = watch.status()
  assert.equal(status.nearLimit, false)
  assert.equal(status.ratioPct, 4.8)
  assert.equal(status.capacityRatioPct, 95.2)
  assert.equal(status.heapLimit, 4192 * MiB)
  assert.equal(status.totalAvailableSize, 3000 * MiB)
})

test('true-limit pressure requires consecutive samples and recovers with hysteresis', () => {
  const watch = createHeapWatch({ nearLimitPct: 90, recoverPct: 85, sampleCount: 3 })
  const add = (at, used) => watch.record(sample(at, used * MiB, 1000 * MiB))
  add(1, 910)
  add(2, 920)
  assert.equal(watch.status().nearLimit, false)
  add(3, 930)
  assert.equal(watch.status().nearLimit, true)
  add(4, 860)
  assert.equal(watch.status().nearLimit, true)
  add(5, 840)
  assert.equal(watch.status().nearLimit, false)
  add(6, 910)
  add(7, 920)
  assert.equal(watch.status().nearLimit, false)
  add(8, 930)
  assert.equal(watch.status().nearLimit, true)
})

test('missing limit is unknown, never a fallback to heapTotal or a stale pressure alert', () => {
  const watch = createHeapWatch({ sampleCount: 2 })
  assert.equal(watch.status().nearLimit, null)
  watch.record(sample(1, 1000 * MiB, 1000 * MiB))
  watch.record(sample(2, 1000 * MiB, 1000 * MiB))
  assert.equal(watch.status().nearLimit, true)
  const missing = sample(3, 200 * MiB)
  delete missing.heapLimit
  watch.record(missing)
  assert.equal(watch.status().nearLimit, null)
  assert.equal(watch.status().heapLimit, null)
  assert.equal(watch.status().ratioPct, null)
  assert.equal(watch.status().capacityRatioPct, 95.2)
  watch.record(sample(4, 1000 * MiB, 1000 * MiB))
  assert.equal(watch.status().nearLimit, false, 'unknown sample breaks the consecutive window')
  watch.record(sample(5, 1000 * MiB, 1000 * MiB))
  assert.equal(watch.status().nearLimit, true)
})

test('zero, negative and nonfinite limits cannot become pressure evidence', () => {
  for (const limit of [0, -1, NaN, Infinity]) {
    const watch = createHeapWatch({ sampleCount: 1 })
    watch.record(sample(1, 200 * MiB, limit))
    assert.equal(watch.status().ratioPct, null)
    assert.equal(watch.status().nearLimit, null)
  }
})

test('crash classification uses actual limit and preserves capacity as a separate reading', () => {
  const low = classifyCrashTrail({ samples: [sample(1, 200 * MiB)] })
  assert.equal(low.oomClass, null)
  assert.equal(low.capacityRatioPct, 95.2)
  assert.equal(low.ratioPct, 4.8)
  const high = classifyCrashTrail({ samples: [sample(2, 4000 * MiB)] })
  assert.equal(high.oomClass, 'oom-heap')
  assert.equal(high.ratioPct, 95.4)
  assert.equal(high.heapLimit, 4192 * MiB)
  assert.equal(high.totalAvailableSize, 3000 * MiB)
})

test('legacy crash trail without limit does not establish a heap OOM', () => {
  const legacy = sample(1, 209 * MiB)
  delete legacy.heapLimit
  const result = classifyCrashTrail({ samples: [legacy] })
  assert.equal(result.oomClass, null)
  assert.equal(result.ratioPct, null)
  assert.equal(result.heapLimit, null)
  assert.equal(result.capacityRatioPct, 99.5)
  assert.equal(classifyCrashTrail({ samples: [] }), null)
})

test('system and external evidence remain independent of a missing heap limit', () => {
  const system = sample(1, 200 * MiB, null)
  system.pct = 96
  assert.equal(classifyCrashTrail({ samples: [system] }).oomClass, 'oom-system')
  const external = { ...sample(2, 200 * MiB, null), rss: 2000 * MiB, external: 1200 * MiB, arrayBuffers: 1000 * MiB }
  const result = classifyCrashTrail({ samples: [external] })
  assert.equal(result.oomClass, 'oom-external')
  assert.equal(result.externalBytes, 1200 * MiB)
  assert.equal(result.arrayBuffersBytes, 1000 * MiB)
  assert.equal(result.externalSharePct, 60)
})

test('ArrayBuffer bytes already counted in external cannot manufacture buffer pressure', () => {
  const buffers = { ...sample(1, 200 * MiB), external: 600 * MiB, arrayBuffers: 500 * MiB, rss: 1100 * MiB }
  const result = classifyCrashTrail({ samples: [buffers] })
  assert.equal(result.externalBytes, 600 * MiB)
  assert.equal(result.oomClass, null)
})
