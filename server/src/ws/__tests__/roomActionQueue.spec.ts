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
  // Mirrors the production constant so this spec also compiles before the fix.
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

function chatFrame(actionId: string): string {
  return JSON.stringify({
    type: 'room:action', roomId: ROOM_ID, actionId,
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

    // The committed row and its retained result are both gone, so no poll can
    // ever settle this waiter while the socket stays open.
    await vi.advanceTimersByTimeAsync(expiresAt + state.retentionMs - Date.now() + 1)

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
