import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOM_WORKER_LEASE_MS } from '../config.js'
import { getPostgresPool, inPostgresTransaction, postgresError } from '../db/postgres.js'
import { CapacityError } from '../utils/errors.js'
import { logger } from '../utils/logging.js'
import { durableChatWindowMs } from '../../../shared/constants/chatRetryMachine.js'
import { claimNextRoomCommand, RoomLeaseLostError, RoomWorkerBusyError, type ClaimedRoomCommand } from './roomStorage.js'

/** Gateway transport wait for a room command. */
export const ROOM_RELAY_WAIT_MS = 2_500
// Sixteen independent admission locks preserve a 512-command total bound.
// Every command for one room uses the same partition.
const admissionMask = 15
const partitionLimit = 32
const commandBytes = 128 * 1024
const pollMs = 50
/** Renew a live claim at a quarter of the worker lease so one stalled attempt still recovers before expiry. */
const claimRenewMs = Math.max(250, Math.floor(ROOM_WORKER_LEASE_MS / 4))
/** Committed results survive this long so stage-two pollers can still read them. */
export const ROOM_RESULT_RETENTION_MS = 10_000
const unclaimedOrSettledClause =
  '(result IS NOT NULL OR claimed_by IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= clock_timestamp())'
const expiredUnclaimedClause = `expires_at <= clock_timestamp() AND ${unclaimedOrSettledClause}`
const maxConcurrentClaims = 8
let activeGatewayCalls = 0

export class RoomRelayUnavailable extends CapacityError {
  constructor() {
    super('Room worker unavailable. Retry the room operation.')
  }
}

/** The same active action id arrived with a different payload; nothing was committed twice. */
export class RoomActionConflictError extends CapacityError {
  readonly code = 'action_conflict'
  constructor() {
    super('此行动编号已用于另一条消息。')
  }
}

export async function initializeRoomMailbox(): Promise<void> {
  try {
    await inPostgresTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(17407, 121)')
      await client.query(
        'CREATE TABLE IF NOT EXISTS room_commands (' +
        ' sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,' +
        ' request_id UUID UNIQUE NOT NULL, room_id TEXT NOT NULL, user_id BIGINT NOT NULL,' +
        ' command JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL,' +
        ' claimed_by UUID, result JSONB);' +
        'ALTER TABLE room_commands ADD COLUMN IF NOT EXISTS presence_loss BOOLEAN NOT NULL DEFAULT false;' +
        'ALTER TABLE room_commands ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ;' +
        'ALTER TABLE room_commands ADD COLUMN IF NOT EXISTS action_id TEXT;' +
        'ALTER TABLE room_commands ADD COLUMN IF NOT EXISTS admission_partition SMALLINT GENERATED ALWAYS AS' +
        ' ((hashtextextended(room_id, 0) & ' + admissionMask + ')::smallint) STORED;' +
        'CREATE INDEX IF NOT EXISTS room_commands_partition_expiry ON room_commands (admission_partition, expires_at)' +
        ' WHERE NOT presence_loss;' +
        'CREATE UNIQUE INDEX IF NOT EXISTS room_commands_presence_loss ON room_commands (room_id, user_id) WHERE presence_loss;' +
        // One active slot per client action id: retries fold onto the committed row.
        'CREATE UNIQUE INDEX IF NOT EXISTS room_commands_active_action ON room_commands (room_id, user_id, action_id)' +
        ' WHERE NOT presence_loss AND action_id IS NOT NULL AND result IS NULL;' +
        'CREATE INDEX IF NOT EXISTS room_commands_by_room ON room_commands (room_id, sequence);' +
        'CREATE INDEX IF NOT EXISTS room_commands_expiry ON room_commands (expires_at)',
      )
    })
  } catch (error) {
    throw postgresError(error)
  }
}

type CommandResult = { ok: true; value: unknown } | { ok: false }
type ResultWaiter = (result: CommandResult | undefined) => void
const resultWaiters = new Map<string, Set<ResultWaiter>>()
let pollingResults = false

/**
 * One indexed result read per gateway tick, including during worker outages.
 * A finished row stays readable for its short retention window even after the
 * durable expiry, so a stage-two waiter never misses a late result.
 */
async function pollRoomCommandResults(): Promise<void> {
  pollingResults = true
  try {
    while (resultWaiters.size) {
      const requests = [...resultWaiters.entries()]
      try {
        const response = await getPostgresPool().query<{ request_id: string; result: CommandResult | null }>(
          'SELECT request_id, result FROM room_commands WHERE request_id = ANY($1::uuid[])' +
          ' AND (result IS NOT NULL OR expires_at > clock_timestamp() OR (claimed_by IS NOT NULL AND claim_expires_at > clock_timestamp()))',
          [requests.map(([requestId]) => requestId)],
        )
        const results = new Map(response.rows.map((row) => [row.request_id, row.result]))
        for (const [requestId, waiters] of requests) {
          if (!results.has(requestId)) {
            for (const settle of [...waiters]) {
              if (waiters.has(settle)) settle(undefined)
            }
            continue
          }
          const result = results.get(requestId)
          if (result === null || result === undefined) continue
          for (const settle of [...waiters]) {
            if (waiters.has(settle)) settle(result)
          }
        }
      } catch {
        for (const [, waiters] of requests) {
          for (const settle of [...waiters]) {
            if (waiters.has(settle)) settle(undefined)
          }
        }
      }
      if (resultWaiters.size) await delay(pollMs)
    }
  } finally {
    pollingResults = false
  }
}

/** Settles with a committed result, or rejects when the transport or retention window ends. */
export function awaitRoomCommandResult(requestId: string, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return Promise.reject(new RoomRelayUnavailable())
  return new Promise((resolve, reject) => {
    const settle: ResultWaiter = (result) => {
      const waiters = resultWaiters.get(requestId)
      waiters?.delete(settle)
      if (waiters && !waiters.size) resultWaiters.delete(requestId)
      signal.removeEventListener('abort', cancel)
      if (!signal.aborted && result?.ok) resolve(result.value)
      else reject(new RoomRelayUnavailable())
    }
    const cancel = () => settle(undefined)
    const waiters = resultWaiters.get(requestId) ?? new Set<ResultWaiter>()
    waiters.add(settle)
    resultWaiters.set(requestId, waiters)
    signal.addEventListener('abort', cancel, { once: true })
    if (!pollingResults) void pollRoomCommandResults()
  })
}

/** Include membership lookup and admission in the same transport deadline. */
export async function withRoomRelayDeadline<T>(
  caller: AbortSignal | undefined, run: (signal: AbortSignal, expiresAt: number, disarmDeadline: () => void) => Promise<T>,
  timeoutMs = ROOM_RELAY_WAIT_MS,
): Promise<T> {
  const expiresAt = Date.now() + timeoutMs
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  timer.unref?.()
  const disarm = () => clearTimeout(timer)
  const signal = caller ? AbortSignal.any([caller, timeout.signal]) : timeout.signal
  if (signal.aborted || activeGatewayCalls >= 128) {
    disarm()
    throw new RoomRelayUnavailable()
  }
  let abort = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new RoomRelayUnavailable())
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    activeGatewayCalls++
    const operation = Promise.resolve().then(() => run(signal, expiresAt, disarm))
      .finally(() => { activeGatewayCalls-- })
    return await Promise.race([operation, cancelled])
  } catch (error) {
    if (error instanceof RoomActionConflictError) throw error
    throw new RoomRelayUnavailable()
  } finally {
    disarm()
    signal.removeEventListener('abort', abort)
  }
}

export interface RelayPolicy {
  /** Client action identity; active retries fold onto one row instead of consuming slots. */
  actionId?: string
  /** Absolute row lifetime in ms. Defaults to the transport deadline. */
  commandTtlMs?: number
  /** Keep a committed row after the transport wait and report it as pending. */
  persistPastWait?: boolean
  /** How long the gateway waits before detaching a persistent command. */
  waitMs?: number
  /** Disarm the pre-commit admission deadline once the durable row commits. */
  disarmDeadline?: () => void
}

/** A committed command whose worker result the gateway still wants. */
export interface PendingRoomCommand {
  requestId: string
  expiresAt: number
}

export type RoomCommandReply =
  | { pending: false; value: unknown }
  | { pending: true; command: PendingRoomCommand }

/** A socket command that committed to the mailbox but outlived the gateway wait. */
export function isPendingRoomCommand(value: unknown): value is PendingRoomCommand {
  return typeof value === 'object' && value !== null &&
    typeof (value as PendingRoomCommand).requestId === 'string' &&
    Number.isFinite((value as PendingRoomCommand).expiresAt)
}

/** Row lifetime for a durable chat: cover the worker lease plus a recovery grace period. */
function durableCommandTtlMs(): number {
  return durableChatWindowMs(ROOM_WORKER_LEASE_MS)
}

async function settleDurableCommand(
  requestId: string, expiresAt: number, transport: AbortSignal, waitMs: number,
): Promise<RoomCommandReply> {
  const waitTimeout = new AbortController()
  const waiting = new AbortController()
  const cancel = () => waiting.abort()
  transport.addEventListener('abort', cancel, { once: true })
  if (transport.aborted) waiting.abort()
  const timer = setTimeout(() => {
    waitTimeout.abort()
    waiting.abort()
  }, waitMs)
  timer.unref?.()
  try {
    const value = await awaitRoomCommandResult(requestId, waiting.signal)
    return { pending: false, value }
  } catch {
    // Only the local wait timeout detaches a command the worker may still run.
    // A worker failure or a closed transport inside that wait must reach the
    // client now so it can retry instead of stalling for the whole window.
    if (waitTimeout.signal.aborted && !transport.aborted) {
      return { pending: true, command: { requestId, expiresAt } }
    }
    throw new RoomRelayUnavailable()
  } finally {
    clearTimeout(timer)
    transport.removeEventListener('abort', cancel)
  }
}

/**
 * Durable chat admission: one row per client action id, held long enough for a
 * worker behind a 15s lease (or a crash recovery) to claim and execute it.
 */
export function enqueueDurableRoomChat(
  roomId: string, userId: number, actionId: string, command: unknown, transport: AbortSignal, expiresAt: number,
  onEnqueued?: (expiresAt: number) => void, disarmDeadline?: () => void,
): Promise<RoomCommandReply> {
  return sendRoomCommand(roomId, userId, command, transport, expiresAt, onEnqueued, {
    actionId,
    commandTtlMs: durableCommandTtlMs(),
    persistPastWait: true,
    waitMs: ROOM_RELAY_WAIT_MS,
    disarmDeadline,
  })
}

/**
 * Commit one room command to the mailbox. A durable policy (`actionId` +
 * `persistPastWait`) returns `pending` when the transport wait expires instead
 * of deleting the row: the worker that recovers later still executes it.
 */
export async function sendRoomCommand(
  roomId: string, userId: number, command: unknown, transport: AbortSignal, expiresAt: number,
  onEnqueued?: (expiresAt: number) => void, policy: RelayPolicy = {},
): Promise<RoomCommandReply> {
  const raw = JSON.stringify(command)
  if (transport.aborted || Buffer.byteLength(raw) > commandBytes) throw new RoomRelayUnavailable()
  const requestId = randomUUID()
  const ttlMs = policy.commandTtlMs ?? Math.max(0, expiresAt - Date.now())
  const actionId = policy.actionId ?? null
  const pool = getPostgresPool()
  // Assigning a request ID before admission lets cancellation cover an INSERT
  // which was still waiting for a pool client when the transport closed.
  const committed = await inPostgresTransaction(async (client) => {
    await client.query("SET LOCAL lock_timeout = '500ms'")
    const { rows: [{ partition }] } = await client.query<{ partition: number }>(
      'SELECT partition, pg_advisory_xact_lock(17407, 1210 + partition)' +
      ' FROM (SELECT (hashtextextended($1, 0) & $2::bigint)::int AS partition) key',
      [roomId, admissionMask],
    )
    if (transport.aborted) return null
    await client.query(
      'DELETE FROM room_commands WHERE sequence IN (SELECT sequence FROM room_commands' +
      ' WHERE NOT presence_loss AND admission_partition = $1 AND ' + expiredUnclaimedClause +
      ' ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED)' +
      ' AND ' + expiredUnclaimedClause,
      [partition],
    )
    if (actionId !== null) {
      if (transport.aborted) return null
      // The 32-row expiry sweep above cannot be trusted to reach this action's
      // slot, and an expired unclaimed slot still collides with the active-action index.
      await client.query(
        'DELETE FROM room_commands WHERE NOT presence_loss AND room_id = $1 AND user_id = $2 AND action_id = $3' +
        ' AND result IS NULL AND expires_at <= clock_timestamp()' +
        ' AND (claimed_by IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= clock_timestamp())',
        [roomId, userId, actionId],
      )
      const folded = await client.query<{ request_id: string; same_payload: boolean }>(
        'UPDATE room_commands' +
        ' SET expires_at = CASE WHEN command = $5::jsonb' +
        " THEN GREATEST(expires_at, clock_timestamp() + $4 * interval '1 millisecond') ELSE expires_at END" +
        ' WHERE NOT presence_loss AND room_id = $1 AND user_id = $2 AND action_id = $3 AND result IS NULL' +
        ' RETURNING request_id, command = $5::jsonb AS same_payload',
        [roomId, userId, actionId, ttlMs, raw],
      )
      if (folded.rows[0]) return folded.rows[0]
    }
    const { rows: [{ total }] } = await client.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM room_commands' +
      ' WHERE NOT presence_loss AND result IS NULL AND admission_partition = $1 AND expires_at > clock_timestamp()', [partition],
    )
    if (total >= partitionLimit || transport.aborted) return null
    const inserted = await client.query<{ request_id: string; same_payload: boolean }>(
      'INSERT INTO room_commands (request_id, room_id, user_id, action_id, command, expires_at)' +
      " VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 millisecond')" +
      ' ON CONFLICT (room_id, user_id, action_id) WHERE NOT presence_loss AND action_id IS NOT NULL AND result IS NULL' +
      ' DO UPDATE SET expires_at = GREATEST(room_commands.expires_at, EXCLUDED.expires_at)' +
      ' RETURNING request_id, command = $5::jsonb AS same_payload',
      [requestId, roomId, userId, actionId, raw, ttlMs],
    )
    return inserted.rows[0] ?? null
  })
  try {
    if (!committed) throw new RoomRelayUnavailable()
    if (!committed.same_payload) throw new RoomActionConflictError()
    if (transport.aborted) throw new RoomRelayUnavailable()
    policy.disarmDeadline?.()
    const rowExpiresAt = Date.now() + ttlMs
    // inPostgresTransaction resolves only after COMMIT, so callers can safely
    // release ordered admission without allowing a successor to overtake it.
    try {
      onEnqueued?.(rowExpiresAt)
    } catch (error) {
      logger.warn('room command enqueue callback failed', { error: postgresError(error).message })
    }
    if (policy.persistPastWait) {
      return await settleDurableCommand(committed.request_id, rowExpiresAt, transport, policy.waitMs ?? ROOM_RELAY_WAIT_MS)
    }
    return { pending: false, value: await awaitRoomCommandResult(committed.request_id, transport) }
  } finally {
    // Short RPCs keep an actively claimed row until the worker finishes so a cancelled RPC cannot break room FIFO.
    if (!policy.persistPastWait && committed) {
      void pool.query(
        `DELETE FROM room_commands WHERE request_id = $1 AND ${unclaimedOrSettledClause}`,
        [requestId],
      ).catch((error) => logger.warn(postgresError(error).message))
    }
  }
}

/**
 * Hold a claimed row live while `execute` runs. Renewal stops before the caller
 * settles the claim, so a released row cannot be resurrected by a late timer.
 */
async function keepClaimAlive<T>(
  pool: ReturnType<typeof getPostgresPool>, workerId: string, requestId: string, execute: () => Promise<T>,
): Promise<T> {
  let executing = true
  let inFlightRenewal: Promise<unknown> | undefined
  const startRenewal = (allowImmediateRetry: boolean): void => {
    if (!executing || inFlightRenewal) return
    const startedAt = Date.now()
    let retryImmediately = false
    inFlightRenewal = pool.query(
      "UPDATE room_commands SET claim_expires_at = clock_timestamp() + $3 * interval '1 millisecond'" +
      ' WHERE request_id = $1 AND claimed_by = $2 AND result IS NULL AND claim_expires_at > clock_timestamp()',
      [requestId, workerId, ROOM_WORKER_LEASE_MS],
    ).then((updated) => {
      if (updated.rowCount === 0) {
        executing = false
        clearInterval(heartbeat)
      }
    }).catch(() => {
      // A slow failure (e.g. statement_timeout) can cross a skipped interval tick;
      // retry once immediately instead of sleeping until the lease deadline.
      retryImmediately = allowImmediateRetry && Date.now() - startedAt >= claimRenewMs
    }).finally(() => {
      inFlightRenewal = undefined
      if (retryImmediately && executing) startRenewal(false)
    })
  }
  const heartbeat = setInterval(() => startRenewal(true), claimRenewMs)
  heartbeat.unref?.()
  try {
    return await execute()
  } finally {
    executing = false
    clearInterval(heartbeat)
    await inFlightRenewal
  }
}

async function executeClaim(
  workerId: string, row: ClaimedRoomCommand, execute: (roomId: string, userId: number, command: unknown) => Promise<unknown>,
): Promise<void> {
  const pool = getPostgresPool()
  const live = await pool.query(
    'SELECT 1 FROM room_commands WHERE request_id = $1 AND claimed_by = $2 AND result IS NULL AND claim_expires_at > clock_timestamp()',
    [row.request_id, workerId],
  )
  if (!live.rowCount) return
  let result: CommandResult
  try {
    // The claim must outlive the execute call: the 2.5s sweep deletes rows whose
    // original expiry passed, and a slow turn would lose its result.
    result = {
      ok: true,
      value: await keepClaimAlive(pool, workerId, row.request_id, () => execute(row.room_id, row.user_id, row.command)),
    }
  } catch (error) {
    logger.warn('Relayed room command failed', { error: postgresError(error).message })
    if (row.presence_loss) return // A worker can reclaim the durable intent.
    if (error instanceof RoomLeaseLostError || (error instanceof RoomWorkerBusyError && row.action_id !== null)) {
      await pool.query(
        'UPDATE room_commands SET claimed_by = NULL, claim_expires_at = NULL' +
        ' WHERE request_id = $1 AND claimed_by = $2 AND result IS NULL',
        [row.request_id, workerId],
      )
      return
    }
    result = { ok: false }
  }
  if (row.presence_loss) {
    await pool.query('DELETE FROM room_commands WHERE request_id = $1 AND claimed_by = $2', [row.request_id, workerId])
    return
  }
  // Retention starts at completion. The live check above already fenced a
  // stale claim, so a worker that finishes after the row's original expiry
  // still publishes its result for stage-two pollers instead of dropping it.
  const published = await pool.query(
    "UPDATE room_commands SET result = $3, expires_at = clock_timestamp() + $4 * interval '1 millisecond'" +
    ' WHERE request_id = $1 AND claimed_by = $2',
    [row.request_id, workerId, JSON.stringify(result), ROOM_RESULT_RETENTION_MS],
  )
  if (published.rowCount === 0) {
    logger.warn('Relayed room command claim expired before result publication', { requestId: row.request_id })
  }
}

export interface RoomMailboxOptions {
  /** Stop claiming and drain in-flight commands when aborted (SIGTERM drain). */
  signal?: AbortSignal
  /** How long shutdown waits for active commands before releasing room leases. */
  drainMs?: number
}

export async function runRoomMailbox(
  workerId: string, execute: (roomId: string, userId: number, command: unknown) => Promise<unknown>,
  options: RoomMailboxOptions = {},
): Promise<void> {
  const active = new Set<string>()
  let activeClaims = 0
  let drainWaiters: (() => void)[] = []
  const finishClaim = () => {
    activeClaims--
    if (activeClaims > 0) return
    const waiters = drainWaiters
    drainWaiters = []
    for (const wake of waiters) wake()
  }
  let cleanAfter = 0
  for (;;) {
    if (options.signal?.aborted) break
    try {
      if (Date.now() >= cleanAfter) {
        await getPostgresPool().query(
          'DELETE FROM room_commands WHERE sequence IN (SELECT sequence FROM room_commands' +
          ' WHERE ' + expiredUnclaimedClause +
          ' ORDER BY expires_at LIMIT 512 FOR UPDATE SKIP LOCKED)' +
          ' AND ' + expiredUnclaimedClause,
        )
        cleanAfter = Date.now() + ROOM_RELAY_WAIT_MS
      }
      if (options.signal?.aborted) break
      const row = active.size < maxConcurrentClaims && await claimNextRoomCommand(workerId, active)
      if (row) {
        if (options.signal?.aborted) {
          await getPostgresPool().query(
            'UPDATE room_commands SET claimed_by = NULL, claim_expires_at = NULL' +
            ' WHERE request_id = $1 AND claimed_by = $2 AND result IS NULL',
            [row.request_id, workerId],
          ).catch((error) => logger.warn(postgresError(error).message))
          break
        }
        active.add(row.request_id)
        activeClaims++
        void executeClaim(workerId, row, execute)
          .catch((error) => logger.warn(postgresError(error).message))
          .finally(() => {
            active.delete(row.request_id)
            finishClaim()
          })
        continue
      }
    } catch (error) {
      logger.warn(postgresError(error).message)
    }
    await delay(pollMs, undefined, { signal: options.signal }).catch(() => {})
  }
  if (activeClaims === 0) return
  const drainTimeout = new AbortController()
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        drainWaiters.push(resolve)
        if (activeClaims === 0) resolve()
      }),
      delay(options.drainMs ?? 2_000, undefined, { signal: drainTimeout.signal, ref: false }).catch(() => {}),
    ])
  } finally {
    drainTimeout.abort()
  }
}
