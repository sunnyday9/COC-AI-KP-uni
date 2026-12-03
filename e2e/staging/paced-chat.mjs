import {
  CHAT_CONFIRMATION_TIMEOUT_MS, isStorageUnavailable, STORAGE_RETRY_DELAYS_MS,
} from '../../shared/constants/roomChatRetry.ts'

export async function runPacedChat(action, { send, waitForResponse, pause, isConnected }) {
  const confirmed = () => action.ack !== undefined || action.echo !== undefined
  for (let i = 0; i <= STORAGE_RETRY_DELAYS_MS.length; i++) {
    if (!isConnected() || confirmed()) return
    const replyIndex = action.replies.length
    if (!send()) return
    const reply = await waitForResponse(
      () => confirmed() ? { status: 'pending' } : action.replies[replyIndex],
      CHAT_CONFIRMATION_TIMEOUT_MS,
    )
    const backoff = STORAGE_RETRY_DELAYS_MS[i]
    if (backoff === undefined || !isStorageUnavailable(reply) || !isConnected() || confirmed()) return
    await pause(backoff)
  }
}
