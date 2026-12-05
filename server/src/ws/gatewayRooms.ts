import { setTimeout as delay } from 'node:timers/promises'
import { planCommittedRoomDelivery } from '../services/roomService.js'
import { logger } from '../utils/logging.js'
import { errorMessage } from '../utils/errors.js'
import {
  advanceGatewaySubscription, confirmGatewaySubscription, gatewayDeliveredSequence, gatewayDeliverySubscribers,
  gatewayRoomIds, isGatewaySubscriptionCurrent, planGatewayResume, planGatewaySnapshot,
  reserveGatewaySubscription, rollbackGatewaySubscription, unsubscribeGatewaySocket,
  type GatewaySubscription, type RoomSubscriber,
} from './roomLedger.js'
import { confirmGatewayPresence, releaseGatewayPresence } from './gatewayPresence.js'
import { canSendFrame, markTransportReset, MAX_PENDING_BYTES, roomEventFrame, sendFrame, writeResumeFrame } from './sendFrame.js'

const MAX_CONCURRENT_GAP_RECOVERIES = 16

interface RoomGap {
  subscription: GatewaySubscription
  throughSeq: number
}

export async function resumeGatewaySocket(
  socket: RoomSubscriber, roomId: string, userId: number, lastSeq: number, signal?: AbortSignal,
): Promise<void> {
  const subscription = reserveGatewaySubscription(socket, roomId, userId)
  const send = (frame: unknown) => sendFrame(socket, JSON.stringify(frame))
  if (!subscription) {
    send({ type: 'room:error', roomId, error: 'Room subscription limit reached.' })
    return
  }

  let membershipLost = false
  const current = () => socket.readyState === 1 && isGatewaySubscriptionCurrent(subscription)
  const notMember = () => {
    membershipLost = true
    send({ type: 'room:error', roomId, error: 'not a room member' })
  }
  const finish = async (frame: unknown, seq: number) => {
    const encoded = JSON.stringify(frame)
    if (!current() || !canSendFrame(socket, encoded)) return
    let frameWritten = false
    try {
      const present = await confirmGatewayPresence(
        socket, roomId, userId, current, async () => {
          frameWritten = await writeResumeFrame(socket, encoded)
          return frameWritten
        },
      )
      // An ordinary close can start after the first frame and before presence commits.
      if (present && confirmGatewaySubscription(subscription, seq)) return
      if (current()) {
        if (frameWritten) resetForReplay(socket)
        else notMember()
      }
    } catch (error) {
      if (frameWritten && current()) resetForReplay(socket)
      throw error
    }
  }
  try {
    const plan = await planGatewayResume(roomId, userId, lastSeq, current, signal)
    if (!plan || !current()) return
    if (plan.kind === 'not-member') {
      notMember()
      return
    }
    for (const frame of plan.frames) sendFrame(socket, frame)
    await finish(plan.terminal, plan.seq)
  } finally {
    if (rollbackGatewaySubscription(subscription, membershipLost)) releaseGatewayPresence(socket, roomId)
  }
}

function resetForReplay(socket: RoomSubscriber): void {
  markTransportReset(socket)
  socket.terminate()
}

/** Share one authorized snapshot across the lagging subscriptions on this gateway. */
async function recoverRoomGap(roomId: string, gaps: RoomGap[], signal: AbortSignal): Promise<void> {
  const deliveredSequence = ({ subscription }: RoomGap) => !signal.aborted && subscription.socket.readyState === 1
    ? gatewayDeliveredSequence(subscription)
    : null
  const requester = gaps.find((gap) => deliveredSequence(gap) !== null)
  if (!requester) return
  try {
    const terminal = await planGatewaySnapshot(roomId, requester.subscription.userId, signal)
    // Fan-out will discard the requester's subscription if membership changed.
    if (!terminal) return
    const members = new Set(terminal.members.map(({ userId }) => userId))
    const frame = JSON.stringify(terminal)
    const fits = Buffer.byteLength(frame) <= MAX_PENDING_BYTES
    await Promise.all(gaps.map(async (gap) => {
      const { subscription, throughSeq } = gap
      const { socket, userId } = subscription
      const seq = deliveredSequence(gap)
      if (seq === null || seq >= throughSeq || !members.has(userId)) return
      if (!fits || terminal.seq < throughSeq) {
        resetForReplay(socket)
        return
      }
      const written = await writeResumeFrame(socket, frame)
      if (written && !signal.aborted && socket.readyState === 1) advanceGatewaySubscription(subscription, terminal.seq)
    }))
  } catch (error) {
    if (signal.aborted) return
    logger.warn('Gateway room gap snapshot unavailable', { roomId, error: errorMessage(error) })
    for (const gap of gaps) if (deliveredSequence(gap) !== null) resetForReplay(gap.subscription.socket)
  }
}

export async function runGatewayRoomFanout(signal: AbortSignal): Promise<void> {
  const recovering = new Set<string>()
  let lastRecoveryRoom: string | undefined
  while (!signal.aborted) {
    let advancedSubscription = false
    const activeRooms = gatewayRoomIds(lastRecoveryRoom)
    for (let first = 0; first < activeRooms.length && !signal.aborted; first += 16) {
      const page = activeRooms.slice(first, first + 16).flatMap((roomId) => {
        const listeners = gatewayDeliverySubscribers(roomId)
        return listeners.length ? [{ roomId, listeners }] : []
      })
      if (!page.length) continue
      try {
        const changes = await planCommittedRoomDelivery(page.map(({ roomId, listeners }) => ({
          roomId,
          seq: Math.min(...listeners.map(({ seq }) => seq)),
          userIds: [...new Set(listeners.map(({ subscription }) => subscription.userId))],
        })))
        for (const { roomId, deliveryFor } of changes) {
          const selected = page.find((entry) => entry.roomId === roomId)?.listeners
          const gaps: RoomGap[] = []
          for (const { subscription } of selected ?? []) {
            const seq = gatewayDeliveredSequence(subscription)
            if (seq === null) continue
            const { socket, userId } = subscription
            const delivery = deliveryFor(userId, seq)
            if (delivery.kind === 'removed') {
              unsubscribeGatewaySocket(socket, roomId)
              releaseGatewayPresence(socket, roomId)
              sendFrame(socket, JSON.stringify({
                type: 'room:error', roomId, error: 'not a room member',
                removedReason: delivery.reason,
              }))
              continue
            }
            if (delivery.kind === 'gap') {
              gaps.push({ subscription, throughSeq: delivery.throughSeq })
              continue
            }
            let deliveredSeq = seq
            for (const event of delivery.events) {
              sendFrame(socket, JSON.stringify(roomEventFrame(roomId, event.seq, event)))
              if (socket.readyState !== 1) break
              deliveredSeq = event.seq
            }
            if (deliveredSeq > seq) {
              advanceGatewaySubscription(subscription, deliveredSeq)
              advancedSubscription = true
            }
          }
          if (gaps.length && recovering.size < MAX_CONCURRENT_GAP_RECOVERIES && !recovering.has(roomId)) {
            lastRecoveryRoom = roomId
            recovering.add(roomId)
            void recoverRoomGap(roomId, gaps, signal).finally(() => { recovering.delete(roomId) })
          }
        }
      } catch (error) {
        logger.warn('Gateway room fanout unavailable', { error: errorMessage(error) })
      }
    }
    await delay(advancedSubscription ? 35 : 75, undefined, { signal }).catch(() => {})
  }
}
