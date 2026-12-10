import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const results = JSON.parse((await readFile(process.argv[2] ?? join(root, 'artifacts/pack-result.json'), 'utf8')).replace(/^\uFEFF/u, ''))
assert.equal(results.length, 1)
const pack = results[0]
assert.equal(pack.name, manifest.name)
assert.equal(pack.version, manifest.version)
const names = pack.files.map(file => file.path)
assert.equal(new Set(names).size, names.length)
const expected = ['package.json', 'README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE.md', 'icon.svg', 'cordis.patch.yml']
async function visit(relative) {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), 'No symlink resources')
    const name = `${relative}/${entry.name}`
    if (entry.isDirectory()) await visit(name)
    else expected.push(name)
  }
}
for (const dir of ['lib', 'locale', 'docs']) await visit(dir)
assert.deepEqual([...names].sort(), [...expected].sort(), 'Packed file set must exactly match reviewed runtime/docs resources')
for (const name of names) {
  assert.ok(!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'))
  assert.ok(!/(?:^|\/)(?:tests|scripts|artifacts|node_modules|\.git|\.github|market|\.env[^/]*)\b|\.(?:log|tgz|zip|stdout|stderr|heapprofile|heapsnapshot|dmp)$/iu.test(name), `Excluded file: ${name}`)
}
for (const target of Object.values(manifest.exports)) if (!target.includes('*')) assert.ok(names.includes(target.replace(/^\.\//u, '')), `Missing export ${target}`)
assert.equal(manifest.engines.dsh, '0.2.2-rc.3')
assert.deepEqual(manifest.dsh.bundle.platforms, ['win32'])
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack']) assert.equal(manifest.scripts?.[hook], undefined)
assert.ok((await readFile(join(root, 'LICENSE'), 'utf8')).includes('Copyright (c) 2026 elegant01'))
console.log(JSON.stringify({ ok: true, name: pack.name, version: pack.version, fileCount: names.length, filename: pack.filename, integrity: pack.integrity }, null, 2))
