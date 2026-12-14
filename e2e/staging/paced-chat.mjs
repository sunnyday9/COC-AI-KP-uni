import {
  CHAT_CONFIRMATION_TIMEOUT_MS, STORAGE_RETRY_DELAYS_MS,
} from '../../shared/constants/roomChatRetry.ts'
import {
  initialChatDelivery, transitionChatDelivery, unreconciledChatWindowMs,
} from '../../shared/constants/chatRetryMachine.ts'

const PACED_RESPONSE_POLL_MS = 75
const RECONNECT_POLL_MS = 50

/** Private handoff for an expired poll acknowledgement; external callers get undefined. */
const POLL_ACK_EXPIRED = Symbol('pollAckExpired')
let handingOffPollAck = false
/** Reply index and count of the latest generic reconnect resend per action. */
const latestGenericResends = new WeakMap()
/** Active delivery-window predicate per action while driven by runPacedChat. */
const withinDeliveryWindows = new WeakMap()

export async function waitForPacedResponse(read, deadlineAt, {
  now = () => performance.now(),
  pause = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
} = {}) {
  while (now() < deadlineAt) {
    const response = await read()
    if (response !== undefined) return response

    const remainingMs = deadlineAt - now()
    if (remainingMs <= 0) break
    await pause(Math.min(PACED_RESPONSE_POLL_MS, remainingMs))
  }

  // A response may have arrived during the final sleep. The reader owns the
  // deadline filter so a receipt timestamped after the deadline is rejected.
  return read()
}

function confirmed(action) {
  return action.ack !== undefined
    || action.echo !== undefined
    || action.replayEcho !== undefined
    || action.turn !== undefined
    || action.replayTurn !== undefined
}

export function canResendPacedChat(action) {
  const lastStatus = action.replies.at(-1)?.status
  const withinWindow = withinDeliveryWindows.get(action)
  if (withinWindow && !withinWindow()) return false
  return action.firstDispatchAt !== undefined && !confirmed(action) && !action.exhausted
    && lastStatus !== 'rejected' && lastStatus !== 'busy'
}

export function bindReconnectResumeHook(action) {
  return (resume) => {
    let pollDispatchAt
    let pollClock
    let pollNow
    const pollAckStub = (info) => {
      if (action.resume === pollAckStub) delete action.resume
      if (!Number.isFinite(pollDispatchAt)) return undefined
      if (typeof pollNow === 'number' && typeof pollClock === 'function'
        && pollClock() - pollNow >= RECONNECT_POLL_MS) {
        pollDispatchAt = undefined
        return handingOffPollAck ? POLL_ACK_EXPIRED : undefined
      }
      const dispatchAt = pollDispatchAt
      pollDispatchAt = undefined
      action.reconnectResends ??= []
      action.reconnectResends.push({ phase: info.phase, gateway: info.gateway, dispatchAt })
      return dispatchAt
    }
    const hook = (info) => {
      if (action.resume === hook) delete action.resume
      const dispatchAt = resume()
      if (!Number.isFinite(dispatchAt)) return undefined
      action.reconnectResends ??= []
      action.reconnectResends.push({ phase: info.phase, gateway: info.gateway, dispatchAt })
      return dispatchAt
    }
    action.resume = hook
    return (result) => {
      if (result?.viaPoll && Number.isFinite(result.dispatchAt) && !confirmed(action) && action.resume === hook) {
        pollDispatchAt = result.dispatchAt
        pollClock = typeof result.now === 'function' ? result.now : undefined
        pollNow = pollClock?.()
        action.resume = pollAckStub
        return () => {
          if (action.resume === pollAckStub) delete action.resume
        }
      }
      if (action.resume === hook || action.resume === pollAckStub) delete action.resume
      return undefined
    }
  }
}

/**
 * Resend after a verified reconnect. An action with a `resume` hook is owned by
 * its `runPacedChat` loop: the hook performs the single controlled resend so
 * this path and the loop never send the same action twice.
 */
export function resendPacedChatsAfterReconnect(pending, { send, phase, gateway }) {
  let count = 0
  for (const action of pending) {
    if (!canResendPacedChat(action)) {
      pending.delete(action)
      continue
    }
    if (typeof action.resume === 'function') {
      handingOffPollAck = true
      let resumedAt
      try {
        resumedAt = action.resume({ phase, gateway })
      } finally {
        handingOffPollAck = false
      }
      if (resumedAt !== POLL_ACK_EXPIRED) {
        if (Number.isFinite(resumedAt)) count++
        continue
      }
      // The poll acknowledgement belonged to an older reconnect, so this
      // reconnect's frame still has to reach the wire.
      delete action.resume
    }
    const replyIndex = action.replies.length
    const dispatchAt = send(action)
    if (!Number.isFinite(dispatchAt)) continue
    action.attempts++
    action.reconnectResends ??= []
    action.reconnectResends.push({ phase, gateway, dispatchAt })
    latestGenericResends.set(action, {
      dispatchAt,
      replyIndex,
      count: (latestGenericResends.get(action)?.count ?? 0) + 1,
    })
    count++
  }
  return count
}

/**
 * Drive one paced action through the shared delivery machine.
 *
 * The loop is the only sender for its action id: the initial dispatch, storage
 * retries, the durable queue wait, and the single resend after a reconnect all
 * go through `send()`. Pass `durable` plus `onAwaitReconnect` to keep a chat
 * alive across socket swaps; without them the legacy behaviour stops at the
 * first disconnect, exactly as before.
 */
export async function runPacedChat(action, {
  send,
  waitForResponse,
  pause = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
  isConnected = () => true,
  now = () => performance.now(),
  durable = false,
  retryWindowMs = unreconciledChatWindowMs(STORAGE_RETRY_DELAYS_MS),
  stopAt,
  onAwaitReconnect,
} = {}) {
  const policy = { confirmationMs: CHAT_CONFIRMATION_TIMEOUT_MS, retryDelaysMs: STORAGE_RETRY_DELAYS_MS, durable }
  let delivery = initialChatDelivery(now(), retryWindowMs)
  let clearPollAck
  const connected = () => isConnected() !== false
  const stoppedByDeadline = () => stopAt !== undefined && now() >= stopAt
  const effectiveCeiling = (target) => (stopAt === undefined ? target : Math.min(target, stopAt))
  withinDeliveryWindows.set(action, () => now() < effectiveCeiling(delivery.windowEndsAt))

  const apply = (event) => {
    const step = transitionChatDelivery(delivery, event, policy)
    delivery = step.state
    return step
  }
  const sendAttempt = () => {
    const replyIndex = action.replies.length
    const dispatchAt = send()
    return Number.isFinite(dispatchAt) ? { dispatchAt, replyIndex } : undefined
  }
  const dispatch = () => {
    apply({ type: 'dispatch', at: now() })
    return sendAttempt()
  }
  /**
   * Adopt an attempt that a reconnect sent outside this loop's control.
   * Returns undefined when no resend happened, null when the window closed.
   */
  const syncOutOfBandReconnect = (attemptsBefore, genericResendsBefore) => {
    const latest = latestGenericResends.get(action)
    if ((action.attempts ?? 0) <= attemptsBefore && (latest?.count ?? 0) <= genericResendsBefore) return undefined
    clearPollAck?.()
    clearPollAck = undefined
    const resumed = apply({ type: 'resume', at: now() })
    if (!resumed.dispatch) return null
    if ((latest?.count ?? 0) > genericResendsBefore) {
      return { dispatchAt: latest.dispatchAt, replyIndex: latest.replyIndex }
    }
    const lastResend = action.reconnectResends?.at(-1)
    return { dispatchAt: lastResend?.dispatchAt ?? now(), replyIndex: action.replies.length }
  }
  const read = (attempt, deadlineAt) => waitForResponse(() => {
    if (confirmed(action)) return { status: 'pending' }
    const candidate = action.replies[attempt.replyIndex]
    const receiptTime = action.started + candidate?.ms
    const inWindow = !Number.isFinite(receiptTime) || receiptTime <= deadlineAt
    if (inWindow && (candidate?.status === 'completed' || candidate?.status === 'busy' || candidate?.status === 'rejected')) {
      return candidate
    }
    if (!connected()) return { status: 'disconnected' }
    if (!inWindow) return undefined
    return candidate
  }, deadlineAt)

  /** Wait for the verified replacement socket; the hook and the poll share one resend. */
  const suspend = async () => {
    clearPollAck?.()
    clearPollAck = undefined
    apply({ type: 'ws_disconnected', at: now() })
    if (typeof onAwaitReconnect !== 'function') return undefined
    let settle
    let resumedByHook = false
    let resumedAttempt
    const resumed = new Promise((resolve) => { settle = (attempt) => { if (settle) { settle = undefined; resolve(attempt) } } })
    const settleConfirmed = () => {
      if (confirmed(action)) {
        apply({ type: 'result', at: now(), status: 'completed' })
        settle({ confirmed: true })
        return true
      }
      const terminal = action.replies.find((reply) => reply?.status === 'busy' || reply?.status === 'rejected')
      if (!terminal) return false
      apply({ type: 'result', at: now(), status: terminal.status, code: terminal.code, error: terminal.error })
      settle({ confirmed: true })
      return true
    }
    const resume = () => {
      if (!settle) return undefined
      if (settleConfirmed()) return undefined
      const step = apply({ type: 'ws_rejoined', at: now() })
      if (!step.dispatch) { settle(undefined); return undefined }
      const attempt = sendAttempt()
      if (!attempt) { settle(undefined); return undefined }
      resumedAttempt = attempt
      settle(attempt)
      return attempt.dispatchAt
    }
    const clearReconnectHook = onAwaitReconnect(() => {
      resumedByHook = true
      return resume()
    })
    try {
      while (settle) {
        if (settleConfirmed()) break
        const remainingMs = effectiveCeiling(delivery.windowEndsAt) - now()
        if (remainingMs <= 0) {
          if (now() >= delivery.windowEndsAt) apply({ type: 'timer', at: now() })
          settle(undefined)
          break
        }
        if (connected()) { resume(); break }
        await pause(Math.min(RECONNECT_POLL_MS, remainingMs))
      }
      return await resumed
    } finally {
      if (typeof clearReconnectHook === 'function') {
        clearPollAck = clearReconnectHook({
          viaPoll: !resumedByHook && resumedAttempt !== undefined,
          dispatchAt: resumedAttempt?.dispatchAt,
          now,
        })
      }
    }
  }

  try {
    let attempt
    if (stoppedByDeadline()) {
      return delivery
    } else if (connected()) {
      attempt = dispatch()
    } else {
      attempt = await suspend()
    }
    if (!attempt || attempt.confirmed) return delivery

    for (;;) {
      const attemptsBefore = action.attempts ?? 0
      const genericResendsBefore = latestGenericResends.get(action)?.count ?? 0
      const deadlineAt = effectiveCeiling(
        delivery.state === 'queued_on_server' ? delivery.deadlineAt : attempt.dispatchAt + CHAT_CONFIRMATION_TIMEOUT_MS,
      )
      const reply = await read(attempt, deadlineAt)
      if (confirmed(action)) {
        apply({ type: 'result', at: now(), status: 'completed' })
        return delivery
      }
      const outOfBand = (action.attempts ?? 0) > attemptsBefore
        || (latestGenericResends.get(action)?.count ?? 0) > genericResendsBefore
      if (reply === undefined || reply?.status === 'disconnected' || (reply?.status === 'retry' && outOfBand)) {
        const synced = syncOutOfBandReconnect(attemptsBefore, genericResendsBefore)
        if (synced === null) return delivery
        if (synced !== undefined) {
          attempt = synced
          continue
        }
      }
      if (reply?.status === 'disconnected') {
        if (stoppedByDeadline()) return delivery
        const resumed = await suspend()
        if (!resumed || resumed.confirmed) return delivery
        attempt = resumed
        continue
      }
      if (reply?.status === 'queued') {
        clearPollAck?.()
        clearPollAck = undefined
        // The queue ack carries a relative ttl; the epoch expiry cannot be
        // compared with the monotonic `now()` used by this loop.
        const at = now()
        const expiresAt = reply.ttlMs !== undefined ? at + reply.ttlMs : reply.expiresAt
        apply({ type: 'queued', at, expiresAt })
        if (delivery.state === 'exhausted') return delivery
        attempt = { ...attempt, replyIndex: attempt.replyIndex + 1 }
        if (stoppedByDeadline()) return delivery
        continue
      }
      if (reply === undefined) {
        if (stoppedByDeadline() && now() < (delivery.state === 'queued_on_server' ? delivery.deadlineAt : attempt.dispatchAt + CHAT_CONFIRMATION_TIMEOUT_MS)) {
          return delivery
        }
        apply({ type: 'timer', at: now() })
        return delivery
      }

      const step = apply({ type: 'result', at: now(), status: reply.status, code: reply.code, error: reply.error })
      if (step.delayMs === undefined) return delivery
      if (stoppedByDeadline()) return delivery
      if (!connected()) {
        const resumed = await suspend()
        if (!resumed || resumed.confirmed) return delivery
        attempt = resumed
        continue
      }
      clearPollAck?.()
      clearPollAck = undefined
      const backoffAttemptsBefore = action.attempts ?? 0
      const backoffResendsBefore = latestGenericResends.get(action)?.count ?? 0
      const waitMs = stopAt === undefined ? step.delayMs : Math.min(step.delayMs, Math.max(0, stopAt - now()))
      if (waitMs > 0) await pause(waitMs)
      if (confirmed(action)) {
        apply({ type: 'result', at: now(), status: 'completed' })
        return delivery
      }
      const synced = syncOutOfBandReconnect(backoffAttemptsBefore, backoffResendsBefore)
      if (synced === null) return delivery
      if (synced !== undefined) {
        attempt = synced
        continue
      }
      if (stoppedByDeadline()) return delivery
      if (!connected()) {
        const resumed = await suspend()
        if (!resumed || resumed.confirmed) return delivery
        attempt = resumed
        continue
      }
      const dispatched = apply({ type: 'timer', at: now() })
      if (!dispatched.dispatch) return delivery
      attempt = sendAttempt()
      if (!attempt) return delivery
    }
  } finally {
    if (delivery.state === 'exhausted') action.exhausted = true
    clearPollAck?.()
    clearPollAck = undefined
  }
}
