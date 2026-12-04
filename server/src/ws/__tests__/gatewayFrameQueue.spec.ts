import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { signToken } from '../../middleware/auth.js'
import { createWsServer } from '../index.js'

const state = vi.hoisted(() => ({
  entered: [] as string[],
  release: {} as Record<string, () => void>,
  enqueue: {} as Record<string, () => void>,
}))

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_RUNTIME: 'gateway',
}))

vi.mock('../rooms.js', () => ({
  cleanupSocketRooms: vi.fn(async () => {}),
  handleRoomAction: vi.fn(async (_socket, _userId, raw, _signal, onEnqueued) => {
    const actionId = (raw as { actionId: string }).actionId
    state.entered.push(actionId)
    state.enqueue[actionId] = onEnqueued
    await new Promise<void>((resolve) => { state.release[actionId] = resolve })
  }),
  handleRoomJoin: vi.fn(() => { state.entered.push('join') }),
  handleRoomLeave: vi.fn(),
  handleRoomSync: vi.fn(),
}))

it('admits typed gateway chats in FIFO order and holds lifecycle frames for their results', async () => {
  state.entered.length = 0
  state.release = {}
  state.enqueue = {}
  const userId = 8291
  const server = createServer()
  const wss = createWsServer(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${signToken(userId)}`)
  await once(client, 'open')
  const connectionClosed = once(client, 'close')

  const action = (actionId: string) => JSON.stringify({
    type: 'room:action', roomId: 'queue-test-room', actionId,
    action: { type: 'chat', payload: { content: actionId } },
  })

  try {
    client.send(action('first'))
    await vi.waitFor(() => expect(state.entered).toEqual(['first']))
    client.send(action('second'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(state.entered).toEqual(['first'])

    // Simulate the first committed mailbox insert. Its result remains pending.
    state.enqueue.first?.()
    await vi.waitFor(() => expect(state.entered).toEqual(['first', 'second']))
    client.send(JSON.stringify({ type: 'room:join', roomId: 'queue-test-room' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(state.entered).toEqual(['first', 'second'])

    state.release.first()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.entered).toEqual(['first', 'second'])
    state.release.second()
    await vi.waitFor(() => expect(state.entered).toEqual(['first', 'second', 'join']))
  } finally {
    client.close()
    await connectionClosed
    for (const peer of wss.clients) peer.terminate()
    wss.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
