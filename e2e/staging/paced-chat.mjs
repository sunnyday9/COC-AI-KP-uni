import {
  CHAT_CONFIRMATION_TIMEOUT_MS, isStorageUnavailable, STORAGE_RETRY_DELAYS_MS,
} from '../../shared/constants/roomChatRetry.ts'

const PACED_RESPONSE_POLL_MS = 75

export async function waitForPacedResponse(read, limitMs, {
  now = () => Date.now(),
  pause = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
} = {}) {
  const deadline = now() + limitMs
  while (now() < deadline) {
    const response = await read(deadline)
    if (response !== undefined) return response

    const remainingMs = deadline - now()
    if (remainingMs <= 0) break
    await pause(Math.min(PACED_RESPONSE_POLL_MS, remainingMs))
  }

  // A response may have arrived during the final sleep. The reader owns the
  // deadline filter so a receipt timestamped after the deadline is rejected.
  return read(deadline)
}

export async function runPacedChat(action, { send, waitForResponse, pause, isConnected }) {
  const confirmed = () => action.ack !== undefined
    || action.echo !== undefined
    || action.replayEcho !== undefined
  for (let i = 0; i <= STORAGE_RETRY_DELAYS_MS.length; i++) {
    if (!isConnected() || confirmed()) return
    const replyIndex = action.replies.length
    if (!send()) return
    const reply = await waitForResponse(
      (deadline) => {
        if (confirmed()) return { status: 'pending' }
        const candidate = action.replies[replyIndex]
        const receiptTime = action.started + candidate?.ms
        if (Number.isFinite(deadline) && Number.isFinite(receiptTime) && receiptTime > deadline) {
          return undefined
        }
        return candidate
      },
      CHAT_CONFIRMATION_TIMEOUT_MS,
    )
    const backoff = STORAGE_RETRY_DELAYS_MS[i]
    if (backoff === undefined || !isStorageUnavailable(reply) || !isConnected() || confirmed()) return
    await pause(backoff)
  }
}
