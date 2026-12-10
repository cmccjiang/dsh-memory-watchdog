import v8 from 'node:v8'
import { importDshPackage } from './dsh-api.js'
import { createSessionLoadPolicy, SESSION_LOAD_DEFAULTS } from './session-load-policy.js'

const [{ default: z }, { default: SessionPersistence }, Jsonl] = await Promise.all([
  importDshPackage('@deepseek-ai/schemastery'),
  importDshPackage('@deepseek-ai/dsh-session-persistence'),
  importDshPackage('@deepseek-ai/dsh-session-persistence-jsonl'),
])

export const name = 'memory-guarded-session-persistence-jsonl'
export const inject = []

export const Config = z.object({
  root: z.string().required(),
  compression: Jsonl.JsonlCompressionSchema,
  listConcurrency: z.natural().min(1).default(3),
  coldLogMaxMb: z.number().min(1).default(SESSION_LOAD_DEFAULTS.coldLogMaxMb),
  hostHeapBudgetMb: z.number().min(1).default(SESSION_LOAD_DEFAULTS.hostHeapBudgetMb),
  coldLogExpansionFactor: z.number().min(1).default(SESSION_LOAD_DEFAULTS.coldLogExpansionFactor),
  coldLoadReserveMb: z.number().min(1).default(SESSION_LOAD_DEFAULTS.coldLoadReserveMb),
})

/** Public persistence facade. No backend fields, maps, handles or results are patched/shared. */
export class GuardedSessionPersistence extends SessionPersistence {
  constructor(ctx, backend, policy) {
    super(ctx)
    this.backend = backend
    this.policy = policy
    this.pendingCreated = new Map()
  }

  async preflight(id, signal) {
    const owner = this.pendingCreated.get(id)
    const snapshot = await this.backend.stat(id, { signal })
    signal?.throwIfAborted()
    // Preserve the backend's own not-found behavior rather than classifying absence as unknown size.
    if (snapshot === undefined) return
    const pending = owner !== undefined && this.pendingCreated.get(id) === owner
    // Empty appends and read-handle closes do not materialize a newly created log.
    // Only a physical size from the backend ends its owned-empty exemption.
    if (pending && Number.isSafeInteger(snapshot.sizeBytes) && snapshot.sizeBytes >= 0) {
      this.pendingCreated.delete(id)
    }
    return this.policy.check(snapshot, { sessionId: id, pending })
  }

  async create(header, options) {
    const handle = await this.backend.create(header, options)
    this.pendingCreated.set(handle.id, handle)
    return this.wrapHandle(handle, handle)
  }

  open(id, access, options) {
    return this.policy.run(async () => {
      await this.preflight(id, options?.signal)
      const handle = await this.backend.open(id, access, options)
      return this.wrapHandle(handle)
    }, { signal: options?.signal })
  }

  stat(...args) { return this.backend.stat(...args) }
  list(...args) { return this.backend.list(...args) }
  flush(...args) { return this.backend.flush(...args) }

  wrapHandle(raw, pendingOwner = null) {
    const service = this
    let closed = false
    let closePromise
    const facade = {
      get id() { return raw.id },
      get header() { return raw.header },
      get inheritedEventCount() { return raw.inheritedEventCount },
      get access() { return raw.access },
      read(offset, length, options) {
        if (closed) return raw.read(offset, length, options)
        return service.policy.run(async () => {
          if (closed) return raw.read(offset, length, options)
          await service.preflight(raw.id, options?.signal)
          // close/abort/error precedence remains the backend's after admission.
          return raw.read(offset, length, options)
        }, { signal: options?.signal })
      },
      append(...args) { return raw.append(...args) },
      flush(...args) { return raw.flush(...args) },
      close() {
        closed = true
        closePromise ??= raw.close().finally(() => {
          if (pendingOwner !== null && service.pendingCreated.get(raw.id) === pendingOwner) {
            service.pendingCreated.delete(raw.id)
          }
        })
        return closePromise
      },
      [Symbol.asyncDispose]() { return facade.close() },
    }
    return facade
  }
}

/** Mount the official backend in an isolated service realm and expose only its public facade. */
export async function apply(ctx, config) {
  const policy = createSessionLoadPolicy(config, {
    readMemory: () => ({
      heapUsed: process.memoryUsage().heapUsed,
      heapSizeLimit: v8.getHeapStatistics().heap_size_limit,
    }),
  })
  const backendConfig = { root: config.root }
  if (config.compression !== undefined) backendConfig.compression = config.compression
  if (config.listConcurrency !== undefined) backendConfig.listConcurrency = config.listConcurrency
  const isolated = ctx.isolate('sessionPersistence')
  let backendFiber
  // Reverse disposal order: reject queued reads and await active decoding, then stop the backend.
  // Yielding the exact child disposer also makes Cordis's nested effect owner join it correctly.
  ctx.effect(function* () {
    backendFiber = isolated.plugin(Jsonl, backendConfig)
    yield backendFiber.dispose
    yield () => policy.closeAndDrain()
  }, 'memoryGuard.sessionPersistence.resources')
  await backendFiber.await()
  const backend = isolated.get('sessionPersistence')
  if (!backend) throw new Error('Official JSONL persistence backend did not activate')
  new GuardedSessionPersistence(ctx, backend, policy)
}
