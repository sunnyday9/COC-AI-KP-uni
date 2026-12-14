import { setTimeout as delay } from 'node:timers/promises'
import { Client, Pool, type PoolClient, type QueryConfig, type QueryResult, type QueryResultRow } from 'pg'
import { PG_POOL_MAX } from '../config.js'
import { logger } from '../utils/logging.js'
import { IncompatiblePostgresAccountSchemaError, initializePostgresAccounts } from './postgresAccountsSchema.js'

import { initializePostgresStories } from './postgresStoriesSchema.js'
import { initializePostgresStoryPreparation } from './postgresStoryPreparationSchema.js'

let pool: Pool | undefined
let poolClosing: Promise<void> | undefined
const activeClients = new Set<PoolClient>()
const connectingClients = new Set<Client | PoolClient>()
const clientErrorGuards = new WeakMap<Pick<Client, 'on' | 'off'>, () => void>()

/**
 * pg-pool detaches its idle client 'error' listener on checkout, and standalone
 * cancel clients have none, so tearing a socket down would crash with an
 * unhandled 'error' event. Keep a persistent no-op listener across checkout/teardown.
 */
function guardClientError(client: Pick<Client, 'on' | 'off'>): () => void {
  if (typeof client.on !== 'function' || typeof client.off !== 'function') return () => {}
  const ignore = () => {}
  client.on('error', ignore)
  return () => client.off('error', ignore)
}

export class PostgresOperationError extends Error {}

/** Keep connection details, row data, and SQL parameters out of app logs. */
export function postgresError(error: unknown): PostgresOperationError {
  const code = (error as { code?: unknown } | null)?.code
  const reason = typeof code === 'string' && /^[A-Z0-9]{5,20}$/.test(code) ? ` (${code})` : ''
  return new PostgresOperationError(`PostgreSQL operation failed${reason}`)
}

export function getPostgresPool(): Pool {
  if (!pool) {
    poolClosing = undefined
    class TrackedPoolClient extends Client {
      constructor(config?: ConstructorParameters<typeof Client>[0]) {
        super(config)
        connectingClients.add(this)
        const untrack = () => connectingClients.delete(this)
        this.once('connect', untrack)
        this.once('end', untrack)
      }

      override connect(): Promise<Client>
      override connect(callback: ((err: Error) => void) | ((err: null, c: Client) => void)): void
      override connect(
        callback?: ((err: Error) => void) | ((err: null, c: Client) => void),
      ): Promise<Client> | void {
        if (!callback) {
          return super.connect().then(
            (client) => {
              connectingClients.delete(this)
              return client
            },
            (error: unknown) => {
              connectingClients.delete(this)
              throw error
            },
          )
        }
        return super.connect((err?: Error) => {
          connectingClients.delete(this)
          if (err) {
            ;(callback as (err: Error) => void)(err)
            return
          }
          ;(callback as (err: null, c: Client) => void)(null, this)
        })
      }
    }
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: PG_POOL_MAX,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
      allowExitOnIdle: true,
      Client: TrackedPoolClient,
    })
    const untrackClient = (client: PoolClient) => {
      connectingClients.delete(client)
      activeClients.delete(client)
      clientErrorGuards.get(client)?.()
      clientErrorGuards.delete(client)
    }
    pool.on('connect', (client) => connectingClients.delete(client))
    pool.on('acquire', (client) => {
      connectingClients.delete(client)
      activeClients.add(client)
      if (!clientErrorGuards.has(client)) clientErrorGuards.set(client, guardClientError(client))
    })
    pool.on('release', (_err, client) => untrackClient(client))
    pool.on('remove', untrackClient)
    pool.on('error', (error) => logger.warn(postgresError(error).message))
  }
  return pool
}

async function waitForTimeout(target: Promise<void>, timeoutMs: number): Promise<boolean> {
  const timer = new AbortController()
  try {
    return await Promise.race([
      target.then(() => true),
      delay(timeoutMs, false, { signal: timer.signal }).catch(() => false),
    ])
  } finally {
    timer.abort()
  }
}

function destroyClientStream(client: unknown, reason: string): void {
  try {
    (client as { connection?: { stream?: { destroy(error?: Error): void } } })
      .connection?.stream?.destroy(new Error(reason))
  } catch {
    // Best-effort socket teardown; bounded waits avoid hanging process exit.
  }
}

async function cancelBackendPids(current: Pool, pids: readonly number[], timeoutMs: number): Promise<void> {
  const connectionString = current.options.connectionString ?? process.env.DATABASE_URL
  if (pids.length === 0 || !connectionString) return
  const boundedMs = Math.max(timeoutMs, 500)
  const cancel = new Client({
    connectionString,
    ssl: current.options.ssl,
    connectionTimeoutMillis: boundedMs,
    query_timeout: boundedMs,
    statement_timeout: boundedMs,
  })
  // Keep a persistent listener on this disposable client so mid-query or post-end socket drops never crash.
  guardClientError(cancel)
  let timedOut = false
  const runCancel = (async () => {
    try {
      await cancel.connect()
      if (timedOut) {
        destroyClientStream(cancel, 'PostgreSQL cancel timeout')
        return
      }
      await cancel.query('SELECT pg_cancel_backend(pid) FROM unnest($1::int[]) AS pid', [pids])
    } catch {
      // Callers bound shutdown waits or destroy hung client streams directly.
    } finally {
      if (!timedOut) await cancel.end().catch(() => {})
    }
  })()
  void runCancel.catch(() => {})
  if (!await waitForTimeout(runCancel, Math.max(timeoutMs, 1))) {
    timedOut = true
    destroyClientStream(cancel, 'PostgreSQL cancel timeout')
  }
}

async function connectWithSignal(current: Pool, signal: AbortSignal): Promise<PoolClient> {
  if (signal.aborted) throw new PostgresOperationError('PostgreSQL query aborted')
  const connecting = current.connect()
  let aborted = false
  return await new Promise<PoolClient>((resolve, reject) => {
    const onAbort = () => {
      aborted = true
      signal.removeEventListener('abort', onAbort)
      // Release once the pending checkout resolves so shutdown does not leak a live client.
      void connecting.then((client) => client.release(), () => {})
      reject(new PostgresOperationError('PostgreSQL query aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    connecting.then(
      (client) => {
        signal.removeEventListener('abort', onAbort)
        if (aborted) return
        if (signal.aborted) {
          // An abort that landed after the listener above could no longer observe it still owns this checkout.
          client.release()
          reject(new PostgresOperationError('PostgreSQL query aborted'))
          return
        }
        resolve(client)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (!aborted) reject(error)
      },
    )
  })
}

/** Run a query on the shared pool, cancelling its backend PID on AbortSignal instead of stranding a blocked lock wait. */
export async function queryPostgresWithSignal<T extends QueryResultRow = QueryResultRow>(
  config: string | QueryConfig,
  signal?: AbortSignal,
): Promise<QueryResult<T>> {
  const current = getPostgresPool()
  if (!signal) return await current.query<T>(config)
  const client = await connectWithSignal(current, signal)
  // The abort can land in the microtask turn between the checkout resolving and this
  // resume, after connectWithSignal() detached its listener: release before querying.
  if (signal.aborted) {
    client.release()
    throw new PostgresOperationError('PostgreSQL query aborted')
  }
  const unguardError = clientErrorGuards.has(client) ? undefined : guardClientError(client)
  let discard = false
  let finished = false
  const onAbort = () => {
    if (finished) return
    // Discard the physical session even if the query resolves before cancel arrives, so the same backend PID is never reused across requests.
    discard = true
    const pid = (client as { processID?: number | null }).processID
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      void cancelBackendPids(current, [pid], 500)
    }
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await client.query<T>(config)
  } finally {
    finished = true
    signal.removeEventListener('abort', onAbort)
    unguardError?.()
    client.release(discard)
  }
}

/** Close the pool cleanly, cancelling or tearing down any abandoned queries stuck past graceMs. */
export async function closePostgresPool(graceMs = 250): Promise<void> {
  const current = pool
  if (!current) return
  if (poolClosing) return await poolClosing
  poolClosing = (async () => {
    const ending = current.ending || current.ended ? Promise.resolve() : current.end().catch(() => {})
    if (await waitForTimeout(ending, graceMs)) {
      activeClients.clear()
      connectingClients.clear()
      return
    }
    const pids = [...activeClients]
      .map((client) => (client as { processID?: number | null }).processID)
      .filter((pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0)
    if (pids.length > 0) await cancelBackendPids(current, pids, graceMs)
    if (await waitForTimeout(ending, graceMs)) {
      activeClients.clear()
      connectingClients.clear()
      return
    }
    for (const client of new Set<Client | PoolClient>([...activeClients, ...connectingClients])) {
      // Forced stream teardown emits multiple 'error' events before socket close; keep a persistent guard in place.
      if (!clientErrorGuards.has(client)) clientErrorGuards.set(client, guardClientError(client))
      destroyClientStream(client, 'PostgreSQL pool shutdown timeout')
      if (!(client as { connection?: { stream?: unknown } }).connection?.stream) {
        void (client as { end?: () => Promise<void> }).end?.().catch(() => {})
      }
    }
    await waitForTimeout(ending, graceMs)
    activeClients.clear()
    connectingClients.clear()
  })()
  await poolClosing
}

/** The caller owns (and must dispose of) a supplied session client. */
export async function inPostgresTransaction<T>(run: (client: PoolClient) => Promise<T>, session?: PoolClient): Promise<T> {
  const client = session ?? await getPostgresPool().connect()
  const unguardError = clientErrorGuards.has(client) ? undefined : guardClientError(client)
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await run(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      discard = true
    }
    throw error
  } finally {
    unguardError?.()
    if (!session) client.release(discard)
  }
}

/** Gate concurrent gateway startup on the same transactional schema installation. */
export async function initializePostgres(enableStories = false, enablePreparation = false): Promise<void> {
  try {
    await inPostgresTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(17407, 111)')
      await initializePostgresAccounts(client)
      if (enableStories) await initializePostgresStories(client)
      if (enablePreparation) await initializePostgresStoryPreparation(client)
    })
  } catch (error) {
    if (error instanceof IncompatiblePostgresAccountSchemaError) throw error
    throw postgresError(error)
  }
}
