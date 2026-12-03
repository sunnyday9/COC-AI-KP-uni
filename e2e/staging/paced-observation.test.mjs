import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observePacedActions, recordActionDelivery } from './paced-observation.mjs'
import { pacedActionFailureCounts } from './workload.mjs'

test('paced output uses the same cutoff despite different reconciliation tails', () => {
  const cutoff = 5_000
  const sent = {
    started: 1_000, sent: true, ack: 2_000, echo: 4_000, durableStatus: 'completed',
    replies: [{ status: 'pending', ms: 2_000 }],
  }
  const shorter = observePacedActions([sent], cutoff)
  const longer = observePacedActions([
    { ...sent, turn: 4_001, replies: [...sent.replies, { status: 'completed', ms: 4_001 }] },
  ], cutoff)

  assert.deepEqual(shorter, longer)
  assert.deepEqual(pacedActionFailureCounts(longer), { offered: 1, failed: 1 })
  assert.equal(longer[0].echo, 4_000)
  assert.equal(longer[0].durableStatus, 'completed')
})

test('reconnect replay does not complete a live turn', () => {
  const action = { started: 100, sent: true, replies: [], durableStatus: 'completed' }
  recordActionDelivery(action, 'player', true, 150)
  recordActionDelivery(action, 'kp', true, 200)

  assert.equal(action.replayEcho, 50)
  assert.equal(action.replayTurn, 100)
  assert.equal(action.echo, undefined)
  assert.equal(action.turn, undefined)
  assert.deepEqual(pacedActionFailureCounts(observePacedActions([action], 250)), { offered: 1, failed: 1 })

  recordActionDelivery(action, 'kp', false, 225)
  assert.equal(action.turn, 125)
  assert.equal(action.replayTurn, 100)
})
