export const CHAT_CONFIRMATION_TIMEOUT_MS = 8_000
export const STORAGE_RETRY_DELAYS_MS = [750, 1_500, 3_000, 5_000] as const

export function isStorageUnavailable(reply?: { status?: string; code?: string } | null): boolean {
  return reply?.status === 'retry' && reply.code === 'storage_unavailable'
}
