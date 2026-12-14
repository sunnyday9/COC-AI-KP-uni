/**
 * Gateway room action acknowledgement ordering (#126 P0).
 *
 * A durable chat is acknowledged twice: `room:action:queued` as soon as the
 * mailbox commits the insert, and `room:action:result` when the worker
 * finishes. The first acknowledgement must not wait for worker execution, and
 * a chat that outlives the gateway wait must stop blocking the socket's frame
 * queue while the per-socket stage-two waiter still answers on the same socket.
 */
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { signToken } from '../../middleware/auth.js'
import { RoomRelayUnavailable } from '../../services/roomMailbox.js'
import { createWsServer } from '../index.js'

const state = vi.hoisted(() => ({
  // Mirrors the production constants so this spec covers the full worker lease + retention window.
  leaseMs: 15_000,
  retentionMs: 10_000,
  enqueued: [] as string[],
  release: {} as Record<string, (value: unknown) => void>,
  joinEntered: 0,
  leaveEntered: 0,
  syncEntered: 0,
  waiters: [] as {
    requestId: string; signal: AbortSignal
    resolve: (value: unknown) => void
    reject: (error: unknown) => void
  }[],
}))

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_RUNTIME: 'gateway',
  ROOM_WORKER_LEASE_MS: state.leaseMs,
}))

vi.mock('../../services/roomService.js', () => ({
  RoomWorkerBusyError: class RoomWorkerBusyError extends Error {},
  handleOwnerWsDisconnect: vi.fn(async () => {}),
  getRoom: vi.fn(() => null),
  hasRoomCapacity: vi.fn(() => true),
  isRoomMember: vi.fn(async () => true),
  joinRoom: vi.fn(async () => null),
  planCommittedRoomReplay: vi.fn(async () => ({ kind: 'error', error: 'unused' })),
  registerRoomPresence: vi.fn(async () => false),
  removeRoomPresence: vi.fn(async () => {}),
  renewRoomPresence: vi.fn(async () => new Set<string>()),
  reapRoomPresence: vi.fn(async () => {}),
}))

vi.mock('../../services/roomCommands.js', async () => {
  const { RoomActionConflictError } = await import('../../services/roomMailbox.js')
  return {
    routeSocketCommand: vi.fn(async (
      _name: string, _userId: number, _roomId: string, args: unknown[], _signal?: AbortSignal,
      onEnqueued?: (expiresAt: number) => void,
    ) => {
      const actionId = String(args[1])
      if (actionId === 'conflict') throw new RoomActionConflictError()
      state.enqueued.push(actionId)
      onEnqueued?.(Date.now() + 30_000)
      // Routes that settle without ever becoming a stage-two waiter.
      if (actionId === 'inline-rejected') return { status: 'rejected', code: 'not_member', error: '你已不在该房间内。' }
      if (actionId === 'inline-completed') return { status: 'completed', messageId: 'msg_inline' }
      if (actionId === 'inline-throw') throw new Error('route exploded')
      return await new Promise((resolve) => { state.release[actionId] = resolve })
    }),
  }
})

vi.mock('../../services/roomMailbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/roomMailbox.js')>()
  return {
    ROOM_RESULT_RETENTION_MS: state.retentionMs,
    RoomActionConflictError: actual.RoomActionConflictError,
    RoomRelayUnavailable: actual.RoomRelayUnavailable,
    isPendingRoomCommand: (value: unknown) => Boolean(
      value && typeof value === 'object' && typeof (value as { requestId?: unknown }).requestId === 'string',
    ),
    awaitRoomCommandResult: (requestId: string, signal: AbortSignal) => new Promise((resolve, reject) => {
      state.waiters.push({ requestId, signal, resolve, reject })
      signal.addEventListener('abort', () => reject(new actual.RoomRelayUnavailable()), { once: true })
    }),
  }
})

vi.mock('../rooms.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../rooms.js')>(),
  handleRoomJoin: async () => { state.joinEntered += 1 },
  handleRoomLeave: () => { state.leaveEntered += 1 },
  handleRoomSync: async () => { state.syncEntered += 1 },
}))

const ROOM_ID = 'queue-test-room'
const userId = 8311
const openSockets: WebSocket[] = []

async function connectClient(): Promise<WebSocket> {
  const server = createServer()
  const wss = createWsServer(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${signToken(userId)}`)
  openSockets.push(client)
  await once(client, 'open')
  client.once('close', () => {
    for (const peer of wss.clients) peer.terminate()
    wss.close()
    server.close()
  })
  return client
}

function framesOf(client: WebSocket): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = []
  client.on('message', (raw) => { frames.push(JSON.parse(String(raw)) as Record<string, unknown>) })
  return frames
}

function chatFrame(actionId: string, roomId = ROOM_ID): string {
  return JSON.stringify({
    type: 'room:action', roomId, actionId,
    action: { type: 'chat', payload: { content: '调查 ' + actionId } },
  })
}

function queued(frames: Record<string, unknown>[], actionId: string): Record<string, unknown> | undefined {
  return frames.find((frame) => frame.type === 'room:action:queued' && frame.actionId === actionId)
}

function result(frames: Record<string, unknown>[], actionId: string): Record<string, unknown> | undefined {
  return frames.find((frame) => frame.type === 'room:action:result' && frame.actionId === actionId)
}

afterEach(() => {
  for (const socket of openSockets.splice(0)) socket.terminate()
  state.enqueued.length = 0
  state.release = {}
  state.joinEntered = 0
  state.leaveEntered = 0
  state.syncEntered = 0
  state.waiters.length = 0
})

it('acknowledges the mailbox commit before the worker result lands', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('first'))
  await vi.waitFor(() => expect(state.enqueued).toEqual(['first']))
  await vi.waitFor(() => expect(queued(frames, 'first')).toMatchObject({ roomId: ROOM_ID }))
  expect(frames.filter((frame) => frame.type === 'room:action:result')).toEqual([])

  state.release.first?.({ status: 'pending', messageId: 'msg_first' })
  await vi.waitFor(() => expect(result(frames, 'first')).toMatchObject({ status: 'pending', messageId: 'msg_first' }))
})

it('keeps lifecycle frames behind a chat that settles inside the gateway wait', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('slow'))
  await vi.waitFor(() => expect(queued(frames, 'slow')).toBeDefined())

  client.send(JSON.stringify({ type: 'room:sync', roomId: ROOM_ID, lastSeq: 0 }))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(state.syncEntered).toBe(0)

  state.release.slow?.({ status: 'completed', messageId: 'msg_slow' })
  await vi.waitFor(() => expect(result(frames, 'slow')).toMatchObject({ status: 'completed' }))
  await vi.waitFor(() => expect(state.syncEntered).toBe(1))
})

it('releases the frame queue when the mailbox outlives the gateway wait', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('long'))
  await vi.waitFor(() => expect(queued(frames, 'long')).toBeDefined())

  // The gateway stops waiting and hands the committed row to a stage-two waiter.
  state.release.long?.({ requestId: 'req-long', expiresAt: Date.now() + 30_000 })
  client.send(JSON.stringify({ type: 'room:sync', roomId: ROOM_ID, lastSeq: 0 }))
  await vi.waitFor(() => expect(state.syncEntered).toBe(1))
  expect(frames.filter((frame) => frame.type === 'room:action:result')).toEqual([])

  await vi.waitFor(() => expect(state.waiters).toHaveLength(1))
  expect(state.waiters[0]?.requestId).toBe('req-long')
  state.waiters[0]?.resolve({ status: 'pending', messageId: 'msg_long' })
  await vi.waitFor(() => expect(result(frames, 'long')).toMatchObject({ status: 'pending', messageId: 'msg_long' }))
})

it('abandons the stage two waiter when the socket closes', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('drop'))
  await vi.waitFor(() => expect(queued(frames, 'drop')).toBeDefined())
  state.release.drop?.({ requestId: 'req-drop', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(1))
  expect(state.waiters[0]?.signal.aborted).toBe(false)

  client.send(JSON.stringify({ type: 'room:sync', roomId: ROOM_ID, lastSeq: 0 }))
  await vi.waitFor(() => expect(state.syncEntered).toBe(1))
  client.close()
  await once(client, 'close')
  await vi.waitFor(() => expect(state.waiters[0]?.signal.aborted).toBe(true))
  expect(frames.filter((frame) => frame.type === 'room:action:result')).toEqual([])
})

it('settles a stage two waiter once the pending result retention window passes', async () => {
  const client = await connectClient()
  const frames = framesOf(client)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    client.send(chatFrame('expired'))
    await vi.waitFor(() => expect(queued(frames, 'expired')).toBeDefined())
    const expiresAt = Date.now() + 30_000
    state.release.expired?.({ requestId: 'req-expired', expiresAt })
    await vi.waitFor(() => expect(state.waiters).toHaveLength(1))
    expect(state.waiters[0]?.signal.aborted).toBe(false)

    // The committed row, a 15s worker claim, and its retained result are all gone, so no poll can
    // ever settle this waiter while the socket stays open.
    await vi.advanceTimersByTimeAsync(expiresAt + state.leaseMs + state.retentionMs - Date.now() + 1)

    await vi.waitFor(() => expect(result(frames, 'expired')).toMatchObject({
      status: 'retry', code: 'storage_unavailable',
    }))
    expect(state.waiters[0]?.signal.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('reports a stage two worker failure while the socket is still open', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('failed'))
  await vi.waitFor(() => expect(queued(frames, 'failed')).toBeDefined())
  state.release.failed?.({ requestId: 'req-failed', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(1))

  state.waiters[0]!.reject(new RoomRelayUnavailable())
  await vi.waitFor(() => expect(result(frames, 'failed')).toMatchObject({
    status: 'retry', code: 'storage_unavailable',
  }))
})

it('answers an action conflict as rejected instead of retrying', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('conflict'))
  await vi.waitFor(() => expect(result(frames, 'conflict')).toMatchObject({
    status: 'rejected', code: 'action_conflict',
  }))
  expect(queued(frames, 'conflict')).toBeUndefined()
})

it('keeps a stage-two waiter alive across a 15s worker claim started just before original expiry', async () => {
  const client = await connectClient()
  const frames = framesOf(client)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    client.send(chatFrame('late-lease'))
    await vi.waitFor(() => expect(queued(frames, 'late-lease')).toBeDefined())
    const expiresAt = Date.now() + 2_000
    state.release['late-lease']?.({ requestId: 'req-late-lease', expiresAt })
    await vi.waitFor(() => expect(state.waiters).toHaveLength(1))

    // 13s into a 15s worker claim started right before original expiry (> expiresAt + 10s retention).
    await vi.advanceTimersByTimeAsync(expiresAt + state.retentionMs + 3_000 - Date.now())
    expect(state.waiters[0]?.signal.aborted).toBe(false)
    expect(result(frames, 'late-lease')).toBeUndefined()

    state.waiters[0]?.resolve({ status: 'completed', messageId: 'msg_late_lease' })
    await vi.waitFor(() => expect(result(frames, 'late-lease')).toMatchObject({
      status: 'completed', messageId: 'msg_late_lease',
    }))
  } finally {
    vi.useRealTimers()
  }
})

it('never emits an orphaned room:action:queued when the 64-waiter per-socket cap is reached', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  for (let i = 0; i < 64; i++) {
    const id = `cap-${i}`
    client.send(chatFrame(id))
    await vi.waitFor(() => expect(state.release[id]).toBeDefined())
    state.release[id]?.({ requestId: `req-cap-${i}`, expiresAt: Date.now() + 30_000 })
  }
  await vi.waitFor(() => expect(state.waiters).toHaveLength(64))

  const queuedBefore65 = frames.filter((f) => f.type === 'room:action:queued').length
  client.send(chatFrame('cap-64'))
  await new Promise((resolve) => setTimeout(resolve, 60))

  const queued65 = queued(frames, 'cap-64')
  const tracked65 = state.waiters.some((w) => w.requestId === 'req-cap-64')
  const result65 = result(frames, 'cap-64')
  expect(queuedBefore65).toBe(64)
  expect(queued65).toBeUndefined()
  expect(tracked65).toBe(false)
  expect(result65).toMatchObject({ status: 'busy', code: 'room_busy' })
})

it('refuses a chat at the cap instead of oversubscribing it while a route is still in flight', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  // 63 tracked waiters, then one chat left in flight: all 64 slots are spoken for.
  for (let i = 0; i < 63; i++) {
    const id = `race-${i}`
    client.send(chatFrame(id))
    await vi.waitFor(() => expect(state.release[id]).toBeDefined())
    state.release[id]?.({ requestId: `req-race-${i}`, expiresAt: Date.now() + 30_000 })
  }
  await vi.waitFor(() => expect(state.waiters).toHaveLength(63))

  client.send(chatFrame('race-63'))
  await vi.waitFor(() => expect(state.release['race-63']).toBeDefined())

  client.send(chatFrame('race-64'))
  await vi.waitFor(() => expect(state.release['race-64'] ?? result(frames, 'race-64')).toBeDefined())
  await new Promise((resolve) => setTimeout(resolve, 60))

  expect(queued(frames, 'race-64')).toBeUndefined()
  expect(state.enqueued).not.toContain('race-64')
  expect(result(frames, 'race-64')).toMatchObject({ status: 'busy', code: 'room_busy' })

  // race-63 still becomes the socket's 64th waiter; race-64 never becomes one.
  state.release['race-63']?.({ requestId: 'req-race-63', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(64))
  expect(state.waiters.some((waiter) => waiter.requestId === 'req-race-64')).toBe(false)
})

it('releases the reserved slot when a route settles without a stage-two waiter', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  for (let i = 0; i < 63; i++) {
    const id = `settle-${i}`
    client.send(chatFrame(id))
    await vi.waitFor(() => expect(state.release[id]).toBeDefined())
    state.release[id]?.({ requestId: `req-settle-${i}`, expiresAt: Date.now() + 30_000 })
  }
  await vi.waitFor(() => expect(state.waiters).toHaveLength(63))

  // Rejected, completed and throwing routes all give their reserved slot back.
  client.send(chatFrame('inline-rejected'))
  await vi.waitFor(() => expect(result(frames, 'inline-rejected')).toMatchObject({ status: 'rejected' }))
  client.send(chatFrame('inline-completed'))
  await vi.waitFor(() => expect(result(frames, 'inline-completed')).toMatchObject({ status: 'completed' }))
  client.send(chatFrame('inline-throw'))
  await vi.waitFor(() => expect(result(frames, 'inline-throw')).toMatchObject({
    status: 'retry', code: 'storage_unavailable',
  }))

  // The socket's last free slot is still available.
  client.send(chatFrame('after-inline'))
  await vi.waitFor(() => expect(state.release['after-inline']).toBeDefined())
  expect(queued(frames, 'after-inline')).toBeDefined()
  state.release['after-inline']?.({ requestId: 'req-after-inline', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(64))
})

it('tracks identical actionIds across different rooms independently on one socket', async () => {
  const client = await connectClient()
  const frames = framesOf(client)

  client.send(chatFrame('shared-act', 'room-a'))
  await vi.waitFor(() => expect(state.release['shared-act']).toBeDefined())
  state.release['shared-act']?.({ requestId: 'req-room-a', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(1))

  delete state.release['shared-act']
  client.send(chatFrame('shared-act', 'room-b'))
  await vi.waitFor(() => expect(state.release['shared-act']).toBeDefined())
  state.release['shared-act']?.({ requestId: 'req-room-b', expiresAt: Date.now() + 30_000 })
  await vi.waitFor(() => expect(state.waiters).toHaveLength(2))

  expect(state.waiters[0]?.signal.aborted).toBe(false)
  state.waiters[0]?.resolve({ status: 'completed', messageId: 'msg_room_a' })
  state.waiters[1]?.resolve({ status: 'completed', messageId: 'msg_room_b' })
  await vi.waitFor(() => {
    const completed = frames.filter((f) => f.type === 'room:action:result' && f.actionId === 'shared-act')
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({ roomId: 'room-a', status: 'completed', messageId: 'msg_room_a' }),
      expect.objectContaining({ roomId: 'room-b', status: 'completed', messageId: 'msg_room_b' }),
    ]))
  })
})
