import {
  CHAT_CONFIRMATION_TIMEOUT_MS, STORAGE_RETRY_DELAYS_MS,
} from '../../shared/constants/roomChatRetry.ts'
import {
  initialChatDelivery, transitionChatDelivery, unreconciledChatWindowMs,
} from '../../shared/constants/chatRetryMachine.ts'

const PACED_RESPONSE_POLL_MS = 75
const RECONNECT_POLL_MS = 50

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
  return action.firstDispatchAt !== undefined && !confirmed(action)
    && lastStatus !== 'rejected' && lastStatus !== 'busy'
}

export function bindReconnectResumeHook(action) {
  return (resume) => {
    const hook = (info) => {
      if (action.resume === hook) delete action.resume
      const dispatchAt = resume()
      if (!Number.isFinite(dispatchAt)) return undefined
      action.reconnectResends ??= []
      action.reconnectResends.push({ phase: info.phase, gateway: info.gateway, dispatchAt })
      return dispatchAt
    }
    action.resume = hook
    return () => {
      if (action.resume === hook) delete action.resume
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
    if (typeof action.resume === 'function') {
      const dispatchAt = action.resume({ phase, gateway })
      if (Number.isFinite(dispatchAt)) count++
      continue
    }
    if (!canResendPacedChat(action)) {
      pending.delete(action)
      continue
    }
    const dispatchAt = send(action)
    if (!Number.isFinite(dispatchAt)) continue
    action.attempts++
    action.reconnectResends ??= []
    action.reconnectResends.push({ phase, gateway, dispatchAt })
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
  onAwaitReconnect,
} = {}) {
  const policy = { confirmationMs: CHAT_CONFIRMATION_TIMEOUT_MS, retryDelaysMs: STORAGE_RETRY_DELAYS_MS, durable }
  let delivery = initialChatDelivery(now(), retryWindowMs)
  const connected = () => isConnected() !== false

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
  const read = (attempt, deadlineAt) => waitForResponse(() => {
    if (confirmed(action)) return { status: 'pending' }
    if (!connected()) return { status: 'disconnected' }
    const candidate = action.replies[attempt.replyIndex]
    const receiptTime = action.started + candidate?.ms
    if (Number.isFinite(receiptTime) && receiptTime > deadlineAt) return undefined
    return candidate
  }, deadlineAt)

  /** Wait for the verified replacement socket; the hook and the poll share one resend. */
  const suspend = async () => {
    apply({ type: 'ws_disconnected', at: now() })
    if (typeof onAwaitReconnect !== 'function') return undefined
    let settle
    const resumed = new Promise((resolve) => { settle = (attempt) => { if (settle) { settle = undefined; resolve(attempt) } } })
    const resume = () => {
      if (!settle) return undefined
      const step = apply({ type: 'ws_rejoined', at: now() })
      if (!step.dispatch) { settle(undefined); return undefined }
      const attempt = sendAttempt()
      if (!attempt) { settle(undefined); return undefined }
      settle(attempt)
      return attempt.dispatchAt
    }
    const clearReconnectHook = onAwaitReconnect(resume)
    try {
      while (settle) {
        if (connected()) { resume(); break }
        const remainingMs = delivery.windowEndsAt - now()
        if (remainingMs <= 0) { settle(undefined); break }
        await pause(Math.min(RECONNECT_POLL_MS, remainingMs))
      }
      return await resumed
    } finally {
      if (typeof clearReconnectHook === 'function') clearReconnectHook()
    }
  }

  let attempt
  if (connected()) {
    attempt = dispatch()
  } else {
    attempt = await suspend()
  }
  if (!attempt) return delivery

  for (;;) {
    const deadlineAt = delivery.state === 'queued_on_server' ? delivery.deadlineAt : attempt.dispatchAt + CHAT_CONFIRMATION_TIMEOUT_MS
    const reply = await read(attempt, deadlineAt)
    if (confirmed(action)) {
      apply({ type: 'result', at: now(), status: 'completed' })
      return delivery
    }
    if (reply?.status === 'disconnected') {
      const resumed = await suspend()
      if (!resumed) return delivery
      attempt = resumed
      continue
    }
    if (reply?.status === 'queued') {
      // The queue ack carries a relative ttl; the epoch expiry cannot be
      // compared with the monotonic `now()` used by this loop.
      const at = now()
      const expiresAt = reply.ttlMs !== undefined ? at + reply.ttlMs : reply.expiresAt
      apply({ type: 'queued', at, expiresAt })
      attempt = { ...attempt, replyIndex: attempt.replyIndex + 1 }
      continue
    }
    if (reply === undefined) {
      apply({ type: 'timer', at: now() })
      return delivery
    }

    const step = apply({ type: 'result', at: now(), status: reply.status, code: reply.code, error: reply.error })
    if (step.delayMs === undefined) return delivery
    if (!connected()) {
      const resumed = await suspend()
      if (!resumed) return delivery
      attempt = resumed
      continue
    }
    await pause(step.delayMs)
    if (confirmed(action)) {
      apply({ type: 'result', at: now(), status: 'completed' })
      return delivery
    }
    const dispatched = apply({ type: 'timer', at: now() })
    if (!dispatched.dispatch) return delivery
    attempt = sendAttempt()
    if (!attempt) return delivery
  }
}
