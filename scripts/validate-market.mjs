import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) throw new Error('Set DSH_INSTALL_DIR and use the matching ASAR-aware installed runtime.')
const requireInstalled = createRequire(join(installDir, 'package.json'))
const { parseMarketIndex, marketInstallTarget } = await import(pathToFileURL(requireInstalled.resolve('@deepseek-ai/dsh-plugin-market-index')).href)
const indexUrl = process.argv[3] ?? 'https://raw.githubusercontent.com/cmccjiang/dsh-memory-watchdog/main/market/index.json'
const input = JSON.parse((await readFile(resolve(process.argv[2] ?? 'market/index.json'), 'utf8')).replace(/^\uFEFF/u, ''))
const index = parseMarketIndex(input, indexUrl)
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(index.plugins.length, 1)
const plugin = index.plugins[0]
assert.equal(plugin.name, manifest.name)
assert.equal(plugin.versions.length, 1)
const version = plugin.versions[0]
assert.equal(version.version, manifest.version)
assert.equal(version.engines.dsh, manifest.engines.dsh)
assert.equal(version.source.type, 'git')
assert.match(version.source.commit, /^[a-f0-9]{40}$/u)
assert.equal(version.source.url, 'https://github.com/cmccjiang/dsh-memory-watchdog.git')
assert.equal(plugin.icon, new URL('../icon.svg', indexUrl).href)
console.log(JSON.stringify({ ok: true, name: plugin.name, version: version.version, install: marketInstallTarget(plugin.name, version), icon: plugin.icon }, null, 2))
