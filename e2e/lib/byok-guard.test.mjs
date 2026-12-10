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
