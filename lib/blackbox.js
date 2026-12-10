import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { BLACKBOX_FILE, BLACKBOX_MIN_GAP_MS, BLACKBOX_POINTS, PRESSURE_STATES } from './constants.js'
import { readJsonFile, writeJsonAtomic } from './util.js'

const ARCHIVE_FILE = 'blackbox-archives.json'
const MAX_ARCHIVES = 6
const ERROR_MAX_LENGTH = 240
const states = new Set(PRESSURE_STATES)
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const numberOrNull = (value) => isNumber(value) ? value : null

function boundedInteger(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback
}

/** Stable across module reloads; plugin initialization time is not process identity. */
function currentIdentity() {
  return { pid: process.pid, processStartAt: Math.trunc(performance.timeOrigin) }
}

function readSample(value) {
  if (value === null || typeof value !== 'object' || !isNumber(value.at)) return null
  return {
    at: value.at,
    pct: numberOrNull(value.pct),
    used: numberOrNull(value.used),
    limit: numberOrNull(value.limit),
    rss: numberOrNull(value.rss),
    heapUsed: numberOrNull(value.heapUsed),
    heapTotal: numberOrNull(value.heapTotal),
    heapLimit: numberOrNull(value.heapLimit),
    totalAvailableSize: numberOrNull(value.totalAvailableSize),
    external: numberOrNull(value.external),
    arrayBuffers: numberOrNull(value.arrayBuffers),
    // Persist metrics and a fixed enum only, never arbitrary text supplied by callers.
    state: states.has(value.state) ? value.state : null,
  }
}

function copyTrail(trail) {
  return trail === null ? null : { ...trail, samples: trail.samples.map((sample) => ({ ...sample })) }
}

/**
 * Bounded pressure trajectory, with six previous runs kept in a separate atomic
 * archive. A previous run is evidence to match against crash reports, not proof
 * that the run crashed. Archive failure must never destroy the old current file.
 * `fs` and `identity` are injectable for deterministic I/O and PID-reuse tests.
 */
export function createBlackbox({
  dir,
  now = Date.now,
  intervalMs = BLACKBOX_MIN_GAP_MS,
  points = BLACKBOX_POINTS,
  maxArchives = MAX_ARCHIVES,
  identity = currentIdentity(),
  fs = { readJsonFile, writeJsonAtomic },
} = {}) {
  const path = join(dir, BLACKBOX_FILE)
  const archivePath = join(dir, ARCHIVE_FILE)
  const pid = identity.pid
  const processStartAt = identity.processStartAt
  if (!Number.isSafeInteger(pid) || pid <= 0 || !isNumber(processStartAt) || processStartAt <= 0) {
    throw new TypeError('blackbox identity requires a pid and processStartAt wall time')
  }
  const sampleLimit = boundedInteger(points, BLACKBOX_POINTS, BLACKBOX_POINTS)
  const archiveLimit = boundedInteger(maxArchives, MAX_ARCHIVES, MAX_ARCHIVES)
  const gap = isNumber(intervalMs) && intervalMs >= 0 ? intervalMs : BLACKBOX_MIN_GAP_MS
  let startAt = now()
  let samples = []
  let archives = []
  let previous = null
  let lastAt = null
  let error = null
  let loaded = false
  let loading = null
  let archivesDirty = false
  let dirty = false
  let writing = null
  let disposed = false
  let disposing = null

  function fail(failure, fallback) {
    const message = typeof failure === 'string' ? failure : failure?.message
    error = (typeof message === 'string' ? message : fallback).slice(0, ERROR_MAX_LENGTH)
  }

  function readTrail(value) {
    if (value === null || typeof value !== 'object' || !Array.isArray(value.samples)) return null
    const list = value.samples.slice(-sampleLimit).map(readSample).filter((entry) => entry !== null)
    if (list.length === 0) return null
    return {
      pid: numberOrNull(value.pid),
      processStartAt: numberOrNull(value.processStartAt),
      startAt: numberOrNull(value.startAt),
      endAt: numberOrNull(value.endAt) ?? list[list.length - 1].at,
      samples: list,
    }
  }

  function relation(trail) {
    if (trail.pid !== pid) return 'other'
    if (trail.processStartAt !== null) return trail.processStartAt === processStartAt ? 'same' : 'other'
    // Schema v1 did not record process start time. Its timestamps can establish
    // a reload or a reused PID; an ambiguous legacy file is preserved but not
    // presented as a confirmed previous process.
    if (trail.startAt !== null && trail.startAt >= processStartAt && trail.endAt >= processStartAt) return 'same'
    return trail.endAt < processStartAt ? 'other' : 'unknown'
  }

  function trailKey(trail) {
    return `${trail.pid}:${trail.processStartAt ?? `legacy-${trail.startAt ?? trail.endAt}`}`
  }

  function retainArchive(trail) {
    const key = trailKey(trail)
    const existing = archives.find((item) => trailKey(item) === key)
    if (existing !== undefined && existing.endAt >= trail.endAt) return
    archives = [trail, ...archives.filter((item) => trailKey(item) !== key)]
      .sort((left, right) => right.endAt - left.endAt)
      .slice(0, archiveLimit)
    archivesDirty = true
  }

  async function initialize() {
    if (loaded) return true
    if (loading !== null) return loading
    loading = (async () => {
      try {
        const [current, history] = await Promise.all([fs.readJsonFile(path), fs.readJsonFile(archivePath)])
        for (const result of [current, history]) {
          if (result.ok !== true && result.code !== 'ENOENT') {
            fail(result.error, 'blackbox read failed')
            return false
          }
        }
        const storedArchives = Array.isArray(history.value?.archives) ? history.value.archives : []
        archives = storedArchives.slice(0, MAX_ARCHIVES).map(readTrail).filter((trail) => trail !== null)
          .sort((left, right) => right.endAt - left.endAt).slice(0, archiveLimit)
        const trail = current.ok === true ? readTrail(current.value) : null
        if (trail !== null && relation(trail) === 'same') {
          startAt = trail.startAt ?? startAt
          const merged = new Map([...trail.samples, ...samples].map((entry) => [entry.at, entry]))
          samples = [...merged.values()].sort((left, right) => left.at - right.at).slice(-sampleLimit)
          lastAt = samples[samples.length - 1]?.at ?? null
        } else if (trail !== null) {
          retainArchive(trail)
        }
        previous = archives.find((item) => relation(item) === 'other') ?? null
        loaded = true
        error = null
        return true
      } catch (failure) {
        fail(failure, 'blackbox read failed')
        return false
      }
    })().finally(() => { loading = null })
    return loading
  }

  /** One in-flight task and one dirty flag, rather than one Promise per sample. */
  function drain() {
    if (writing !== null) return writing
    writing = (async () => {
      if (!await initialize()) return
      while (archivesDirty || dirty) {
        if (archivesDirty) {
          // Save prior-run evidence before any replacement of blackbox.json.
          await fs.writeJsonAtomic(archivePath, { version: 2, archives: archives.map(copyTrail) })
          archivesDirty = false
        }
        if (dirty) {
          const payload = {
            version: 2,
            pid,
            processStartAt,
            startAt,
            endAt: samples[samples.length - 1].at,
            samples: samples.map((sample) => ({ ...sample })),
          }
          dirty = false
          try {
            await fs.writeJsonAtomic(path, payload)
          } catch (failure) {
            dirty = true
            throw failure
          }
        }
        error = null
      }
    })().catch((failure) => {
      // Keep only the last bounded message. Do not self-retry on persistent I/O
      // failures: a later sample/explicit flush can request another single task.
      fail(failure, 'blackbox write failed')
    }).finally(() => { writing = null })
    return writing
  }

  async function load() {
    if (disposed) return copyTrail(previous)
    if (await initialize() && archivesDirty) await drain()
    return copyTrail(previous)
  }

  function push(sample) {
    if (disposed || sample === null || typeof sample !== 'object') return false
    const entry = readSample({ ...sample, at: isNumber(sample.at) ? sample.at : now() })
    if (entry === null || (lastAt !== null && entry.at - lastAt < gap)) return false
    lastAt = entry.at
    samples.push(entry)
    if (samples.length > sampleLimit) samples.splice(0, samples.length - sampleLimit)
    dirty = true
    void drain()
    return true
  }

  function flush() {
    if (disposed) return disposing ?? Promise.resolve()
    return drain()
  }

  function dispose() {
    if (disposing !== null) return disposing
    disposed = true
    disposing = drain()
    return disposing
  }

  function status() {
    const first = samples[0]?.at ?? null
    const last = samples[samples.length - 1]?.at ?? null
    return {
      path,
      archivePath,
      pid,
      processStartAt,
      startAt,
      points: samples.length,
      spanMs: first === null ? 0 : last - first,
      samples: samples.map((sample) => ({ ...sample })),
      previous: copyTrail(previous),
      archives: archives.map(copyTrail),
      error,
    }
  }

  return { path, archivePath, load, push, flush, dispose, status }
}
