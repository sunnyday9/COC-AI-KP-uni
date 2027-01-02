/**
 * Room WebSocket adapter (Phase B3, 架构方案 v2.0 §6.2) — 房间事件流。
 *
 * 客户端帧：
 *   room:join   { roomId, lastSeq? }                     —— 加入房间事件流（校验成员资格）
 *   room:leave  { roomId }                     —— 离开
 *   room:sync   { roomId, lastSeq }            —— 断线重连：增量补齐（缺口大 → 全量快照）
 *   room:action { roomId, action }             —— 动作（聊天/表态），串行入队处理
 * 服务端帧：
 *   room:state  { roomId, snapshot, seq, kpTurnPending } —— 全量（加入/快照过期）
 *   room:event  { roomId, seq, type, payload } —— 增量事件流（全序）
 *   room:error  { roomId, error }
 *
 * 职责边界（架构评审候选 4 / D-33）：本文件只做「JSON 帧编解码 + socket
 * 生命周期接线」——订阅注册表、扇出挂接幂等、sync/join/action 的帧规划
 * 在 roomLedger.ts（订阅簿）；成员资格/实例 materialize/聊天领域逻辑在
 * RoomService（ADR-0001）。
 */
import type { WebSocket } from 'ws'
import { ROOM_RUNTIME, ROOM_WORKER_FAILOVER_ENABLED, ROOM_WORKER_LEASE_MS } from '../config.js'
import { isKpTurnPending, routeSocketCommand } from '../services/roomCommands.js'
import { awaitRoomCommandResult, isPendingRoomCommand, RoomActionConflictError, RoomRelayUnavailable, ROOM_RESULT_RETENTION_MS, type PendingRoomCommand } from '../services/roomMailbox.js'
import { releaseGatewayPresence, releaseGatewaySocketPresence } from './gatewayPresence.js'
import { resumeGatewaySocket } from './gatewayRooms.js'
import type { RoomActionResult, RoomServerFrame } from '../../../shared/types/room.js'
import type { RoomEvent, RoomService } from '../services/roomService.js'
import { handleOwnerWsDisconnect } from '../services/roomService.js'
import { cleanupSocket, ensureFanout, planAction, planDirectReplay, planJoin, planSync, roomIdsOfSocket, subscribeSocket, subscribersOf, unsubscribeGatewaySocket, unsubscribeSocket } from './roomLedger.js'
import { errorMessage } from '../utils/errors.js'
import { logger } from '../utils/logging.js'
import { isTransportReset, markTransportReset, roomEventFrame, sendFrame, type FrameRecipient } from './sendFrame.js'

const directUsers = new WeakMap<object, number>()
/** Per-socket stage-two waiter slots keyed by room+actionId so retries reuse the same slot without cross-room collisions. */
const pendingActionResults = new WeakMap<object, Map<string, PendingResultSlot>>()
const maxPendingActionResults = 64

interface PendingResultSlot {
  /** In-flight routes still holding the slot before a stage-two waiter owns it. */
  reservations: number
  controller?: AbortController
}

interface PendingResultReservation {
  key: string
  active: Map<string, PendingResultSlot>
  slot: PendingResultSlot
  release: () => void
}

function waiterKey(roomId: string, actionId: string): string {
  return `${roomId}\0${actionId}`
}

/** Drop a slot only once nothing holds it and no waiter owns it. */
function dropIdlePendingResultSlot(
  socket: WebSocket, key: string, active: Map<string, PendingResultSlot>, slot: PendingResultSlot,
): void {
  if (pendingActionResults.get(socket) !== active || slot.reservations > 0 || slot.controller) return
  active.delete(key)
  if (!active.size) pendingActionResults.delete(socket)
}

/**
 * Claim a per-socket slot synchronously, before the route can enqueue anything.
 * A read-only pre-check would let two chats admitted at 63 tracked waiters both
 * emit `room:action:queued`, and only the second one would hit the cap after its
 * durable row already exists.
 */
function reservePendingResultSlot(
  socket: WebSocket, roomId: string, actionId: string,
): PendingResultReservation | null {
  const key = waiterKey(roomId, actionId)
  const active = pendingActionResults.get(socket) ?? new Map<string, PendingResultSlot>()
  const existing = active.get(key)
  if (!existing && active.size >= maxPendingActionResults) return null
  const slot = existing ?? { reservations: 0 }
  if (!existing) {
    active.set(key, slot)
    pendingActionResults.set(socket, active)
  }
  slot.reservations += 1
  let released = false
  return {
    key,
    active,
    slot,
    release: () => {
      if (released) return
      released = true
      slot.reservations -= 1
      dropIdlePendingResultSlot(socket, key, active, slot)
    },
  }
}

function send(socket: WebSocket, obj: unknown): void {
  if (socket.readyState !== 1 /* WebSocket.OPEN */) return
  let frame: string
  try {
    frame = JSON.stringify(obj)
  } catch (err) {
    logger.warn('room ws send serialization failed, frame dropped', { error: errorMessage(err) })
    return
  }
  sendFrame(socket, frame)
}

function sendRoomState(socket: WebSocket, roomId: string, room: RoomService): void {
  const snapshot = room.snapshot()
  const frame: RoomServerFrame = {
    type: 'room:state',
    roomId,
    actionReceipts: true,
    snapshot,
    seq: snapshot.seq,
    kpTurnPending: isKpTurnPending(snapshot),
    members: room.getMembers(),
  }
  send(socket, frame)
}

/** 扇出房间事件（全序 seq 已由 RoomService 分配；编码在此，注册表在订阅簿）。 */
function broadcast(roomId: string, event: RoomEvent, seq: number): void {
  const frame = JSON.stringify(roomEventFrame(roomId, seq, event))
  for (const s of subscribersOf(roomId)) {
    sendFrame(s, frame)
  }
}

function notifyDissolvedDirect(roomId: string): void {
  const frame = JSON.stringify({
    type: 'room:error',
    roomId,
    error: '房间已解散',
    removedReason: 'dissolved',
  })
  for (const subscriber of subscribersOf(roomId)) {
    unsubscribeSocket(subscriber, roomId)
    sendFrame(subscriber, frame)
  }
}

function resetDirectSocket(socket: FrameRecipient): void {
  if (socket.readyState !== 1) return
  markTransportReset(socket)
  socket.terminate()
}

function readCursor(raw: unknown): number {
  const { lastSeq } = raw as { lastSeq?: unknown }
  return typeof lastSeq === 'number' && Number.isSafeInteger(lastSeq) && lastSeq > 0 ? lastSeq : 0
}

/** 处理 room:join — 成员资格 → 订阅 → 全量快照。 */
export async function handleRoomJoin(socket: WebSocket, userId: number, raw: unknown, signal?: AbortSignal): Promise<void> {
  const roomId = String((raw as { roomId?: unknown }).roomId ?? '')
  if (!roomId) {
    send(socket, { type: 'room:error', roomId: '', error: 'roomId required' })
    return
  }
  const lastSeq = readCursor(raw)
  if (ROOM_RUNTIME === 'gateway') return resumeGatewaySocket(socket, roomId, userId, lastSeq, signal)
  const plan = await planJoin(roomId, userId, `user_${userId}`, ROOM_WORKER_FAILOVER_ENABLED ? { signal } : undefined)
  if (!plan.ok) {
    send(socket, { type: 'room:error', roomId, error: plan.error })
    return
  }
  const room = plan.room
  if (socket.readyState !== 1) return
  const attached = ensureFanout(
    room,
    (event, seq) => broadcast(roomId, event, seq),
    () => subscribersOf(roomId).forEach(resetDirectSocket),
    () => notifyDissolvedDirect(roomId),
  )
  if (!attached) {
    resetDirectSocket(socket)
    return
  }
  directUsers.set(socket, userId)
  subscribeSocket(socket, roomId)
  const replay = planDirectReplay(room, lastSeq, true)
  if (replay.kind === 'delta') {
    sendReplay(socket, roomId, room.getSeq(), replay.events)
  } else {
    sendRoomState(socket, roomId, room)
  }
  logger.info('room join', { roomId, userId })
}

/** 处理 room:leave — 取消订阅。 */
export function handleRoomLeave(socket: WebSocket, roomId: string): void {
  if (ROOM_RUNTIME === 'gateway') {
    unsubscribeGatewaySocket(socket, roomId)
    releaseGatewayPresence(socket, roomId)
  } else unsubscribeSocket(socket, roomId)
}

/** 处理 room:sync — 订阅簿规划增量/全量；编码在本层。 */
export async function handleRoomSync(socket: WebSocket, userId: number, raw: unknown, signal?: AbortSignal): Promise<void> {
  const roomId = String((raw as { roomId?: unknown }).roomId ?? '')
  const lastSeq = readCursor(raw)
  if (ROOM_RUNTIME === 'gateway') return resumeGatewaySocket(socket, roomId, userId, lastSeq, signal)
  const plan = await planSync(roomId, userId, lastSeq)
  if (plan.kind === 'error') {
    send(socket, { type: 'room:error', roomId, error: plan.error })
    return
  }
  if (plan.kind === 'full') {
    // 缺口过大或无需增量 → 全量快照（客户端按 seq 对账）
    sendRoomState(socket, roomId, plan.room)
    return
  }
  // 增量补齐：补发 lastSeq 之后的事件（客户端按 seq 应用）
  sendReplay(socket, roomId, plan.room.getSeq(), plan.events)
}

function sendReplay(socket: WebSocket, roomId: string, seq: number, events: { seq: number; event: RoomEvent }[]): void {
  for (const entry of events) {
    send(socket, roomEventFrame(roomId, entry.seq, entry.event))
  }
  send(socket, { type: 'room:sync:done', roomId, seq, actionReceipts: true })
}

/**
 * Keep a committed chat's result for a socket that already left the gateway
 * wait. The durable row belongs to the worker; closing the socket only stops
 * this waiter, so a recovered worker can still finish the command.
 */
function trackPendingActionResult(
  socket: WebSocket, roomId: string, actionId: string, command: PendingRoomCommand,
  reservation: PendingResultReservation,
): void {
  const { key, active, slot } = reservation
  // The socket closed and dropped its slot map; the reservation still releases itself.
  if (pendingActionResults.get(socket) !== active) return
  slot.controller?.abort()
  const controller = new AbortController()
  const deadline = new AbortController()
  const timer = setTimeout(
    () => deadline.abort(),
    Math.max(1, command.expiresAt + ROOM_WORKER_LEASE_MS + ROOM_RESULT_RETENTION_MS - Date.now()),
  )
  timer.unref?.()
  slot.controller = controller
  void awaitRoomCommandResult(command.requestId, AbortSignal.any([controller.signal, deadline.signal]))
    .then((value) => {
      const result = value as RoomActionResult | undefined
      if (!result || typeof result !== 'object' || !('status' in result)) return
      send(socket, { type: 'room:action:result', roomId, actionId, ...result })
    })
    .catch((error: unknown) => {
      // A closed socket or replaced retry owns no waiter. Any other failure,
      // including a row swept before this waiter saw a result, must surface now.
      if (controller.signal.aborted || !(error instanceof RoomRelayUnavailable)) return
      send(socket, {
        type: 'room:action:result', roomId, actionId,
        status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达，请重试。',
      })
    })
    .finally(() => {
      clearTimeout(timer)
      if (slot.controller === controller) slot.controller = undefined
      dropIdlePendingResultSlot(socket, key, active, slot)
    })
}

/** Socket close: abort stage-two waiters without touching the durable rows. */
function abortPendingActionResults(socket: WebSocket): void {
  const active = pendingActionResults.get(socket)
  if (!active) return
  pendingActionResults.delete(socket)
  for (const slot of active.values()) slot.controller?.abort()
}

/** 处理 room:action — 聊天（触发 KP 回合）/ 表态，串行入队（RoomService.enqueue）。 */
export async function handleRoomAction(
  socket: WebSocket, userId: number, raw: unknown, signal?: AbortSignal, onEnqueued?: () => void,
): Promise<void> {
  const roomId = String((raw as { roomId?: unknown }).roomId ?? '')
  const action = (raw as { action?: unknown }).action as { type?: string; payload?: unknown } | undefined
  const actionId = (raw as { actionId?: unknown }).actionId
  if (actionId !== undefined) {
    if (typeof actionId !== 'string' || actionId.length > 80) {
      send(socket, { type: 'room:error', roomId, error: '行动编号无效。' })
      return
    }
    const sendResult = (result: RoomActionResult) => send(socket, {
      type: 'room:action:result', roomId, actionId, ...result,
    })
    const rawContent = (action?.payload as { content?: unknown } | undefined)?.content
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(actionId) || !roomId || action?.type !== 'chat' ||
        typeof rawContent !== 'string' || !rawContent.trim()) {
      sendResult({ status: 'rejected', code: 'invalid_action', error: '行动编号或消息内容无效。' })
      return
    }
    try {
      if (ROOM_RUNTIME === 'gateway') {
        const reservation = reservePendingResultSlot(socket, roomId, actionId)
        if (!reservation) {
          sendResult({ status: 'busy', code: 'room_busy', error: '房间待处理的操作已满，请稍后重试。' })
          return
        }
        try {
          const enqueue = (expiresAt: number) => {
            // The mailbox committed the row; acknowledge before the worker runs.
            send(socket, {
              type: 'room:action:queued', roomId, actionId,
              ttlMs: Math.max(0, Math.round(expiresAt - Date.now())), expiresAt,
            })
            onEnqueued?.()
          }
          const result = await routeSocketCommand(
            'chat', userId, roomId, [rawContent.trim(), actionId], signal, enqueue, actionId,
          )
          if (isPendingRoomCommand(result)) {
            trackPendingActionResult(socket, roomId, actionId, result, reservation)
            return
          }
          sendResult(result ?? { status: 'rejected', code: 'not_member', error: '你已不在该房间内。' })
        } finally {
          reservation.release()
        }
        return
      }
      const plan = await planAction(roomId, userId)
      if (!plan.ok) {
        if (plan.error === 'room not active') {
          sendResult({ status: 'retry', code: 'room_inactive', error: '房间尚未连接，请重新进入后重试。' })
        } else {
          sendResult({ status: 'rejected', code: 'not_member', error: '你已不在该房间内。' })
        }
        return
      }
      const task = plan.room.queuePlayerChat(userId, rawContent.trim(), actionId)
      sendResult(task ? await task : { status: 'busy', code: 'room_busy', error: '房间待处理的操作已满，请稍后重试。' })
    } catch (error) {
      if (error instanceof RoomActionConflictError) {
        sendResult({ status: 'rejected', code: 'action_conflict', error: '此行动编号已用于另一条消息。' })
        return
      }
      logger.warn('room action failed', { roomId, error: errorMessage(error) })
      sendResult({ status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达，请重试。' })
    }
    return
  }
  if (!roomId || !action?.type) {
    send(socket, { type: 'room:error', roomId, error: 'roomId and action.type required' })
    return
  }
  if (ROOM_RUNTIME === 'gateway') {
    if (action.type === 'chat') {
      const content = String((action.payload as { content?: unknown } | undefined)?.content ?? '').trim()
      if (!content) {
        send(socket, { type: 'room:error', roomId, error: 'chat content required' })
        return
      }
      const result = await routeSocketCommand('chat', userId, roomId, [content], signal)
      if (!result || 'error' in result) {
        send(socket, { type: 'room:error', roomId, error: result && result.code !== 'not_member' ? result.error : 'not a room member' })
      }
    } else if (action.type === 'retry_kp') {
      const result = await routeSocketCommand('retry', userId, roomId, [], signal)
      if (result === 'busy') {
        send(socket, { type: 'room:error', roomId, error: '房间待处理的操作已满，请稍后重试。' })
      } else if (!result) {
        send(socket, { type: 'room:error', roomId, error: result === null ? 'not a room member' : '只有当前房主可以重试 KP。' })
      }
    } else {
      send(socket, { type: 'room:error', roomId, error: 'unknown action type: ' + action.type })
    }
    return
  }
  const plan = await planAction(roomId, userId)
  if (!plan.ok) {
    send(socket, { type: 'room:error', roomId, error: plan.error })
    return
  }
  const room = plan.room
  const busy = () => send(socket, { type: 'room:error', roomId, error: '房间待处理的操作已满，请稍后重试。' })
  let task: Promise<unknown> | null
  if (action.type === 'chat') {
    const content = String((action.payload as { content?: unknown } | undefined)?.content ?? '').trim()
    if (!content) {
      send(socket, { type: 'room:error', roomId, error: 'chat content required' })
      return
    }
    task = room.queuePlayerChat(userId, content)?.then((result) => {
      if (result.status === 'busy') busy()
      if ('error' in result && result.status !== 'busy') {
        send(socket, { type: 'room:error', roomId, error: result.code === 'not_member' ? 'not a room member' : result.error })
      }
    }) ?? null
  } else if (action.type === 'retry_kp') {
    task = room.enqueueClientAction(async () => {
      if (!await room.retryKpTurn(userId)) {
        send(socket, { type: 'room:error', roomId, error: '只有当前房主可以重试 KP。' })
      }
    })
  } else {
    send(socket, { type: 'room:error', roomId, error: `unknown action type: ${action.type}` })
    return
  }
  if (!task) {
    busy()
    return
  }
  void task.catch((error: unknown) => {
    logger.warn('room action failed', { roomId, error: errorMessage(error) })
    send(socket, { type: 'room:error', roomId, error: '房间暂时无法处理该操作，请稍后重试。' })
  })
}

/** 连接关闭：清理所有订阅（注册表在订阅簿）。
 *  服务端因消息大小或发送缓冲超限断开连接时只清理订阅。普通房主断线触发转让或解散（ADR-0005；
 *  领域内判定脱机者身份：非 owner 断线不动房间，成员行保留——主动离开走 REST leave）。 */
export async function cleanupSocketRooms(socket: WebSocket, userId?: number | null): Promise<void> {
  const roomIds = roomIdsOfSocket(socket)
  if (ROOM_RUNTIME === 'gateway') {
    abortPendingActionResults(socket)
    releaseGatewaySocketPresence(socket, !isTransportReset(socket))
    for (const roomId of roomIds) unsubscribeGatewaySocket(socket, roomId)
    return
  }
  cleanupSocket(socket)
  if (!userId || isTransportReset(socket)) return
  await Promise.all(roomIds.map((roomId) => handleOwnerWsDisconnect(roomId, userId, () =>
    !subscribersOf(roomId).some((subscriber) => subscriber.readyState === 1 && directUsers.get(subscriber) === userId),
  )))
}
