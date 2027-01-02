import { WebSocket } from 'ws'
import type { RoomDrainFrame } from '../../../shared/types/room.js'
import { canSendFrame, markTransportReset, type FrameRecipient } from './sendFrame.js'

export const DRAIN_SEND_TIMEOUT_MS = 250
export const DRAIN_GRACE_MS = 1_000
export const DRAIN_CLOSE_CODE = 1001
export const DRAIN_CLOSE_REASON = 'gateway_drain'
const DEFAULT_HARD_EXIT_MS = 5_000

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const ALL_ZERO_SHA = '0'.repeat(40)
const NOTICE_KEYS = [
  'runId',
  'deploymentSha',
  'actionId',
  'replicaId',
  'instanceId',
  'controllerEpoch',
] as const

export type GatewayDrainNotice = Omit<RoomDrainFrame, 'type'>
export type GatewayDrainSocketSummary = Readonly<{
  hasNotice: boolean
  targetCount: number
  skippedClosedOnEntry: number
  skippedNotOpen: number
  skippedBackpressure: number
  sentCount: number
  sendCallbackCount: number
  sendTimeoutCount: number
  sendThrowCount: number
  closeAttemptCount: number
  closeThrowCount: number
  graceTerminatedCount: number
}>
export type DrainableSocket = FrameRecipient & Pick<WebSocket, 'close'> & {
  once(event: 'close', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
}
type GatewayDrainHandler = (notice?: GatewayDrainNotice) => boolean

let activeDrainHandler: GatewayDrainHandler | null = null

function readValidNoticeField(value: object, key: (typeof NOTICE_KEYS)[number]): string | null {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
  const field: unknown = descriptor.value
  if (typeof field !== 'string') return null
  if (key === 'deploymentSha') {
    if (!SHA_PATTERN.test(field) || field === ALL_ZERO_SHA) return null
  } else if (!ID_PATTERN.test(field)) {
    return null
  }
  return field
}

export function parseDrainNotice(value: unknown): GatewayDrainNotice | null {
  try {
    if (typeof value !== 'object' || value === null) return null
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return null
    if (Reflect.ownKeys(value).length !== NOTICE_KEYS.length) return null
    const runId = readValidNoticeField(value, 'runId')
    const deploymentSha = readValidNoticeField(value, 'deploymentSha')
    const actionId = readValidNoticeField(value, 'actionId')
    const replicaId = readValidNoticeField(value, 'replicaId')
    const instanceId = readValidNoticeField(value, 'instanceId')
    const controllerEpoch = readValidNoticeField(value, 'controllerEpoch')
    if (
      runId === null ||
      deploymentSha === null ||
      actionId === null ||
      replicaId === null ||
      instanceId === null ||
      controllerEpoch === null
    ) return null
    return Object.freeze({ runId, deploymentSha, actionId, replicaId, instanceId, controllerEpoch })
  } catch {
    return null
  }
}

export function registerGatewayDrainHandler(handler: GatewayDrainHandler): () => void {
  activeDrainHandler = handler
  return () => {
    if (activeDrainHandler === handler) activeDrainHandler = null
  }
}

export function requestGatewayDrain(notice?: unknown): boolean {
  if (!activeDrainHandler) return false
  if (notice === undefined) return activeDrainHandler()
  const parsed = parseDrainNotice(notice)
  if (!parsed) return false
  return activeDrainHandler(parsed)
}

export function closeSocketsGracefully(
  sockets: Iterable<DrainableSocket>,
  notice?: GatewayDrainNotice,
  options?: {
    sendTimeoutMs?: number
    graceMs?: number
    onSummary?: (summary: GatewayDrainSocketSummary) => void
  },
): Promise<void> {
  const targets = [...sockets]
  const counts = {
    hasNotice: notice !== undefined,
    targetCount: targets.length,
    skippedClosedOnEntry: 0,
    skippedNotOpen: 0,
    skippedBackpressure: 0,
    sentCount: 0,
    sendCallbackCount: 0,
    sendTimeoutCount: 0,
    sendThrowCount: 0,
    closeAttemptCount: 0,
    closeThrowCount: 0,
    graceTerminatedCount: 0,
  }
  const emitSummary = () => {
    try {
      options?.onSummary?.(Object.freeze({ ...counts }))
    } catch {}
  }
  if (targets.length === 0) {
    emitSummary()
    return Promise.resolve()
  }
  const sendTimeoutMs = options?.sendTimeoutMs ?? DRAIN_SEND_TIMEOUT_MS
  const graceMs = options?.graceMs ?? DRAIN_GRACE_MS
  const payload = notice ? JSON.stringify({ type: 'room:drain', ...notice } satisfies RoomDrainFrame) : null

  return new Promise<void>((resolve) => {
    const pending = new Set<DrainableSocket>()
    const closeListeners = new Map<DrainableSocket, () => void>()
    const sendTimers = new Set<ReturnType<typeof setTimeout>>()
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let deferResolve = false

    const resolveOnce = () => {
      if (settled) return
      settled = true
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      for (const timer of sendTimers) clearTimeout(timer)
      sendTimers.clear()
      for (const [socket, listener] of closeListeners) socket.off('close', listener)
      closeListeners.clear()
      emitSummary()
      resolve()
    }

    const closeSocket = (socket: DrainableSocket) => {
      if (socket.readyState !== WebSocket.OPEN) return
      counts.closeAttemptCount++
      try {
        socket.close(DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON)
      } catch {
        counts.closeThrowCount++
        markTransportReset(socket)
        socket.terminate()
      }
    }

    for (const socket of targets) {
      if (socket.readyState === WebSocket.CLOSED) {
        counts.skippedClosedOnEntry++
        continue
      }
      pending.add(socket)
      const onClose = () => {
        pending.delete(socket)
        closeListeners.delete(socket)
        if (!deferResolve && pending.size === 0) resolveOnce()
      }
      closeListeners.set(socket, onClose)
      socket.once('close', onClose)
    }

    if (pending.size === 0) {
      resolveOnce()
      return
    }

    deferResolve = true
    try {
      for (const socket of [...pending]) {
        if (socket.readyState !== WebSocket.OPEN) {
          counts.skippedNotOpen++
          continue
        }
        if (payload === null) {
          closeSocket(socket)
          continue
        }
        if (!canSendFrame(socket, payload)) {
          counts.skippedBackpressure++
          continue
        }
        let finished = false
        const finishSend = (outcome: 'callback' | 'timeout' | 'throw') => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          sendTimers.delete(timer)
          if (outcome === 'callback') counts.sendCallbackCount++
          else if (outcome === 'timeout') counts.sendTimeoutCount++
          closeSocket(socket)
        }
        const timer = setTimeout(() => finishSend('timeout'), sendTimeoutMs)
        timer.unref?.()
        sendTimers.add(timer)
        counts.sentCount++
        try {
          socket.send(payload, () => finishSend('callback'))
        } catch {
          counts.sentCount--
          counts.sendThrowCount++
          finishSend('throw')
        }
      }
    } finally {
      deferResolve = false
    }

    if (settled || pending.size === 0) {
      resolveOnce()
      return
    }

    graceTimer = setTimeout(() => {
      deferResolve = true
      try {
        for (const socket of [...pending]) {
          if (socket.readyState !== WebSocket.CLOSED) {
            counts.graceTerminatedCount++
            markTransportReset(socket)
            socket.terminate()
          }
        }
      } finally {
        deferResolve = false
      }
      resolveOnce()
    }, graceMs)
    graceTimer.unref?.()
  })
}

export function createGatewayDrainController({
  markDraining,
  abortLifetime,
  closeSockets,
  closeServer,
  cleanupPresence,
  exit,
  hardExitMs = DEFAULT_HARD_EXIT_MS,
}: {
  markDraining: () => void
  abortLifetime: () => void
  closeSockets: (notice?: GatewayDrainNotice) => Promise<void>
  closeServer: () => Promise<void>
  cleanupPresence: () => Promise<void>
  exit: (code: number) => void
  hardExitMs?: number
}): { drain: (notice?: unknown) => boolean; isDraining: () => boolean } {
  let started = false
  let exited = false
  const exitOnce = (code: number) => {
    if (exited) return
    exited = true
    exit(code)
  }

  return {
    isDraining: () => started,
    drain: (notice?: unknown) => {
      if (started) return false
      let parsed: GatewayDrainNotice | undefined
      if (notice !== undefined) {
        const next = parseDrainNotice(notice)
        if (!next) return false
        parsed = next
      }
      started = true
      markDraining()
      abortLifetime()
      const hardExitTimer = setTimeout(() => exitOnce(0), hardExitMs)
      hardExitTimer.unref?.()
      void Promise.all([closeSockets(parsed), closeServer()])
        .then(cleanupPresence)
        .catch(() => {})
        .finally(() => {
          clearTimeout(hardExitTimer)
          exitOnce(0)
        })
      return true
    },
  }
}
