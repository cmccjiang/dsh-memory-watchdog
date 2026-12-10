import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@cmccjiang/dsh-memory-watchdog')
assert.equal(manifest.version, '0.11.1-preview.1')
assert.equal(manifest.engines.dsh, '0.2.2-rc.3')
assert.equal(manifest.engines.node, '>=24.0.0')
assert.equal(manifest.dsh.manifestVersion, 1)
assert.deepEqual(manifest.dsh.bundle.platforms, ['win32'])
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.equal(manifest.dsh.client.platform, 'web')
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack']) assert.equal(manifest.scripts?.[hook], undefined)
const files = []
async function visit(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), 'release files must not be symlinks')
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await visit(path)
    else if (/\.(?:m?js)$/u.test(entry.name)) files.push(path)
  }
}
for (const dir of ['lib', 'tests', 'scripts']) await visit(join(root, dir))
for (const path of files) {
  const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `syntax: ${relative(root, path)}`)
}
for (const language of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(join(root, 'locale', `${language}.json`), 'utf8'))
  assert.ok(locale.meta.title && locale.meta.description)
}
const svg = await readFile(join(root, 'icon.svg'), 'utf8')
assert.ok(svg.startsWith('<svg ') && Buffer.byteLength(svg) <= 256 * 1024)
assert.ok(!/<(?:script|foreignObject|image)\b|\bon\w+\s*=|(?:href|src)\s*=/iu.test(svg))
console.log(JSON.stringify({ ok: true, name: manifest.name, version: manifest.version, syntaxFiles: files.length, note: 'SVG shape/XML rendering is not proved by these text checks.' }, null, 2))
