import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observePacedActions, pacedDeliveryByActionId, recordActionDelivery } from './paced-observation.mjs'
import { canResendPacedChat, resendPacedChatsAfterReconnect } from './paced-chat.mjs'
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

test('the actionId view keeps recovered deliveries out of the live budget', () => {
  const replayed = {
    id: 'action-before-disconnect', started: 100, firstDispatchAt: 100, sent: true, attempts: 1,
    replies: [], durableStatus: 'completed', durableMessageId: 'persisted-player-message',
  }
  assert.equal(canResendPacedChat(replayed), true)
  recordActionDelivery(replayed, 'player', true, 150)
  recordActionDelivery(replayed, 'kp', true, 200)

  const pending = new Set([replayed])
  const count = resendPacedChatsAfterReconnect(pending, {
    phase: 'client_wave', gateway: 1, send: () => assert.fail('a replayed action must not be sent again'),
  })
  assert.equal(count, 0)
  assert.equal(pending.size, 0)

  const live = {
    id: 'live-with-receipt', started: 100, sent: true, durableStatus: 'completed',
    replies: [{ status: 'queued', ms: 2 }, { status: 'completed', ms: 110 }, { status: 'completed', ms: 210 }],
  }
  recordActionDelivery(live, 'player', false, 100)
  recordActionDelivery(live, 'kp', false, 180)
  const observed = observePacedActions([replayed, live], 300)

  assert.deepEqual(pacedDeliveryByActionId(observed), {
    'action-before-disconnect': {
      liveEchoMs: null, liveTurnMs: null, completedReceiptMs: [],
      replayEchoMs: 50, replayTurnMs: 100, durableStatus: 'completed', durableMessageId: 'persisted-player-message',
    },
    'live-with-receipt': {
      liveEchoMs: 0, liveTurnMs: 80, completedReceiptMs: [110],
      replayEchoMs: null, replayTurnMs: null, durableStatus: 'completed', durableMessageId: null,
    },
  })
  assert.deepEqual(pacedActionFailureCounts(observed), { offered: 2, failed: 1 })
  assert.equal(observed[0].replies.length, 0)
})
