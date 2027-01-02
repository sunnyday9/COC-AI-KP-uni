import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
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
      const client = Object.assign(new EventEmitter(), {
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
      }) as FakeClient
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

  it('rejects a checkout aborted in the microtask turn before the query is issued', async () => {
    const postgres = await import('./postgres.js') as typeof import('./postgres.js') & {
      queryPostgresWithSignal: (config: { text: string }, signal?: AbortSignal) => Promise<{ rows: unknown[] }>
      closePostgresPool: (graceMs?: number) => Promise<void>
    }
    const pool = postgres.getPostgresPool()
    const fakePool = pgState.lastPool
    if (!fakePool) throw new Error('expected the fake pool to be created')

    const ac = new AbortController()
    let acquired: FakeClient | undefined
    pool.once('acquire', (client) => {
      acquired = client as FakeClient
      // Mirrors the repro: the abort lands in the microtask turn between the
      // checkout resolving and queryPostgresWithSignal() resuming, after
      // connectWithSignal() has already detached its own abort listener.
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => ac.abort())))
    })

    const start = performance.now()
    const pending = postgres.queryPostgresWithSignal({ text: 'SELECT 1' }, ac.signal)
    const outcome = pending.then(
      () => 'resolved',
      (error: Error) => error,
    )
    const raced = await Promise.race([
      outcome,
      new Promise<'still_pending'>((resolve) => setTimeout(() => resolve('still_pending'), 200)),
    ])
    const elapsedMs = performance.now() - start

    expect(raced).toBeInstanceOf(postgres.PostgresOperationError)
    expect((raced as Error).message).toBe('PostgreSQL query aborted')
    expect(elapsedMs).toBeLessThan(200)
    expect(ac.signal.aborted).toBe(true)
    expect(acquired?.query).not.toHaveBeenCalled()
    expect(pgState.cancelCalls).toHaveLength(0)
    expect(fakePool.checkedOut.size).toBe(0)

    await postgres.closePostgresPool(50)
    expect(fakePool.ended).toBe(true)
  })
})

const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const POSTGRES_MODULE_URL = new URL('./postgres.ts', import.meta.url).href

const AUTH_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0])
const BACKEND_KEY_DATA = Buffer.from([0x4b, 0, 0, 0, 12, 0, 0, 48, 57, 0, 1, 9, 50])
const READY_IDLE = Buffer.from([0x5a, 0, 0, 0, 5, 0x49])
const COMMAND_COMPLETE_BEGIN = Buffer.from([0x43, 0, 0, 0, 10, 66, 69, 71, 73, 78, 0])
const READY_IN_TRANSACTION = Buffer.from([0x5a, 0, 0, 0, 5, 0x54])

type CancelBehavior = 'refuse' | 'dropMidQuery' | 'blackhole'

interface UnresponsivePostgres {
  connectionString: string
  getQueryBytes(): number
  close(): Promise<void>
}

interface ServerBehavior {
  answerBegin?: boolean
  cancelBehavior?: CancelBehavior
  dropSecondQuery?: boolean
  greetingDelayMs?: number
}

/**
 * Minimal PostgreSQL wire server: accepts one query connection, greets it, and
 * simulates hung queries, refused/dropped cancel connections, slow handshakes, or mid-query socket drops.
 */
async function startUnresponsivePostgres({
  answerBegin = false,
  cancelBehavior = 'refuse',
  dropSecondQuery = false,
  greetingDelayMs = 0,
}: ServerBehavior = {}): Promise<UnresponsivePostgres> {
  const sockets = new Set<net.Socket>()
  let connections = 0
  let queryBytes = 0
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    connections += 1
    if (connections > 1) {
      if (cancelBehavior === 'refuse') {
        socket.destroy()
        return
      }
      let cancelGreeted = false
      socket.on('data', () => {
        if (!cancelGreeted) {
          cancelGreeted = true
          socket.write(Buffer.concat([AUTH_OK, BACKEND_KEY_DATA, READY_IDLE]))
          return
        }
        if (cancelBehavior === 'dropMidQuery') setTimeout(() => socket.destroy(), 20)
      })
      return
    }
    let greeted = false
    let queriesSeen = 0
    socket.on('data', (chunk) => {
      if (!greeted) {
        greeted = true
        const sendHandshake = () => {
          if (!socket.destroyed) socket.write(Buffer.concat([AUTH_OK, BACKEND_KEY_DATA, READY_IDLE]))
        }
        if (greetingDelayMs > 0) setTimeout(sendHandshake, greetingDelayMs)
        else sendHandshake()
        return
      }
      queriesSeen += 1
      queryBytes += chunk.length
      if (answerBegin && queriesSeen === 1) {
        socket.write(Buffer.concat([COMMAND_COMPLETE_BEGIN, READY_IN_TRANSACTION]))
        return
      }
      if (dropSecondQuery && queriesSeen >= 2) {
        setTimeout(() => socket.destroy(), 20)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as net.AddressInfo
  return {
    connectionString: `postgresql://postgres:pw@127.0.0.1:${port}/testdb`,
    getQueryBytes: () => queryBytes,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

type TeardownMode = 'pool' | 'signal' | 'transaction' | 'checkout' | 'cancelDrop'

const TEARDOWN_SNIPPETS: Record<TeardownMode, string> = {
  pool: `const pending = getPostgresPool().query('SELECT 1').catch((error) => console.log('rejected:', error.message))`,
  signal: `const ac = new AbortController();
    const acquired = new Promise((resolve) => getPostgresPool().once('acquire', resolve));
    const pending = queryPostgresWithSignal('SELECT 1', ac.signal).catch((error) => console.log('rejected:', error.message));
    await acquired;
    await new Promise((resolve) => setImmediate(resolve));
    ac.abort();`,
  transaction: `const pending = inPostgresTransaction(async (client) => {
      await client.query('UPDATE rooms SET worker_id = NULL')
    }).catch((error) => console.log('rejected:', error.message))`,
  checkout: `const client = await getPostgresPool().connect();
    await client.query('BEGIN');
    const hold = setTimeout(() => { try { client.release(true) } catch {} }, 500);
    const pending = new Promise((resolve) => setTimeout(() => { clearTimeout(hold); console.log('rejected: checkout torn down'); resolve(undefined) }, 120))`,
  cancelDrop: `const pending = getPostgresPool().query('SELECT 1').catch((error) => console.log('rejected:', error.message))`,
}

interface TeardownRun {
  code: number | null
  stdout: string
  stderr: string
}

/** Run the teardown in a child process so real `pg` drives the wire server, not the module mock above. */
function runTeardown(mode: TeardownMode, connectionString: string): Promise<TeardownRun> {
  const script = `
    import { getPostgresPool, queryPostgresWithSignal, inPostgresTransaction, closePostgresPool } from ${JSON.stringify(POSTGRES_MODULE_URL)}
    getPostgresPool()
    ${TEARDOWN_SNIPPETS[mode]}
    setTimeout(async () => {
      await Promise.race([
        closePostgresPool(50),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('closePostgresPool hung')), 1_500)),
      ])
      await pending
      console.log('clean')
      // Drain one more turn so a late unhandled 'error' event still fails the run.
      setTimeout(() => process.exit(0), 100)
    }, 100)
  `
  return runChildScript(script, connectionString)
}

function runChildScript(script: string, connectionString: string): Promise<TeardownRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: SERVER_ROOT,
      env: { ...process.env, DATABASE_URL: connectionString, NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      resolve({ code, stdout, stderr })
    })
  })
}

describe('real pg pool teardown when the cancel connection is refused or dropped', () => {
  it.each<[string, TeardownMode, ServerBehavior, string]>([
    ['getPostgresPool().query()', 'pool', {}, 'rejected: PostgreSQL pool shutdown timeout'],
    ['queryPostgresWithSignal()', 'signal', { greetingDelayMs: 250 }, 'rejected: PostgreSQL pool shutdown timeout'],
    ['inPostgresTransaction()', 'transaction', { answerBegin: true }, 'rejected: PostgreSQL pool shutdown timeout'],
    ['getPostgresPool().connect()', 'checkout', { answerBegin: true }, 'rejected: checkout torn down'],
    ['cancelBackendPids() mid-query drop', 'cancelDrop', { cancelBehavior: 'dropMidQuery' }, 'rejected: PostgreSQL pool shutdown timeout'],
    ['cancelBackendPids() blackholed query', 'pool', { cancelBehavior: 'blackhole' }, 'rejected: PostgreSQL pool shutdown timeout'],
  ])('%s rejects cleanly instead of crashing on an unhandled error event', async (_label, mode, behavior, expected) => {
    const backend = await startUnresponsivePostgres(behavior)
    try {
      const run = await runTeardown(mode, backend.connectionString)

      expect(run.code, run.stderr).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain(expected)
      expect(run.stdout).toContain('clean')
      if (mode === 'signal') expect(backend.getQueryBytes()).toBeGreaterThan(0)
    } finally {
      await backend.close()
    }
  }, 60_000)

  it('guards raw pool.connect() clients against spontaneous mid-query socket drops', async () => {
    const backend = await startUnresponsivePostgres({ answerBegin: true, dropSecondQuery: true })
    try {
      const script = `
        import { getPostgresPool } from ${JSON.stringify(POSTGRES_MODULE_URL)}
        const client = await getPostgresPool().connect()
        let discard = false
        try {
          await client.query('BEGIN')
          await client.query('INSERT INTO story_catalog VALUES (1)')
        } catch (error) {
          discard = true
          console.log('rejected:', error.message)
        } finally {
          client.release(discard)
        }
        setTimeout(() => { console.log('clean'); process.exit(0) }, 100)
      `
      const run = await runChildScript(script, backend.connectionString)

      expect(run.code, run.stderr).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain('rejected: Connection terminated unexpectedly')
      expect(run.stdout).toContain('clean')
    } finally {
      await backend.close()
    }
  }, 60_000)

  it('tears down clients still mid-handshake instead of letting queries fire after closePostgresPool returns', async () => {
    const backend = await startUnresponsivePostgres({ greetingDelayMs: 250 })
    try {
      const script = `
        import { getPostgresPool, closePostgresPool } from ${JSON.stringify(POSTGRES_MODULE_URL)}
        const pool = getPostgresPool()
        const pending = pool.query('SELECT 1').catch((error) => error.message)
        await new Promise((resolve) => setTimeout(resolve, 30))
        await closePostgresPool(50)
        const afterClose = { ended: pool.ended, totalCount: pool.totalCount }
        await new Promise((resolve) => setTimeout(resolve, 300))
        const outcome = await Promise.race([
          pending,
          new Promise((resolve) => setTimeout(() => resolve('still pending'), 50)),
        ])
        console.log(JSON.stringify({ ...afterClose, outcome }))
        process.exit(0)
      `
      const run = await runChildScript(script, backend.connectionString)

      expect(run.code, run.stderr).toBe(0)
      expect(run.stderr).toBe('')
      expect(JSON.parse(run.stdout.trim())).toEqual({
        ended: true,
        totalCount: 0,
        outcome: 'PostgreSQL pool shutdown timeout',
      })
      expect(backend.getQueryBytes()).toBe(0)
    } finally {
      await backend.close()
    }
  }, 60_000)
})

describe('postgresRoomsSchema observer role check', () => {
  it('widens room_members role check to include observer with an idempotent pg_constraint upgrade block', async () => {
    const { installPostgresRoomSchema } = await import('./postgresRoomsSchema.js')
    const queries: string[] = []
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        return { rows: [] }
      }),
    }
    await installPostgresRoomSchema(client as never, false, false)
    const ddl = queries.join('\n')
    expect(ddl).toContain("CHECK (role IN ('owner', 'member', 'observer'))")
    expect(ddl).toContain('FROM pg_constraint con')
    expect(ddl).toContain('cardinality(con.conkey) = 1')
    expect(ddl).toContain("WHERE a.attname = 'role'")
    expect(ddl).toContain("ADD CONSTRAINT room_members_role_check CHECK (role IN ('owner', 'member', 'observer'))")
  })
})
