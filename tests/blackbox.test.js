import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createBlackbox } from '../lib/blackbox.js'

const dir = 'test-blackbox'
const currentPath = join(dir, 'blackbox.json')
const archivePath = join(dir, 'blackbox-archives.json')
const clone = (value) => structuredClone(value)
const sample = (at) => ({ at, pct: 60, heapUsed: 200, heapTotal: 210, heapLimit: 4192, totalAvailableSize: 3900, state: 'normal' })
const trail = (pid = 1, processStartAt = 1000, endAt = 1500) => ({
  version: 2, pid, processStartAt, startAt: processStartAt + 1, endAt, samples: [sample(endAt)],
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function memoryFs(seed = []) {
  const files = new Map(seed.map(([path, value]) => [path, clone(value)]))
  const writes = []
  let active = 0
  let maximumActive = 0
  let beforeWrite = null
  const fs = {
    async readJsonFile(path) {
      return files.has(path) ? { ok: true, value: clone(files.get(path)) } : { ok: false, code: 'ENOENT', error: 'not found' }
    },
    async writeJsonAtomic(path, value) {
      writes.push({ path, value: clone(value) })
      active += 1
      maximumActive = Math.max(maximumActive, active)
      try {
        if (beforeWrite !== null) await beforeWrite(path, value)
        files.set(path, clone(value))
      } finally {
        active -= 1
      }
    },
  }
  return { fs, files, writes, beforeWrite: (hook) => { beforeWrite = hook }, maximumActive: () => maximumActive }
}

function box(io, pid, processStartAt, extra = {}) {
  return createBlackbox({ dir, fs: io.fs, identity: { pid, processStartAt }, now: () => processStartAt + 1, intervalMs: 0, ...extra })
}

test('cross-run load durably archives before replacing the current trajectory', async () => {
  const io = memoryFs([[currentPath, trail()]])
  const next = box(io, 2, 2000)
  const previous = await next.load()
  assert.equal(previous.pid, 1)
  assert.equal(previous.processStartAt, 1000)
  assert.deepEqual(io.writes.map((write) => write.path), [archivePath])
  assert.equal(io.files.get(currentPath).pid, 1, 'load alone does not replace the old current file')
  next.push(sample(2500))
  await next.flush()
  assert.deepEqual(io.writes.map((write) => write.path), [archivePath, currentPath])
  assert.equal(io.files.get(currentPath).version, 2)
  assert.equal(io.files.get(currentPath).pid, 2)
  assert.equal(io.files.get(archivePath).archives[0].pid, 1)
  assert.equal(io.files.get(currentPath).samples[0].heapLimit, 4192)
  assert.equal(io.files.get(currentPath).samples[0].totalAvailableSize, 3900)
  await next.dispose()
})

test('push also loads and archives the previous run when explicit load was omitted', async () => {
  const io = memoryFs([[currentPath, trail()]])
  const next = box(io, 2, 2000)
  next.push(sample(2500))
  await next.flush()
  assert.deepEqual(io.writes.map((write) => write.path), [archivePath, currentPath])
  assert.equal(next.status().previous.pid, 1)
  await next.dispose()
})

test('hot reload retains the same process trajectory and does not create a crash candidate', async () => {
  const io = memoryFs()
  const first = box(io, 10, 1000)
  first.push(sample(1500))
  await first.dispose()
  const reload = box(io, 10, 1000, { now: () => 1600 })
  assert.equal(await reload.load(), null)
  assert.equal(reload.status().startAt, 1001)
  assert.equal(reload.status().samples[0].at, 1500)
  assert.deepEqual(reload.status().archives, [])
  reload.push(sample(1700))
  await reload.dispose()
  assert.equal(io.files.get(currentPath).processStartAt, 1000)
  assert.equal(io.files.get(currentPath).samples.length, 2)
  assert.equal(io.files.has(archivePath), false)
})

test('default process start identity remains stable across plugin instances', async () => {
  const io = memoryFs()
  const one = createBlackbox({ dir, fs: io.fs, now: () => Date.now() })
  const two = createBlackbox({ dir, fs: io.fs, now: () => Date.now() + 10000 })
  assert.equal(one.status().pid, process.pid)
  assert.equal(one.status().processStartAt, two.status().processStartAt)
  assert.ok(one.status().processStartAt > 0)
  await one.dispose()
  await two.dispose()
})

test('PID reuse with a different process start time is a new run', async () => {
  const io = memoryFs([[currentPath, trail(10, 1000)]])
  const next = box(io, 10, 2000)
  const previous = await next.load()
  assert.equal(previous.pid, 10)
  assert.equal(previous.processStartAt, 1000)
  next.push(sample(2500))
  await next.dispose()
  assert.equal(io.files.get(currentPath).processStartAt, 2000)
  assert.equal(io.files.get(archivePath).archives[0].processStartAt, 1000)
})

test('archives survive later reloads and are bounded to six runs with bounded samples', async () => {
  const io = memoryFs()
  for (let run = 1; run <= 10; run += 1) {
    const current = box(io, run, run * 1000, { maxArchives: 1000, points: 1000 })
    await current.load()
    for (let index = 1; index <= 20; index += 1) current.push(sample(run * 1000 + index))
    await current.dispose()
  }
  const archived = io.files.get(archivePath).archives
  assert.deepEqual(archived.map((item) => item.pid), [9, 8, 7, 6, 5, 4])
  assert.ok(archived.every((item) => item.samples.length === 12))
  assert.equal(io.files.get(currentPath).samples.length, 12)
  const reload = box(io, 10, 10000)
  await reload.load()
  assert.equal(reload.status().previous.pid, 9)
  assert.equal(reload.status().archives.length, 6)
  await reload.dispose()
  assert.equal(io.files.get(archivePath).archives.length, 6)
})

test('schema v1 remains readable and its missing heap limit stays unknown', async () => {
  const legacy = { version: 1, pid: 1, startAt: 1100, endAt: 1500, samples: [{ at: 1500, heapUsed: 200, heapTotal: 210 }] }
  const io = memoryFs([[currentPath, legacy]])
  const next = box(io, 2, 2000)
  const previous = await next.load()
  assert.equal(previous.pid, 1)
  assert.equal(previous.startAt, 1100)
  assert.equal(previous.endAt, 1500)
  assert.equal(previous.processStartAt, null)
  assert.equal(previous.samples[0].heapUsed, 200)
  assert.equal(previous.samples[0].heapLimit, null)
  assert.equal(previous.samples[0].totalAvailableSize, null)
  await next.dispose()
})

test('schema v1 same-process reload and a provably reused PID are distinguished by wall time', async () => {
  const legacy = { version: 1, pid: 10, startAt: 1100, endAt: 1500, samples: [sample(1500)] }
  const io = memoryFs([[currentPath, legacy]])
  const reload = box(io, 10, 1000)
  assert.equal(await reload.load(), null)
  assert.equal(reload.status().archives.length, 0)
  await reload.dispose()
  const reused = box(io, 10, 2000)
  assert.equal((await reused.load()).pid, 10)
  assert.equal(reused.status().archives.length, 1)
  await reused.dispose()
})

test('archives contain only numeric telemetry and a known state enum, not arbitrary strings', async () => {
  const secret = 'conversation text must never be archived'
  const old = { ...trail(), conversation: secret, samples: [{ ...sample(1500), state: secret, text: secret }] }
  const io = memoryFs([[currentPath, old]])
  const next = box(io, 2, 2000)
  await next.load()
  next.push({ ...sample(2500), state: secret, content: secret })
  await next.dispose()
  assert.equal(JSON.stringify(io.files.get(archivePath)).includes(secret), false)
  assert.equal(JSON.stringify(io.files.get(currentPath)).includes(secret), false)
  assert.equal(io.files.get(archivePath).archives[0].samples[0].state, null)
  const exposed = next.status()
  exposed.archives[0].samples[0].heapLimit = 1
  assert.equal(next.status().archives[0].samples[0].heapLimit, 4192)
})

test('failed archive writes preserve the previous current file and recover in the required order', async () => {
  const old = trail()
  const io = memoryFs([[currentPath, old]])
  io.beforeWrite(async () => { throw new Error('disk full') })
  const next = box(io, 2, 2000)
  await next.load()
  next.push(sample(2500))
  await next.flush()
  assert.ok(io.writes.length <= 2)
  assert.ok(io.writes.every((write) => write.path === archivePath))
  assert.deepEqual(io.files.get(currentPath), old)
  assert.equal(next.status().error, 'disk full')
  io.beforeWrite(null)
  await next.flush()
  assert.deepEqual(io.writes.slice(-2).map((write) => write.path), [archivePath, currentPath])
  assert.equal(io.files.get(currentPath).pid, 2)
  assert.equal(next.status().error, null)
  await next.dispose()
})

test('slow writes coalesce thousands of pushes into one in-flight write and one latest payload', async () => {
  const io = memoryFs()
  const gate = deferred()
  const entered = deferred()
  let first = true
  io.beforeWrite(async () => {
    if (first) { first = false; entered.resolve(); await gate.promise }
  })
  const current = box(io, 1, 1000)
  current.push(sample(1500))
  await entered.promise
  const pending = current.flush()
  for (let at = 1501; at <= 4500; at += 1) current.push(sample(at))
  assert.equal(current.flush(), pending)
  assert.equal(io.writes.length, 1)
  assert.equal(current.status().points, 12)
  gate.resolve()
  await pending
  assert.equal(io.maximumActive(), 1)
  assert.equal(io.writes.length, 2)
  assert.equal(io.files.get(currentPath).endAt, 4500)
  await current.dispose()
})

test('failed writes do not build a retry queue or unbounded errors', async () => {
  const io = memoryFs()
  const entered = deferred()
  const gate = deferred()
  io.beforeWrite(async () => { entered.resolve(); await gate.promise })
  const current = box(io, 1, 1000)
  current.push(sample(1500))
  await entered.promise
  const pending = current.flush()
  for (let at = 1501; at <= 4500; at += 1) current.push(sample(at))
  gate.reject(new Error('x'.repeat(100000)))
  await pending
  assert.equal(io.writes.length, 1, 'failure does not drain queued stale snapshots or self-retry')
  assert.equal(current.status().points, 12)
  assert.equal(current.status().error.length, 240)
  io.beforeWrite(null)
  await current.flush()
  assert.equal(io.writes.length, 2)
  assert.equal(io.files.get(currentPath).endAt, 4500)
  assert.equal(current.status().error, null)
  await current.dispose()
})

test('dispose is idempotent, waits for the latest in-flight payload and rejects later pushes', async () => {
  const io = memoryFs()
  const gate = deferred()
  const entered = deferred()
  let first = true
  io.beforeWrite(async () => {
    if (first) { first = false; entered.resolve(); await gate.promise }
  })
  const current = box(io, 1, 1000)
  current.push(sample(1500))
  await entered.promise
  current.push(sample(1501))
  const closing = current.dispose()
  assert.equal(current.dispose(), closing)
  assert.equal(current.flush(), closing)
  assert.equal(current.push(sample(1502)), false)
  gate.resolve()
  await closing
  assert.equal(io.files.get(currentPath).endAt, 1501)
  assert.equal(io.maximumActive(), 1)
  const writes = io.writes.length
  await current.flush()
  assert.equal(io.writes.length, writes)
})

test('unreadable previous evidence is never overwritten and reads can recover later', async () => {
  const old = trail()
  const io = memoryFs([[currentPath, old]])
  const read = io.fs.readJsonFile
  io.fs.readJsonFile = async () => ({ ok: false, code: 'EACCES', error: 'locked' })
  const current = box(io, 2, 2000)
  current.push(sample(2500))
  await current.flush()
  assert.equal(io.writes.length, 0)
  assert.deepEqual(io.files.get(currentPath), old)
  assert.equal(current.status().error, 'locked')
  io.fs.readJsonFile = read
  await current.flush()
  assert.deepEqual(io.writes.map((write) => write.path), [archivePath, currentPath])
  await current.dispose()
})
