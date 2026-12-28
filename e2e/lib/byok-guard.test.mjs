import assert from 'node:assert/strict'
import test from 'node:test'
import { ByokStop, createByokGuard } from './byok-guard.mjs'

test('deadline blocks a provider request before it is counted', () => {
  let now = 10
  const guard = createByokGuard({ now: () => now, startedAt: 10, durationMs: 5, requestLimit: 2,
    turnLimit: 2, spendCapMicros: 10, requestCostMicros: 1 })
  now = 15
  assert.throws(() => guard.requestStarted(), error => error instanceof ByokStop && error.reason === 'time_limit')
  assert.equal(guard.requests, 0)
})

test('duplicate Keeper messages do not count as additional completed turns', () => {
  const guard = createByokGuard({ durationMs: 100, requestLimit: 2, turnLimit: 2, spendCapMicros: 10, requestCostMicros: 1 })
  assert.equal(guard.completeKeeper('keeper-1'), 1)
  assert.equal(guard.completeKeeper('keeper-1'), 1)
  assert.equal(guard.reason, null)
  assert.equal(guard.completeKeeper('keeper-2'), 2)
  assert.equal(guard.reason, 'turn_limit')
})

test('provider request ceiling counts dispatched requests only', () => {
  const guard = createByokGuard({ durationMs: 100, requestLimit: 2, turnLimit: 2, spendCapMicros: 10, requestCostMicros: 1 })
  assert.equal(guard.requestStarted(), 1)
  assert.equal(guard.requestStarted(), 2)
  guard.requestFinished()
  assert.equal(guard.reason, 'request_limit')
  assert.throws(() => guard.requestStarted(), error => error.reason === 'request_limit')
  assert.equal(guard.requests, 2)
})

test('spending cap admits only a request covered by the conservative cost bound', () => {
  const guard = createByokGuard({ durationMs: 100, requestLimit: 4, turnLimit: 4, spendCapMicros: 5, requestCostMicros: 3 })
  guard.requestStarted()
  assert.equal(guard.spentMicros, 3)
  assert.throws(() => guard.requestStarted(), error => error.reason === 'spending_cap')
  assert.equal(guard.requests, 1)
})

test('request settlement is idempotent and preserves unknown reservations', () => {
  const guard = createByokGuard({ durationMs: 100, requestLimit: 3, turnLimit: 3, spendCapMicros: 2_000_000, requestCostMicros: 480_000 })
  const settled = guard.requestStarted()
  const released = guard.requestStarted()
  const unknown = guard.requestStarted()
  assert.equal(guard.settleRequest(settled, 425), true)
  assert.equal(guard.settleRequest(settled, 425), false)
  assert.equal(guard.releaseRequest(released), true)
  assert.equal(guard.releaseRequest(released), false)
  assert.equal(guard.settleRequest(unknown, 480_001), false)
  guard.requestFinished(unknown)
  assert.deepEqual(guard.ledger, {
    reservedMicros: 1_440_000, pendingMicros: 0, settledMicros: 425, unknownMicros: 480_000,
    releasedMicros: 480_000, pendingRequests: 0, settledRequests: 1, unknownRequests: 1,
    releasedRequests: 1, committedMicros: 480_425,
  })
})

test('optional totalTokenCap stops cleanly with token_limit and validates bounds', () => {
  for (const bad of [0, -1, 1.5, '10']) {
    assert.throws(
      () => createByokGuard({ durationMs: 100, requestLimit: 2, turnLimit: 2, spendCapMicros: 10, requestCostMicros: 1, totalTokenCap: bad }),
      /invalid total token bound/,
    )
  }
  const unlimited = createByokGuard({ durationMs: 100, requestLimit: 2, turnLimit: 2, spendCapMicros: 10, requestCostMicros: 1 })
  assert.equal(unlimited.totalTokenCap, null)
  assert.equal(unlimited.totalTokens, 0)
  assert.equal(unlimited.recordTokens(5_000), 5_000)
  assert.equal(unlimited.recordTokens(Number.MAX_SAFE_INTEGER), null)
  assert.equal(unlimited.recordTokens(-1), null)
  assert.equal(unlimited.totalTokens, 5_000)
  assert.equal(unlimited.reason, null)

  const capped = createByokGuard({
    durationMs: 100, requestLimit: 5, turnLimit: 5, spendCapMicros: 50, requestCostMicros: 1, totalTokenCap: 100,
  })
  assert.equal(capped.totalTokenCap, 100)
  assert.equal(capped.recordTokens(60), 60)
  assert.equal(capped.reason, null)
  assert.equal(capped.recordTokens(40), 100)
  assert.equal(capped.reason, 'token_limit')
  assert.throws(() => capped.requestStarted(), error => error instanceof ByokStop && error.reason === 'token_limit')
  assert.equal(capped.requests, 0)
})

test('a capped guard shares its pending request bound across dispatchers', () => {
  const guard = createByokGuard({
    durationMs: 100, requestLimit: 3, turnLimit: 3, spendCapMicros: 10, requestCostMicros: 1, totalTokenCap: 100,
  })
  const first = guard.requestStarted()
  assert.throws(() => guard.requestStarted(), error => error instanceof ByokStop && error.reason === 'token_usage_pending')
  assert.equal(guard.reason, null)
  assert.equal(guard.requests, 1)

  guard.recordTokens(30)
  guard.requestFinished(first)
  assert.equal(guard.requestStarted(), 2)
})
