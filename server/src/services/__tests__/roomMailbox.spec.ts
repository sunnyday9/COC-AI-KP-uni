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
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetMailboxDatabase, type MailboxDatabase } from './mailboxDatabase.js'
import {
  awaitRoomCommandResult, initializeRoomMailbox, RoomActionConflictError, RoomRelayUnavailable,
  runRoomMailbox, sendRoomCommand, withRoomRelayDeadline,
} from '../roomMailbox.js'
import { claimNextRoomCommand, roomWorkerId } from '../roomStorage.js'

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

describe('durable room chat mailbox', () => {
  let db: MailboxDatabase

  beforeEach(() => {
    db = resetMailboxDatabase()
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
    await db.waitForStatementCount('INSERT INTO room_commands', 2)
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
    db.addRoom('room_reclaim', { worker_id: 'worker-a', worker_expires_at: 7_000 })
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

    // The claim (6s) and the room lease (7s) are both gone: the recovered worker
    // must take the wedged durable row first, which unblocks the room behind it.
    db.now = 8_000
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
    db.rows[0]!.expires_at = 10_000
    // The claim window (5s) passed, but the finished row is still readable and
    // must not be executed a second time just because its claim lapsed.
    db.now = 6_000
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
})
