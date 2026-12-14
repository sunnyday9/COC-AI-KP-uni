import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeStream {
  destroyed: boolean
  destroy: ReturnType<typeof vi.fn>
}

interface FakeClient {
  processID: number | null
  connection: { stream: FakeStream }
  query: ReturnType<typeof vi.fn>
  release: (discard?: unknown) => void
}

interface FakePoolHandle {
  ending: boolean
  ended: boolean
  checkedOut: Set<FakeClient>
  destroyedStreams: number
  acquireCount: number
}

const pgState = vi.hoisted(() => ({
  cancelFails: false,
  cancelCalls: [] as { sql: string; values: unknown[] | undefined }[],
  onCancelPid: undefined as ((pid: number) => void) | undefined,
  lastPool: undefined as FakePoolHandle | undefined,
}))

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events')

  class FakePool extends EventEmitter implements FakePoolHandle {
    options: Record<string, unknown>
    ending = false
    ended = false
    checkedOut = new Set<FakeClient>()
    destroyedStreams = 0
    acquireCount = 0
    private endResolvers: Array<() => void> = []
    private pendingQueries = new Map<number, { reject: (err: Error) => void }>()

    constructor(options: Record<string, unknown>) {
      super()
      this.options = options
      pgState.lastPool = this
      pgState.onCancelPid = (pid) => {
        const pending = this.pendingQueries.get(pid)
        if (pending) {
          this.pendingQueries.delete(pid)
          const err = Object.assign(new Error('canceling statement due to user request'), { code: '57014' })
          pending.reject(err)
        }
      }
    }

    emitEndIfDrained(): void {
      if (this.ending && this.checkedOut.size === 0 && !this.ended) {
        this.ended = true
        for (const resolve of this.endResolvers.splice(0)) resolve()
      }
    }

    async connect(): Promise<FakeClient> {
      if (this.ending) throw new Error('Cannot use a pool after calling end on the pool')
      const pid = 4300 + (++this.acquireCount)
      const stream: FakeStream = {
        destroyed: false,
        destroy: vi.fn((err?: Error) => {
          stream.destroyed = true
          this.destroyedStreams += 1
          const pending = this.pendingQueries.get(pid)
          if (pending) {
            this.pendingQueries.delete(pid)
            pending.reject(err ?? new Error('stream destroyed'))
          }
          if (this.checkedOut.has(client)) client.release(true)
        }),
      }
      const client: FakeClient = {
        processID: pid,
        connection: { stream },
        query: vi.fn(async () => {
          return await new Promise((_resolve, reject) => {
            this.pendingQueries.set(pid, { reject })
          })
        }),
        release: (discard?: unknown) => {
          if (!this.checkedOut.has(client)) return
          this.checkedOut.delete(client)
          this.emit('release', discard instanceof Error ? discard : undefined, client)
          if (discard) this.emit('remove', client)
          this.emitEndIfDrained()
        },
      }
      this.checkedOut.add(client)
      this.emit('connect', client)
      this.emit('acquire', client)
      return client
    }

    async query(config: unknown): Promise<{ rows: unknown[] }> {
      const client = await this.connect()
      try {
        return await (client.query as (c: unknown) => Promise<{ rows: unknown[] }>)(config)
      } catch (err) {
        client.release(err)
        throw err
      }
    }

    async end(): Promise<void> {
      if (this.ending) throw new Error('Called end on pool more than once')
      this.ending = true
      if (this.checkedOut.size === 0) {
        this.ended = true
        return
      }
      await new Promise<void>((resolve) => {
        this.endResolvers.push(resolve)
      })
    }
  }

  class FakePgClient {
    async connect(): Promise<this> {
      if (pgState.cancelFails) throw new Error('cancel connection refused')
      return this
    }

    async query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }> {
      pgState.cancelCalls.push({ sql, values })
      const pids = Array.isArray(values?.[0]) ? (values[0] as number[]) : []
      for (const pid of pids) pgState.onCancelPid?.(pid)
      return { rows: [] }
    }

    async end(): Promise<void> {}
  }

  return { Pool: FakePool, Client: FakePgClient }
})

describe('postgres pool shutdown and cancellable queries', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('DATABASE_URL', 'postgresql://aikp:test@127.0.0.1:5432/aikp_test')
    pgState.cancelFails = false
    pgState.cancelCalls = []
    pgState.onCancelPid = undefined
    pgState.lastPool = undefined
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('cancels blocked backend queries via pg_cancel_backend and closes the pool promptly', async () => {
    const postgres = await import('./postgres.js') as typeof import('./postgres.js') & {
      closePostgresPool: (graceMs?: number) => Promise<void>
    }
    const pool = postgres.getPostgresPool()
    const stuck = pool.query('UPDATE rooms SET worker_id = $1', ['w1']).catch((err: unknown) => err)

    const start = performance.now()
    await postgres.closePostgresPool(25)
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(200)
    expect(pgState.cancelCalls).toEqual([
      {
        sql: expect.stringContaining('pg_cancel_backend'),
        values: [[4301]],
      },
    ])
    expect(pgState.lastPool?.ended).toBe(true)
    expect(await stuck).toBeInstanceOf(Error)
  })

  it('destroys lingering checked-out client streams if backend cancellation fails', async () => {
    pgState.cancelFails = true
    const postgres = await import('./postgres.js') as typeof import('./postgres.js') & {
      closePostgresPool: (graceMs?: number) => Promise<void>
    }
    const pool = postgres.getPostgresPool()
    const stuck = pool.query('UPDATE rooms SET worker_id = $1', ['w1']).catch((err: unknown) => err)

    const start = performance.now()
    await postgres.closePostgresPool(25)
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(200)
    expect(pgState.cancelCalls).toHaveLength(0)
    expect(pgState.lastPool?.destroyedStreams).toBe(1)
    expect(pgState.lastPool?.ended).toBe(true)
    expect(await stuck).toBeInstanceOf(Error)
  })

  it('cancels and discards a queryPostgresWithSignal client when AbortSignal fires mid-query', async () => {
    const postgres = await import('./postgres.js') as typeof import('./postgres.js') & {
      queryPostgresWithSignal: (config: { text: string; values?: unknown[] }, signal?: AbortSignal) => Promise<{ rows: unknown[] }>
    }
    const removeSpy = vi.fn()
    postgres.getPostgresPool().on('remove', removeSpy)

    const ac = new AbortController()
    const pending = postgres.queryPostgresWithSignal({ text: 'UPDATE rooms SET worker_id = $1', values: ['w1'] }, ac.signal)
    await new Promise((resolve) => setTimeout(resolve, 10))
    ac.abort()

    await expect(pending).rejects.toMatchObject({ code: '57014' })
    expect(pgState.cancelCalls).toEqual([
      {
        sql: expect.stringContaining('pg_cancel_backend'),
        values: [[4301]],
      },
    ])
    expect(removeSpy).toHaveBeenCalledTimes(1)
  })
})
