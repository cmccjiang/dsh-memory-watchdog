import { PLUGIN_LEAK_MB, PLUGIN_SAMPLE_MINUTES, PLUGIN_WINDOW_MS } from './constants.js'

export function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

export function readAutoRestart(rawConfig) {
  return unwrapVolatile(rawConfig?.autoRestart) === true
}

export function readResumeAfterCrash(rawConfig) {
  return unwrapVolatile(rawConfig?.resumeAfterCrash) === true
}

export function readIncidentSnapshot(rawConfig) {
  return unwrapVolatile(rawConfig?.incidentSnapshot) !== false
}

export function readOrphanScan(rawConfig) {
  return unwrapVolatile(rawConfig?.orphanScan) !== false
}

export function readPressureBackoff(rawConfig) {
  return unwrapVolatile(rawConfig?.pressureBackoff) !== false
}

export function readPluginConfig(rawConfig) {
  const number = (value, fallback) => {
    const unwrapped = unwrapVolatile(value)
    return typeof unwrapped === 'number' && Number.isFinite(unwrapped) ? unwrapped : fallback
  }
  return {
    pluginMemory: unwrapVolatile(rawConfig?.pluginMemory) !== false,
    pluginSampling: unwrapVolatile(rawConfig?.pluginSampling) === true,
    pluginSampleMinutes: number(rawConfig?.pluginSampleMinutes, PLUGIN_SAMPLE_MINUTES),
    pluginSampleSeconds: number(rawConfig?.pluginSampleSeconds, PLUGIN_WINDOW_MS / 1000),
    pluginLeakMb: number(rawConfig?.pluginLeakMb, PLUGIN_LEAK_MB),
  }
}

export function configSnapshot(rawConfig, thresholds = null) {
  return {
    autoRestart: readAutoRestart(rawConfig),
    resumeAfterCrash: readResumeAfterCrash(rawConfig),
    incidentSnapshot: readIncidentSnapshot(rawConfig),
    orphanScan: readOrphanScan(rawConfig),
    pressureBackoff: readPressureBackoff(rawConfig),
    hostHeapGuard: unwrapVolatile(rawConfig?.hostHeapGuard) !== false,
    hostHeapBudgetMb: unwrapVolatile(rawConfig?.hostHeapBudgetMb) ?? 1024,
    thresholds,
  }
}
