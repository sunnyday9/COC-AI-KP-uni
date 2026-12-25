import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { RoomDrainFrame } from '../../../../shared/types/room.js'
import {
  DRAIN_CLOSE_CODE,
  DRAIN_CLOSE_REASON,
  DRAIN_GRACE_MS,
  DRAIN_SEND_TIMEOUT_MS,
  closeSocketsGracefully,
  createGatewayDrainController,
  registerGatewayDrainHandler,
  requestGatewayDrain,
  type DrainableSocket,
  type GatewayDrainNotice,
} from '../gatewayDrain.js'
import { MAX_PENDING_BYTES, isTransportReset } from '../sendFrame.js'

const VALID_NOTICE: GatewayDrainNotice = {
  runId: 'run-t3a-1',
  deploymentSha: '5d4c0860b83b21b91ae5c0c83a8e2cc2c2c591de',
  actionId: 'drain-gateway-0-1',
  replicaId: 'gateway-0',
  instanceId: 'gw-0-instance-1',
  controllerEpoch: 'epoch-1',
}

class FakeSocket extends EventEmitter implements DrainableSocket {
  readyState: WebSocket['readyState'] = WebSocket.OPEN
  bufferedAmount = 0
  sent: string[] = []
  closedWith: Array<{ code?: number; reason?: string }> = []
  terminated = 0
  events: string[] = []
  private readonly sendBehavior: 'callback' | 'hang' | 'throw'
  private readonly closeImmediately: boolean

  constructor({
    bufferedAmount = 0,
    sendBehavior = 'callback',
    closeImmediately = true,
  }: {
    bufferedAmount?: number
    sendBehavior?: 'callback' | 'hang' | 'throw'
    closeImmediately?: boolean
  } = {}) {
    super()
    this.bufferedAmount = bufferedAmount
    this.sendBehavior = sendBehavior
    this.closeImmediately = closeImmediately
  }

  send(data: unknown, cb?: (err?: Error) => void): void
  send(
    data: unknown,
    options: { mask?: boolean; binary?: boolean; compress?: boolean; fin?: boolean },
    cb?: (err?: Error) => void,
  ): void
  send(
    data: unknown,
    optionsOrCb?: { mask?: boolean; binary?: boolean; compress?: boolean; fin?: boolean } | ((err?: Error) => void),
    maybeCb?: (err?: Error) => void,
  ): void {
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
    this.events.push('send')
    this.sent.push(String(data))
    if (this.sendBehavior === 'throw') throw new Error('send failed')
    if (this.sendBehavior === 'callback') {
      queueMicrotask(() => {
        this.events.push('send-cb')
        cb?.()
      })
    }
  }

  close(code?: number, reason?: string): void {
    this.events.push(`close:${code}:${reason}`)
    this.closedWith.push({ code, reason })
    this.readyState = WebSocket.CLOSING
    if (this.closeImmediately) {
      queueMicrotask(() => {
        this.readyState = WebSocket.CLOSED
        this.emit('close', code, Buffer.from(reason ?? ''))
      })
    }
  }

  terminate(): void {
    this.events.push('terminate')
    this.terminated++
    this.readyState = WebSocket.CLOSED
    this.emit('close', 1006, Buffer.alloc(0))
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('gatewayDrain', () => {
  it('sends room:drain over a real WebSocket and closes with 1001 after the send callback', async () => {
    const server = createServer()
    const wss = new WebSocketServer({ server })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const client = new WebSocket(`ws://127.0.0.1:${port}`)
    const received: string[] = []
    client.on('message', (data) => received.push(data.toString()))
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      client.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
    })
    await once(client, 'open')

    try {
      await closeSocketsGracefully(wss.clients, VALID_NOTICE)
      const outcome = await closed
      expect(outcome).toEqual({ code: DRAIN_CLOSE_CODE, reason: DRAIN_CLOSE_REASON })
      expect(received).toHaveLength(1)
      const expectedFrame: RoomDrainFrame = { type: 'room:drain', ...VALID_NOTICE }
      expect(JSON.parse(received[0])).toEqual(expectedFrame)
    } finally {
      for (const peer of wss.clients) peer.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('orders close(1001) strictly after the send callback finishes', async () => {
    const socket = new FakeSocket()
    await closeSocketsGracefully([socket], VALID_NOTICE)
    expect(socket.events).toEqual([
      'send',
      'send-cb',
      `close:${DRAIN_CLOSE_CODE}:${DRAIN_CLOSE_REASON}`,
    ])
    expect(socket.terminated).toBe(0)
  })

  it('skips room:drain send and terminates when socket exceeds MAX_PENDING_BYTES backpressure', async () => {
    const socket = new FakeSocket({ bufferedAmount: MAX_PENDING_BYTES })
    await closeSocketsGracefully([socket], VALID_NOTICE)
    expect(socket.sent).toEqual([])
    expect(socket.closedWith).toEqual([])
    expect(socket.terminated).toBe(1)
    expect(isTransportReset(socket)).toBe(true)
  })

  it('falls back to close(1001) after 250ms send timeout when send callback never fires', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket({ sendBehavior: 'hang', closeImmediately: true })
    const draining = closeSocketsGracefully([socket], VALID_NOTICE)

    await vi.advanceTimersByTimeAsync(DRAIN_SEND_TIMEOUT_MS - 1)
    expect(socket.closedWith).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(socket.closedWith).toEqual([{ code: DRAIN_CLOSE_CODE, reason: DRAIN_CLOSE_REASON }])
    await draining
    expect(socket.terminated).toBe(0)
  })

  it('falls back to terminate() after 1000ms grace period when client never finishes closing', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket({ sendBehavior: 'callback', closeImmediately: false })
    const draining = closeSocketsGracefully([socket], VALID_NOTICE)

    await vi.advanceTimersByTimeAsync(0)
    expect(socket.closedWith).toEqual([{ code: DRAIN_CLOSE_CODE, reason: DRAIN_CLOSE_REASON }])
    expect(socket.terminated).toBe(0)

    await vi.advanceTimersByTimeAsync(DRAIN_GRACE_MS - 1)
    expect(socket.terminated).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    await draining
    expect(socket.terminated).toBe(1)
  })

  it('sends close(1001) without room:drain on plain SIGTERM (no drain notice)', async () => {
    const socket = new FakeSocket()
    await closeSocketsGracefully([socket])
    expect(socket.sent).toEqual([])
    expect(socket.closedWith).toEqual([{ code: DRAIN_CLOSE_CODE, reason: DRAIN_CLOSE_REASON }])
    expect(socket.terminated).toBe(0)
  })

  it('drains idempotently once and preserves notice when SIGTERM arrives after requestGatewayDrain', async () => {
    const receivedNotices: Array<GatewayDrainNotice | undefined> = []
    const steps: string[] = []
    const exits: number[] = []
    const controller = createGatewayDrainController({
      markDraining: () => steps.push('markDraining'),
      abortLifetime: () => steps.push('abortLifetime'),
      closeSockets: async (notice) => {
        steps.push('closeSockets')
        receivedNotices.push(notice)
      },
      closeServer: async () => { steps.push('closeServer') },
      cleanupPresence: async () => { steps.push('cleanupPresence') },
      exit: (code) => { exits.push(code) },
    })
    const unregister = registerGatewayDrainHandler((notice) => controller.drain(notice))
    try {
      expect(requestGatewayDrain(VALID_NOTICE)).toBe(true)
      expect(controller.drain()).toBe(false)
      expect(requestGatewayDrain()).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(receivedNotices).toEqual([VALID_NOTICE])
      expect(steps).toEqual(['markDraining', 'abortLifetime', 'closeSockets', 'closeServer', 'cleanupPresence'])
      expect(exits).toEqual([0])
    } finally {
      unregister()
    }
  })

  it('rejects malformed drain notices without starting drain', () => {
    const started = vi.fn()
    const controller = createGatewayDrainController({
      markDraining: started,
      abortLifetime: started,
      closeSockets: async () => { started() },
      closeServer: async () => { started() },
      cleanupPresence: async () => { started() },
      exit: started,
    })
    const unregister = registerGatewayDrainHandler((notice) => controller.drain(notice))
    try {
      expect(requestGatewayDrain({ ...VALID_NOTICE, deploymentSha: '0'.repeat(40) })).toBe(false)
      expect(requestGatewayDrain({ ...VALID_NOTICE, extra: 'nope' } as GatewayDrainNotice)).toBe(false)
      expect(requestGatewayDrain({ ...VALID_NOTICE, actionId: 'bad id with spaces' })).toBe(false)
      let reads = 0
      const getterNotice = { ...VALID_NOTICE }
      Object.defineProperty(getterNotice, 'deploymentSha', {
        enumerable: true,
        get: () => (reads++ === 0 ? VALID_NOTICE.deploymentSha : '0'.repeat(40)),
      })
      expect(controller.drain(getterNotice)).toBe(false)
      expect(requestGatewayDrain(getterNotice)).toBe(false)
      const throwingProxy = new Proxy({}, {
        getOwnPropertyDescriptor: () => { throw new Error('boom') },
      })
      expect(controller.drain(throwingProxy)).toBe(false)
      expect(requestGatewayDrain(throwingProxy)).toBe(false)
      const symbolNotice = { ...VALID_NOTICE, [Symbol('extra')]: 'nope' }
      expect(requestGatewayDrain(symbolNotice)).toBe(false)
      expect(controller.isDraining()).toBe(false)
      expect(started).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it('forces exit(0) after the 5s hard shutdown cap if cleanup hangs', async () => {
    vi.useFakeTimers()
    const exits: number[] = []
    const controller = createGatewayDrainController({
      markDraining: () => {},
      abortLifetime: () => {},
      closeSockets: async () => {},
      closeServer: async () => {},
      cleanupPresence: () => new Promise<void>(() => {}),
      exit: (code) => { exits.push(code) },
    })
    expect(controller.drain()).toBe(true)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(exits).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(exits).toEqual([0])
  })
})
