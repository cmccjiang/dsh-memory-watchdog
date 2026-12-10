import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// DSH's launcher resolves declared peer APIs from its installation, including
// for linked workspace bundles. Prefer that public runtime resolution route.
// Standalone integration tests do not run the launcher, so the version-pinned
// Desktop layout (or explicit tool environment) locates the installed APIs.
// Conditional exports can differ there; production identity is verified through
// the launcher's native ESM peer resolution, not the standalone fallback.
export function importDshPackage(specifier) {
  let resolved
  try {
    resolved = import.meta.resolve(specifier)
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    const configuredRoot = process.env.DSH_INSTALL_DIR
    const desktopResources = process.versions.electron
      ? (process.resourcesPath || join(dirname(process.execPath), 'resources'))
      : null
    const installRoot = typeof configuredRoot === 'string' && configuredRoot.length > 0
      ? configuredRoot
      : desktopResources && join(desktopResources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    if (!installRoot) throw error
    const dshRequire = createRequire(join(installRoot, 'package.json'))
    resolved = pathToFileURL(dshRequire.resolve(specifier)).href
  }
  return import(resolved)
}
