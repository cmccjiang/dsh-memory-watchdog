import { registerHooks } from 'node:module'

// Synthetic DSH services for plain Node tests. Never resolve or activate installed APIs.
export function schemaStub() {
  // Each fluent schema keeps its own default and returns the same chain object.
  const chain = (fields) => {
    const target = { fields, defaultValue: undefined }
    const proxy = new Proxy(target, {
      get(object, key) {
        if (key in object) return object[key]
        if (key === 'default') return (value) => { object.defaultValue = value; return proxy }
        return () => proxy
      },
    })
    return proxy
  }
  return new Proxy({}, { get: () => chain })
}

export async function importWithDshStubs(url, packages) {
  const key = Symbol.for('memory-watchdog.synthetic-dsh-packages')
  globalThis[key] = packages
  const source = `const packages = globalThis[Symbol.for('memory-watchdog.synthetic-dsh-packages')];
export async function importDshPackage(name) {
  if (!(name in packages)) throw new Error('Unexpected DSH dependency: ' + name);
  return packages[name];
}`
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './dsh-api.js' && context.parentURL === url.href) {
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  try {
    return await import(url.href)
  } finally {
    hooks.deregister()
    delete globalThis[key]
  }
}
