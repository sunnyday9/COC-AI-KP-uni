/**
 * Room mailbox durability regressions (#126 P0).
 *
 * The gateway may stop waiting after `waitMs`, but a chat that already
 * committed to `room_commands` is durable: a worker that recovers later must
 * still claim and execute it, and a retry with the same action id must fold
 * onto that same slot instead of consuming another admission partition slot.
 *
 * Driven through the real mailbox against an in-memory PostgreSQL double so
 * the clock predicates and the partial active-action unique index stay
 * executable instead of being assertions about SQL text.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetMailboxDatabase, type MailboxDatabase } from './mailboxDatabase.js'
import {
  awaitRoomCommandResult, initializeRoomMailbox, RoomActionConflictError, RoomRelayUnavailable,
  runRoomMailbox, sendRoomCommand, withRoomRelayDeadline,
} from '../roomMailbox.js'
import { claimNextRoomCommand, RoomLeaseLostError, RoomWorkerBusyError, roomWorkerId } from '../roomStorage.js'

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  SHARED_ROOMS_ENABLED: true,
}))

vi.mock('../../db/postgres.js', async () => {
  const { getMailboxDatabase: database } = await import('./mailboxDatabase.js')
  return {
    getPostgresPool: () => database().pool,
    inPostgresTransaction: (run: (client: unknown) => Promise<unknown>) => run(database().pool),
    postgresError: (error: unknown) => error,
  }
})

const DURABLE_TTL_MS = 30_000

function durablePolicy(actionId: string, waitMs = 2_500): Record<string, unknown> {
  return { actionId, commandTtlMs: DURABLE_TTL_MS, persistPastWait: true, waitMs }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

function chat(content: string, actionId: string): { name: string; args: string[] } {
  return { name: 'chat', args: [content, actionId] }
}

/** Commit one durable chat row and let the gateway detach, returning its request id. */
async function enqueueDurableChat(
  db: MailboxDatabase, roomId: string, actionId: string, content: string,
): Promise<string> {
  const transport = new AbortController()
  const enqueued = deferred()
  const reply = sendRoomCommand(
    roomId, 7, chat(content, actionId), transport.signal, 2_500,
    () => enqueued.resolve(), durablePolicy(actionId),
  ).then((value) => value, (error: unknown) => error)
  await enqueued.promise
  transport.abort()
  await reply
  return db.rows.at(-1)!.request_id
}

/**
 * Keep the double's clock equal to the faked wall clock. Advancing fake timers
 * then drives the mailbox's 2.5s sweeps and the claim renewal together, without
 * any real 35s wait.
 */
function syncMailboxClock(db: MailboxDatabase): () => void {
  const timer = setInterval(() => { db.now = Date.now() }, 100)
  return () => clearInterval(timer)
}

/** Poll a synchronous predicate on the real event loop (fake timers freeze `Date`). */
async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  for (let attempt = 0; attempt < timeoutMs / 5; attempt++) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('timed out waiting for ' + label)
}

describe('durable room chat mailbox', () => {
  let db: MailboxDatabase

  beforeEach(() => {
    db = resetMailboxDatabase()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a committed chat claimable after the gateway wait expires', async () => {
    db.now = 1_000
    db.addRoom('room_a', { worker_expires_at: 15_000 })
    const transport = new AbortController()
    const enqueued = deferred()
    const reply = sendRoomCommand(
      'room_a', 7, chat('调查地窖', 'action-a'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-a', 10),
    ).then((value) => value, (error: unknown) => error)
    await enqueued.promise
    expect(db.rows).toHaveLength(1)

    // The gateway wait expires; a durable chat must not be deleted with it.
    const settled = await reply
    expect(settled).toMatchObject({ pending: true })
    transport.abort()

    // The room lease expires and a recovered worker claims the same row.
    db.now = 15_001
    const claimed = await claimNextRoomCommand('worker-recovered', new Set())
    expect(claimed).toMatchObject({ room_id: 'room_a', request_id: db.rows[0]?.request_id })
    expect(db.rows[0]?.expires_at).toBe(1_000 + DURABLE_TTL_MS)
  })

  it('deduplicates an active retry onto the same action slot and extends its hold', async () => {
    db.now = 0
    const first = new AbortController()
    const second = new AbortController()
    const firstEnqueued = deferred()
    const secondEnqueued = deferred()
    const firstReply = sendRoomCommand(
      'room_b', 7, chat('检查留声机', 'action-b'), first.signal, 2_500,
      () => firstEnqueued.resolve(), durablePolicy('action-b', 10),
    ).then((value) => value, (error: unknown) => error)
    await firstEnqueued.promise

    db.now = 1_000
    const secondReply = sendRoomCommand(
      'room_b', 7, chat('检查留声机', 'action-b'), second.signal, 2_500,
      () => secondEnqueued.resolve(), durablePolicy('action-b', 10),
    ).then((value) => value, (error: unknown) => error)
    await secondEnqueued.promise

    const active = db.rows.filter((row) => row.action_id === 'action-b')
    expect(active).toHaveLength(1)
    expect(active[0]?.expires_at).toBe(1_000 + DURABLE_TTL_MS)

    const [left, right] = await Promise.all([firstReply, secondReply])
    expect(left).toMatchObject({ pending: true })
    expect(right).toMatchObject({ pending: true })
    first.abort()
    second.abort()
  })

  it('rejects a different payload that reuses an active action id', async () => {
    db.now = 0
    db.addRoom('room_c')
    const first = new AbortController()
    const second = new AbortController()
    const firstEnqueued = deferred()
    const firstReply = sendRoomCommand(
      'room_c', 7, chat('第一次调查', 'action-c'), first.signal, 2_500,
      () => firstEnqueued.resolve(), durablePolicy('action-c'),
    ).then((value) => value, (error: unknown) => error)
    await firstEnqueued.promise

    const conflictReply = sendRoomCommand(
      'room_c', 7, chat('另一条完全不同的消息', 'action-c'), second.signal, 2_500,
      undefined, durablePolicy('action-c'),
    ).then((value) => value, (error: unknown) => error)
    await db.waitForStatementCount('UPDATE room_commands SET expires_at = CASE WHEN', 2)
    second.abort()

    const conflict = await conflictReply
    expect(conflict).toMatchObject({ code: 'action_conflict' })

    // The original intent stays the only claimable row, so a worker commits once.
    const claimed = await claimNextRoomCommand('worker-c', new Set())
    expect(claimed?.command).toMatchObject({ args: ['第一次调查', 'action-c'] })
    expect(db.rows.filter((row) => row.action_id === 'action-c')).toHaveLength(1)

    first.abort()
    await firstReply
  })

  it('installs the active action dedupe index', async () => {
    await initializeRoomMailbox()
    const schema = db.ddl.join('\n')
    expect(schema).toContain('action_id TEXT')
    expect(schema).toContain('room_commands_active_action')
  })

  it('reclaims a claimed durable action once its claim and room lease expire', async () => {
    db.now = 1_000
    db.addRoom('room_reclaim', { worker_id: 'worker-a', worker_expires_at: 16_000 })
    const first = new AbortController()
    const firstEnqueued = deferred()
    const firstReply = sendRoomCommand(
      'room_reclaim', 7, chat('打开石门', 'action-reclaim-1'), first.signal, 2_500,
      () => firstEnqueued.resolve(), durablePolicy('action-reclaim-1'),
    ).then((value) => value, (error: unknown) => error)
    await firstEnqueued.promise
    const second = new AbortController()
    const secondEnqueued = deferred()
    const secondReply = sendRoomCommand(
      'room_reclaim', 7, chat('点亮提灯', 'action-reclaim-2'), second.signal, 2_500,
      () => secondEnqueued.resolve(), durablePolicy('action-reclaim-2'),
    ).then((value) => value, (error: unknown) => error)
    await secondEnqueued.promise

    expect(await claimNextRoomCommand('worker-a', new Set()))
      .toMatchObject({ room_id: 'room_reclaim', request_id: db.rows[0]?.request_id })
    // While the claim is live the wedged row fences every later command in the room.
    expect(await claimNextRoomCommand('worker-b', new Set())).toBeUndefined()

    // The claim (16s) and the room lease (16s) are both gone: the recovered worker
    // must take the wedged durable row first, which unblocks the room behind it.
    db.now = 16_001
    expect(await claimNextRoomCommand('worker-b', new Set()))
      .toMatchObject({ room_id: 'room_reclaim', request_id: db.rows[0]?.request_id })

    first.abort()
    second.abort()
    await Promise.all([firstReply, secondReply])
  })

  it('does not reclaim a durable action that already has a result', async () => {
    db.now = 0
    db.addRoom('room_finished', { worker_id: 'worker-a', worker_expires_at: 60_000 })
    const transport = new AbortController()
    const enqueued = deferred()
    const reply = sendRoomCommand(
      'room_finished', 7, chat('记录结果', 'action-finished'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-finished'),
    ).then((value) => value, (error: unknown) => error)
    await enqueued.promise
    transport.abort()
    await reply

    expect(await claimNextRoomCommand('worker-a', new Set())).toMatchObject({ room_id: 'room_finished' })
    db.rows[0]!.result = { ok: true, value: { status: 'pending', messageId: 'm_finished' } }
    db.rows[0]!.expires_at = 20_000
    // The claim window (15s) passed, but the finished row is still readable and
    // must not be executed a second time just because its claim lapsed.
    db.now = 16_000
    expect(await claimNextRoomCommand('worker-a', new Set())).toBeUndefined()
  })

  it('keeps a newer waiter on the same request when an older one aborts', async () => {
    db.now = 0
    db.addRoom('room_waiters')
    const transport = new AbortController()
    const enqueued = deferred()
    const reply = sendRoomCommand(
      'room_waiters', 7, chat('检查钟摆', 'action-waiters'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-waiters'),
    ).then((value) => value, (error: unknown) => error)
    await enqueued.promise
    transport.abort()
    await reply
    const requestId = db.rows[0]!.request_id

    const older = new AbortController()
    const newer = new AbortController()
    const olderResult = awaitRoomCommandResult(requestId, older.signal)
      .then(() => 'older-resolved', () => 'older-rejected')
    const newerResult = awaitRoomCommandResult(requestId, newer.signal)
      .then((value) => value, () => 'newer-rejected')
    older.abort()
    expect(await olderResult).toBe('older-rejected')

    db.rows[0]!.result = { ok: true, value: { status: 'pending', messageId: 'm_waiters' } }
    const settled = await Promise.race([newerResult, sleep(500).then(() => 'stranded')])
    expect(settled).toMatchObject({ status: 'pending', messageId: 'm_waiters' })
    newer.abort()
  })

  it('reports a fast worker failure instead of detaching it as pending', async () => {
    db.now = 0
    db.addRoom('room_fail')
    const transport = new AbortController()
    const enqueued = deferred()
    const outcome = sendRoomCommand(
      'room_fail', 7, chat('推门', 'action-fail'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-fail'),
    ).then((value) => ({ value }), (error: unknown) => ({ error }))
    await enqueued.promise

    // A worker that failed inside the gateway wait has already committed `{ ok: false }`.
    db.rows[0]!.result = { ok: false }
    const settled = await outcome
    expect('error' in settled).toBe(true)
    expect((settled as { error: unknown }).error).toBeInstanceOf(RoomRelayUnavailable)
  })

  it('propagates an action conflict through the gateway relay deadline', async () => {
    await expect(withRoomRelayDeadline(undefined, async () => {
      throw new RoomActionConflictError()
    })).rejects.toBeInstanceOf(RoomActionConflictError)
  })

  it('retains a result written after the original expiry for a slow worker', async () => {
    db.now = 1_000
    db.addRoom('room_slow', { worker_id: roomWorkerId, worker_expires_at: 60_000 })
    const transport = new AbortController()
    const enqueued = deferred()
    const abandoned = sendRoomCommand(
      'room_slow', 7, chat('翻阅档案', 'action-slow'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-slow'),
    ).then((value) => value, (error: unknown) => error)
    await enqueued.promise
    transport.abort()
    await abandoned
    // The claim starts before this expiry; execution finishes long after it.
    db.rows[0]!.expires_at = 6_000

    const executed = deferred()
    const mailbox = new AbortController()
    const running = runRoomMailbox(roomWorkerId, async () => {
      db.now = 31_000
      executed.resolve()
      return { status: 'pending', messageId: 'm_slow' }
    }, { signal: mailbox.signal, drainMs: 200 })
    await executed.promise
    await db.waitForStatementCount('UPDATE room_commands SET result', 1)
    mailbox.abort()
    await running

    expect(db.rows[0]).toMatchObject({
      result: { ok: true, value: { status: 'pending', messageId: 'm_slow' } },
      expires_at: 41_000,
    })
  })

  it('renews a live claim so an execute that outlives the row expiry still publishes its result', async () => {
    // A 35s turn overruns both the 15s claim and the 30s row TTL; the 2.5s
    // sweep must keep the row until the worker releases it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    db.now = Date.now()
    const stopClock = syncMailboxClock(db)
    const stop = new AbortController()
    const gate = deferred()
    let worker: Promise<void> | undefined
    let pending: Promise<unknown> | undefined
    try {
      const requestId = await enqueueDurableChat(db, 'room_slow_past_expiry', 'action-slow-past-expiry', '慢速调查')
      const row = db.rows[0]!
      let waiterSettled = false
      pending = awaitRoomCommandResult(requestId, new AbortController().signal).then(
        (value) => { waiterSettled = true; return value },
        (error: unknown) => { waiterSettled = true; throw error },
      )
      pending.catch(() => {})

      let executing = false
      worker = runRoomMailbox(roomWorkerId, async () => {
        executing = true
        await gate.promise
        return { status: 'pending', messageId: 'm_slow' }
      }, { signal: stop.signal, drainMs: 200 })
      await waitUntil(() => executing, 1_000, 'execute start')
      const sweepCount = () => db.statements.filter((sql) =>
        sql.startsWith('DELETE FROM room_commands WHERE sequence IN') && !sql.includes('admission_partition')).length
      const claimExpiry = row.claim_expires_at!
      expect(claimExpiry).not.toBeNull()

      for (let elapsed = 0; elapsed < 35_000; elapsed += 2_500) {
        const sweeps = sweepCount()
        await vi.advanceTimersByTimeAsync(2_500)
        db.now = Date.now()
        await waitUntil(() => sweepCount() > sweeps, 1_000, 'mailbox sweep')
      }

      expect(db.rows).toHaveLength(1)
      expect(row.claim_expires_at!).toBeGreaterThan(claimExpiry)
      expect(waiterSettled).toBe(false)

      gate.resolve()
      await db.waitForStatementCount('UPDATE room_commands SET result', 1)
      await expect(pending).resolves.toEqual({ status: 'pending', messageId: 'm_slow' })
      expect(row.result).toEqual({ ok: true, value: { status: 'pending', messageId: 'm_slow' } })
    } finally {
      gate.resolve()
      stop.abort()
      await worker
      stopClock()
      vi.useRealTimers()
    }
  })

  it('stops renewing and clears the claim when a slow execute reports RoomWorkerBusyError', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    db.now = Date.now()
    const stopClock = syncMailboxClock(db)
    const stop = new AbortController()
    const started = deferred()
    const gate = deferred()
    let worker: Promise<void> | undefined
    try {
      await enqueueDurableChat(db, 'room_slow_busy', 'action-slow-busy', '并发慢速检查')
      const row = db.rows[0]!
      worker = runRoomMailbox(roomWorkerId, async () => {
        started.resolve()
        await gate.promise
        throw new RoomWorkerBusyError()
      }, { signal: stop.signal, drainMs: 200 })
      await started.promise
      const claimExpiry = row.claim_expires_at!
      expect(claimExpiry).not.toBeNull()

      // One renewal interval passes while the durable action is still executing.
      await vi.advanceTimersByTimeAsync(5_000)
      db.now = Date.now()
      expect(row.claim_expires_at!).toBeGreaterThan(claimExpiry)
      expect(row.claimed_by).toBe(roomWorkerId)

      gate.resolve()
      await db.waitForStatementCount('UPDATE room_commands SET claimed_by = NULL, claim_expires_at = NULL', 1)
      expect(row.claimed_by).toBeNull()
      expect(row.claim_expires_at).toBeNull()
      expect(row.result).toBeNull()

      // Releasing the claim cancels the heartbeat: later simulated time must not
      // let a leaked renewal timer resurrect the cleared claim.
      stop.abort()
      await worker
      await vi.advanceTimersByTimeAsync(15_000)
      db.now = Date.now()
      expect(row.claim_expires_at).toBeNull()
      expect(row.claimed_by).toBeNull()
    } finally {
      gate.resolve()
      stop.abort()
      await worker
      stopClock()
      vi.useRealTimers()
    }
  })

  it('preserves a live claimed durable row across expiry cleanup sweeps', async () => {
    await sendRoomCommand(
      'room_sweep', 7, chat('坚持等待', 'action-live-claim'), new AbortController().signal, 2_500,
      undefined, durablePolicy('action-live-claim', 100),
    )
    const claimed = await claimNextRoomCommand(roomWorkerId, new Set())
    expect(claimed?.command).toEqual(chat('坚持等待', 'action-live-claim'))

    // Original expires_at elapses while claim_expires_at is still valid and execution is in flight.
    db.rows[0]!.expires_at = 2_600
    db.now = 2_700

    const mailbox = new AbortController()
    const running = runRoomMailbox('other-worker', async () => null, { signal: mailbox.signal, drainMs: 50 })
    await sleep(30)
    mailbox.abort()
    await running

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]!.claimed_by).toBe(roomWorkerId)
  })

  it('fails awaitRoomCommandResult promptly when the mailbox row is missing instead of stalling', async () => {
    const aborter = new AbortController()
    const timer = setTimeout(() => aborter.abort(), 350)
    try {
      await expect(awaitRoomCommandResult('00000000-0000-4000-8000-000000000404', aborter.signal))
        .rejects.toBeInstanceOf(RoomRelayUnavailable)
      expect(aborter.signal.aborted).toBe(false)
    } finally {
      clearTimeout(timer)
    }
  })

  it('keeps a durable claim exclusive for the 15s worker lease', async () => {
    await sendRoomCommand(
      'room_lease_15s', 7, chat('独占租约', 'action-lease-15s'), new AbortController().signal, 2_500,
      undefined, durablePolicy('action-lease-15s', 100),
    )
    const first = await claimNextRoomCommand(roomWorkerId, new Set())
    expect(first).toBeDefined()

    // 6s is still well inside ROOM_WORKER_LEASE_MS (15s), so a peer worker must not reclaim early.
    db.now = 6_000
    expect(await claimNextRoomCommand('worker-peer', new Set())).toBeUndefined()
  })

  it.each([
    ['RoomWorkerBusyError', () => new RoomWorkerBusyError()],
    ['RoomLeaseLostError', () => new RoomLeaseLostError()],
  ])('releases claim instead of committing { ok: false } when execute throws %s on durable action', async (label, makeError) => {
    await sendRoomCommand(
      `room_reclaim_${label}`, 7, chat('并发检查', `action-${label}`), new AbortController().signal, 2_500,
      undefined, durablePolicy(`action-${label}`, 100),
    )

    const mailbox = new AbortController()
    const running = runRoomMailbox(roomWorkerId, async () => {
      throw makeError()
    }, { signal: mailbox.signal, drainMs: 100 })
    await sleep(60)
    mailbox.abort()
    await running

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]!.result).toBeNull()
    expect(db.rows[0]!.claimed_by).toBeNull()
    expect(db.rows[0]!.claim_expires_at).toBeNull()
  })

  it('releases claim instead of committing { ok: false } when execute throws RoomWorkerBusyError on non-durable commands', async () => {
    db.now = Date.now()
    const gatewayAbort = new AbortController()
    const enqueued = deferred()
    const reply = sendRoomCommand(
      'room_snapshot_busy', 7, { name: 'snapshot', args: [] }, gatewayAbort.signal, db.now + 2_500,
      () => enqueued.resolve(),
    ).catch((err: unknown) => err)
    await enqueued.promise

    const mailbox1 = new AbortController()
    const worker1 = runRoomMailbox(roomWorkerId, async () => {
      throw new RoomWorkerBusyError()
    }, { signal: mailbox1.signal, drainMs: 50 })
    await sleep(60)
    mailbox1.abort()
    await worker1

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]!.result).toBeNull()
    expect(db.rows[0]!.claimed_by).toBeNull()
    expect(db.rows[0]!.claim_expires_at).toBeNull()

    const mailbox2 = new AbortController()
    const worker2 = runRoomMailbox('peer-worker-snap', async () => ({ seq: 3 }), { signal: mailbox2.signal, drainMs: 50 })
    await expect(reply).resolves.toEqual({ pending: false, value: { seq: 3 } })
    mailbox2.abort()
    await worker2
  })

  it.each([
    ['RoomWorkerBusyError', () => new RoomWorkerBusyError()],
    ['RoomLeaseLostError', () => new RoomLeaseLostError()],
  ])('releases claim immediately when execute throws %s on presence_loss so a peer worker can process it', async (label, makeError) => {
    db.now = Date.now()
    db.rows.push({
      sequence: 1,
      request_id: `11111111-1111-4111-8111-${label === 'RoomWorkerBusyError' ? '000000000001' : '000000000002'}`,
      room_id: `room_presence_${label}`,
      user_id: 7,
      action_id: null,
      command: { name: 'disconnected', args: [`req-${label}`] },
      expires_at: db.now + 60_000,
      claimed_by: null,
      claim_expires_at: null,
      presence_loss: true,
      result: null,
      admission_partition: 0,
    })

    const mailbox1 = new AbortController()
    const worker1 = runRoomMailbox(roomWorkerId, async () => {
      throw makeError()
    }, { signal: mailbox1.signal, drainMs: 50 })
    await sleep(60)
    mailbox1.abort()
    await worker1

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]!.result).toBeNull()
    expect(db.rows[0]!.claimed_by).toBeNull()
    expect(db.rows[0]!.claim_expires_at).toBeNull()

    const mailbox2 = new AbortController()
    const worker2 = runRoomMailbox('peer-worker-presence', async () => null, { signal: mailbox2.signal, drainMs: 50 })
    await sleep(60)
    mailbox2.abort()
    await worker2

    expect(db.rows).toHaveLength(0)
  })

  it('folds retries of an existing active actionId even when the admission partition is full', async () => {
    for (let index = 0; index < 32; index++) {
      const actionId = `full-${index}`
      await sendRoomCommand(
        'room_full', 100 + index, chat(`内容 ${index}`, actionId), new AbortController().signal, 2_500,
        undefined, durablePolicy(actionId, 100),
      )
    }
    expect(db.rows).toHaveLength(32)

    const reply = await sendRoomCommand(
      'room_full', 100, chat('内容 0', 'full-0'), new AbortController().signal, 2_500,
      undefined, durablePolicy('full-0', 50),
    )
    expect(reply).toMatchObject({ pending: true })
    expect(db.rows).toHaveLength(32)
  })

  it('continues executing a claimed row whose original expires_at elapsed right before executeClaim checked', async () => {
    db.now = 29_950
    const transport = new AbortController()
    const enqueued = deferred()
    const sent = sendRoomCommand(
      'room_claim_edge', 7, chat('临界认领', 'action-edge'), transport.signal, 2_500,
      () => enqueued.resolve(), durablePolicy('action-edge', 50),
    ).then((value) => value, (error: unknown) => error)
    await enqueued.promise
    db.rows[0]!.expires_at = 30_000

    const claimed = await claimNextRoomCommand(roomWorkerId, new Set())
    expect(claimed?.request_id).toBe(db.rows[0]!.request_id)

    // Clock crosses original row expiry right after claim; executeClaim still has a live 15s claim fence.
    db.now = 30_050
    db.rows[0]!.claimed_by = null
    db.rows[0]!.claim_expires_at = null
    db.rows[0]!.expires_at = 30_100
    db.now = 30_050
    const origClaim = db.query.bind(db)
    let bumped = false
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      const res = await origClaim(sql, params)
      if (!bumped && typeof sql === 'string' && sql.startsWith('WITH command AS') && res.rows.length > 0) {
        bumped = true
        db.now = 30_150
      }
      return res
    })

    const mailbox = new AbortController()
    const running = runRoomMailbox(roomWorkerId, async () => ({ status: 'completed', messageId: 'm_edge' }), {
      signal: mailbox.signal, drainMs: 100,
    })
    await db.waitForStatementCount('UPDATE room_commands SET result', 1)
    mailbox.abort()
    await running
    transport.abort()
    await sent

    expect(db.rows[0]!.result).toEqual({ ok: true, value: { status: 'completed', messageId: 'm_edge' } })
  })

  it('clears an expired unclaimed slot before rejection when partition is at limit', async () => {
    db.now = 0
    for (let index = 0; index < 32; index++) {
      await sendRoomCommand(
        'room_part_exp', 200 + index, chat(`填充 ${index}`, `fill-${index}`), new AbortController().signal, 2_500,
        undefined, durablePolicy(`fill-${index}`, 50),
      )
    }
    const target = await sendRoomCommand(
      'other_room_part_exp', 999, chat('过期旧槽', 'stale-slot'), new AbortController().signal, 2_500,
      undefined, durablePolicy('stale-slot', 50),
    )
    expect(target).toMatchObject({ pending: true })
    // Force stale-slot onto the same room/partition as room_part_exp and expire it.
    const expiredRow = db.rows.at(-1)!
    expiredRow.room_id = 'room_part_exp'
    expiredRow.admission_partition = db.rows[0]!.admission_partition
    expiredRow.expires_at = 100
    db.now = 500

    await expect(sendRoomCommand(
      'room_part_exp', 999, chat('过期旧槽', 'stale-slot'), new AbortController().signal, 2_500,
      undefined, durablePolicy('stale-slot', 50),
    )).rejects.toBeInstanceOf(RoomRelayUnavailable)
    expect(db.rows.some((row) => row.action_id === 'stale-slot')).toBe(false)
    expect(db.rows).toHaveLength(32)
  })

  it('stops without claiming queued work if the shutdown signal aborts during expiry cleanup', async () => {
    await sendRoomCommand(
      'room_abort_after_sweep', 7, chat('待停机检查', 'action-abort-after-sweep'),
      new AbortController().signal, 2_500, undefined, durablePolicy('action-abort-after-sweep', 5),
    )

    const mailbox = new AbortController()
    const origQuery = db.query.bind(db)
    let aborted = false
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      const res = await origQuery(sql, params)
      if (!aborted && typeof sql === 'string' && sql.includes('DELETE FROM room_commands WHERE sequence IN')) {
        aborted = true
        mailbox.abort()
      }
      return res
    })

    const executed: string[] = []
    await runRoomMailbox(roomWorkerId, async (roomId) => {
      executed.push(roomId)
      return { status: 'completed', messageId: 'm_unexpected' }
    }, { signal: mailbox.signal, drainMs: 50 })

    expect(executed).toEqual([])
    expect(db.rows[0]!.claimed_by).toBeNull()
  })

  it('holds later room commands behind an expired earlier row whose worker claim is still live', async () => {
    db.addRoom('room_live_fifo', { worker_id: roomWorkerId, worker_expires_at: 60_000 })
    await sendRoomCommand(
      'room_live_fifo', 7, chat('第一条', 'action-live-1'),
      new AbortController().signal, 2_500, undefined, { actionId: 'action-live-1', commandTtlMs: 400, persistPastWait: true, waitMs: 5 },
    )
    await sendRoomCommand(
      'room_live_fifo', 7, chat('第二条', 'action-live-2'),
      new AbortController().signal, 2_500, undefined, durablePolicy('action-live-2', 5),
    )

    const first = await claimNextRoomCommand(roomWorkerId, new Set())
    expect(first?.action_id).toBe('action-live-1')
    const active = new Set([first!.request_id])

    // Past first row's original 400ms expiry, while its 15s worker claim is still live.
    db.now = 500
    const second = await claimNextRoomCommand(roomWorkerId, active)
    expect(second).toBeUndefined()
  })

  it('preserves a live-claimed non-durable RPC across gateway abort so later same-room commands wait', async () => {
    const started = deferred()
    const hold = deferred()
    const mailbox = new AbortController()
    const order: string[] = []
    const worker = runRoomMailbox(roomWorkerId, async (_roomId, _userId, command) => {
      const payload = command as { args: [string, string] }
      order.push('start:' + payload.args[0])
      if (payload.args[0] === 'rpc-1') {
        started.resolve()
        await hold.promise
      }
      order.push('end:' + payload.args[0])
      return { status: 'completed', messageId: payload.args[0] }
    }, { signal: mailbox.signal, drainMs: 50 })

    const transport = new AbortController()
    const enqueued = deferred()
    const rpcPromise = sendRoomCommand(
      'room_rpc_fifo', 7, chat('rpc-1', 'rpc-1'), transport.signal, 2_500,
      () => enqueued.resolve(), { actionId: 'rpc-1', commandTtlMs: 5_000, persistPastWait: false },
    ).then((v) => v, (err: unknown) => err)

    await enqueued.promise
    await started.promise

    // Gateway abort fires while the worker holds the live claim on rpc-1.
    transport.abort()
    await rpcPromise
    await sleep(10)

    const durableSecond = await sendRoomCommand(
      'room_rpc_fifo', 7, chat('durable-2', 'durable-2'),
      new AbortController().signal, 2_500, undefined, durablePolicy('durable-2', 5),
    )
    expect(durableSecond).toMatchObject({ pending: true })

    await sleep(80)
    expect(order).toEqual(['start:rpc-1'])

    hold.resolve()
    await db.waitForStatementCount('UPDATE room_commands SET result', 2)
    mailbox.abort()
    await worker
    expect(order).toEqual(['start:rpc-1', 'end:rpc-1', 'start:durable-2', 'end:durable-2'])
  })

  it.each([5_100, 9_500])('recovers lease renewal before expiry when the first renewal stalls %ims and fails', async (stallMs) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    db.now = Date.now()
    const stopClock = syncMailboxClock(db)
    const stop = new AbortController()
    const sweeperStop = new AbortController()
    const gate = deferred()
    let worker: Promise<void> | undefined
    let sweeper: Promise<void> | undefined
    try {
      await enqueueDurableChat(db, `room_renew_recover_${stallMs}`, `action-renew-recover-${stallMs}`, '稳健续约')
      const row = db.rows[0]!
      row.expires_at = db.now + 2_600

      let renewCalls = 0
      let firstRenewStart: number | undefined
      let firstRenewPending: { reject: (err: Error) => void } | undefined
      const origQuery = db.query.bind(db)
      vi.spyOn(db, 'query').mockImplementation(async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : ''
        if (text.startsWith('UPDATE room_commands SET claim_expires_at = clock_timestamp() +')) {
          renewCalls += 1
          if (renewCalls === 1) {
            firstRenewStart = Date.now()
            await new Promise<void>((_resolve, reject) => {
              firstRenewPending = { reject }
            })
          }
        }
        return await origQuery(sql, params)
      })

      let executing = false
      worker = runRoomMailbox(roomWorkerId, async () => {
        executing = true
        await gate.promise
        return { status: 'pending', messageId: 'm_recover' }
      }, { signal: stop.signal, drainMs: 200 })
      await waitUntil(() => executing, 1_000, 'execute start')
      const initialExpiry = row.claim_expires_at!

      // Simulate a stalled query/connection timeout failure within statement_timeout (10s), then advance to 15s.
      for (let elapsed = 0; elapsed < 15_000; elapsed += 250) {
        await vi.advanceTimersByTimeAsync(250)
        db.now = Date.now()
        if (firstRenewPending && firstRenewStart !== undefined && Date.now() - firstRenewStart >= stallMs) {
          const fail = firstRenewPending
          firstRenewPending = undefined
          fail.reject(new Error('transient connection timeout'))
          await Promise.resolve()
        }
      }

      // Run a second worker's expiry sweep right at the 15s original lease boundary.
      sweeper = runRoomMailbox('other-worker', async () => null, { signal: sweeperStop.signal, drainMs: 50 })
      await waitUntil(() => db.statements.some((s) =>
        s.startsWith('DELETE FROM room_commands WHERE sequence IN') && !s.includes('admission_partition')), 1_000, 'sweep')

      expect(db.rows).toHaveLength(1)
      expect(row.claim_expires_at!).toBeGreaterThan(initialExpiry)

      gate.resolve()
      await db.waitForStatementCount('UPDATE room_commands SET result', 1)
      expect(row.result).toEqual({ ok: true, value: { status: 'pending', messageId: 'm_recover' } })
    } finally {
      gate.resolve()
      stop.abort()
      sweeperStop.abort()
      await Promise.all([worker, sweeper])
      stopClock()
      vi.useRealTimers()
    }
  })
})
