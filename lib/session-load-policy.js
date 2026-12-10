const MIB = 1024 * 1024

export const SESSION_LOAD_DEFAULTS = Object.freeze({
  coldLogMaxMb: 64,
  hostHeapBudgetMb: 1024,
  coldLogExpansionFactor: 6,
  coldLoadReserveMb: 128,
})

export class SessionLoadGuardError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SessionLoadGuardError'
    this.code = code
    this.details = details
  }
}

export function resolveSessionLoadConfig(config = {}) {
  const resolved = {}
  for (const [key, fallback] of Object.entries(SESSION_LOAD_DEFAULTS)) {
    const value = config[key] ?? fallback
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${key} must be a positive finite number`)
    resolved[key] = value
  }
  return resolved
}

/** Physical bytes are a conservative admission estimate, never measured retained heap. */
export function checkSessionLoad(config, snapshot, memory, { sessionId, pending = false } = {}) {
  const resolved = resolveSessionLoadConfig(config)
  const sizeBytes = snapshot?.sizeBytes ?? (pending ? 0 : undefined)
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new SessionLoadGuardError('SESSION_LOAD_SIZE_UNKNOWN',
      '无法确认旧会话日志体积，已停止加载以保护 Host 内存。请在新会话用摘要继续；原记录未修改。', { sessionId })
  }
  const maxBytes = resolved.coldLogMaxMb * MIB
  if (sizeBytes > maxBytes) {
    throw new SessionLoadGuardError('SESSION_LOAD_TOO_LARGE',
      `会话日志约 ${(sizeBytes / MIB).toFixed(1)} MiB，超过 ${resolved.coldLogMaxMb} MiB 加载保护限额。请新建会话并移交摘要；原会话记录未修改。`,
      { sessionId, sizeBytes, maxBytes })
  }
  const heapUsed = memory?.heapUsed
  const heapSizeLimit = memory?.heapSizeLimit
  if (!Number.isFinite(heapUsed) || heapUsed < 0 || !Number.isFinite(heapSizeLimit) || heapSizeLimit <= 0) {
    throw new SessionLoadGuardError('SESSION_LOAD_METRICS_UNAVAILABLE',
      '无法取得真实 V8 堆余量，已暂停旧会话加载。原记录未修改。', { sessionId })
  }
  const budgetBytes = Math.min(resolved.hostHeapBudgetMb * MIB, Math.floor(heapSizeLimit * 0.7))
  const estimatedBytes = sizeBytes * resolved.coldLogExpansionFactor
  const reserveBytes = resolved.coldLoadReserveMb * MIB
  const availableBytes = budgetBytes - heapUsed
  if (estimatedBytes + reserveBytes > availableBytes) {
    throw new SessionLoadGuardError('SESSION_LOAD_HEAP_PRESSURE',
      `Host 堆余量不足以安全加载此会话（预计需 ${Math.ceil((estimatedBytes + reserveBytes) / MIB)} MiB，保护预算余量 ${Math.max(0, Math.floor(availableBytes / MIB))} MiB）。请用新会话摘要继续；原记录未修改。`,
      { sessionId, sizeBytes, heapUsed, heapSizeLimit, budgetBytes, estimatedBytes, reserveBytes, availableBytes })
  }
  return { sizeBytes, heapUsed, heapSizeLimit, budgetBytes, estimatedBytes, reserveBytes, availableBytes }
}

function abortReason(signal) {
  return signal.reason ?? new SessionLoadGuardError('SESSION_LOAD_ABORTED', 'Session load was cancelled')
}

/** One heavy operation at a time. Handles/results are never shared between callers. */
export function createSessionLoadPolicy(config = {}, { readMemory, maxPending = 8 } = {}) {
  const resolved = resolveSessionLoadConfig(config)
  if (typeof readMemory !== 'function') throw new TypeError('readMemory is required')
  if (!Number.isSafeInteger(maxPending) || maxPending < 0) throw new TypeError('maxPending must be a non-negative safe integer')
  const queue = []
  let active = false
  let closed = false
  let drainPromise
  let resolveDrain

  function settleDrain() {
    if (closed && !active && queue.length === 0) resolveDrain?.()
  }

  function startNext() {
    if (active || closed) { settleDrain(); return }
    const item = queue.shift()
    if (!item) return
    item.detach()
    if (item.signal?.aborted) {
      item.reject(abortReason(item.signal))
      startNext()
      return
    }
    active = true
    void Promise.resolve().then(item.operation).then(item.resolve, item.reject).finally(() => {
      active = false
      startNext()
      settleDrain()
    })
  }

  function run(operation, { signal } = {}) {
    if (closed) return Promise.reject(new SessionLoadGuardError('SESSION_LOAD_STOPPED', 'Session storage guard is unloading'))
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    if (typeof operation !== 'function') return Promise.reject(new TypeError('operation must be a function'))
    if (active && queue.length >= maxPending) {
      return Promise.reject(new SessionLoadGuardError('SESSION_LOAD_QUEUE_FULL', '旧会话加载队列已满，请稍后重试。原记录未修改。', { maxPending }))
    }
    return new Promise((resolve, reject) => {
      const item = { operation, signal, resolve, reject, detach: () => signal?.removeEventListener('abort', onAbort) }
      function onAbort() {
        const index = queue.indexOf(item)
        if (index < 0) return
        queue.splice(index, 1)
        item.detach()
        reject(abortReason(signal))
        settleDrain()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(item)
      startNext()
    })
  }

  function closeAndDrain() {
    if (drainPromise) return drainPromise
    closed = true
    drainPromise = new Promise(resolve => { resolveDrain = resolve })
    for (const item of queue.splice(0)) {
      item.detach()
      item.reject(new SessionLoadGuardError('SESSION_LOAD_STOPPED', 'Session storage guard is unloading'))
    }
    settleDrain()
    return drainPromise
  }

  return {
    run,
    check: (snapshot, options) => checkSessionLoad(resolved, snapshot, readMemory(), options),
    closeAndDrain,
    status: () => ({ active, pending: queue.length, closed, maxPending }),
  }
}
