import { CRASH_HISTORY_DAYS, CRASH_HISTORY_LIMIT, CRASH_TRAIL_POINTS, CRASH_TRAIL_WINDOW_MS } from './constants.js'
import { runPowerShellJson } from './ps.js'
import { capText } from './util.js'

const CODE_ORDER = {
  'crash.renderer-oom': 0,
  'crash.application-fault': 1,
  'crash.host-exit': 2,
  'crash.main': 3,
  'crash.renderer': 4,
  'crash.application-hang': 5,
  'crash.web-boot': 6,
  'crash.other': 7,
}
const EVENT_CODES = {
  2004: 'system.resource-exhaustion',
  26: 'system.low-virtual-memory',
  41: 'system.unexpected-shutdown',
}
const FAULT_CODES = {
  1000: 'crash.application-fault',
  1001: 'crash.application-fault',
  1002: 'crash.application-hang',
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function parseCrashLogName(name) {
  const match = /^crash-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-([a-z-]+)\.log$/i.exec(String(name ?? ''))
  if (!match) return null
  const at = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7]),
  )
  return { at, source: match[8].toLowerCase() }
}

export function extractErrorLine(head) {
  const text = String(head ?? '')
  const marker = text.indexOf('--- error ---')
  if (marker === -1) return null
  const rest = text.slice(marker + '--- error ---'.length)
  const end = rest.indexOf('\n---')
  const body = end === -1 ? rest : rest.slice(0, end)
  const line = body
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0)
  return line === undefined ? null : capText(line, 240)
}

function extractPid(head) {
  const match = /shell pid:\s*(\d+)/.exec(String(head ?? ''))
  return match === null ? null : Number(match[1])
}

function logCode(source, detail) {
  if (source === 'renderer' && /oom|out of memory|virtual memory/i.test(detail ?? '')) return 'crash.renderer-oom'
  if (source === 'host') return 'crash.host-exit'
  if (source === 'renderer') return 'crash.renderer'
  if (source === 'main') return 'crash.main'
  if (source === 'web-boot') return 'crash.web-boot'
  return 'crash.other'
}

function logSeverity(code, detail) {
  if (code === 'crash.renderer-oom' || code === 'crash.host-exit') return 'critical'
  if (/virtual memory|memory/i.test(detail ?? '')) return 'critical'
  return 'warn'
}

function readLogs(value, now) {
  const entries = []
  const logs = Array.isArray(value.logs) ? value.logs : []
  for (const log of logs) {
    if (log === null || typeof log !== 'object') continue
    const parsed = parseCrashLogName(log.name)
    const at = finiteOrNull(log.at) ?? parsed?.at ?? null
    if (at === null || at > now) continue
    const source = parsed?.source ?? 'unknown'
    const detail = extractErrorLine(log.head)
    const code = logCode(source, detail)
    entries.push({
      at,
      source: 'dsh-log',
      crashSource: source,
      code,
      severity: logSeverity(code, detail),
      detail,
      pid: extractPid(log.head),
      module: null,
      exception: null,
      title: null,
    })
  }
  return entries
}

function moduleName(value) {
  const text = capText(value ?? '', 120).trim()
  if (text.length === 0) return null
  const parts = text.split(/[\\/]/)
  const base = parts[parts.length - 1] ?? text
  return base.length > 0 ? base : null
}

function readEvents(value) {
  const entries = []
  const events = Array.isArray(value.events) ? value.events : []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const at = finiteOrNull(event.at)
    const id = Number(event.id)
    const code = EVENT_CODES[id]
    if (at === null || code === undefined) continue
    const detail = capText(event.message ?? '', 240)
    entries.push({
      at,
      source: 'windows-event',
      crashSource: null,
      code,
      severity: id === 41 ? 'critical' : 'warn',
      detail: detail.length > 0 ? detail : null,
      pid: null,
      eventId: id,
      module: null,
      exception: null,
      title: null,
    })
  }
  return entries
}

/**
 * Application-log faults carry the two facts a crash report needs: which module
 * faulted and the exception code. Without them "DSH crashed" is all we can say.
 */
function readFaults(value) {
  const entries = []
  const faults = Array.isArray(value.faults) ? value.faults : []
  for (const fault of faults) {
    if (fault === null || typeof fault !== 'object') continue
    const at = finiteOrNull(fault.at)
    const id = Number(fault.id)
    const code = FAULT_CODES[id]
    if (at === null || code === undefined) continue
    const module = moduleName(fault.module)
    const app = moduleName(fault.app)
    const exception = capText(fault.exception ?? '', 40).trim()
    const bucket = capText(fault.bucket ?? '', 40).trim()
    const detail = capText(fault.message ?? '', 240)
    const summary = [module, exception.length > 0 ? exception : null, bucket.length > 0 ? bucket : null, app]
      .filter((part) => part !== null && part !== '')
      .join(' · ')
    entries.push({
      at,
      source: 'windows-fault',
      crashSource: null,
      code,
      severity: id === 1000 ? 'critical' : 'warn',
      detail: summary.length > 0 ? summary : detail.length > 0 ? detail : null,
      pid: null,
      eventId: id,
      module,
      exception: exception.length > 0 ? exception : null,
      app,
      title: null,
    })
  }
  return entries
}

function mergeLogGroups(entries) {
  const sorted = [...entries].sort((a, b) => b.at - a.at)
  const merged = []
  for (const entry of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && last.at - entry.at <= 30000) {
      const sources = new Set(last.sources)
      sources.add(entry.crashSource ?? entry.source)
      last.sources = [...sources]
      last.severity = last.severity === 'critical' || entry.severity === 'critical' ? 'critical' : 'warn'
      const lastRank = CODE_ORDER[last.code] ?? 6
      const entryRank = CODE_ORDER[entry.code] ?? 6
      if (entryRank < lastRank) {
        last.code = entry.code
        last.detail = entry.detail ?? last.detail
        last.crashSource = entry.crashSource
        last.pid = entry.pid ?? last.pid
        last.module = entry.module ?? last.module
        last.exception = entry.exception ?? last.exception
      }
      continue
    }
    merged.push({ ...entry, sources: [entry.crashSource ?? entry.source] })
  }
  return merged
}

export function parseCrashHistory(value, { now = Date.now(), days = CRASH_HISTORY_DAYS, limit = CRASH_HISTORY_LIMIT } = {}) {
  if (value === null || typeof value !== 'object' || value.ok !== true) {
    return { ok: false, at: now, error: capText(value?.error ?? 'crash history probe returned no data', 300), items: [] }
  }
  const windowStart = now - Math.max(1, days) * 24 * 60 * 60 * 1000
  const logs = mergeLogGroups(readLogs(value, now))
  const events = readEvents(value)
  const faults = readFaults(value)
  const items = [...logs, ...events, ...faults]
    .filter((entry) => entry.at >= windowStart)
    .sort((a, b) => b.at - a.at)
    .slice(0, Math.max(1, limit))
  return {
    ok: true,
    at: now,
    sampledAt: finiteOrNull(value.ts),
    error: null,
    days: Math.max(1, days),
    limit: Math.max(1, limit),
    logDir: capText(value.logDir ?? '', 260),
    items,
    crashCount: items.filter((entry) => entry.source === 'dsh-log').length,
    eventCount: items.filter((entry) => entry.source === 'windows-event').length,
    faultCount: items.filter((entry) => entry.source === 'windows-fault').length,
    lastModule: items.find((entry) => entry.module !== null && entry.module !== undefined)?.module ?? null,
  }
}

/**
 * The blackbox only has a last run, and the crash timeline only has events.
 * Joining them needs both a time window and a rule for which events count: a
 * plain Windows low-memory event is not a DSH crash and must not swallow the
 * trail of the crash that follows it.
 */
const TRAIL_CRASH_CODES = new Set([
  'crash.renderer-oom',
  'crash.application-fault',
  'crash.host-exit',
  'crash.main',
  'crash.renderer',
  'crash.application-hang',
  'crash.web-boot',
  'crash.other',
  'system.resource-exhaustion',
  'system.low-virtual-memory',
  'system.unexpected-shutdown',
])

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function trailPoint(sample) {
  if (sample === null || typeof sample !== 'object') return null
  const at = numberOrNull(sample.at)
  if (at === null) return null
  return {
    at,
    pct: numberOrNull(sample.pct),
    used: numberOrNull(sample.used),
    limit: numberOrNull(sample.limit),
    rss: numberOrNull(sample.rss),
    heapUsed: numberOrNull(sample.heapUsed),
    heapTotal: numberOrNull(sample.heapTotal),
    heapLimit: numberOrNull(sample.heapLimit),
    totalAvailableSize: numberOrNull(sample.totalAvailableSize),
    external: numberOrNull(sample.external),
    arrayBuffers: numberOrNull(sample.arrayBuffers),
    state: typeof sample.state === 'string' ? sample.state : null,
  }
}

function trailFromPrevious(previous, points) {
  const samples = Array.isArray(previous?.samples) ? previous.samples : null
  if (samples === null || samples.length === 0) return null
  const last = samples[samples.length - 1]
  const endAt = numberOrNull(previous.endAt) ?? numberOrNull(last?.at)
  if (endAt === null) return null
  const pointsOut = samples
    .slice(-Math.max(1, points))
    .map(trailPoint)
    .filter((entry) => entry !== null)
  if (pointsOut.length === 0) return null
  return {
    pid: numberOrNull(previous.pid),
    startAt: numberOrNull(previous.startAt),
    endAt,
    samples: pointsOut,
  }
}

export function attachCrashTrail(items, previous, { windowMs = CRASH_TRAIL_WINDOW_MS, points = CRASH_TRAIL_POINTS } = {}) {
  if (!Array.isArray(items) || items.length === 0) return items
  const trail = trailFromPrevious(previous, points)
  if (trail === null) return items
  let index = -1
  let bestGap = Infinity
  for (let position = 0; position < items.length; position += 1) {
    const item = items[position]
    if (item === null || typeof item !== 'object') continue
    if (!TRAIL_CRASH_CODES.has(item.code)) continue
    const at = numberOrNull(item.at)
    if (at === null) continue
    const gap = Math.abs(at - trail.endAt)
    if (gap <= windowMs && gap < bestGap) {
      bestGap = gap
      index = position
    }
  }
  if (index === -1) return items
  const next = items.slice()
  next[index] = { ...items[index], trail }
  return next
}

export async function sampleCrashHistory({
  scriptPath,
  days = CRASH_HISTORY_DAYS,
  limit = CRASH_HISTORY_LIMIT,
  env = process.env,
  spawnProcess,
  timeoutMs,
  run = runPowerShellJson,
  now = Date.now,
} = {}) {
  const args = ['-Days', String(days), '-Limit', String(limit)]
  let result
  try {
    result = await run({ script: scriptPath, args, env, spawnProcess, timeoutMs })
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  const at = now()
  if (result?.ok !== true) {
    return parseCrashHistory({ ok: false, error: result?.error ?? 'crash history probe failed' }, { now: at, days, limit })
  }
  return parseCrashHistory(result.value, { now: at, days, limit })
}
