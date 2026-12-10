import test from 'node:test'
import assert from 'node:assert/strict'
import { checkSessionLoad, createSessionLoadPolicy, SessionLoadGuardError } from '../lib/session-load-policy.js'

const MIB = 1024 * 1024
const memory = (usedMb = 100, limitMb = 4192) => ({ heapUsed: usedMb * MIB, heapSizeLimit: limitMb * MIB })
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const makePolicy = (options = {}) => createSessionLoadPolicy({}, { readMemory: () => memory(), ...options })

test('admission rejects the 99 MiB case before decoding and labels physical-byte estimates', () => {
  assert.throws(() => checkSessionLoad({}, { sizeBytes: 99 * MIB }, memory()), { code: 'SESSION_LOAD_TOO_LARGE' })
  const accepted = checkSessionLoad({}, { sizeBytes: 32 * MIB }, memory())
  assert.equal(accepted.estimatedBytes, 192 * MIB)
  assert.equal(accepted.budgetBytes, 1024 * MIB)
})

test('admission respects the smaller real V8 budget and current used heap', () => {
  assert.throws(() => checkSessionLoad({}, { sizeBytes: 20 * MIB }, memory(500, 1024)), { code: 'SESSION_LOAD_HEAP_PRESSURE' })
  assert.throws(() => checkSessionLoad({}, { sizeBytes: 20 * MIB }, memory(900)), { code: 'SESSION_LOAD_HEAP_PRESSURE' })
  assert.throws(() => checkSessionLoad({}, { sizeBytes: 1 }, {}), { code: 'SESSION_LOAD_METRICS_UNAVAILABLE' })
})

test('unknown materialized size fails closed; owned unmaterialized creation can be read as empty', () => {
  assert.throws(() => checkSessionLoad({}, {}, memory()), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
  assert.throws(() => checkSessionLoad({}, { sizeBytes: NaN }, memory()), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
  assert.equal(checkSessionLoad({}, {}, memory(), { pending: true }).sizeBytes, 0)
})

test('only one heavy operation runs, queued abort is removed, and each caller gets its own result', async () => {
  const policy = makePolicy()
  const firstGate = deferred()
  const firstStarted = deferred()
  let active = 0
  let peak = 0
  const order = []
  const run = (label, gate) => policy.run(async () => {
    active += 1; peak = Math.max(peak, active); order.push(label)
    if (label === 'first') firstStarted.resolve()
    if (gate) await gate.promise
    active -= 1
    return { label }
  })
  const first = run('first', firstGate)
  await firstStarted.promise
  const controller = new AbortController()
  const cancelled = policy.run(() => assert.fail('cancelled work must not execute'), { signal: controller.signal })
  const cancelledAssertion = assert.rejects(cancelled, /cancel queued/)
  controller.abort(new Error('cancel queued'))
  const second = run('second')
  firstGate.resolve()
  const [a, b] = await Promise.all([first, second])
  await cancelledAssertion
  assert.equal(peak, 1)
  assert.deepEqual(order, ['first', 'second'])
  assert.notEqual(a, b)
  await policy.closeAndDrain()
})

test('bounded queue refuses excess work and unload drains active work before returning', async () => {
  const policy = makePolicy({ maxPending: 1 })
  const activeGate = deferred()
  const started = deferred()
  const first = policy.run(async () => { started.resolve(); await activeGate.promise })
  await started.promise
  const queued = policy.run(() => assert.fail('shutdown must reject queued work'))
  const queuedAssertion = assert.rejects(queued, { code: 'SESSION_LOAD_STOPPED' })
  await assert.rejects(policy.run(() => {}), { code: 'SESSION_LOAD_QUEUE_FULL' })
  let drained = false
  const close = policy.closeAndDrain().then(() => { drained = true })
  await queuedAssertion
  assert.equal(drained, false)
  await assert.rejects(policy.run(() => {}), { code: 'SESSION_LOAD_STOPPED' })
  activeGate.resolve()
  await Promise.all([first, close])
  assert.equal(drained, true)
})

test('operation failure releases the limiter for a later independent read', async () => {
  const policy = makePolicy()
  await assert.rejects(policy.run(() => { throw new Error('backend failed') }), /backend failed/)
  assert.equal(await policy.run(() => 42), 42)
  await policy.closeAndDrain()
})

test('real Cordis isolated JSONL facade preserves write ownership, events and teardown', {
  skip: process.env.DSH_SESSION_LOAD_INTEGRATION !== '1' && 'Set DSH_SESSION_LOAD_INTEGRATION=1 under the bundled Electron runtime',
}, async () => {
  const Module = await import('node:module')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const fs = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const anchor = process.env.DSH_SESSION_LOAD_TEST_ANCHOR
    ?? (process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  assert.ok(anchor, 'installed-package anchor is required for integration tests')
  const requireFromInstall = Module.createRequire(anchor)
  const importInstalled = (specifier) => import(pathToFileURL(requireFromInstall.resolve(specifier)).href)
  const { Context } = await importInstalled('@deepseek-ai/cordis')
  const { Session, SESSION_FORMAT_VERSION } = await importInstalled('@deepseek-ai/dsh-session')
  const Guarded = await import('../lib/guarded-persistence.js')
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'dsh-session-load-'))
  const ctx = new Context()
  let fiber
  let writer
  const readers = []
  try {
    fiber = ctx.plugin(Guarded, { root: dir, coldLogMaxMb: 64, hostHeapBudgetMb: 1024 })
    await fiber.await()
    const storage = ctx.get('sessionPersistence')
    assert.ok(storage)
    const id = `guard-smoke-${Date.now()}`
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: dir, isSeeded: false, delegationDepth: 0 }
    writer = await storage.create(header)
    // Empty newly created sessions have no physical size yet and must remain usable.
    assert.equal((await writer.read()).events.length, 0)
    const emptyReader = await storage.open(id, 'read')
    assert.equal((await emptyReader.read()).events.length, 0)
    await emptyReader.close()
    assert.equal((await writer.read()).events.length, 0, 'a read-handle close cannot revoke creator ownership')
    await writer.append([])
    await writer.flush()
    assert.equal((await writer.read()).events.length, 0, 'empty append/flush does not materialize an empty log')
    const session = Session.create(id, undefined, header)
    const event = session.append('session/title', { title: 'guard smoke', messageSeqs: [], source: { kind: 'user' } })
    await writer.append([event])
    await writer.flush()
    assert.ok((await storage.stat(id)).sizeBytes > 0)
    await assert.rejects(storage.open(id, 'write'), { name: 'SessionAlreadyOwnedError' })
    const opened = await Promise.all(Array.from({ length: 4 }, () => storage.open(id, 'read')))
    readers.push(...opened)
    assert.notEqual(opened[0], opened[1])
    const values = await Promise.all(opened.map(handle => handle.read()))
    for (const value of values) {
      assert.equal(value.events[0].data.title, 'guard smoke')
      assert.equal(value.eventState, 'shared-frozen')
      assert.ok(Object.isFrozen(value.events[0]))
    }
    // Durability is deliberately independent of a blocked cold-read admission lane.
    const gate = deferred()
    const started = deferred()
    const activeRead = storage.policy.run(async () => { started.resolve(); await gate.promise })
    await started.promise
    const second = session.append('session/title', { title: 'still writable', messageSeqs: [], source: { kind: 'user' } })
    await writer.append([second])
    await storage.flush()
    const third = session.append('session/title', { title: 'routed live event', messageSeqs: [], source: { kind: 'user' } })
    ctx.emit('session/event', session, third)
    await storage.flush()
    gate.resolve()
    await activeRead
    const closing = opened[0].close()
    const aborted = AbortSignal.abort(new Error('already cancelled'))
    await assert.rejects(opened[0].read(-1, -1, { signal: aborted }), { name: 'SessionHandleClosedError' })
    await closing
    assert.equal((await opened[1].read()).events.length, 3)
    // Real backend preflight denial happens before another open/read, leaving durable data unchanged.
    storage.policy.check = () => { throw new SessionLoadGuardError('SESSION_LOAD_TOO_LARGE', 'test admission denial') }
    await assert.rejects(storage.open(id, 'read'), { code: 'SESSION_LOAD_TOO_LARGE' })
    await writer.flush()
    await writer.close(); writer = undefined
    await Promise.all(readers.map(handle => handle.close()))
    await fiber.dispose(); fiber = undefined
    assert.equal(ctx.get('sessionPersistence'), undefined)
    // An independent remount must be able to recover the same records after teardown.
    fiber = ctx.plugin(Guarded, { root: dir })
    await fiber.await()
    const restored = await ctx.get('sessionPersistence').open(id, 'read')
    try { assert.equal((await restored.read()).events.length, 3) } finally { await restored.close() }
  } finally {
    await writer?.close()
    await Promise.all(readers.map(handle => handle.close()))
    await fiber?.dispose()
    const expectedPrefix = path.join(tmpdir(), 'dsh-session-load-')
    assert.equal(path.resolve(dir), dir)
    assert.ok(dir.startsWith(expectedPrefix), 'verify exact temporary directory before removal')
    await fs.rm(dir, { recursive: true, force: true })
  }
})
