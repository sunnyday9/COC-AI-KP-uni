import {
  CHAT_CONFIRMATION_TIMEOUT_MS, isStorageUnavailable, STORAGE_RETRY_DELAYS_MS,
} from '../../shared/constants/roomChatRetry.ts'

const PACED_RESPONSE_POLL_MS = 75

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

export function resendPacedChatsAfterReconnect(pending, { send, phase, gateway }) {
  let count = 0
  for (const action of pending) {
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

export async function runPacedChat(action, { send, waitForResponse, pause, isConnected }) {
  for (let i = 0; i <= STORAGE_RETRY_DELAYS_MS.length; i++) {
    if (!isConnected() || confirmed(action)) return
    const replyIndex = action.replies.length
    const dispatchAt = send()
    if (!Number.isFinite(dispatchAt)) return
    const deadlineAt = dispatchAt + CHAT_CONFIRMATION_TIMEOUT_MS
    const reply = await waitForResponse(
      () => {
        if (confirmed(action)) return { status: 'pending' }
        const candidate = action.replies[replyIndex]
        const receiptTime = action.started + candidate?.ms
        if (Number.isFinite(receiptTime) && receiptTime > deadlineAt) {
          return undefined
        }
        return candidate
      },
      deadlineAt,
    )
    const backoff = STORAGE_RETRY_DELAYS_MS[i]
    if (backoff === undefined || !isStorageUnavailable(reply) || !isConnected() || confirmed(action)) return
    await pause(backoff)
  }
}
