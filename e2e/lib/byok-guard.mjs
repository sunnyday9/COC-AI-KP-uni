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
  totalTokenCap = null,
}) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > DOCUMENTED_LIMITS.durationMs) throw new Error('invalid duration bound')
  if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > DOCUMENTED_LIMITS.providerRequests) throw new Error('invalid request bound')
  if (!Number.isSafeInteger(turnLimit) || turnLimit < 1 || turnLimit > DOCUMENTED_LIMITS.completedTurns) throw new Error('invalid turn bound')
  if (!Number.isSafeInteger(spendCapMicros) || spendCapMicros < 1) throw new Error('invalid spend cap')
  if (!Number.isSafeInteger(requestCostMicros) || requestCostMicros < 1 || requestCostMicros > spendCapMicros) throw new Error('invalid per-request cost bound')
  if (totalTokenCap !== null && (!Number.isSafeInteger(totalTokenCap) || totalTokenCap < 1)) {
    throw new Error('invalid total token bound')
  }

  const deadline = startedAt + durationMs
  const completed = new Set()
  const reservations = new Map()
  let requests = 0
  let totalTokens = 0
  let reason = null

  const ledger = () => {
    const totals = { reservedMicros: 0, pendingMicros: 0, settledMicros: 0, unknownMicros: 0, releasedMicros: 0,
      pendingRequests: 0, settledRequests: 0, unknownRequests: 0, releasedRequests: 0 }
    for (const reservation of reservations.values()) {
      totals.reservedMicros += reservation.reservedMicros
      if (reservation.status === 'pending') { totals.pendingMicros += reservation.reservedMicros; totals.pendingRequests++ }
      else if (reservation.status === 'settled') { totals.settledMicros += reservation.chargeMicros; totals.settledRequests++ }
      else if (reservation.status === 'unknown') { totals.unknownMicros += reservation.reservedMicros; totals.unknownRequests++ }
      else if (reservation.status === 'released') { totals.releasedMicros += reservation.reservedMicros; totals.releasedRequests++ }
    }
    totals.committedMicros = totals.pendingMicros + totals.settledMicros + totals.unknownMicros
    return totals
  }
  const commitPending = (requestId, status, chargeMicros = null) => {
    const reservation = reservations.get(requestId)
    if (!reservation || reservation.status !== 'pending') return false
    reservation.status = status
    if (status === 'settled') reservation.chargeMicros = chargeMicros
    return true
  }

  const stop = value => { reason ??= value; return reason }
  const check = () => {
    if (reason) throw new ByokStop(reason)
    if (now() >= deadline) throw new ByokStop(stop('time_limit'))
    if (completed.size >= turnLimit) throw new ByokStop(stop('turn_limit'))
    if (requests >= requestLimit) throw new ByokStop(stop('request_limit'))
    if (ledger().committedMicros + requestCostMicros > spendCapMicros) throw new ByokStop(stop('spending_cap'))
    return true
  }

  return {
    check,
    requestStarted() {
      check()
      if (totalTokenCap !== null && ledger().pendingRequests > 0) throw new ByokStop('token_usage_pending')
      requests += 1
      reservations.set(requests, { status: 'pending', reservedMicros: requestCostMicros, chargeMicros: null })
      return requests
    },
    recordTokens(count) {
      if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(totalTokens + count)) return null
      totalTokens += count
      if (totalTokenCap !== null && totalTokens >= totalTokenCap) stop('token_limit')
      return totalTokens
    },
    completeKeeper(id) {
      if (typeof id === 'string' && id) completed.add(id)
      if (!reason && completed.size >= turnLimit) stop('turn_limit')
      return completed.size
    },
    settleRequest(requestId, chargeMicros) {
      if (!Number.isSafeInteger(chargeMicros) || chargeMicros < 0) return false
      const reservation = reservations.get(requestId)
      if (!reservation || chargeMicros > reservation.reservedMicros) return false
      return commitPending(requestId, 'settled', chargeMicros)
    },
    releaseRequest(requestId) { return commitPending(requestId, 'released') },
    markRequestUnknown(requestId) { return commitPending(requestId, 'unknown') },
    requestFinished(requestId = requests) {
      commitPending(requestId, 'unknown')
      if (!reason && requests >= requestLimit) stop('request_limit')
      if (!reason && ledger().committedMicros >= spendCapMicros) stop('spending_cap')
    },
    expire() {
      if (!reason && now() >= deadline) stop('time_limit')
      return reason
    },
    stop,
    get reason() { return reason },
    get requests() { return requests },
    get totalTokenCap() { return totalTokenCap },
    get totalTokens() { return totalTokens },
    get spentMicros() { return ledger().committedMicros },
    get ledger() { return ledger() },
    get completedTurns() { return completed.size },
    get deadline() { return deadline },
    get remainingMs() { return Math.max(0, deadline - now()) },
  }
}
