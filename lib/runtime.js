import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ATTRIBUTION_GROUP_MEMBER_LIMIT,
  ATTRIBUTION_GROUP_TOP_N,
  ATTRIBUTION_KILL_MEMBER_LIMIT,
  ATTRIBUTION_REFRESH_MS,
  ATTRIBUTION_TOP_N,
  CRASH_HISTORY_DAYS,
  CRASH_HISTORY_LIMIT,
  CRASH_HISTORY_REFRESH_MS,
  HANDOFF_FROZEN_TIMEOUT_MS,
  HEAP_EXTERNAL_GROWTH_MB,
  HEAP_NEAR_RECOVER_PCT,
  HISTORY_STATUS_ITEMS,
  IDLE_CONFIRM_CHECKS,
  IDLE_GRACE_MS,
  INCIDENT_LIMIT,
  INCIDENT_STATUS_ITEMS,
  NOTICE_LIMIT,
  ORPHAN_MAX_ITEMS,
  ORPHAN_SCAN_DELAY_MS,
  PACKAGE_NAME,
  PLUGIN_VERSION,
  RESUME_SCAN_DELAYS_MS,
  STALE_AFTER_MS,
  STALE_NOTICE_DELAY_MS,
  SYSTEM_INFO_REFRESH_MS,
  WAITING_REMINDER_MS,
} from './constants.js'
import { configSnapshot, readAutoRestart, readIncidentSnapshot, readOrphanScan, readPluginConfig, readPressureBackoff, readResumeAfterCrash } from './config.js'
import { PluginMemory } from './plugin-memory.js'
import { resolveThresholds } from './thresholds.js'
import { evaluateRestartGate, normalizeAttribution, sampleAttribution } from './attribution.js'
import { findKillGroup, findKillTarget, guardKillGroup, guardKillTarget } from './process-kill.js'
import { findOrphan, guardOrphanTarget, normalizeOrphanScan, orphanScanStale } from './orphans.js'
import { createIncident, summarizeAttribution } from './incidents.js'
import { shouldNotifyResident, trackResidents } from './resident-watch.js'
import { normalizeSystemInfo, sampleSystemInfo } from './system-info.js'
import { parseCrashHistory, sampleCrashHistory, attachCrashTrail } from './crash-history.js'
import { memorySnapshot } from './heap-sampler.js'
import { createHostPressureWatch, hostGuardConfig, hostPressure, waitForHostPressureRecovery } from './host-pressure.js'
import { diffHeapSnapshots } from './snapshot-diff.js'
import { createHeapWatch, classifyCrashTrail } from './heap-watch.js'
import { createBlackbox } from './blackbox.js'
import { createSignals } from './signals.js'
import { createTrend } from './trend.js'
import { createBundle } from './bundle.js'
import { computeHealth } from './health.js'
import { buildAdvice } from './advice.js'
import { createRendererHeap } from './renderer-heap.js'
import { inspectCrashpad } from './crashpad.js'
import { ResumeManager } from './resume.js'
import { guardDirectory } from './dsh-home.js'
import { HandoffManager } from './handoff.js'
import { inspectActivity } from './activity.js'
import { safeErrorMessage } from './util.js'
import { PressureMachine } from './pressure.js'
import { CollectorSupervisor } from './collector.js'
import { powerShellAvailable } from './ps.js'
import { GuardStore } from './store.js'

const runtimeDir = dirname(fileURLToPath(import.meta.url))
const resourcesDir = join(runtimeDir, 'resources')

function nowMs() {
  return Date.now()
}

export class GuardRuntime {
  constructor({
    ctx,
    rawConfig,
    deps = {},
    now = nowMs,
    env = process.env,
    version = PLUGIN_VERSION,
    processRef = process,
    supported,
    platform = process.platform,
    arch = process.arch,
    sessionId = randomUUID(),
  }) {
    this.ctx = ctx
    this.rawConfig = rawConfig
    this.deps = deps
    this.now = now
    this.env = env
    this.version = version
    this.processRef = processRef
    this.platform = platform
    this.arch = arch
    this.sessionId = sessionId
    this.platformReason =
      platform !== 'win32'
        ? 'DSH Memory Guard requires Windows'
        : arch !== 'x64'
          ? 'DSH Memory Guard requires 64-bit Windows'
          : !powerShellAvailable(env)
            ? 'Windows PowerShell was not found'
            : null
    this.supported = supported ?? this.platformReason === null
    this.guardDir = deps.guardDir ?? guardDirectory(env)
    this.startedAt = now()
    this.disposed = false
    this.ticking = false
    this.tickTimer = null
    this.connectTimer = null
    this.thresholds = resolveThresholds(rawConfig)
    this.machine = new PressureMachine({ now, thresholds: this.thresholds })
    this.lastSample = null
    this.lastSampleReceivedAt = null
    this.pending = null
    this.attemptedEpisodeId = null
    this.canceledEpisodeId = null
    this.cancelRequested = false
    this.cooldownUntil = 0
    this.action = { state: 'observing', since: this.startedAt, code: 'action.observing', detail: null }
    this.notices = []
    this.noticeSerial = 0
    this.errorNoticeAt = new Map()
    this.lastActivity = null
    this.lastError = null
    this.capability = { state: 'checking', ok: false, reason: null, checkedAt: null }
    this.capabilityRun = null
    this.handoffActive = false
    this.handoffStarted = false
    this.disconnectScheduled = false
    this.lastRestartRefreshAt = 0
    this.collector = null
    this.handoff = null
    this.store = null
    this.started = false
    this.probesDisabled = deps.probesDisabled === true
    this.attribution = null
    this.attributionRun = null
    this.incidents = []
    this.incidentSerial = 0
    this.pressurePaused = false
    this.pressurePausedSince = null
    this.orphans = { ok: false, at: null, error: 'not-scanned', rootPath: null, hostStartedAt: null, scanned: null, items: [] }
    this.orphanRun = null
    this.orphanTimer = null
    this.residentTracked = {}
    this.residentCooldown = {}
    this.residentAlerts = []
    this.systemInfo = null
    this.systemInfoRun = null
    this.crashHistory = null
    this.crashHistoryRun = null
    this.mainPid = null
    this.resume = null
    this.resumeTimer = null
    this.resumeScanIndex = 0
    this.pluginMemory = null
    this.snapshotDiffBusy = false
    this.signals = null
    this.blackbox = null
    this.heapWatch = null
    this.hostSampleAt = -Infinity
    this.hostPressureWatch = createHostPressureWatch({ config: () => hostGuardConfig(this.rawConfig) })
    this.hostAdmissionOff = null
    this.hostAdmissionStop = null
    this.hostBlockedSteps = 0
    this.hostBlockNoticeAt = -Infinity
    this.diagnosticBusy = false
    this.heapLimitNotified = false
    this.externalGrowthNotified = false
    this.trend = null
    this.bundle = null
    this.reloadProbeAt = 0
    this.staleBlip = null
    this.staleBlips = 0
    this.maxDeliveryLagMs = 0
    // The renderer reports its own heap total over a POST route; the host only
    // remembers the last figure and lets it go stale.
    this.rendererHeap = deps.rendererHeap ?? createRendererHeap({ now: this.now })
    this.crashpadBusy = false
    // Cached so the status call stays synchronous even after a dump was parsed;
    // parsing is user-triggered and can take a while.
    this.crashpad = null
  }

  autoRestartEnabled() {
    return readAutoRestart(this.rawConfig)
  }

  resumeEnabled() {
    return readResumeAfterCrash(this.rawConfig)
  }

  incidentCaptureEnabled() {
    return readIncidentSnapshot(this.rawConfig)
  }

  orphanAutoScanEnabled() {
    return readOrphanScan(this.rawConfig)
  }

  pressureBackoffEnabled() {
    return readPressureBackoff(this.rawConfig)
  }

  pressureBlocksHeavyWork() {
    const host = hostPressure((this.deps.memorySnapshot ?? memorySnapshot)(), hostGuardConfig(this.rawConfig))
    return host.pauseHeavyWork || (this.pressureBackoffEnabled() && this.machine.state === 'critical')
  }

  // Heap sampling and snapshots add commit charge themselves. Under critical
  // pressure the watchdog pauses that work instead of pretending it is free.
  heavyWorkBlocked(ignoreDiagnostic = false) {
    if (this.diagnosticBusy && !ignoreDiagnostic) return { ok: false, code: 'diagnostic-busy', error: 'another heavy diagnostic is running' }
    if (!this.pressureBlocksHeavyWork()) return null
    return { ok: false, code: 'pressure-critical', error: 'Host heap budget or system commit pressure is high; heavy diagnostics resume after recovery' }
  }

  applyPressureBackoff() {
    const paused = this.pressureBlocksHeavyWork()
    const changed = paused !== this.pressurePaused
    this.pressurePaused = paused
    if (changed) this.pressurePausedSince = paused ? this.now() : null
    try {
      this.pluginMemory?.setPressurePaused?.(paused)
    } catch (error) {
      this.setError('plugins', safeErrorMessage(error))
    }
    if (changed) {
      this.notice(paused ? 'sampling.paused' : 'sampling.resumed', {}, paused ? 'warn' : 'info')
    }
    return paused
  }

  captureIncident(transition) {
    if (!this.incidentCaptureEnabled()) return null
    if (transition?.to !== 'warning' && transition?.to !== 'critical') return null
    const at = Number.isFinite(transition.at) ? transition.at : this.now()
    const incident = createIncident({
      id: `${at}-${++this.incidentSerial}`,
      transition,
      sample: this.lastSample,
      attribution: this.attribution,
      at,
    })
    this.incidents.push(incident)
    if (this.incidents.length > INCIDENT_LIMIT) this.incidents.splice(0, this.incidents.length - INCIDENT_LIMIT)
    this.persistIncidents()
    // A stale or missing sample is refreshed once and written back to the same
    // incident, so the entry can answer "who was big" even if the probe was
    // between windows when the transition fired.
    if (incident.attributionState !== 'fresh') this.fillIncidentAttribution(incident.id)
    return incident
  }

  persistIncidents() {
    this.store?.writeIncidents(this.incidents).catch((error) => this.setError('incidents', safeErrorMessage(error)))
  }

  async fillIncidentAttribution(id) {
    let attribution
    try {
      attribution = await this.refreshAttribution()
    } catch {
      return
    }
    if (this.disposed) return
    const incident = this.incidents.find((entry) => entry !== null && entry.id === id)
    if (incident === undefined) return
    const summary = summarizeAttribution(attribution, this.now())
    if (summary.state === 'missing') return
    incident.attribution = summary.attribution
    incident.attributionState = 'deferred'
    incident.attributionFilledAt = this.now()
    this.persistIncidents()
  }

  notice(code, params = {}, severity = 'info') {
    const item = { id: ++this.noticeSerial, at: this.now(), code, params, severity }
    this.notices.push(item)
    if (this.notices.length > NOTICE_LIMIT) this.notices.splice(0, this.notices.length - NOTICE_LIMIT)
    return item
  }

  noticeError(code, params = {}) {
    const at = this.now()
    const last = this.errorNoticeAt.get(code) ?? 0
    if (at - last < WAITING_REMINDER_MS) return null
    this.errorNoticeAt.set(code, at)
    return this.notice(code, params, 'error')
  }

  setAction(state, code = null, detail = null) {
    if (this.action.state !== state) this.action.since = this.now()
    this.action = { state, since: this.action.since, code: code ?? `action.${state}`, detail }
  }

  setError(source, message) {
    this.lastError = { at: this.now(), source, message }
  }

  async start() {
    if (this.started) return this
    this.started = true
    this.store = this.deps.store ?? new GuardStore({ dir: this.guardDir, now: this.now })
    const loaded = await this.store.load()
    if (loaded.errors.length > 0) {
      this.setError('store', loaded.errors.map((entry) => `${entry.file}: ${entry.error}`).join('; '))
    }
    this.cooldownUntil = this.store.state.cooldownUntil
    this.incidents = Array.isArray(this.store.incidents) ? this.store.incidents.slice(-INCIDENT_LIMIT) : []
    this.handoff =
      this.deps.handoff ??
      new HandoffManager({
        guardDir: this.guardDir,
        helperPath: join(resourcesDir, 'helper.mjs'),
        inspectScript: join(resourcesDir, 'inspect.ps1'),
        runJson: this.deps.runJson ?? ((options) => import('./ps.js').then((ps) => ps.runPowerShellJson(options))),
        spawnProcess: this.deps.spawnProcess,
        now: this.now,
        version: this.version,
        env: this.env,
        hostPid: this.processRef.pid,
        portProvider: this.deps.portProvider ?? (() => this.ctx?.get?.('webServer')?.port ?? null),
        frozenTimeoutMs: this.deps.frozenTimeoutMs ?? HANDOFF_FROZEN_TIMEOUT_MS,
      })
    if (this.disposed) return this
    this.resume =
      this.deps.resume ??
      new ResumeManager({
        ctx: this.ctx,
        env: this.env,
        now: this.now,
        enabled: this.resumeEnabled(),
        ledger: this.store?.resume ?? null,
        persist: async (ledger) => {
          await this.store?.writeResume(ledger)
        },
        controller: this.deps.sessionController,
        logMtime: this.deps.sessionLogMtime,
      })
    this.resume?.setEnabled(this.resumeEnabled())

    if (this.supported) {
      this.collector =
        this.deps.collector ??
        new CollectorSupervisor({
          scriptPath: join(resourcesDir, 'collector.ps1'),
          now: this.now,
          env: this.env,
          spawnProcess: this.deps.spawnProcess,
          onSample: (sample) => this.onSample(sample),
          onError: (error) => this.onCollectorError(error),
          onRecovered: (event) => this.notice('collector.recovered', { at: event.at }, 'info'),
          onStateChange: () => {},
        })
      this.collector.start()
    }

    this.tickTimer = (this.deps.setInterval ?? setInterval)(() => {
      this.tick().catch((error) => this.setError('tick', safeErrorMessage(error)))
    }, 1000)
    this.tickTimer.unref?.()
    await this.startSignals()
    this.installHostAdmission()
    this.recordHostSample(this.now())
    this.runCapability('startup').catch((error) => this.setError('capability', safeErrorMessage(error)))
    this.showPreviousRestart()
    this.scheduleOrphanScan()
    if (this.resumeEnabled()) this.startResumeScheduler()
    await this.startPluginMemory()
    this.tick().catch(() => {})
    return this
  }

  async startSignals() {
    try {
      this.signals = this.deps.signals ?? createSignals({ now: this.now })
      this.signals.install()
    } catch (error) {
      this.signals = null
      this.setError('signals', safeErrorMessage(error))
    }
    try {
      this.blackbox = this.deps.blackbox ?? createBlackbox({ dir: this.guardDir, now: this.now })
      await this.blackbox.load()
    } catch (error) {
      this.blackbox = null
      this.setError('blackbox', safeErrorMessage(error))
    }
    // The watch is fed by live samples, not by the blackbox file, so a broken
    // blackbox must not take the heap warnings down with it.
    this.heapWatch = this.deps.heapWatch ?? createHeapWatch({ now: this.now })
    try {
      this.trend = this.deps.trend ?? createTrend({ dir: this.guardDir, now: this.now })
      await this.trend.load()
    } catch (error) {
      this.trend = null
      this.setError('trend', safeErrorMessage(error))
    }
    // The bundle reads written files, so it needs no load step and no failure
    // path of its own: a missing file is reported inside the bundle body.
    this.bundle = this.deps.bundle ?? createBundle({ dir: this.guardDir, now: this.now, runtime: this })
    return this.blackbox
  }

  async startPluginMemory() {
    if (this.deps.pluginMemory === false) return
    try {
      const pluginConfig = readPluginConfig(this.rawConfig)
      if (pluginConfig.pluginMemory === false) {
        this.pluginMemory = null
        return
      }
      this.pluginMemory =
        this.deps.pluginMemory ??
        new PluginMemory({
          dir: this.guardDir,
          config: pluginConfig,
          now: this.now,
          ownPackage: PACKAGE_NAME,
          env: this.env,
          admission: (reason) => this.heavyWorkBlocked(reason === 'export'),
          commitReader: () =>
            typeof this.lastSample?.commitUsed === 'number' && Number.isFinite(this.lastSample.commitUsed)
              ? this.lastSample.commitUsed
              : null,
        })
      if (typeof this.pluginMemory.load === 'function') await this.pluginMemory.load()
      this.pluginMemory.start()
      this.applyPressureBackoff()
    } catch (error) {
      this.pluginMemory = null
      this.setError('plugins', safeErrorMessage(error))
    }
  }

  pluginStatus() {
    try {
      return this.pluginMemory?.status?.() ?? null
    } catch (error) {
      this.setError('plugins', safeErrorMessage(error))
      return null
    }
  }

  pluginUnavailable() {
    if (this.pluginMemory === null) {
      return { ok: false, code: 'plugins-disabled', error: 'plugin memory monitoring is disabled by configuration' }
    }
    return null
  }

  async samplePlugins() {
    const blocked = this.heavyWorkBlocked()
    if (blocked !== null) return blocked
    const unavailable = this.pluginUnavailable()
    if (unavailable !== null) return unavailable
    const result = await this.pluginMemory.sampleNow('manual')
    if (result.ok !== true) {
      return { ok: false, code: result.error, error: result.error, message: result.message ?? null }
    }
    return {
      ok: true,
      sampledAt: result.window.at,
      durationMs: result.window.durationMs,
      totalBytes: result.window.totalBytes,
      plugins: this.pluginStatus(),
    }
  }

  async exportPluginProfile() {
    const blocked = this.heavyWorkBlocked()
    if (blocked !== null) return blocked
    const unavailable = this.pluginUnavailable()
    if (unavailable !== null) return unavailable
    const memory = this.pluginMemory
    this.diagnosticBusy = true
    try {
      const result = await memory.exportProfile()
      if (result.ok !== true) return { ok: false, code: result.error, error: result.error, message: result.message ?? null }
      return { ok: true, path: result.path, bytes: result.bytes, plugins: this.pluginStatus() }
    } finally { this.diagnosticBusy = false }
  }

  async snapshotPlugins() {
    if (this.diagnosticBusy || this.pluginMemory?.inflight) return { ok: false, code: 'diagnostic-busy', error: 'another heavy diagnostic is running' }
    const blocked = this.heavyWorkBlocked()
    if (blocked !== null) return blocked
    const unavailable = this.pluginUnavailable()
    if (unavailable !== null) return unavailable
    const memory = this.pluginMemory
    this.diagnosticBusy = true
    try {
      const usage = (this.deps.memorySnapshot ?? memorySnapshot)()
      const headroom = usage.totalAvailableSize ?? (usage.heapLimit - usage.heapUsed)
      const needed = usage.heapUsed * 2 + 128 * 1048576
      const freshCommit = this.lastSample !== null && this.now() - this.lastSample.ts >= 0 && this.now() - this.lastSample.ts <= STALE_AFTER_MS
      const commitFree = !freshCommit ? null : this.lastSample.commitLimit - this.lastSample.commitUsed
      if (!Number.isFinite(headroom) || headroom < needed || !Number.isFinite(commitFree) || commitFree < needed) {
        return { ok: false, code: 'pressure-critical', error: 'heap snapshot refused: insufficient verified heap or commit headroom' }
      }
      let freeDisk
      try { const disk = await (this.deps.statfs ?? statfs)(this.guardDir); freeDisk = Number(disk.bavail) * Number(disk.bsize) } catch { freeDisk = null }
      if (!Number.isFinite(freeDisk) || freeDisk < needed * 2) return { ok: false, code: 'pressure-critical', error: 'heap snapshot refused: insufficient verified free disk space' }
      if (this.disposed) return { ok: false, code: 'plugin-stopped', error: 'memory guard stopped before snapshot capture' }
      const current = (this.deps.memorySnapshot ?? memorySnapshot)()
      const currentHeadroom = current.totalAvailableSize ?? (current.heapLimit - current.heapUsed)
      const currentNeeded = current.heapUsed * 2 + 128 * 1048576
      const currentCommit = this.lastSample
      const currentCommitFresh = currentCommit !== null && this.now() - currentCommit.ts >= 0 && this.now() - currentCommit.ts <= STALE_AFTER_MS
      const currentCommitFree = currentCommitFresh ? currentCommit.commitLimit - currentCommit.commitUsed : null
      if (this.pressureBlocksHeavyWork() || !Number.isFinite(currentHeadroom) || currentHeadroom < currentNeeded ||
          !Number.isFinite(currentCommitFree) || currentCommitFree < currentNeeded || freeDisk < currentNeeded * 2) {
        return { ok: false, code: 'pressure-critical', error: 'heap snapshot refused: headroom changed during preflight' }
      }
      const result = await memory.takeSnapshot()
      if (result.ok !== true) return { ok: false, code: result.error, error: result.error, message: result.message ?? null }
      return { ok: true, path: result.path, bytes: result.bytes, elapsedMs: result.elapsedMs ?? null }
    } finally { this.diagnosticBusy = false }
  }

  async diffSnapshots() {
    const blocked = this.heavyWorkBlocked()
    if (blocked !== null) return blocked
    const unavailable = this.pluginUnavailable()
    if (unavailable !== null) return unavailable
    if (this.snapshotDiffBusy === true || this.diagnosticBusy || this.pluginMemory?.inflight) {
      return { ok: false, code: 'diff-busy', error: 'another snapshot diff is already running' }
    }
    this.snapshotDiffBusy = true
    this.diagnosticBusy = true
    try {
      const files = await this.pluginMemory.recentSnapshots(2)
      if (!Array.isArray(files) || files.length < 2) {
        return { ok: false, code: 'need-two-snapshots', error: 'take two heap snapshots before comparing them' }
      }
      const [newer, older] = files
      const diff = await diffHeapSnapshots(older.path, newer.path)
      return { ok: true, ...diff }
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'diff-failed'
      return { ok: false, code, error: safeErrorMessage(error) }
    } finally {
      this.snapshotDiffBusy = false
      this.diagnosticBusy = false
    }
  }

  async diagnosticBundle() {
    if (this.bundle === null) return null
    return this.bundle.build()
  }

  rootPath() {
    const execPath = this.deps.execPath ?? this.processRef.execPath ?? (typeof process !== 'undefined' ? process.execPath : null)
    return typeof execPath === 'string' && execPath.length > 0 ? dirname(execPath) : ''
  }

  scheduleOrphanScan() {
    if (this.disposed || !this.supported || this.probesDisabled) return
    if (!this.orphanAutoScanEnabled()) return
    if (this.orphanTimer !== null) return
    const timer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.orphanTimer = null
      this.scanOrphans().catch((error) => this.setError('orphans', safeErrorMessage(error)))
    }, ORPHAN_SCAN_DELAY_MS)
    timer?.unref?.()
    this.orphanTimer = timer
  }

  clearOrphanScan() {
    if (this.orphanTimer === null) return
    ;(this.deps.clearTimeout ?? clearTimeout)(this.orphanTimer)
    this.orphanTimer = null
  }

  async scanOrphans() {
    if (this.disposed) return this.orphans
    if (this.platform !== 'win32') {
      return { ok: false, at: this.now(), error: 'orphan scan needs Windows', rootPath: null, hostStartedAt: null, scanned: null, items: [] }
    }
    if (this.orphanRun !== null) return this.orphanRun
    const probe = this.deps.orphanProbe
    const run = (async () => {
      let result
      try {
        result = probe
          ? await probe({
              hostPid: this.processRef.pid,
              mainPid: this.mainPid ?? 0,
              rootPath: this.rootPath(),
              hostStartedAt: this.startedAt,
            })
          : await this.killRunJson()({
              script: join(resourcesDir, 'orphans.ps1'),
              args: [
                '-HostPid', String(this.processRef.pid),
                '-MainPid', String(this.mainPid ?? 0),
                '-RootPath', this.rootPath(),
                '-HostStartedAtMs', String(this.startedAt),
                '-MaxItems', String(ORPHAN_MAX_ITEMS),
              ],
              timeoutMs: 30000,
            })
      } catch (error) {
        result = { ok: false, error: safeErrorMessage(error) }
      }
      if (this.disposed) return result
      const raw = result?.ok === true && result.value !== undefined && result.value !== null ? result.value : result
      const scan = normalizeOrphanScan(raw, { at: this.now(), maxItems: ORPHAN_MAX_ITEMS })
      this.orphans = scan
      if (scan.ok && scan.items.length > 0) {
        const totalBytes = scan.items.reduce((sum, item) => sum + (Number.isFinite(item.bytes) ? item.bytes : 0), 0)
        this.notice(
          'orphan.found',
          { count: scan.items.length, mb: Math.max(0, Math.round(totalBytes / (1024 * 1024))) },
          'warn',
        )
      }
      return scan
    })().finally(() => {
      this.orphanRun = null
    })
    this.orphanRun = run
    return run
  }

  /**
   * End one leftover DSH process from the last scan. The helper re-checks pid,
   * image name, exact creation time, install root and tree membership before
   * stopping it, so a pid that got recycled or joined the current tree in the
   * meantime is skipped rather than killed.
   */
  async killOrphan(pid) {
    if (this.platform !== 'win32') {
      return { ok: false, code: 'unsupported-platform', error: 'process kill needs Windows' }
    }
    const target = guardOrphanTarget(findOrphan(this.orphans, pid, this.now()), { hostPid: this.processRef.pid })
    if (target.ok !== true) return target
    const plan = JSON.stringify([
      { pid: target.pid, name: target.name, exePath: target.exePath, createdAt: target.createdAt },
    ])
    let probe
    try {
      probe = await this.killRunJson()({
        script: join(resourcesDir, 'orphan-kill.ps1'),
        args: [
          '-PlanJson', plan,
          '-HostPid', String(this.processRef.pid),
          '-MainPid', String(this.mainPid ?? 0),
          '-RootPath', String(this.orphans.rootPath ?? ''),
        ],
        timeoutMs: 20000,
      })
    } catch (error) {
      const message = safeErrorMessage(error)
      this.setError('orphans', message)
      this.notice('orphan.kill.failed', { message }, 'error')
      return { ok: false, code: 'kill-failed', error: message }
    }
    const value = probe?.ok === true && probe.value !== null && typeof probe.value === 'object' ? probe.value : null
    if (value === null || value.ok !== true) {
      const code = typeof value?.code === 'string' ? value.code : 'kill-failed'
      const message = value === null ? (probe?.error ?? 'orphan kill helper returned no result') : code
      this.setError('orphans', message)
      this.notice('orphan.kill.failed', { message }, 'error')
      return { ok: false, code, error: message, ...(value ?? {}) }
    }
    const killed = Number.isFinite(value.killed) ? value.killed : 1
    this.notice(
      'orphan.kill',
      { name: target.name, pid: target.pid, mb: Math.max(0, Math.round((target.bytes ?? 0) / (1024 * 1024))) },
      'warn',
    )
    this.scanOrphans().catch(() => {})
    return { ok: true, pid: target.pid, name: target.name, killed }
  }

  rendererStatus(at = this.now()) {
    return this.rendererHeap.status(at)
  }

  reportRenderer(input) {
    return this.rendererHeap.report(input, this.now())
  }

  async inspectMinidumps() {
    if (this.crashpadBusy === true) {
      return { ok: false, code: 'minidump-busy', error: 'a minidump scan is already running' }
    }
    this.crashpadBusy = true
    try {
      const result = await (this.deps.crashpadProbe ?? inspectCrashpad)({ env: this.env, now: this.now() })
      this.crashpad = { ...result, at: this.now() }
      return { ok: true, ...this.crashpad }
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'minidump-failed'
      this.setError('crashpad', safeErrorMessage(error))
      return { ok: false, code, error: safeErrorMessage(error) }
    } finally {
      this.crashpadBusy = false
    }
  }

  healthStatus(at = this.now(), status = null) {
    try {
      return computeHealth({
        status: status ?? {},
        renderer: this.rendererHeap.status(at),
        thresholds: this.thresholds,
      })
    } catch (error) {
      this.setError('health', safeErrorMessage(error))
      return null
    }
  }

  adviceStatus(at = this.now(), status = null) {
    try {
      return buildAdvice({ status: status ?? {}, renderer: this.rendererHeap.status(at) })
    } catch (error) {
      this.setError('advice', safeErrorMessage(error))
      return null
    }
  }

  showPreviousRestart() {
    const restart = this.store?.lastRestart
    if (restart === null || restart === undefined || typeof restart !== 'object') return
    const finishedAt = Number(restart.finishedAt)
    if (!Number.isFinite(finishedAt) || this.now() - finishedAt > 10 * 60 * 1000) return
    if (restart.status === 'succeeded') {
      this.notice(
        'restart.succeeded',
        {
          at: finishedAt,
          newPid: restart.newPid ?? null,
          pct: restart.memoryAfter?.pct ?? null,
        },
        'info',
      )
    } else if (restart.status === 'failed') {
      this.notice('restart.failed', { reason: restart.reason ?? 'unknown' }, 'error')
    }
  }

  scheduleProbes(at) {
    if (!this.supported || this.probesDisabled || this.disposed) return
    if (this.attributionRun === null && (this.attribution === null || at - this.attribution.at >= ATTRIBUTION_REFRESH_MS)) {
      this.refreshAttribution().catch((error) => this.setError('attribution', safeErrorMessage(error)))
    }
    const systemInterval = this.systemInfo?.ok === true ? SYSTEM_INFO_REFRESH_MS : 60000
    if (this.systemInfoRun === null && (this.systemInfo === null || at - this.systemInfo.at >= systemInterval)) {
      this.refreshSystemInfo().catch((error) => this.setError('system-info', safeErrorMessage(error)))
    }
    const crashInterval = this.crashHistory?.ok === true ? CRASH_HISTORY_REFRESH_MS : 60000
    if (this.crashHistoryRun === null && (this.crashHistory === null || at - this.crashHistory.at >= crashInterval)) {
      this.refreshCrashHistory().catch((error) => this.setError('crash-history', safeErrorMessage(error)))
    }
  }

  async refreshAttribution() {
    if (this.attributionRun !== null) return this.attributionRun
    const at = () => this.now()
    const probe = this.deps.attributionProbe
    this.attributionRun = (async () => {
      let result
      try {
        result = probe
          ? await probe({
              hostPid: this.processRef.pid,
              mainPid: this.mainPid ?? 0,
              topN: ATTRIBUTION_TOP_N,
              groupTopN: ATTRIBUTION_GROUP_TOP_N,
              memberLimit: ATTRIBUTION_GROUP_MEMBER_LIMIT,
            })
          : await sampleAttribution({
              scriptPath: join(resourcesDir, 'top.ps1'),
              hostPid: this.processRef.pid,
              mainPid: this.mainPid ?? 0,
              topN: ATTRIBUTION_TOP_N,
              groupTopN: ATTRIBUTION_GROUP_TOP_N,
              memberLimit: ATTRIBUTION_GROUP_MEMBER_LIMIT,
              env: this.env,
              spawnProcess: this.deps.spawnProcess,
              timeoutMs: this.deps.probeTimeoutMs,
              now: this.now,
            })
      } catch (error) {
        result = { ok: false, error: safeErrorMessage(error) }
      }
      if (this.disposed) return result
      this.attribution =
        result !== null && typeof result === 'object' && ('sharePct' in result || 'dshBytes' in result)
          ? result
          : normalizeAttribution(result, { at: at() })
      this.trackResidents(this.attribution)
      return this.attribution
    })().finally(() => {
      this.attributionRun = null
    })
    return this.attributionRun
  }

  async refreshSystemInfo() {
    if (this.systemInfoRun !== null) return this.systemInfoRun
    const now = this.now
    const probe = this.deps.systemProbe
    this.systemInfoRun = (async () => {
      let result
      try {
        result = probe
          ? await probe()
          : await sampleSystemInfo({
              scriptPath: join(resourcesDir, 'system-info.ps1'),
              env: this.env,
              spawnProcess: this.deps.spawnProcess,
              timeoutMs: this.deps.probeTimeoutMs,
              now,
            })
      } catch (error) {
        result = { ok: false, error: safeErrorMessage(error) }
      }
      if (this.disposed) return result
      this.systemInfo =
        result !== null && typeof result === 'object' && 'advice' in result ? result : normalizeSystemInfo(result, { at: now() })
      return this.systemInfo
    })().finally(() => {
      this.systemInfoRun = null
    })
    return this.systemInfoRun
  }

  async refreshCrashHistory() {
    if (this.crashHistoryRun !== null) return this.crashHistoryRun
    const now = this.now
    const probe = this.deps.crashProbe
    this.crashHistoryRun = (async () => {
      let result
      try {
        result = probe
          ? await probe({ days: CRASH_HISTORY_DAYS, limit: CRASH_HISTORY_LIMIT })
          : await sampleCrashHistory({
              scriptPath: join(resourcesDir, 'crash-history.ps1'),
              days: CRASH_HISTORY_DAYS,
              limit: CRASH_HISTORY_LIMIT,
              env: this.env,
              spawnProcess: this.deps.spawnProcess,
              timeoutMs: Math.max(this.deps.probeTimeoutMs ?? 0, 30000),
              now,
            })
      } catch (error) {
        result = { ok: false, error: safeErrorMessage(error) }
      }
      if (this.disposed) return result
      this.crashHistory =
        result !== null && typeof result === 'object' && 'crashCount' in result
          ? result
          : parseCrashHistory(result, { now: now(), days: CRASH_HISTORY_DAYS, limit: CRASH_HISTORY_LIMIT })
      return this.crashHistory
    })().finally(() => {
      this.crashHistoryRun = null
    })
    return this.crashHistoryRun
  }

  trackResidents(attribution) {
    const result = trackResidents({ tracked: this.residentTracked, attribution, thresholds: this.thresholds })
    this.residentTracked = result.tracked
    const at = Number(attribution?.at ?? this.now())
    for (const alert of result.alerts) {
      if (!shouldNotifyResident(this.residentCooldown, alert.pid, at, this.thresholds.residentNoticeMs)) continue
      this.residentCooldown[alert.pid] = at
      this.residentAlerts.push(alert)
      if (this.residentAlerts.length > 10) this.residentAlerts.splice(0, this.residentAlerts.length - 10)
      this.notice('attribution.resident-growing', {
        name: alert.name,
        pid: alert.pid,
        mb: Math.round(alert.bytes / (1024 * 1024)),
        deltaMb: Math.round(alert.growthBytes / (1024 * 1024)),
        spanMinutes: Math.max(1, Math.round(alert.spanMs / 60000)),
        ageMin: alert.ageMin ?? null,
        dsh: alert.dsh === true,
      }, 'warn')
      this.noteEvent('resident-growing', {
        detail: {
          pid: alert.pid,
          name: alert.name,
          exePath: alert.exePath,
          bytes: alert.bytes,
          growthBytes: alert.growthBytes,
          spanMs: alert.spanMs,
          dsh: alert.dsh,
        },
      }).catch(() => {})
    }
  }

  restartGate() {
    return evaluateRestartGate({
      attribution: this.attribution,
      gatePct: this.thresholds.restartGatePct,
      now: this.now(),
    })
  }

  startResumeScheduler() {
    if (this.resume === null || this.disposed) return
    this.stopResumeScheduler()
    this.resumeScanIndex = 0
    this.armResumeTimer(RESUME_SCAN_DELAYS_MS[0])
  }

  armResumeTimer(delayMs) {
    this.stopResumeScheduler()
    const timer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.resumeTimer = null
      this.runResumeScan().catch((error) => this.setError('resume', safeErrorMessage(error)))
    }, Math.max(1000, delayMs))
    timer?.unref?.()
    this.resumeTimer = timer
  }

  stopResumeScheduler() {
    if (this.resumeTimer === null) return
    ;(this.deps.clearTimeout ?? clearTimeout)(this.resumeTimer)
    this.resumeTimer = null
  }

  async runResumeScan() {
    if (this.disposed || this.resume === null || !this.resumeEnabled()) return null
    if (this.pressureBlocksHeavyWork()) { this.armResumeTimer(60_000); return null }
    const result = await this.resume.scanNow()
    if (this.disposed) return result
    if (result?.nextDueAt) {
      this.armResumeTimer(result.nextDueAt - this.now())
      return result
    }
    this.resumeScanIndex += 1
    if (this.resumeScanIndex < RESUME_SCAN_DELAYS_MS.length) {
      const next = RESUME_SCAN_DELAYS_MS[this.resumeScanIndex] - RESUME_SCAN_DELAYS_MS[this.resumeScanIndex - 1]
      this.armResumeTimer(next)
    }
    return result
  }

  historyItems(limit) {
    return this.store?.historyItems(limit) ?? []
  }

  async resumeNow() {
    if (this.disposed) return { ok: false, code: 'disposed', error: 'runtime is disposed' }
    if (!this.resumeEnabled()) return { ok: false, code: 'resume-disabled', error: 'crash resume is turned off' }
    if (this.resume === null) return { ok: false, code: 'resume-unavailable', error: 'the resume manager has not started' }
    const blocked = this.heavyWorkBlocked()
    if (blocked !== null) return blocked
    const result = await this.resume.scanNow()
    return {
      ok: result.ok === true,
      code: result.code,
      error: result.error,
      at: result.at,
      resumed: result.resumed,
      candidates: result.candidates,
      deferred: result.deferred.length,
      actions: result.actions.slice(0, 10),
      skipped: result.skipped.slice(0, 10),
    }
  }

  capabilityHint(capability) {
    if (capability.ok) return null
    if (!this.supported) return 'capability.hint.platform'
    const reason = capability.reason ?? ''
    if (/not found/i.test(reason)) return 'capability.hint.powershell'
    if (/job/i.test(reason)) return 'capability.hint.job'
    return 'capability.hint.generic'
  }

  installHostAdmission() {
    if (typeof this.ctx?.on !== 'function' || this.hostAdmissionOff) return
    const stop = this.hostAdmissionStop = new AbortController()
    this.hostAdmissionOff = this.ctx.on('agent/pre-step', async (payload, next) => {
      if (stop.signal.aborted) return next()
      const readMemory = this.deps.memorySnapshot ?? memorySnapshot
      const config = () => hostGuardConfig(this.rawConfig)
      const sample = readMemory()
      const pressure = hostPressure(sample, config())
      if (!pressure.blockAdmission) return next()
      this.hostBlockedSteps += 1
      const at = this.now()
      if (at - this.hostBlockNoticeAt >= 30_000) {
        this.hostBlockNoticeAt = at
        this.notice('heap.admission-blocked', { heapUsedBytes: pressure.heapUsed, budgetBytes: pressure.budgetBytes }, 'critical')
        this.ctx.logger?.warn?.('Host heap admission paused at %d MiB (budget %d MiB); the current step will wait for recovery.', Math.round(sample.heapUsed / 1048576), Math.round(pressure.budgetBytes / 1048576))
      }
      // Waiting preserves the already-claimed message batch in this turn. A
      // reject would durably consume those inbox messages without replaying them.
      const signal = payload.signal ? AbortSignal.any([payload.signal, stop.signal]) : stop.signal
      try {
        await waitForHostPressureRecovery({ readMemory, config, signal, intervalMs: 1000, ...(this.deps.hostPressureSleep ? { sleep: this.deps.hostPressureSleep } : {}) })
      } catch (error) {
        if (!stop.signal.aborted) throw error
      }
      payload.signal?.throwIfAborted()
      return next()
    }, { prepend: true, global: true })
  }

  stopHostAdmission() {
    this.hostAdmissionOff?.()
    this.hostAdmissionOff = null
    this.hostAdmissionStop?.abort(new Error('Host heap guard stopped'))
    this.hostAdmissionStop = null
  }

  recordHostSample(at = this.now()) {
    if (at - this.hostSampleAt < 5000) return false
    this.hostSampleAt = at
    const sample = this.lastSample
    const fresh = Number.isFinite(sample?.ts) && at - sample.ts >= 0 && at - sample.ts <= STALE_AFTER_MS
    const used = fresh && Number.isFinite(sample.commitUsed) ? sample.commitUsed : null
    const limit = fresh && Number.isFinite(sample.commitLimit) && sample.commitLimit > 0 ? sample.commitLimit : null
    const pct = used !== null && limit !== null ? Math.round((used / limit) * 1000) / 10 : null
    const usage = (this.deps.memorySnapshot ?? memorySnapshot)()
    const point = { at, pct, used, limit, ...usage, state: fresh ? this.machine.state : 'unknown' }
    this.heapWatch?.record(point)
    const host = this.hostPressureWatch.record(usage)
    if (host.changed) {
      const severity = host.confirmedState === 'critical' ? 'critical' : host.confirmedState === 'warning' ? 'warn' : 'info'
      this.notice(`heap.budget-${host.confirmedState}`, { heapUsedBytes: host.heapUsed, budgetBytes: host.budgetBytes }, severity)
      this.store?.recordEvent({ version: 2, kind: `host-heap-${host.confirmedState}`, at, detail: { heapUsed: host.heapUsed, heapLimit: host.heapLimit, budgetBytes: host.budgetBytes, rss: usage.rss } })
        .catch((error) => this.setError('host-heap', safeErrorMessage(error)))
    }
    this.checkHeapPressure(at)
    this.applyPressureBackoff()
    return this.blackbox?.push(point) ?? false
  }

  // Kept for embedders; sampling runs from the independent Host tick.
  recordBlackbox(_sample, at) { return this.recordHostSample(at) }

  /**
   * Two warnings, each once per episode: the JS heap sitting against its own
   * ceiling, and external buffers growing fast enough to exhaust commit charge
   * before the heap does. Reset only after a clear recovery so a wobble around
   * the threshold does not produce a stream of notices.
   */
  checkHeapPressure(at) {
    if (this.heapWatch === null) return
    const heap = this.heapWatch.status(at)
    if (heap.nearLimit && !this.heapLimitNotified) {
      this.heapLimitNotified = true
      this.notice(
        'heap.near-limit',
        { pct: heap.ratioPct, heapUsedBytes: heap.heapUsed, heapLimitBytes: heap.heapLimit },
        'warn',
      )
    } else if (!heap.nearLimit && heap.ratioPct !== null && heap.ratioPct < HEAP_NEAR_RECOVER_PCT) {
      this.heapLimitNotified = false
    }
    const rate = heap.externalRateMbPerHour
    if (rate !== null && rate >= HEAP_EXTERNAL_GROWTH_MB) {
      if (!this.externalGrowthNotified) {
        this.externalGrowthNotified = true
        this.notice(
          'heap.external-growth',
          {
            rateMb: rate,
            externalBytes: heap.externalBytes,
            arrayBuffersBytes: heap.arrayBuffersBytes,
            spanMin: Math.round(heap.thresholds.externalSpanMs / 60000),
          },
          'warn',
        )
      }
    } else if (rate !== null && rate < HEAP_EXTERNAL_GROWTH_MB / 2) {
      this.externalGrowthNotified = false
    }
  }

  recordTrend(sample, at) {
    if (this.trend === null) return false
    const used = Number.isFinite(sample?.commitUsed) ? sample.commitUsed : null
    const limit = Number.isFinite(sample?.commitLimit) && sample.commitLimit > 0 ? sample.commitLimit : null
    if (used === null || limit === null) return false
    // Same rounded percentage the card shows, so a trend point and the live
    // reading on the same second can never disagree by a decimal.
    return this.trend.record({ pct: Math.round((used / limit) * 1000) / 10, at })
  }

  trendStatus(at) {
    if (this.trend === null) return null
    try {
      return this.trend.status(at)
    } catch (error) {
      this.setError('trend', safeErrorMessage(error))
      return null
    }
  }

  onSample(sample) {
    if (this.disposed) return
    const at = this.now()
    this.lastSample = sample
    this.lastSampleReceivedAt = at
    if (Number.isFinite(sample?.ts)) this.maxDeliveryLagMs = Math.max(this.maxDeliveryLagMs, at - sample.ts)
    if (at - sample.ts > STALE_AFTER_MS) {
      const stale = this.machine.markUnavailable('stale-sample', at)
      if (stale !== null) this.onTransition(stale, sample)
      else this.syncAction()
      return
    }
    this.recordTrend(sample, at)
    const transition = this.machine.feed(sample, at)
    if (transition !== null) this.onTransition(transition, sample)
    else this.syncAction()
    this.evaluate().catch((error) => this.setError('evaluate', safeErrorMessage(error)))
  }

  onTransition(transition) {
    const sample = this.lastSample
    if (transition.to !== 'critical' && this.pending !== null) {
      this.pending = null
      this.cancelRequested = false
      this.notice('action.canceled.recovered', { state: transition.to }, 'info')
    }
    if (transition.to === 'normal') {
      this.attemptedEpisodeId = null
      this.canceledEpisodeId = null
    }
    const severity = transition.to === 'critical' ? 'critical' : transition.to === 'warning' || transition.to === 'unknown' ? 'warn' : 'info'
    let toast = true
    if (transition.to === 'unknown' && transition.reason === 'stale-sample') {
      this.armStaleBlipNotice(transition, sample)
      toast = false
    } else if (this.staleBlip !== null) {
      const recovered = transition.to === 'normal'
      this.clearStaleBlipNotice()
      if (recovered) {
        this.staleBlips += 1
        toast = false
      }
    }
    if (toast) this.notice(`pressure.${transition.to}`, this.pressureParams(sample), severity)
    this.notePressureEvent(transition, sample)
    this.captureIncident(transition)
    this.applyPressureBackoff()
    this.syncAction()
  }

  armStaleBlipNotice(transition, sample) {
    this.clearStaleBlipNotice()
    const params = this.pressureParams(sample)
    const record = {
      at: transition.at,
      timer: null,
    }
    record.timer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.staleBlip = null
      if (this.machine.state === 'unknown') this.notice('pressure.unknown', params, 'warn')
    }, STALE_NOTICE_DELAY_MS)
    record.timer?.unref?.()
    this.staleBlip = record
  }

  clearStaleBlipNotice() {
    if (this.staleBlip === null) return
    ;(this.deps.clearTimeout ?? clearTimeout)(this.staleBlip.timer)
    this.staleBlip = null
  }

  pressureParams(sample) {
    const pct = sample !== null ? (sample.commitUsed / sample.commitLimit) * 100 : null
    return {
      pct: pct === null ? null : Math.round(pct * 10) / 10,
      used: sample?.commitUsed ?? null,
      limit: sample?.commitLimit ?? null,
      available: sample === null ? null : sample.commitLimit - sample.commitUsed,
    }
  }

  notePressureEvent(transition, sample) {
    const event = {
      version: 1,
      kind: `pressure-${transition.to}`,
      at: transition.at,
      from: transition.from,
      to: transition.to,
      episodeId: transition.episodeId,
      pressure: this.machine.snapshot(transition.at),
      idle: this.lastActivity?.idle ?? null,
      action: this.action.state,
      restart: null,
      collectorError: this.collector?.state?.().lastError ?? null,
      cooldownUntil: this.cooldownUntil,
      capability: { ok: this.capability.ok, state: this.capability.state, reason: this.capability.reason },
      error: this.lastError?.message ?? null,
      sample: sample === null ? null : this.pressureParams(sample),
    }
    this.store?.recordEvent(event).catch((error) => this.setError('store', safeErrorMessage(error)))
    try {
      this.trend?.recordEvent(event.kind, transition.at)
    } catch (error) {
      this.setError('trend', safeErrorMessage(error))
    }
  }

  onCollectorError(error) {
    this.setError('collector', `${error.kind}: ${error.message}`)
    if (error.kind === 'malformed') {
      this.noticeError('collector.malformed', { message: error.message })
    } else {
      this.noticeError('collector.failed', { message: error.message })
    }
    this.syncAction()
  }

  async tick() {
    if (this.disposed || !this.started) return
    const at = this.now()
    this.recordHostSample(at)
    if (this.ticking) return
    this.ticking = true
    try {
      if (this.cooldownUntil > 0 && this.cooldownUntil <= at) {
        this.cooldownUntil = 0
      }
      if (this.lastSample !== null && at - this.lastSample.ts > STALE_AFTER_MS) {
        const stale = this.machine.markUnavailable('stale-sample', at)
        if (stale !== null) this.onTransition(stale, this.lastSample)
      } else if (this.lastSample === null && this.machine.state === 'unknown' && this.machine.reason === 'no-data') {
        this.machine.reason = this.supported ? 'waiting-for-samples' : (this.platformReason ?? 'unsupported-platform')
      }
      if (at - this.lastRestartRefreshAt > 10000 && this.store !== null) {
        this.lastRestartRefreshAt = at
        this.store.refreshRestart().catch(() => {})
      }
      this.scheduleProbes(at)
      if (this.pluginMemory !== null && at - this.reloadProbeAt >= 5000) {
        this.reloadProbeAt = at
        try {
          this.pluginMemory.watchReloads()
        } catch (error) {
          this.setError('plugins', safeErrorMessage(error))
        }
      }
      await this.evaluate()
      this.flushTrend(at)
    } finally {
      this.ticking = false
    }
  }

  flushTrend(at) {
    if (this.trend === null) return
    try {
      const pending = this.trend.maybeFlush(at)
      if (pending !== null) pending.catch((error) => this.setError('trend', safeErrorMessage(error)))
    } catch (error) {
      this.setError('trend', safeErrorMessage(error))
    }
  }

  async evaluate() {
    if (this.disposed) return
    const at = this.now()
    if (this.pending !== null) {
      await this.stepPending(at)
    } else if (this.shouldArm()) {
      this.arm()
    }
    this.syncAction()
  }

  shouldArm() {
    if (this.machine.state !== 'critical') return false
    if (!this.autoRestartEnabled()) return false
    if (!this.supported) return false
    if (!this.capability.ok) return false
    if (this.cooldownUntil > this.now()) return false
    const episodeId = this.machine.episodeId
    if (episodeId === null) return false
    if (this.attemptedEpisodeId === episodeId) return false
    if (this.canceledEpisodeId === episodeId) return false
    const gate = this.restartGate()
    if (!gate.allowed) {
      if (gate.code !== 'gate.disabled') {
        this.attemptedEpisodeId = episodeId
        this.noticeError('action.skipped.external', {
          code: gate.code,
          sharePct: gate.sharePct,
          gatePct: gate.gatePct,
        })
        this.setAction('observing', 'action.skipped.external', gate.code)
      }
      return false
    }
    return true
  }

  arm() {
    const episodeId = this.machine.episodeId
    this.pending = {
      episodeId,
      phase: 'waiting',
      idleStreak: 0,
      lastCheckAt: 0,
      graceUntil: 0,
      nextReminderAt: this.now() + WAITING_REMINDER_MS,
      createdAt: this.now(),
    }
    this.setAction('waiting', 'action.waiting')
    this.notice('action.waiting', {
      ...this.pressureParams(this.lastSample),
      reason: 'awaiting-idle-confirmation',
    }, 'warn')
  }

  async stepPending(at) {
    const pending = this.pending
    if (pending === null) return
    if (this.canceledEpisodeId === pending.episodeId) {
      this.pending = null
      return
    }
    if (!this.autoRestartEnabled()) {
      this.pending = null
      this.notice('action.canceled.disabled', {}, 'info')
      return
    }
    if (!this.supported || !this.capability.ok) {
      this.pending = null
      this.notice('action.canceled.capability', { reason: this.capability.reason ?? this.platformReason }, 'error')
      return
    }
    if (this.cooldownUntil > at) {
      this.pending = null
      this.setAction('cooldown', 'action.cooldown')
      return
    }
    if (this.machine.state !== 'critical') {
      this.pending = null
      return
    }
    if (this.lastSample === null || at - this.lastSample.ts > STALE_AFTER_MS) {
      this.pending = null
      return
    }
    if (at >= pending.nextReminderAt) {
      pending.nextReminderAt = at + WAITING_REMINDER_MS
      this.notice('action.waitingReminder', {
        reason: this.lastActivity?.reason ?? 'unconfirmed',
        idle: this.lastActivity?.idle ?? null,
      }, 'warn')
    }
    const interval = pending.phase === 'confirming' ? 500 : 1000
    if (at - pending.lastCheckAt < interval) return
    pending.lastCheckAt = at
    const result = await this.checkActivity()
    const current = this.pending
    if (current === null || current !== pending) return
    this.lastActivity = result
    if (!result.idle) {
      current.idleStreak = 0
      if (current.phase === 'confirming') {
        current.phase = 'waiting'
        current.graceUntil = 0
        this.setAction('waiting', 'action.waiting')
        this.notice('action.confirmationCanceled', { reason: result.reason }, 'warn')
      } else {
        this.setAction('waiting', 'action.waiting')
      }
      return
    }
    current.idleStreak += 1
    if (current.phase === 'waiting') {
      if (current.idleStreak >= IDLE_CONFIRM_CHECKS) {
        current.phase = 'confirming'
        current.graceUntil = this.now() + IDLE_GRACE_MS
        this.setAction('confirming', 'action.confirming')
        this.notice('action.confirming', {}, 'info')
      }
      return
    }
    if (current.phase === 'confirming' && this.now() >= current.graceUntil) {
      await this.performHandoff(pending)
    }
  }

  async checkActivity() {
    const check = this.deps.activity ?? ((ctx) => inspectActivity(ctx, { now: this.now }))
    try {
      return await check(this.ctx)
    } catch (error) {
      return { idle: false, reason: `activity-error: ${safeErrorMessage(error)}`, checkedAt: this.now() }
    }
  }

  handoffPreconditions() {
    const at = this.now()
    if (this.machine.state !== 'critical') return { ok: false, reason: `pressure is ${this.machine.state}` }
    if (this.lastSample === null || at - this.lastSample.ts > STALE_AFTER_MS) {
      return { ok: false, reason: 'pressure sample is stale' }
    }
    if (!this.autoRestartEnabled()) return { ok: false, reason: 'auto restart is disabled' }
    if (this.cooldownUntil > at) return { ok: false, reason: 'cooldown is active' }
    if (!this.supported) return { ok: false, reason: this.platformReason ?? 'unsupported platform' }
    if (!this.capability.ok) return { ok: false, reason: this.capability.reason ?? 'helper capability check has not passed' }
    if (this.machine.episodeId !== null && this.canceledEpisodeId === this.machine.episodeId) {
      return { ok: false, reason: 'canceled by the user' }
    }
    const gate = this.restartGate()
    if (!gate.allowed && gate.code !== 'gate.disabled') {
      return { ok: false, reason: `restart gate blocked: ${gate.code}` }
    }
    return { ok: true }
  }

  async performHandoff(pendingToken) {
    const episodeId = this.machine.episodeId
    this.setAction('handoff', 'action.handoff')
    this.notice('restart.attempt', this.pressureParams(this.lastSample), 'critical')
    await this.noteEvent('restart-attempt', {
      restart: { attempted: true, ok: null, phase: 'preparing' },
      idle: this.lastActivity?.idle ?? null,
    })
    this.handoffActive = true
    let failureReason = null
    try {
      const prepared = await this.handoff.prepare({
        trigger: {
          episodeId,
          pressure: this.machine.snapshot(this.now()),
          idle: this.lastActivity?.idle ?? null,
        },
      })
      if (prepared.ok !== true) {
        failureReason = prepared.reason ?? 'handoff preparation failed'
        await this.failHandoff(failureReason, episodeId)
        return
      }
      const verified = await this.handoff.waitForVerified()
      if (this.cancelRequested) {
        await this.handoff.abort('user canceled')
        this.cancelRequested = false
        this.pending = null
        this.setAction('observing', 'action.canceled.user')
        return
      }
      if (this.pending === null || this.pending !== pendingToken || this.machine.episodeId !== episodeId) {
        await this.handoff.abort('handoff was superseded')
        return
      }
      if (verified.status !== 'verified') {
        failureReason = verified.value?.reason ?? verified.error ?? 'the helper did not verify the target'
        await this.handoff.abort(failureReason)
        await this.failHandoff(failureReason, episodeId)
        return
      }
      const fresh = await this.checkActivity()
      this.lastActivity = fresh
      if (!fresh.idle) {
        await this.handoff.abort('activity started before handoff')
        this.pending.phase = 'waiting'
        this.pending.idleStreak = 0
        this.pending.graceUntil = 0
        this.setAction('waiting', 'action.waiting')
        this.notice('action.confirmationCanceled', { reason: fresh.reason }, 'warn')
        return
      }
      if (this.cancelRequested || this.pending === null || this.pending !== pendingToken) {
        await this.handoff.abort('canceled before handoff')
        this.cancelRequested = false
        return
      }
      const preconditions = this.handoffPreconditions()
      if (!preconditions.ok) {
        await this.handoff.abort(preconditions.reason)
        this.pending = null
        this.setAction(this.cooldownUntil > this.now() ? 'cooldown' : 'observing', null, preconditions.reason)
        this.notice('action.canceled.recovered', { state: this.machine.state, reason: preconditions.reason }, 'info')
        return
      }

      const until = this.now() + this.thresholds.cooldownMs
      await this.store.setCooldown({ until, at: this.now(), episodeId })
      this.cooldownUntil = until
      this.attemptedEpisodeId = episodeId
      this.pending = null
      await this.handoff.writeGo()
      const frozen = await this.handoff.waitForFrozen()
      if (frozen.status !== 'frozen') {
        failureReason = frozen.value?.reason ?? frozen.error ?? 'the helper did not freeze the Electron main process'
        await this.handoff.abort(failureReason)
        await this.failHandoff(failureReason, episodeId, { cooldownAlreadySet: true })
        return
      }
      this.handoffStarted = true
      this.setAction('handoff', 'action.handoff')
      this.notice('restart.handoff', this.pressureParams(this.lastSample), 'critical')
      await this.noteEvent('restart-handoff', {
        restart: { attempted: true, ok: null, phase: 'handoff', cooldownUntil: this.cooldownUntil },
      })
      this.scheduleDisconnect()
    } catch (error) {
      failureReason = safeErrorMessage(error)
      await this.handoff.abort(failureReason).catch(() => {})
      await this.failHandoff(failureReason, episodeId)
    } finally {
      this.handoffActive = false
    }
  }

  scheduleDisconnect() {
    if (this.disconnectScheduled) return
    this.disconnectScheduled = true
    this.connectTimer = (this.deps.setTimeout ?? setTimeout)(() => {
      try {
        if (this.processRef.connected !== false && typeof this.processRef.disconnect === 'function') {
          this.processRef.disconnect()
        }
      } catch (error) {
        this.setError('disconnect', safeErrorMessage(error))
      }
    }, 150)
    this.connectTimer.unref?.()
  }

  async failHandoff(reason, episodeId, { cooldownAlreadySet = false } = {}) {
    await this.handoff.abort(reason).catch(() => {})
    if (!cooldownAlreadySet && this.cooldownUntil <= this.now()) {
      const until = this.now() + this.thresholds.cooldownMs
      this.cooldownUntil = until
      await this.store.setCooldown({ until, at: this.now(), episodeId }).catch((error) => {
        this.setError('store', safeErrorMessage(error))
      })
    }
    if (episodeId !== null) this.attemptedEpisodeId = episodeId
    this.pending = null
    this.setError('handoff', reason)
    this.notice('restart.failed', { reason }, 'error')
    await this.noteEvent('restart-failed', {
      restart: { attempted: true, ok: false, reason, cooldownUntil: this.cooldownUntil },
    })
    this.setAction(this.cooldownUntil > this.now() ? 'cooldown' : 'observing', null, reason)
  }

  async noteEvent(kind, extra = {}) {
    const event = {
      version: 1,
      kind,
      at: this.now(),
      pressure: this.machine.snapshot(this.now()),
      idle: extra.idle ?? this.lastActivity?.idle ?? null,
      action: this.action.state,
      restart: extra.restart ?? null,
      detail: extra.detail ?? null,
      collectorError: this.collector?.state?.().lastError ?? null,
      cooldownUntil: this.cooldownUntil,
      capability: { ok: this.capability.ok, state: this.capability.state, reason: this.capability.reason },
      error: this.lastError?.message ?? null,
    }
    this.store?.recordEvent(event).catch((error) => this.setError('store', safeErrorMessage(error)))
    try {
      this.trend?.recordEvent(kind, event.at)
    } catch (error) {
      this.setError('trend', safeErrorMessage(error))
    }
    return event
  }

  syncAction() {
    if (this.pending !== null) {
      if (this.action.state !== 'waiting' && this.action.state !== 'confirming' && this.action.state !== 'handoff') {
        this.setAction(this.pending.phase === 'confirming' ? 'confirming' : 'waiting')
      }
      return
    }
    if (this.handoffStarted) {
      this.setAction('handoff', 'action.handoff')
      return
    }
    if (this.cooldownUntil > this.now() && (this.machine.state === 'critical' || this.machine.state === 'warning')) {
      this.setAction('cooldown', 'action.cooldown')
      return
    }
    this.setAction('observing', 'action.observing')
  }

  runCapability(reason = 'manual') {
    if (this.capabilityRun !== null) return this.capabilityRun
    const previous = this.capability
    this.capability = { state: 'checking', ok: false, reason: previous.reason ?? null, checkedAt: previous.checkedAt ?? null }
    const check = this.deps.capabilityCheck ?? ((options) => this.handoff.checkCapability(options))
    this.capabilityRun = (async () => {
      let result
      try {
        result = await check({ timeoutMs: 15000 })
      } catch (error) {
        result = { ok: false, reason: safeErrorMessage(error), checkedAt: this.now() }
      }
      if (this.disposed) return result
      this.capability = {
        state: result.ok === true ? 'ok' : 'unavailable',
        ok: result.ok === true,
        reason: result.ok === true ? null : (result.reason ?? 'capability check failed'),
        checkedAt: result.checkedAt ?? this.now(),
        helperPid: result.helperPid ?? null,
        mainPid: result.mainPid ?? null,
        inJob: result.inJob === true,
        escape: result.escape ?? null,
        reasonCode: reason,
      }
      this.capability.hint = this.capabilityHint(this.capability)
      if (this.capability.ok && Number.isFinite(result.mainPid)) this.mainPid = result.mainPid
      this.store?.writeCapability(this.capability).catch(() => {})
      if (this.capability.ok) {
        if (previous.state === 'unavailable') this.notice('capability.available', {}, 'info')
      } else {
        if (previous.state !== 'unavailable') this.notice('capability.unavailable', { reason: this.capability.reason }, 'error')
        this.setError('capability', this.capability.reason)
      }
      if (this.capability.ok && this.autoRestartEnabled()) {
        this.tick().catch(() => {})
      }
      return result
    })().finally(() => {
      this.capabilityRun = null
    })
    return this.capabilityRun
  }

  onConfigUpdate(paths) {
    if (this.disposed) return
    const changed = Array.isArray(paths) ? paths : []
    const touches = (key) =>
      changed.some((path) => (Array.isArray(path) ? path.includes(key) : path === key || (typeof path === 'string' && path.includes(key))))
    const thresholdChanged = [
      'warningPct',
      'criticalPct',
      'criticalAvailMb',
      'confirmSamples',
      'cooldownMinutes',
      'restartGatePct',
      'residentGrowMb',
    ].some(touches)
    if (thresholdChanged) {
      const next = resolveThresholds(this.rawConfig)
      this.thresholds = next
      this.machine.setThresholds(next)
      this.notice('settings.thresholds', { ...next }, 'info')
      this.tick().catch(() => {})
    }
    if (touches('resumeAfterCrash')) {
      const resumeEnabled = this.resumeEnabled()
      this.resume?.setEnabled(resumeEnabled)
      if (resumeEnabled) this.startResumeScheduler()
      else this.stopResumeScheduler()
      this.notice('settings.resume', { enabled: resumeEnabled }, 'info')
    }
    const pluginKeys = ['pluginMemory', 'pluginSampling', 'pluginSampleMinutes', 'pluginSampleSeconds', 'pluginLeakMb']
    if (pluginKeys.some(touches)) {
      const next = readPluginConfig(this.rawConfig)
      if (this.disposed) return
      if (this.pluginMemory !== null) {
        this.pluginMemory.reconfigure(next).catch((error) => this.setError('plugins', safeErrorMessage(error)))
      } else if (next.pluginMemory) {
        this.startPluginMemory().catch((error) => this.setError('plugins', safeErrorMessage(error)))
      }
      this.notice('settings.plugins', { enabled: next.pluginMemory, sampling: next.pluginSampling }, 'info')
    }
    if (touches('incidentSnapshot')) {
      this.notice('settings.incidentSnapshot', { enabled: this.incidentCaptureEnabled() }, 'info')
    }
    if (touches('orphanScan')) {
      if (this.orphanAutoScanEnabled()) this.scheduleOrphanScan()
      else this.clearOrphanScan()
      this.notice('settings.orphanScan', { enabled: this.orphanAutoScanEnabled() }, 'info')
    }
    if (touches('pressureBackoff')) {
      this.applyPressureBackoff()
      this.notice('settings.pressureBackoff', { enabled: this.pressureBackoffEnabled() }, 'info')
    }
    if (!touches('autoRestart')) {
      this.syncAction()
      return
    }
    const enabled = this.autoRestartEnabled()
    if (!enabled) {
      const hadPending = this.pending !== null
      this.pending = null
      if (this.handoffActive && !this.handoffStarted) this.cancelRequested = true
      if (hadPending) this.notice('action.canceled.disabled', {}, 'info')
      this.notice('settings.autoRestart', { enabled: false }, 'info')
    } else {
      this.notice('settings.autoRestart', { enabled: true }, 'info')
      if (!this.capability.ok) this.runCapability('enabled').catch(() => {})
      this.tick().catch(() => {})
    }
    this.syncAction()
  }

  async cancel() {
    if (this.disposed) return { ok: false, code: 'disposed', error: 'runtime is disposed' }
    if (this.handoffStarted) {
      return { ok: false, code: 'handoff-in-progress', error: 'the restart handoff has already started' }
    }
    if (this.pending === null) {
      return { ok: true, canceled: false }
    }
    this.canceledEpisodeId = this.pending.episodeId
    this.pending = null
    this.cancelRequested = this.handoffActive
    if (this.handoffActive && typeof this.handoff?.abort === 'function') {
      await this.handoff.abort('canceled by the user').catch(() => {})
    }
    this.notice('action.canceled.user', {}, 'info')
    this.syncAction()
    return { ok: true, canceled: true }
  }

  killRunJson() {
    return this.deps.runJson ?? ((options) => import('./ps.js').then((ps) => ps.runPowerShellJson(options)))
  }

  async sampleAttributionNow(memberLimit = ATTRIBUTION_GROUP_MEMBER_LIMIT) {
    const probe = this.deps.attributionProbe
    const result = probe
      ? await probe({
          hostPid: this.processRef.pid,
          mainPid: this.mainPid ?? 0,
          topN: ATTRIBUTION_TOP_N,
          groupTopN: ATTRIBUTION_GROUP_TOP_N,
          memberLimit,
        })
      : await sampleAttribution({
          scriptPath: join(resourcesDir, 'top.ps1'),
          hostPid: this.processRef.pid,
          mainPid: this.mainPid ?? 0,
          topN: ATTRIBUTION_TOP_N,
          groupTopN: ATTRIBUTION_GROUP_TOP_N,
          memberLimit,
          env: this.env,
          spawnProcess: this.deps.spawnProcess,
          timeoutMs: this.deps.probeTimeoutMs,
          now: this.now,
        })
    // sampleAttribution already normalizes; running it through normalizeAttribution
    // again drops the flat dshBytes field and marks the sample as failed.
    if (result !== null && typeof result === 'object' && ('sharePct' in result || 'dshBytes' in result)) {
      return result
    }
    return normalizeAttribution(result, {
      at: this.now(),
      topN: ATTRIBUTION_TOP_N,
      groupTopN: ATTRIBUTION_GROUP_TOP_N,
      memberLimit,
    })
  }

  /**
   * Kill every process of one program from a freshly sampled attribution list.
   * A direct `node.exe` or `chrome.exe` snapshot can hold dozens of pids, so the
   * probe runs again with a much higher member cap instead of trusting the
   * display list, which keeps only the top few per program.
   */
  async killProcessGroup(name) {
    if (this.platform !== 'win32') {
      return { ok: false, code: 'unsupported-platform', error: 'process kill needs Windows' }
    }
    let sample
    try {
      sample = await this.sampleAttributionNow(ATTRIBUTION_KILL_MEMBER_LIMIT)
    } catch (error) {
      return { ok: false, code: 'no-attribution', error: safeErrorMessage(error) }
    }
    const target = guardKillGroup(findKillGroup(sample, name, this.now()), { hostPid: this.processRef.pid })
    if (target.ok !== true) return target
    const plan = JSON.stringify(target.members.map((member) => ({ pid: member.pid, name: target.name })))
    let probe
    try {
      probe = await this.killRunJson()({
        script: join(resourcesDir, 'kill-group.ps1'),
        args: ['-PlanJson', plan],
        timeoutMs: 60000,
      })
    } catch (error) {
      const message = safeErrorMessage(error)
      this.setError('kill', message)
      this.notice('process.kill.failed', { message }, 'error')
      return { ok: false, code: 'kill-failed', error: message }
    }
    const value = probe?.ok === true && probe.value !== null && typeof probe.value === 'object' ? probe.value : null
    if (value === null || value.ok !== true) {
      const message = value === null ? (probe?.error ?? 'kill helper returned no result') : 'no process was ended'
      this.setError('kill', message)
      this.notice('process.kill.failed', { message }, 'error')
      return { ok: false, code: 'kill-failed', error: message, ...(value ?? {}) }
    }
    const killed = Number.isFinite(value.killed) ? value.killed : target.members.length
    this.notice(
      'process.killGroup',
      { name: target.name, killed, mb: Math.max(0, Math.round(target.bytes / (1024 * 1024))) },
      'warn',
    )
    this.refreshAttribution().catch(() => {})
    return {
      ok: true,
      name: target.name,
      killed,
      skipped: Number.isFinite(value.skipped) ? value.skipped : 0,
      failed: Number.isFinite(value.failed) ? value.failed : 0,
    }
  }

  /**
   * Kill one third-party process the panel is currently showing. The pid has to
   * resolve inside the latest attribution sample, and the helper re-checks the
   * image name right before killing so a recycled pid cannot be hit.
   */
  async killProcess(pid) {
    if (this.platform !== 'win32') {
      return { ok: false, code: 'unsupported-platform', error: 'process kill needs Windows' }
    }
    const target = guardKillTarget(findKillTarget(this.attribution, pid, this.now()), {
      hostPid: this.processRef.pid,
    })
    if (target.ok !== true) return target
    const runJson = this.killRunJson()
    let probe
    try {
      probe = await runJson({
        script: join(resourcesDir, 'kill.ps1'),
        args: ['-TargetPid', String(target.pid), '-ExpectedName', target.name],
        timeoutMs: 15000,
      })
    } catch (error) {
      const message = safeErrorMessage(error)
      this.setError('kill', message)
      this.notice('process.kill.failed', { message }, 'error')
      return { ok: false, code: 'kill-failed', error: message }
    }
    const value = probe?.ok === true && probe.value !== null && typeof probe.value === 'object' ? probe.value : null
    if (value === null || value.ok !== true) {
      const code = typeof value?.code === 'string' ? value.code : 'kill-failed'
      const message = value === null ? (probe?.error ?? 'kill helper returned no result') : code
      this.setError('kill', message)
      this.notice('process.kill.failed', { message }, 'error')
      return { ok: false, code, error: message }
    }
    this.notice(
      'process.kill',
      { name: target.name, pid: target.pid, mb: Math.max(0, Math.round((target.bytes ?? 0) / (1024 * 1024))) },
      'warn',
    )
    this.refreshAttribution().catch(() => {})
    return { ok: true, pid: target.pid, name: target.name }
  }

  status() {
    const at = this.now()
    const pressure = this.machine.snapshot(at)
    const collectorState = this.collector?.state?.() ?? {
      running: false,
      pid: null,
      restarts: 0,
      lastSampleAt: null,
      lastError: null,
      lastExit: null,
    }
    const stale =
      this.lastSample === null || !Number.isFinite(this.lastSample.ts) || at - this.lastSample.ts > STALE_AFTER_MS
    const elapsed = collectorState.lastSampleAt === null ? null : Math.max(0, at - collectorState.lastSampleAt)
    const blackbox = this.blackbox?.status?.() ?? null
    const heap = this.heapWatch?.status?.(at) ?? null
    let crashItems = attachCrashTrail(
      (this.crashHistory?.items ?? []).slice(0, HISTORY_STATUS_ITEMS),
      blackbox?.previous ?? null,
    )
    for (const archive of blackbox?.archives ?? []) crashItems = attachCrashTrail(crashItems, archive)
    crashItems = crashItems.map((item) => item.trail ? { ...item, oom: classifyCrashTrail(item.trail) } : item)
    const snapshot = {
      ok: true,
      sessionId: this.sessionId,
      plugin: {
        name: PACKAGE_NAME,
        version: this.version,
        startedAt: this.startedAt,
        hostPid: this.processRef.pid,
        hostRss: this.processRef.memoryUsage?.().rss ?? null,
      },
      platform: {
        supported: this.supported,
        platform: this.platform,
        arch: this.arch,
        reason: this.platformReason,
      },
      autoRestart: {
        enabled: this.autoRestartEnabled(),
        capability: { ...this.capability },
      },
      config: configSnapshot(this.rawConfig, this.thresholds),
      plugins: this.pluginStatus(),
      backoff: {
        enabled: this.pressureBackoffEnabled(),
        active: this.pressurePaused,
        state: this.machine.state,
        since: this.pressurePausedSince,
      },
      incidents: this.incidents.slice(-INCIDENT_STATUS_ITEMS).map((entry) => ({
        id: entry.id,
        at: entry.at,
        from: entry.from,
        to: entry.to,
        episodeId: entry.episodeId,
        pct: entry.pct,
        used: entry.used,
        limit: entry.limit,
        available: entry.available,
        attributionState: entry.attributionState,
        attribution:
          entry.attribution === null || typeof entry.attribution !== 'object'
            ? null
            : {
                at: entry.attribution.at,
                ageMs: entry.attribution.ageMs,
                sharePct: entry.attribution.sharePct,
                dshBytes: entry.attribution.dshBytes,
                dshCount: entry.attribution.dshCount,
                groups: Array.isArray(entry.attribution.groups) ? entry.attribution.groups.slice(0, 5) : [],
              },
        attributionFilledAt: entry.attributionFilledAt ?? null,
      })),
      signals: this.signals?.snapshot?.() ?? null,
      blackbox,
      heap,
      hostGuard: { ...hostPressure((this.deps.memorySnapshot ?? memorySnapshot)(), hostGuardConfig(this.rawConfig)), blockedSteps: this.hostBlockedSteps },
      trend: this.trendStatus(at),
      gate: this.restartGate(),
      attribution:
        this.attribution === null
          ? { ok: false, at: null, error: 'not-sampled-yet', sharePct: null, dshBytes: null, top: [], groups: [] }
          : {
              ok: this.attribution.ok,
              at: this.attribution.at,
              sampledAt: this.attribution.sampledAt ?? null,
              ageMs: this.attribution.at === null ? null : Math.max(0, at - this.attribution.at),
              error: this.attribution.error ?? null,
              systemCommitUsed: this.attribution.systemCommitUsed,
              dshBytes: this.attribution.dshBytes,
              dshCount: this.attribution.dshCount,
              sharePct: this.attribution.sharePct,
              top: this.attribution.top,
              groups: this.attribution.groups ?? [],
            },
      orphans: {
        ok: this.orphans.ok === true,
        at: this.orphans.at ?? null,
        stale: this.orphans.at === null ? true : orphanScanStale(this.orphans, at),
        error: this.orphans.error ?? null,
        rootPath: this.orphans.rootPath ?? null,
        count: Array.isArray(this.orphans.items) ? this.orphans.items.length : 0,
        items: Array.isArray(this.orphans.items) ? this.orphans.items.slice(0, 20) : [],
        scanning: this.orphanRun !== null,
      },
      system:
        this.systemInfo === null
          ? { ok: false, error: 'not-sampled-yet', pagefiles: [], advice: [] }
          : { ...this.systemInfo },
      crashes:
        this.crashHistory === null
          ? { ok: false, error: 'not-sampled-yet', items: [] }
          : {
              ok: this.crashHistory.ok,
              at: this.crashHistory.at,
              error: this.crashHistory.error ?? null,
              days: this.crashHistory.days,
              logDir: this.crashHistory.logDir ?? null,
              crashCount: this.crashHistory.crashCount ?? 0,
              eventCount: this.crashHistory.eventCount ?? 0,
              faultCount: this.crashHistory.faultCount ?? 0,
              lastModule: this.crashHistory.lastModule ?? null,
              items: crashItems,
            },
      history: this.store?.historyItems(HISTORY_STATUS_ITEMS) ?? [],
      residents: {
        tracked: Object.keys(this.residentTracked).length,
        growMb: this.thresholds.residentGrowMb,
        windowMs: this.thresholds.residentWindowMs,
        alerts: this.residentAlerts.slice(-5).map((alert) => ({
          pid: alert.pid,
          name: alert.name,
          dsh: alert.dsh,
          bytes: alert.bytes,
          growthBytes: alert.growthBytes,
          spanMs: alert.spanMs,
          ageMin: alert.ageMin,
          exePath: alert.exePath,
          at: alert.at,
        })),
      },
      resume: this.resume?.state() ?? { enabled: false, scanning: false, lastScanAt: null, lastScan: null, ledger: [] },
      pressure: {
        ...pressure,
        stale,
        state: this.machine.state,
        sampleAgeMs: pressure.sampleAgeMs,
      },
      action: {
        state: this.action.state,
        since: this.action.since,
        code: this.action.code,
        detail: this.action.detail,
        cancelable: this.pending !== null && !this.handoffStarted,
        pendingSince: this.pending?.createdAt ?? null,
        idleChecks: this.pending?.idleStreak ?? 0,
        graceUntil: this.pending?.graceUntil || null,
        phase: this.pending?.phase ?? null,
      },
      cooldown: {
        active: this.cooldownUntil > at,
        until: this.cooldownUntil > 0 ? this.cooldownUntil : null,
        remainingMs: Math.max(0, this.cooldownUntil - at),
        lastAttemptAt: this.store?.state?.lastAttemptAt ?? null,
      },
      episode: {
        id: this.machine.episodeId,
        attempted: this.machine.episodeId !== null && this.attemptedEpisodeId === this.machine.episodeId,
        canceled: this.machine.episodeId !== null && this.canceledEpisodeId === this.machine.episodeId,
      },
      activity: this.lastActivity
        ? { ...this.lastActivity }
        : { idle: null, reason: 'not-checked', checkedAt: null },
      collector: {
        ...collectorState,
        stale,
        sampleAgeMs: elapsed,
        maxDeliveryLagMs: this.maxDeliveryLagMs,
        staleBlips: this.staleBlips,
      },
      lastError: this.lastError,
      lastEvent: this.store?.lastEvent ?? null,
      lastRestart: this.store?.lastRestart ?? null,
      notices: this.notices.slice(-20),
      nextCheckInMs: this.pending !== null ? Math.max(0, 1000 - (at - this.pending.lastCheckAt)) : null,
      handoff: { started: this.handoffStarted, active: this.handoffActive },
      renderer: this.rendererHeap.status(at),
      minidumps: this.crashpad === null ? { available: false, reason: 'not-scanned', dumps: [] } : { ...this.crashpad },
    }
    // Health and advice are derived from the snapshot above rather than from the
    // runtime fields again: recomputing them from a second read could report a
    // score whose components disagree with the numbers shown on the same card.
    snapshot.health = this.healthStatus(at, snapshot)
    snapshot.advice = this.adviceStatus(at, snapshot)
    return snapshot
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.stopHostAdmission()
    if (this.signals !== null) {
      const signals = this.signals
      this.signals = null
      try {
        signals.uninstall()
      } catch {}
    }
    if (this.pluginMemory !== null) {
      const memory = this.pluginMemory
      this.pluginMemory = null
      await memory.stop().catch(() => {})
    }
    this.stopResumeScheduler()
    this.clearStaleBlipNotice()
    this.clearOrphanScan()
    if (this.tickTimer !== null) {
      (this.deps.clearInterval ?? clearInterval)(this.tickTimer)
      this.tickTimer = null
    }
    if (this.connectTimer !== null) {
      (this.deps.clearTimeout ?? clearTimeout)(this.connectTimer)
      this.connectTimer = null
    }
    if (this.handoffActive && !this.handoffStarted && typeof this.handoff?.abort === 'function') {
      await this.handoff.abort('plugin disposed').catch(() => {})
    }
    if (this.collector !== null) {
      await this.collector.stop().catch(() => {})
    }
    if (this.blackbox !== null) {
      const blackbox = this.blackbox
      this.blackbox = null
      await blackbox.dispose().catch(() => {})
    }
    if (this.trend !== null) {
      const trend = this.trend
      this.trend = null
      await trend.dispose().catch(() => {})
    }
    this.bundle = null
    await this.store?.flush().catch(() => {})
  }
}
