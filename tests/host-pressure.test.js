import test from 'node:test'
import assert from 'node:assert/strict'
import { GuardRuntime } from '../lib/runtime.js'
import { hostPressure, waitForHostPressureRecovery } from '../lib/host-pressure.js'

const MiB = 1024 * 1024
const snap = (usedMb, limitMb = 4096) => ({ heapUsed: usedMb * MiB, heapLimit: limitMb * MiB })

function setupAdmission(readMemory, hostPressureSleep = async () => {}) {
  let listener
  const notices = []
  const runtime = Object.create(GuardRuntime.prototype)
  Object.assign(runtime, {
    ctx: { on: (_event, callback, options) => { listener = { callback, options }; return () => { listener = null } }, logger: { warn() {} } },
    deps: { memorySnapshot: readMemory, hostPressureSleep },
    rawConfig: { hostHeapGuard: true, hostHeapBudgetMb: 1024 },
    now: () => 10_000,
    notice: (...args) => notices.push(args),
    hostAdmissionOff: null,
    hostBlockedSteps: 0,
    hostBlockNoticeAt: -Infinity,
  })
  runtime.installHostAdmission()
  return { runtime, get listener() { return listener }, notices }
}

test('host budget is independent of allocated capacity and uses the smaller 70% V8 ceiling', () => {
  const status = hostPressure({ heapUsed: 850 * MiB, heapTotal: 900 * MiB, heapLimit: 4096 * MiB }, { budgetMb: 1024 })
  assert.equal(status.budgetBytes, 1024 * MiB)
  assert.equal(status.state, 'warning')
  assert.equal(status.pauseHeavyWork, true)
  assert.equal(status.blockAdmission, false)
  const smaller = hostPressure(snap(700, 900), { budgetMb: 1024 })
  assert.equal(smaller.budgetBytes, 630 * MiB)
  assert.equal(smaller.blockAdmission, true)
})

test('high pressure waits for recovery then calls next with the exact claimed batch', async () => {
  const samples = [snap(1100), snap(850), snap(700)]
  const { runtime, listener } = setupAdmission(() => samples.shift() ?? snap(700))
  assert.deepEqual(listener.options, { prepend: true, global: true })
  const messages = [
    { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary prompt' }] },
    { id: 's1', source: { kind: 'user' }, content: [{ type: 'text', text: 'steering prompt' }] },
  ]
  let nextCalls = 0
  const decision = await listener.callback({ agent: {}, messages, signal: new AbortController().signal }, async () => {
    nextCalls += 1
    return { kind: 'enter', messages }
  })
  assert.equal(nextCalls, 1)
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages, messages)
  assert.deepEqual(decision.messages.map(message => message.id), ['u1', 's1'])
  assert.equal(runtime.hostBlockedSteps, 1)
})

test('pressure wait aborts promptly without claiming model-entry admission', async () => {
  const controller = new AbortController()
  let reads = 0
  const wait = waitForHostPressureRecovery({
    readMemory: () => { reads += 1; return snap(1100) },
    config: () => ({ enabled: true, budgetMb: 1024 }),
    signal: controller.signal,
    sleep: async (_ms, signal) => { controller.abort(new Error('cancelled')); signal.throwIfAborted() },
  })
  await assert.rejects(wait, /cancelled/)
  assert.equal(reads, 1)
})

test('unloading the guard releases an active wait and preserves its claimed messages', async () => {
  let asleep
  const sleeping = new Promise(resolve => { asleep = resolve })
  const setup = setupAdmission(() => snap(1100), (_ms, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    asleep()
  }))
  const messages = [{ id: 'unload-input', content: 'keep this prompt' }]
  const waiting = setup.listener.callback({ messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  await sleeping
  setup.runtime.stopHostAdmission()
  const result = await waiting
  assert.equal(result.messages, messages)
  assert.equal(setup.listener, null)
  assert.equal(setup.runtime.hostAdmissionStop, null)
  setup.runtime.stopHostAdmission()
})

test('original turn cancellation wins over concurrent guard unloading', async () => {
  const controller = new AbortController()
  const setup = setupAdmission(() => snap(1100), async (_ms, signal) => {
    controller.abort(new Error('turn cancelled'))
    setup.runtime.stopHostAdmission()
    signal.throwIfAborted()
  })
  let entered = false
  await assert.rejects(setup.listener.callback({ signal: controller.signal }, async () => { entered = true }), /turn cancelled/)
  assert.equal(entered, false)
})
