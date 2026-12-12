import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resendPacedChatsAfterReconnect, runPacedChat, waitForPacedResponse } from './paced-chat.mjs'

test('resends only previously sent, unconfirmed actions after a verified reconnect', () => {
  const sent = { attempts: 1, firstDispatchAt: 100, replies: [] }
  const missing = { ...sent, id: 'load-missing', room: 'room-1' }
  const closed = { ...sent, id: 'load-closed' }
  const pending = new Set([
    missing, closed,
    { id: 'never-dispatched', attempts: 0, replies: [] },
    { ...sent, id: 'has-receipt', ack: 20 },
    { ...sent, id: 'has-live-echo', echo: 20 },
    { ...sent, id: 'has-replay-echo', replayEcho: 20 },
    { ...sent, id: 'has-replay-turn', replayTurn: 20 },
    { ...sent, id: 'rejected', replies: [{ status: 'rejected' }] },
    { ...sent, id: 'busy', replies: [{ status: 'busy' }] },
  ])
  const attempted = []
  const count = resendPacedChatsAfterReconnect(pending, { phase: 'client_wave', gateway: 1, send(action) {
    attempted.push(action)
    return action === missing ? 250 : undefined
  } })

  assert.deepEqual(attempted, [missing, closed])
  assert.equal(count, 1)
  assert.deepEqual([...pending], [missing, closed])
  assert.equal(missing.attempts, 2)
  assert.equal(missing.firstDispatchAt, 100)
  assert.deepEqual(missing.reconnectResends, [{ phase: 'client_wave', gateway: 1, dispatchAt: 250 }])
  assert.equal(closed.attempts, 1)
  assert.equal(closed.reconnectResends, undefined)
})

test('reads at the deadline after the last sleep and excludes responses timestamped after it', async () => {
  async function resolveAt(arrivalMs) {
    let elapsedMs = 0
    const reads = []
    const response = await waitForPacedResponse(() => {
      reads.push({ elapsedMs, deadline: 8_000 })
      if (elapsedMs >= 8_000 && arrivalMs <= 8_000) return { ms: arrivalMs }
      return undefined
    }, 8_000, {
      now: () => elapsedMs,
      async pause(delayMs) {
        elapsedMs += delayMs
      },
    })
    return { response, reads }
  }

  const beforeDeadline = await resolveAt(7_990)
  assert.deepEqual(beforeDeadline.response, { ms: 7_990 })
  assert.equal(beforeDeadline.reads.at(-1).elapsedMs, 8_000)

  const afterDeadline = await resolveAt(8_001)
  assert.equal(afterDeadline.response, undefined)
  assert.equal(afterDeadline.reads.at(-1).elapsedMs, 8_000)
  assert.ok(afterDeadline.reads.every(({ deadline }) => deadline === 8_000))
})

test('filters timestamped replies against the absolute deadline when a start time is available', async (t) => {
  for (const { name, replyMs, expectedSends } of [
    { name: '7990ms receipt', replyMs: 7_990, expectedSends: 2 },
    { name: '8001ms receipt', replyMs: 8_001, expectedSends: 1 },
  ]) {
    await t.test(name, async () => {
      const action = {
        started: 100,
        replies: [],
      }
      let sends = 0

      await runPacedChat(action, {
        send() {
          sends += 1
          return 100
        },
        async waitForResponse(read, deadlineAt) {
          if (action.replies.length === 0) {
            action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: replyMs })
          }
          assert.equal(deadlineAt, 8_100)
          return read()
        },
        async pause() {},
        isConnected: () => true,
      })

      assert.equal(sends, expectedSends)
    })
  }
})

test('anchors the retry cutoff to dispatch time despite send overhead and timer overshoot', async (t) => {
  for (const { name, replyMs, expectedSends } of [
    { name: '7990ms receipt', replyMs: 7_990, expectedSends: 2 },
    { name: '8001ms receipt', replyMs: 8_001, expectedSends: 1 },
  ]) {
    await t.test(name, async () => {
      let elapsedMs = 100
      let sends = 0
      let replyAdded = false
      const action = { started: 100, replies: [] }

      await runPacedChat(action, {
        send() {
          const dispatchAt = elapsedMs
          sends += 1
          elapsedMs += 2
          return dispatchAt
        },
        async waitForResponse(read, deadlineAt) {
          const addReplyWhenArrived = () => {
            if (!replyAdded && elapsedMs >= action.started + replyMs) {
              action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: replyMs })
              replyAdded = true
            }
          }
          return waitForPacedResponse(read, deadlineAt, {
            now: () => elapsedMs,
            async pause(delayMs) {
              elapsedMs += delayMs
              if (elapsedMs + 1 >= deadlineAt) elapsedMs += 2
              addReplyWhenArrived()
            },
          })
        },
        async pause(delayMs) {
          elapsedMs += delayMs
        },
        isConnected: () => true,
      })

      assert.equal(sends, expectedSends)
    })
  }
})

test('retries storage-unavailable chat results with bounded delays until confirmation', async () => {
  const action = { replies: [] }
  const storageUnavailable = { status: 'retry', code: 'storage_unavailable' }
  const responses = [
    storageUnavailable,
    storageUnavailable,
    storageUnavailable,
    storageUnavailable,
    { status: 'completed' },
  ]
  const delays = []
  const confirmationWindows = []
  let sends = 0

  await runPacedChat(action, {
    send() {
      sends += 1
      return 100
    },
    async waitForResponse(read, deadlineAt) {
      confirmationWindows.push(deadlineAt)
      const response = responses.shift()
      action.replies.push(response)
      if (response.status === 'completed') action.ack = 7_500
      return read()
    },
    async pause(delayMs) {
      delays.push(delayMs)
    },
    isConnected: () => true,
  })

  assert.equal(sends, 5)
  assert.deepEqual(delays, [750, 1_500, 3_000, 5_000])
  assert.deepEqual(confirmationWindows, Array(5).fill(8_100))
})

test('stops after four automatic backoffs when all five attempts are unavailable', async () => {
  const action = { replies: [] }
  const delays = []
  let sends = 0

  await runPacedChat(action, {
    send() {
      sends += 1
      return 100
    },
    async waitForResponse(read, deadlineAt) {
      assert.equal(deadlineAt, 8_100)
      action.replies.push({ status: 'retry', code: 'storage_unavailable' })
      return read()
    },
    async pause(delayMs) {
      delays.push(delayMs)
    },
    isConnected: () => true,
  })

  assert.equal(sends, 5)
  assert.deepEqual(delays, [750, 1_500, 3_000, 5_000])
})

test('does not resend when a late receipt or echo arrives before the next attempt', async (t) => {
  for (const confirmation of ['ack', 'echo', 'replayEcho']) {
    await t.test(confirmation, async () => {
      const action = { replies: [] }
      const delays = []
      let sends = 0

      await runPacedChat(action, {
        send() {
          sends += 1
          return 100
        },
        async waitForResponse(read, deadlineAt) {
          assert.equal(deadlineAt, 8_100)
          action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: 2_500 })
          return read()
        },
        async pause(delayMs) {
          delays.push(delayMs)
          action[confirmation] = 3_000
        },
        isConnected: () => true,
      })

      assert.equal(sends, 1)
      assert.deepEqual(delays, [750])
    })
  }
})

test('does not automatically retry busy, unrelated retry, rejected, or timeout outcomes', async (t) => {
  const outcomes = [
    { name: 'busy', reply: { status: 'busy', code: 'room_busy' } },
    { name: 'unrelated retry', reply: { status: 'retry', code: 'other' } },
    { name: 'rejected', reply: { status: 'rejected', code: 'invalid_action' } },
    { name: 'timeout without a receipt', reply: undefined },
  ]

  for (const { name, reply } of outcomes) {
    await t.test(name, async () => {
      const action = { replies: [] }
      let sends = 0
      const delays = []

      await runPacedChat(action, {
        send() {
          sends += 1
          return 100
        },
        async waitForResponse(read, deadlineAt) {
          assert.equal(deadlineAt, 8_100)
          if (!reply) return undefined
          action.replies.push(reply)
          return read()
        },
        async pause(delayMs) {
          delays.push(delayMs)
        },
        isConnected: () => true,
      })

      assert.equal(sends, 1)
      assert.deepEqual(delays, [])
    })
  }
})

test('stops a storage retry when the original socket is no longer connected', async () => {
  const action = { replies: [] }
  let sends = 0
  let connected = true
  const delays = []

  await runPacedChat(action, {
    send() {
      sends += 1
      return 100
    },
    async waitForResponse(read, deadlineAt) {
      assert.equal(deadlineAt, 8_100)
      action.replies.push({ status: 'retry', code: 'storage_unavailable' })
      connected = false
      return read()
    },
    async pause(delayMs) {
      delays.push(delayMs)
    },
    isConnected: () => connected,
  })

  assert.equal(sends, 1)
  assert.deepEqual(delays, [])
})
