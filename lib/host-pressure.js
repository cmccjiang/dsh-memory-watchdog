import { unwrapVolatile } from './config.js'

const MIB = 1024 * 1024

export function hostGuardConfig(raw = {}) {
  const value = unwrapVolatile(raw.hostHeapBudgetMb)
  const budgetMb = Number.isFinite(value) ? Math.min(8192, Math.max(256, value)) : 1024
  return { enabled: unwrapVolatile(raw.hostHeapGuard) !== false, budgetMb }
}

/** A conservative admission budget, separate from the actual V8 heap ceiling. */
export function hostPressure(sample, config = {}) {
  const heapUsed = Number.isFinite(sample?.heapUsed) && sample.heapUsed >= 0 ? sample.heapUsed : null
  const heapLimit = Number.isFinite(sample?.heapLimit) && sample.heapLimit > 0 ? sample.heapLimit : null
  const configured = (Number.isFinite(config.budgetMb) ? config.budgetMb : 1024) * MIB
  const budgetBytes = heapLimit === null ? configured : Math.min(configured, Math.floor(heapLimit * 0.7))
  const enabled = config.enabled !== false
  const ratio = heapUsed === null ? null : heapUsed / budgetBytes
  const state = ratio === null ? 'unknown' : ratio >= 1 ? 'critical' : ratio >= 0.8 ? 'warning' : 'normal'
  return {
    enabled, state, heapUsed, heapLimit, budgetBytes,
    budgetHeadroomBytes: heapUsed === null ? null : Math.max(0, budgetBytes - heapUsed),
    v8HeadroomBytes: heapUsed === null || heapLimit === null ? null : Math.max(0, heapLimit - heapUsed),
    blockAdmission: enabled && state === 'critical',
    pauseHeavyWork: enabled && (state === 'warning' || state === 'critical'),
  }
}

export async function waitForHostPressureRecovery({
  readMemory,
  config = () => ({}),
  signal,
  intervalMs = 1000,
  sleep = abortableSleep,
} = {}) {
  if (typeof readMemory !== 'function') throw new TypeError('readMemory must be a function')
  if (typeof sleep !== 'function') throw new TypeError('sleep must be a function')
  while (true) {
    signal?.throwIfAborted()
    const pressure = hostPressure(readMemory(), config())
    if (!pressure.pauseHeavyWork) return pressure
    await sleep(intervalMs, signal)
  }
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    function done() {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    function abort() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** No timer, GC, snapshots, event-history scans, or process restarts in this policy. */
export function createHostPressureWatch({ config = () => ({}), confirmSamples = 3 } = {}) {
  let confirmed = 'unknown'
  let pending = null
  let count = 0
  let latest = null
  function record(sample) {
    latest = hostPressure(sample, config())
    // Recover below 70% of the admission budget to avoid toggling around 80%.
    const candidate = confirmed === 'warning' || confirmed === 'critical'
      ? latest.heapUsed !== null && latest.heapUsed < latest.budgetBytes * 0.7 ? 'normal' : latest.state === 'normal' ? confirmed : latest.state
      : latest.state
    if (candidate !== pending) { pending = candidate; count = 1 } else { count += 1 }
    const changed = count >= confirmSamples && candidate !== confirmed
    if (changed) confirmed = candidate
    return { ...latest, confirmedState: confirmed, changed }
  }
  return { record, status: () => latest === null ? null : { ...latest, confirmedState: confirmed } }
}
