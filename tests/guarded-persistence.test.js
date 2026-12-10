import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionLoadPolicy } from '../lib/session-load-policy.js'
import { importWithDshStubs, schemaStub } from './helpers/synthetic-dsh.js'

const { GuardedSessionPersistence } = await importWithDshStubs(new URL('../lib/guarded-persistence.js', import.meta.url), {
  '@deepseek-ai/schemastery': { default: schemaStub() },
  '@deepseek-ai/dsh-session-persistence': { default: class SyntheticSessionPersistence {} },
  '@deepseek-ai/dsh-session-persistence-jsonl': { JsonlCompressionSchema: {} },
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t) {
  const records = new Map()
  const handles = []
  const backend = {
    async create(header) {
      const record = { header, events: [], sizeBytes: undefined }
      records.set(header.id, record)
      return handle(header.id, 'write', record)
    },
    async stat(id) {
      const record = records.get(id)
      return record && { sizeBytes: record.sizeBytes }
    },
    async open(id, access) { return handle(id, access, records.get(id)) },
  }
  function handle(id, access, record) {
    let closed = false
    const raw = {
      id, access, header: record.header,
      closeGate: null,
      async read() {
        if (closed) throw new Error('closed')
        return { events: record.events.slice() }
      },
      async append(events) {
        if (events.length > 0) {
          record.events.push(...events)
          record.sizeBytes = record.events.length * 100
        }
      },
      async flush() {},
      async close() {
        closed = true
        if (raw.closeGate) await raw.closeGate.promise
      },
    }
    handles.push(raw)
    return raw
  }
  const policy = createSessionLoadPolicy({}, { readMemory: () => ({ heapUsed: 100 * 1024 ** 2, heapSizeLimit: 4192 * 1024 ** 2 }) })
  t.after(() => policy.closeAndDrain())
  return { storage: new GuardedSessionPersistence({}, backend, policy), records, handles, backend }
}

test('closing a reader preserves the creator-owned empty-log exemption', async (t) => {
  const { storage, handles } = fixture(t)
  const writer = await storage.create({ id: 'created' })
  const reader = await storage.open('created', 'read')
  assert.deepEqual((await reader.read()).events, [])
  await reader.close()
  assert.equal(storage.pendingCreated.get('created'), handles[0])
  assert.deepEqual((await writer.read()).events, [])
  await writer.close()
  assert.equal(storage.pendingCreated.has('created'), false)
  await assert.rejects(storage.open('created', 'read'), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
})

test('empty append and no-op flush keep an unmaterialized newly created log readable', async (t) => {
  const { storage } = fixture(t)
  const writer = await storage.create({ id: 'empty' })
  await writer.append([])
  await writer.flush()
  assert.deepEqual((await writer.read()).events, [])
  assert.equal(storage.pendingCreated.has('empty'), true)
  await writer.close()
})

test('physical materialization ends the exemption and later unknown size fails closed', async (t) => {
  const { storage, records } = fixture(t)
  const writer = await storage.create({ id: 'materialized' })
  await writer.append([{ type: 'synthetic' }])
  await writer.flush()
  assert.equal((await writer.read()).events.length, 1)
  assert.equal(storage.pendingCreated.has('materialized'), false)
  records.get('materialized').sizeBytes = undefined
  await assert.rejects(writer.read(), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
  await writer.close()
})

test('an unknown existing log never receives the new-creation exemption', async (t) => {
  const { storage, records } = fixture(t)
  records.set('existing', { header: { id: 'existing' }, events: [], sizeBytes: undefined })
  await assert.rejects(storage.open('existing', 'read'), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
})

test('invalid physical sizes fail closed even while the creator still owns the log', async (t) => {
  const { storage, records } = fixture(t)
  const writer = await storage.create({ id: 'invalid' })
  for (const sizeBytes of [NaN, Infinity, -1, 0.5]) {
    records.get('invalid').sizeBytes = sizeBytes
    await assert.rejects(writer.read(), { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
    assert.equal(storage.pendingCreated.has('invalid'), true)
  }
  await writer.close()
})

test('an old creator close cannot erase the identity of a recreated log', async (t) => {
  const { storage, handles } = fixture(t)
  const oldWriter = await storage.create({ id: 'recreated' })
  const gate = deferred()
  handles[0].closeGate = gate
  const closing = oldWriter.close()
  const newWriter = await storage.create({ id: 'recreated' })
  gate.resolve()
  await closing
  assert.equal(storage.pendingCreated.get('recreated'), handles[1])
  assert.deepEqual((await newWriter.read()).events, [])
  await newWriter.close()
})

test('an in-flight stat from an older creation cannot borrow the next creation exemption', async (t) => {
  const { storage, backend } = fixture(t)
  const oldWriter = await storage.create({ id: 'racing' })
  const gate = deferred()
  const originalStat = backend.stat
  backend.stat = async () => { await gate.promise; return { sizeBytes: undefined } }
  const preflight = storage.preflight('racing')
  const failure = assert.rejects(preflight, { code: 'SESSION_LOAD_SIZE_UNKNOWN' })
  await oldWriter.close()
  const newWriter = await storage.create({ id: 'racing' })
  gate.resolve()
  await failure
  backend.stat = originalStat
  assert.deepEqual((await newWriter.read()).events, [])
  await newWriter.close()
})
