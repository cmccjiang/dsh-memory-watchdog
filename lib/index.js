import { importDshPackage } from './dsh-api.js'
const { default: z } = await importDshPackage('@deepseek-ai/schemastery')
import { GuardRuntime } from './runtime.js'
import { registerRoutes } from './routes.js'
import { PACKAGE_NAME, PLUGIN_SAMPLE_MINUTES, PLUGIN_WINDOW_MS } from './constants.js'
import { THRESHOLD_LIMITS } from './thresholds.js'

export const name = PACKAGE_NAME
export const inject = ['connection']

export const Config = z
  .object({
    hostHeapGuard: z.boolean().default(true).volatile().description('Pause new model steps when the Host reaches its conservative heap budget; existing session logs remain unchanged.'),
    hostHeapBudgetMb: z.number().min(256).max(8192).step(64).default(1024).volatile().description('Host admission budget in MiB, separate from the V8 heap limit; capped at 70% of that limit. Default 1024.'),
    warningPct: z
      .number()
      .min(THRESHOLD_LIMITS.warningPct.min)
      .max(THRESHOLD_LIMITS.warningPct.max)
      .step(THRESHOLD_LIMITS.warningPct.step)
      .default(THRESHOLD_LIMITS.warningPct.default)
      .volatile()
      .description('Commit charge percentage that raises a "warning". Default 80.'),
    criticalPct: z
      .number()
      .min(THRESHOLD_LIMITS.criticalPct.min)
      .max(THRESHOLD_LIMITS.criticalPct.max)
      .step(THRESHOLD_LIMITS.criticalPct.step)
      .default(THRESHOLD_LIMITS.criticalPct.default)
      .volatile()
      .description('Commit charge percentage that raises a "critical" alert. Default 90. Always kept above the warning threshold.'),
    criticalAvailMb: z
      .number()
      .min(THRESHOLD_LIMITS.criticalAvailMb.min)
      .max(THRESHOLD_LIMITS.criticalAvailMb.max)
      .step(THRESHOLD_LIMITS.criticalAvailMb.step)
      .default(THRESHOLD_LIMITS.criticalAvailMb.default)
      .volatile()
      .description('Free commit headroom (MiB) below which "critical" also fires. Default 2048.'),
    confirmSamples: z
      .number()
      .min(THRESHOLD_LIMITS.confirmSamples.min)
      .max(THRESHOLD_LIMITS.confirmSamples.max)
      .step(THRESHOLD_LIMITS.confirmSamples.step)
      .default(THRESHOLD_LIMITS.confirmSamples.default)
      .volatile()
      .description('Consecutive samples required before any pressure state change. Default 3.'),
    cooldownMinutes: z
      .number()
      .min(THRESHOLD_LIMITS.cooldownMinutes.min)
      .max(THRESHOLD_LIMITS.cooldownMinutes.max)
      .step(THRESHOLD_LIMITS.cooldownMinutes.step)
      .default(THRESHOLD_LIMITS.cooldownMinutes.default)
      .volatile()
      .description('Minimum minutes between restart attempts. Default 30.'),
    restartGatePct: z
      .number()
      .min(THRESHOLD_LIMITS.restartGatePct.min)
      .max(THRESHOLD_LIMITS.restartGatePct.max)
      .step(THRESHOLD_LIMITS.restartGatePct.step)
      .default(THRESHOLD_LIMITS.restartGatePct.default)
      .volatile()
      .description(
        'Restart only if the DSH process tree holds at least this share of commit charge. Default 20. Set 0 to disable the gate; if attribution is unavailable the gate fails closed.',
      ),
    residentGrowMb: z
      .number()
      .min(THRESHOLD_LIMITS.residentGrowMb.min)
      .max(THRESHOLD_LIMITS.residentGrowMb.max)
      .step(THRESHOLD_LIMITS.residentGrowMb.step)
      .default(THRESHOLD_LIMITS.residentGrowMb.default)
      .volatile()
      .description(
        'How many MiB a single non-trivial process (>= 1 GiB) has to add within 5 minutes before this plugin names it in a warning. Default 512. Warning only: this plugin never stops another program\'s process.',
      ),
    pluginMemory: z
      .boolean()
      .default(true)
      .volatile()
      .description(
        'On by default. Counts long-lived timers and event listeners per installed plugin so a handle leak is visible even without heap sampling.\n' +
          '• It only observes registrations made directly by plugin code; runtime-internal registrations are ignored.\n' +
          '• Turning it off removes every hook immediately.',
      ),
    pluginSampling: z
      .boolean()
      .default(false)
      .volatile()
      .description(
        'Off by default. When enabled, periodically samples the V8 heap and attributes allocations to the plugin package that made them.\n' +
          '• The first baseline sample runs about 45 seconds after start, then one window every configured interval.\n' +
          '• Uses the inspector sampling profiler; it does not stop the process and adds modest overhead while running.\n' +
          '• A sample window only sees objects allocated during that window, so pre-existing leaks show up as growth over several windows.',
      ),
    pluginSampleMinutes: z
      .number()
      .min(5)
      .max(120)
      .step(5)
      .default(PLUGIN_SAMPLE_MINUTES)
      .volatile()
      .description('Minutes between automatic plugin heap samples. Default 30.'),
    pluginSampleSeconds: z
      .number()
      .min(5)
      .max(120)
      .step(5)
      .default(PLUGIN_WINDOW_MS / 1000)
      .volatile()
      .description('Length of one plugin heap sample window in seconds. Default 5.'),
    pluginLeakMb: z
      .number()
      .min(8)
      .max(512)
      .step(4)
      .default(32)
      .volatile()
      .description(
        'Per-hour growth (MiB) that flags a plugin as a likely leak. Default 32. Grow beyond this and the card recommends reloading just that plugin.',
      ),
    incidentSnapshot: z
      .boolean()
      .default(true)
      .volatile()
      .description(
        'On by default. When commit pressure crosses into warning or critical, keeps the process attribution that was visible at that moment so the spike can still be explained later.\n' +
          '• The snapshot is written to $DSH_HOME/memory-watchdog/incidents.json (last 10) and is included in the diagnostics bundle.\n' +
          '• If the attribution sample is older than two minutes it is marked stale and refreshed once in the background.',
      ),
    orphanScan: z
      .boolean()
      .default(true)
      .volatile()
      .description(
        'On by default. Scans once after start for DSH processes left over from a previous run: same install root, not part of the current process tree, started before this Host, and whose parent chain ends at a dead pid.\n' +
          '• Detection is read-only; ending one always needs a click in the card and re-checks pid, image name, creation time and tree membership first.\n' +
          '• A second, still-running DSH instance is never listed because its parent chain is alive.',
      ),
    pressureBackoff: z
      .boolean()
      .default(true)
      .volatile()
      .description(
        'On by default. While commit pressure is critical, pauses automatic plugin heap sampling (and refuses manual heap sampling/snapshots) so the watchdog does not add its own memory pressure.\n' +
          '• One catch-up sample runs about a minute after pressure leaves critical.\n' +
          '• Detection, attribution and warnings keep running.',
      ),
    autoRestart: z
      .boolean()
      .default(false)
      .volatile()
      .description(        'Off by default. When enabled, restarts the ENTIRE DSH Desktop (the main process and all of its children), not just the UI.\n' +
          '• Restarting can discard unsent drafts.\n' +
          '• It triggers only when commit memory is critical, the configured number of consecutive samples confirm it, the restart gate passes, and the activity check reports idle.\n' +
          '• If the commit pressure comes from other software, restarting may not help.\n' +
          '• At most one restart per configured cooldown, and at most one attempt per critical episode.\n' +
          '• The Electron shell native quit confirmation is bypassed; profile and session data are still flushed by the Host graceful shutdown.',
      ),
    resumeAfterCrash: z
      .boolean()
      .default(false)
      .description(
        'Off by default. After DSH Desktop restarts, automatically continues sessions that were interrupted mid-turn (for example by a crash or after an automatic restart).\n' +
          '• Only turns marked "interrupted" are resumed; turns you canceled yourself are never resumed.\n' +
          '• Sessions idle for more than 20 seconds and interrupted within the last 12 hours are eligible.\n' +
          '• Each session is attempted at most twice per hour; every attempt is listed in the plugin card.\n' +
          '• Resumed turns run with the session\'s original tools and permissions.',
      ),
  })
  .description(
    'Windows commit-memory watchdog for DSH Desktop. Monitoring, attribution, crash history and warnings always run; automatic restart and crash-resume are opt-in.',
  )

export function apply(ctx, rawConfig, deps) {
  const runtime = new GuardRuntime({ ctx, rawConfig, deps })
  ctx.effect(
    () => {
      const unregister = registerRoutes(ctx, runtime)
      runtime.starting = runtime
        .start()
        .catch((error) => {
          runtime.setError('start', error instanceof Error ? error.message : String(error))
          try {
            ctx.logger?.warn?.('dsh-memory-watchdog: runtime failed to start', error)
          } catch {}
        })
      const off = ctx.on?.('loader/volatile-update', (paths) => runtime.onConfigUpdate(paths))
      return async () => {
        if (typeof off === 'function') off()
        unregister()
        await runtime.starting?.catch(() => {})
        await runtime.dispose()
      }
    },
    'dsh-memory-watchdog: runtime',
  )
  return runtime
}
