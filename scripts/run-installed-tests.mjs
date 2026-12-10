import { spawnSync } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const executable = process.env.DSH_NODE_EXECUTABLE
const installDir = process.env.DSH_INSTALL_DIR
if (!executable || !installDir) throw new Error('Set DSH_NODE_EXECUTABLE to the matching ASAR-aware Electron and DSH_INSTALL_DIR to its installed @deepseek-ai/dsh package.')
if (!(await stat(executable)).isFile()) throw new Error('DSH_NODE_EXECUTABLE must be an existing executable file.')
const result = spawnSync(executable, ['--expose-internals', '--test', 'tests/*.test.js'], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_SESSION_LOAD_INTEGRATION: '1' },
  stdio: 'inherit',
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
