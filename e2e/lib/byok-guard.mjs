export const DOCUMENTED_LIMITS = Object.freeze({
  durationMs: 5 * 60_000,
  completedTurns: 20,
  providerRequests: 50,
})

export class ByokStop extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'ByokStop'
    this.reason = reason
  }
}

export function createByokGuard({
  now = () => performance.now(),
  startedAt = now(),
  durationMs = DOCUMENTED_LIMITS.durationMs,
  requestLimit = DOCUMENTED_LIMITS.providerRequests,
  turnLimit = DOCUMENTED_LIMITS.completedTurns,
  spendCapMicros,
  requestCostMicros,
}) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > DOCUMENTED_LIMITS.durationMs) throw new Error('invalid duration bound')
  if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > DOCUMENTED_LIMITS.providerRequests) throw new Error('invalid request bound')
  if (!Number.isSafeInteger(turnLimit) || turnLimit < 1 || turnLimit > DOCUMENTED_LIMITS.completedTurns) throw new Error('invalid turn bound')
  if (!Number.isSafeInteger(spendCapMicros) || spendCapMicros < 1) throw new Error('invalid spend cap')
  if (!Number.isSafeInteger(requestCostMicros) || requestCostMicros < 1 || requestCostMicros > spendCapMicros) throw new Error('invalid per-request cost bound')

  const deadline = startedAt + durationMs
  const completed = new Set()
  let requests = 0
  let spentMicros = 0
  let reason = null

  const stop = value => { reason ??= value; return reason }
  const check = () => {
    if (reason) throw new ByokStop(reason)
    if (now() >= deadline) throw new ByokStop(stop('time_limit'))
    if (completed.size >= turnLimit) throw new ByokStop(stop('turn_limit'))
    if (requests >= requestLimit) throw new ByokStop(stop('request_limit'))
    if (spentMicros + requestCostMicros > spendCapMicros) throw new ByokStop(stop('spending_cap'))
    return true
  }

  return {
    check,
    requestStarted() {
      check()
      requests += 1
      spentMicros += requestCostMicros
      return requests
    },
    completeKeeper(id) {
      if (typeof id === 'string' && id) completed.add(id)
      if (!reason && completed.size >= turnLimit) stop('turn_limit')
      return completed.size
    },
    requestFinished() {
      if (!reason && requests >= requestLimit) stop('request_limit')
      if (!reason && spentMicros >= spendCapMicros) stop('spending_cap')
    },
    expire() {
      if (!reason && now() >= deadline) stop('time_limit')
      return reason
    },
    stop,
    get reason() { return reason },
    get requests() { return requests },
    get spentMicros() { return spentMicros },
    get completedTurns() { return completed.size },
    get deadline() { return deadline },
    get remainingMs() { return Math.max(0, deadline - now()) },
  }
}
