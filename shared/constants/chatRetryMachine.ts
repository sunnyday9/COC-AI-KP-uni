/**
 * Room chat delivery state machine (#126 P0).
 *
 * One owner drives each action id: the first dispatch, the bounded
 * `storage_unavailable` retries, the durable queue acknowledgement, and the
 * single controlled resend after a verified reconnect. The client store and
 * the staging load harness run this machine so their retry budgets cannot
 * drift apart.
 *
 * Erasable TypeScript only, with no imports: `e2e/staging/*.mjs` loads this
 * file through Node's type stripping, the client through Vite, and the server
 * through NodeNext.
 */

/** Where an unconfirmed action currently is. */
export type ChatDeliveryState =
  | 'sending'
  | 'queued_on_server'
  | 'backoff_wait'
  | 'waiting_reconnect'
  | 'settled'
  | 'exhausted'

/** Why an action stopped automatically. `busy` still allows a manual retry. */
export type ChatRetryCause = 'busy' | 'uncertain' | 'storage_unavailable'

/** Canonical notice for an action the client could not confirm. */
export const CHAT_UNCERTAIN_NOTICE = '暂未确认送达，可以重试这条消息。'

/** A worker lease plus a 15s grace period is the shortest safe durable hold. */
export const CHAT_LEASE_SLACK_MS = 15_000
/** The shortest wall-clock retry window that covers a 15s room worker lease. */
export const CHAT_DURABLE_WINDOW_MS = 30_000

export interface ChatDeliverySnapshot {
  state: ChatDeliveryState
  /** Attempts dispatched through the single owner. */
  attempts: number
  /** Automatic storage retries scheduled so far. */
  retries: number
  /** Wall-clock / monotonic timestamp when the delivery budget started. */
  startedAt: number
  /** Absolute time the in-flight attempt becomes ambiguous (0 = no timer). */
  deadlineAt: number
  /** Absolute end of the automatic retry budget. */
  windowEndsAt: number
  /** Absolute row expiry acknowledged by the server while queued. */
  expiresAt?: number
  /** Absolute time of the next automatic retry while backing off. */
  retryAt?: number
  /** Why the delivery stopped when it is not confirmed. */
  cause?: ChatRetryCause
}

export type ChatDeliveryEvent =
  | { type: 'dispatch'; at: number; budgetMs?: number }
  | { type: 'result'; at: number; status: string; code?: string; error?: string }
  | { type: 'queued'; at: number; expiresAt: number }
  | { type: 'timer'; at: number }
  | { type: 'ws_disconnected'; at: number }
  | { type: 'ws_rejoined'; at: number }
  | { type: 'resume'; at: number }

export interface ChatRetryPolicy {
  /** Deadline for a single attempt. */
  confirmationMs: number
  /** Delays between automatic storage retries; the last value repeats in durable mode. */
  retryDelaysMs: readonly number[]
  /** Once the server persists the action, the wall-clock window alone bounds retries. */
  durable?: boolean
}

export interface ChatDeliveryStep {
  state: ChatDeliverySnapshot
  /** The caller must send the action now through the single owner. */
  dispatch: boolean
  /** Arm the ambiguity or backoff timer at this absolute time. */
  timerAt?: number
  /** The caller must wait exactly this long before the next attempt. */
  delayMs?: number
  /** Show a manual retry with this message. */
  manualReason?: string
}

/** Wall-clock budget for a server that never acknowledges the durable queue. */
export function unreconciledChatWindowMs(retryDelaysMs: readonly number[]): number {
  return retryDelaysMs.reduce((total, delay) => total + delay, 0)
}

/** Row lifetime and retry window for a durable chat under `leaseMs` leases. */
export function durableChatWindowMs(leaseMs: number): number {
  return Math.max(leaseMs + CHAT_LEASE_SLACK_MS, CHAT_DURABLE_WINDOW_MS)
}

export function initialChatDelivery(at: number, maxWindowMs: number): ChatDeliverySnapshot {
  return { state: 'sending', attempts: 0, retries: 0, startedAt: at, deadlineAt: 0, windowEndsAt: at + maxWindowMs }
}

function unchanged(current: ChatDeliverySnapshot): ChatDeliveryStep {
  return { state: current, dispatch: false }
}

function stopped(
  current: ChatDeliverySnapshot, cause: ChatRetryCause | undefined, reason: string | undefined,
): ChatDeliveryStep {
  return {
    state: { ...current, state: 'exhausted', deadlineAt: 0, retryAt: undefined, cause },
    dispatch: false,
    manualReason: reason,
  }
}

function terminal(current: ChatDeliverySnapshot): boolean {
  return current.state === 'settled' || current.state === 'exhausted'
}

export function transitionChatDelivery(
  current: ChatDeliverySnapshot, event: ChatDeliveryEvent, policy: ChatRetryPolicy,
): ChatDeliveryStep {
  switch (event.type) {
    case 'dispatch':
      return {
        state: {
          ...current,
          state: 'sending',
          attempts: current.attempts + 1,
          ...(event.budgetMs !== undefined
            ? { retries: 0, startedAt: event.at, windowEndsAt: event.at + event.budgetMs }
            : {}),
          deadlineAt: event.at + policy.confirmationMs,
          retryAt: undefined,
          expiresAt: undefined,
          cause: undefined,
        },
        dispatch: true,
        timerAt: event.at + policy.confirmationMs,
      }

    case 'queued': {
      if (terminal(current)) return unchanged(current)
      if (event.at >= current.windowEndsAt) return stopped(current, 'uncertain', CHAT_UNCERTAIN_NOTICE)
      const ttlMs = Math.max(0, event.expiresAt - event.at)
      // Anchor durable budget expansion to the initial send rather than sliding on every retry.
      const windowEndsAt = Math.max(current.windowEndsAt, current.startedAt + ttlMs)
      const timerAt = Math.min(event.expiresAt, windowEndsAt)
      return {
        state: {
          ...current,
          state: 'queued_on_server',
          deadlineAt: timerAt,
          expiresAt: event.expiresAt,
          retryAt: undefined,
          cause: undefined,
          windowEndsAt,
        },
        dispatch: false,
        timerAt,
      }
    }

    case 'timer': {
      if (current.state === 'backoff_wait') {
        if (policy.durable === true && event.at >= current.windowEndsAt) {
          return stopped(current, 'storage_unavailable', CHAT_UNCERTAIN_NOTICE)
        }
        return transitionChatDelivery(current, { type: 'dispatch', at: event.at }, policy)
      }
      if (current.state === 'sending' || current.state === 'queued_on_server' || current.state === 'waiting_reconnect') {
        return stopped(current, 'uncertain', CHAT_UNCERTAIN_NOTICE)
      }
      return unchanged(current)
    }

    case 'result': {
      if (terminal(current)) return unchanged(current)
      if (event.status === 'pending' || event.status === 'completed' || event.status === 'cancelled') {
        return {
          state: { ...current, state: 'settled', deadlineAt: 0, retryAt: undefined, cause: undefined },
          dispatch: false,
        }
      }
      if (event.status === 'busy') return stopped(current, 'busy', event.error ?? CHAT_UNCERTAIN_NOTICE)
      if (event.status === 'rejected') return stopped(current, undefined, undefined)
      if (event.status === 'retry' && event.code === 'storage_unavailable') {
        if (current.state === 'backoff_wait' || current.state === 'waiting_reconnect') return unchanged(current)
        const delays = policy.retryDelaysMs
        const delay = delays.length ? delays[Math.min(current.retries, delays.length - 1)] : undefined
        const budgetSpent = !policy.durable && current.retries >= delays.length
        const windowSpent = policy.durable === true && event.at >= current.windowEndsAt
        if (delay === undefined || budgetSpent || windowSpent) {
          return stopped(current, 'storage_unavailable', event.error ?? CHAT_UNCERTAIN_NOTICE)
        }
        return {
          state: {
            ...current,
            state: 'backoff_wait',
            retries: current.retries + 1,
            deadlineAt: 0,
            retryAt: event.at + delay,
            cause: 'storage_unavailable',
          },
          dispatch: false,
          timerAt: event.at + delay,
          delayMs: delay,
        }
      }
      return stopped(current, 'uncertain', event.error ?? CHAT_UNCERTAIN_NOTICE)
    }

    case 'ws_disconnected': {
      if (terminal(current)) return unchanged(current)
      if (event.at >= current.windowEndsAt) return stopped(current, 'uncertain', CHAT_UNCERTAIN_NOTICE)
      if (current.state === 'waiting_reconnect') return unchanged(current)
      return {
        state: { ...current, state: 'waiting_reconnect', deadlineAt: 0, retryAt: undefined, cause: undefined },
        dispatch: false,
        timerAt: current.windowEndsAt,
      }
    }

    case 'ws_rejoined': {
      if (current.state !== 'waiting_reconnect') return unchanged(current)
      if (event.at >= current.windowEndsAt) return stopped(current, 'uncertain', CHAT_UNCERTAIN_NOTICE)
      return transitionChatDelivery(current, { type: 'dispatch', at: event.at }, policy)
    }

    case 'resume': {
      // Only non-exhausted deliveries and uncertain timeouts inside the window auto-resume once.
      if (current.state === 'settled' || (current.state === 'exhausted' && current.cause !== 'uncertain')) {
        return unchanged(current)
      }
      if (event.at >= current.windowEndsAt) {
        return current.state === 'exhausted' ? unchanged(current) : stopped(current, 'uncertain', CHAT_UNCERTAIN_NOTICE)
      }
      return transitionChatDelivery(current, { type: 'dispatch', at: event.at }, policy)
    }
  }
}
