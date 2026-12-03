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

export async function runPacedChat(action, { send, waitForResponse, pause, isConnected }) {
  const confirmed = () => action.ack !== undefined
    || action.echo !== undefined
    || action.replayEcho !== undefined
  for (let i = 0; i <= STORAGE_RETRY_DELAYS_MS.length; i++) {
    if (!isConnected() || confirmed()) return
    const replyIndex = action.replies.length
    const dispatchAt = send()
    if (!Number.isFinite(dispatchAt)) return
    const deadlineAt = dispatchAt + CHAT_CONFIRMATION_TIMEOUT_MS
    const reply = await waitForResponse(
      () => {
        if (confirmed()) return { status: 'pending' }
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
    if (backoff === undefined || !isStorageUnavailable(reply) || !isConnected() || confirmed()) return
    await pause(backoff)
  }
}
