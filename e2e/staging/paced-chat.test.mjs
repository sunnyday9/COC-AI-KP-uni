import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindReconnectResumeHook, resendPacedChatsAfterReconnect, runPacedChat, waitForPacedResponse } from './paced-chat.mjs'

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

test('keeps a durable chat retrying across a socket swap until the worker lease window', async () => {
  const action = { started: 0, replies: [] }
  let now = 0
  let connected = true
  let swaps = 0
  const sendsAt = []

  await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sendsAt.push(now)
      return now
    },
    async waitForResponse(read) {
      now += 200
      action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now - action.started })
      if (sendsAt.length === 2 && swaps === 0) {
        swaps++
        connected = false
      }
      return read()
    },
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => connected,
    onAwaitReconnect(resume) {
      connected = true
      now += 500
      queueMicrotask(() => { resume() })
    },
  })

  assert.ok(Math.max(...sendsAt) > 15_000, 'the client must still be retrying after the 15s lease window')
  assert.ok(sendsAt.length > 5, 'a fast-failing gateway must not exhaust the bounded four-delay budget')
})

test('waits for the durable result after a queue acknowledgement', async () => {
  const action = { started: 0, replies: [] }
  let now = 0
  let sends = 0

  await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sends += 1
      return now
    },
    async waitForResponse(read) {
      if (action.replies.length === 0) {
        action.replies.push({ status: 'queued', expiresAt: now + 15_000, ms: now })
        return read()
      }
      now = 14_900
      action.ack = now
      action.replies.push({ status: 'pending', ms: now })
      return read()
    },
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => true,
  })

  assert.equal(sends, 1)
  assert.equal(action.ack, 14_900, 'the queued chat must keep waiting for its durable result')
})

test('anchors a queue acknowledgement to its monotonic ttl instead of the epoch expiry', async () => {
  const action = { started: 0, replies: [] }
  let now = 100
  let deadlines = []

  await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 40_000,
    send() {
      return now
    },
    async waitForResponse(read, deadlineAt) {
      deadlines.push(deadlineAt)
      if (action.replies.length === 0) {
        action.replies.push({ status: 'queued', ttlMs: 30_000, expiresAt: 1_797_000_000_000, ms: now })
        return read()
      }
      action.ack = now
      action.replies.push({ status: 'pending', ms: now })
      return read()
    },
    async pause() {},
    isConnected: () => true,
  })

  assert.deepEqual(deadlines, [8_100, 30_100])
  assert.equal(action.ack, 100)
})

test('bounds durable retries to the initial window even when each retry is re-queued', async () => {
  const action = { started: 0, replies: [] }
  let now = 0
  let sends = 0

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sends += 1
      return now
    },
    async waitForResponse(read) {
      if (sends > 12) return undefined
      if (action.replies.length % 2 === 0) {
        action.replies.push({ status: 'queued', ttlMs: 30_000, ms: now })
        return read()
      }
      now += 6_000
      action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now })
      return read()
    },
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => true,
  })

  assert.ok(sends <= 7, `expected bounded retries within 30s window, got ${sends} sends`)
  assert.equal(delivery.state, 'exhausted')
  assert.equal(delivery.cause, 'storage_unavailable')
})

test('surfaces a terminal reply queued in the same response poll window as queued', async () => {
  const action = { started: 0, replies: [] }
  let now = 0

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send: () => now,
    async waitForResponse(read) {
      if (action.replies.length === 0) {
        action.replies.push(
          { status: 'queued', ttlMs: 15_000, ms: 10 },
          { status: 'busy', ms: 20 },
        )
      }
      return read()
    },
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => true,
  })

  assert.equal(delivery.state, 'exhausted')
  assert.equal(delivery.cause, 'busy')
  assert.equal(now, 0, 'busy reply must resolve immediately instead of waiting for 15s queued timeout')
})

test('clears suspend hook on exit so a second disconnect falls back to resendPacedChatsAfterReconnect', async () => {
  const action = { id: 'act-2swaps', attempts: 1, firstDispatchAt: 0, started: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let connected = false
  let disconnectCount = 0
  let sendCount = 0
  let registeredResume

  const running = runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sendCount += 1
      return now
    },
    async waitForResponse(read) {
      if (disconnectCount === 1) {
        // Simulate a brief 2nd drop right while waitForResponse is polling between suspends.
        connected = false
        now += 10
        connected = true
        const count = resendPacedChatsAfterReconnect(pending, {
          phase: 'reconnect_2',
          gateway: 1,
          send(target) {
            sendCount += 1
            return target === action ? now : undefined
          },
        })
        assert.equal(count, 1, 'second reconnect must not be swallowed by stale suspend hook')
        action.ack = now
        action.replies.push({ status: 'completed', ms: now })
        return read()
      }
      return read()
    },
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => connected,
    onAwaitReconnect(resume) {
      const hook = () => {
        const dispatchAt = resume()
        return Number.isFinite(dispatchAt) ? dispatchAt : undefined
      }
      registeredResume = hook
      action.resume = hook
      connected = false
      disconnectCount += 1
      queueMicrotask(() => {
        connected = true
        now += 100
        const dispatchAt = hook()
        assert.equal(typeof dispatchAt, 'number')
      })
      return () => {
        if (action.resume === registeredResume) delete action.resume
      }
    },
  })

  const delivery = await running
  assert.equal(delivery.state, 'settled')
  assert.ok(sendCount >= 2)
})

test('bindReconnectResumeHook records numeric dispatchAt and removes stale hook after resume', () => {
  const action = { replies: [], attempts: 1, firstDispatchAt: 100 }
  const register = bindReconnectResumeHook(action)
  const cleanup = register(() => 420)
  assert.equal(typeof action.resume, 'function')

  const pending = new Set([action])
  const sent = resendPacedChatsAfterReconnect(pending, { phase: 'client_wave', gateway: 1, send: () => 999 })
  assert.equal(sent, 1)
  assert.equal(action.resume, undefined)
  assert.deepEqual(action.reconnectResends, [{ phase: 'client_wave', gateway: 1, dispatchAt: 420 }])

  cleanup()
  const staleRegister = bindReconnectResumeHook(action)
  const staleCleanup = staleRegister(() => undefined)
  assert.equal(typeof action.resume, 'function')
  staleCleanup()
  assert.equal(action.resume, undefined)
})

test('runPacedChat with bindReconnectResumeHook completes across queued ack and disconnect', async () => {
  const action = { id: 'act-real-hook', started: 0, attempts: 1, firstDispatchAt: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let connected = true
  let sends = 0

  const running = runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sends += 1
      return now
    },
    async waitForResponse(read) {
      if (action.replies.length === 0) {
        action.replies.push({ status: 'queued', ttlMs: 15_000, ms: now })
        return read()
      }
      if (sends === 1) {
        connected = false
        return read()
      }
      action.ack = now
      action.replies.push({ status: 'completed', ms: now })
      return read()
    },
    async pause(delayMs) {
      now += delayMs
      if (!connected && sends === 1) {
        connected = true
        resendPacedChatsAfterReconnect(pending, { phase: 'client_wave', gateway: 1, send: () => now })
      }
    },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  const delivery = await running
  assert.equal(delivery.state, 'settled')
  assert.equal(sends, 2)
  assert.equal(action.resume, undefined)
  assert.deepEqual(action.reconnectResends, [{ phase: 'client_wave', gateway: 1, dispatchAt: 50 }])
})
