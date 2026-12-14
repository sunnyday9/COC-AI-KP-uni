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

test('enters suspend instead of dropping when disconnected during backoff wait', async () => {
  const action = { id: 'act-backoff-drop', started: 0, attempts: 0, replies: [] }
  const pending = new Set()
  let now = 0
  let connected = true
  let sends = 0
  let suspends = 0

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      if (!connected) return undefined
      sends += 1
      action.attempts += 1
      action.firstDispatchAt ??= now
      pending.add(action)
      return now
    },
    async waitForResponse(read) {
      if (sends === 1 && action.replies.length === 0) {
        now += 100
        action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now })
        return read()
      }
      now += 100
      action.ack = now
      action.replies.push({ status: 'completed', ms: now })
      return read()
    },
    async pause(delayMs) {
      if (sends === 1 && connected) {
        now += delayMs
        connected = false
        setTimeout(() => {
          connected = true
          now += 200
          resendPacedChatsAfterReconnect(pending, { phase: 'gateway_restart', gateway: 1, send: () => now })
        }, 10)
        return
      }
      now += delayMs
      if (!connected) await new Promise((r) => setTimeout(r, 5))
    },
    isConnected: () => connected,
    onAwaitReconnect(resume) {
      suspends += 1
      return bindReconnectResumeHook(action)(resume)
    },
  })

  assert.equal(delivery.state, 'settled')
  assert.equal(suspends, 1)
  assert.equal(sends, 2)
  assert.ok(Number.isFinite(action.ack))
})

test('avoids double resend when backoff or suspend poll overlaps resendPacedChatsAfterReconnect and respects busy/replay', async () => {
  // Backoff wait reconnect with immediate busy reply
  let now = 0
  const backoffAction = { started: 0, firstDispatchAt: 0, replies: [], attempts: 0 }
  const backoffSends = []
  const backoffSend = () => { backoffSends.push(now); backoffAction.attempts += 1; return now }
  const backoffDelivery = await runPacedChat(backoffAction, {
    durable: true,
    retryWindowMs: 30_000,
    now: () => now,
    send: backoffSend,
    onAwaitReconnect: bindReconnectResumeHook(backoffAction),
    async waitForResponse(read) {
      if (backoffSends.length === 1) backoffAction.replies.push({ status: 'retry', code: 'storage_unavailable', ms: 0 })
      return read()
    },
    async pause(ms) {
      now = 300
      resendPacedChatsAfterReconnect(new Set([backoffAction]), { send: backoffSend, phase: 'swap', gateway: 2 })
      backoffAction.replies.push({ status: 'busy', ms: now })
      now = ms
    },
  })
  assert.deepEqual(backoffSends, [0, 300])
  assert.equal(backoffDelivery.state, 'exhausted')
  assert.equal(backoffDelivery.cause, 'busy')

  // Suspend poll winning the race against resendPacedChatsAfterReconnect on the same reconnect
  const pollAction = { id: 'act-poll-race', started: 0, attempts: 0, replies: [] }
  const pollPending = new Set()
  let wireSends = 0
  let conn = true
  const rawSend = () => { if (!conn) return undefined; wireSends += 1; pollAction.firstDispatchAt ??= now; return now }
  const pollRun = runPacedChat(pollAction, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() { const at = rawSend(); if (at === undefined) return; pollAction.attempts += 1; pollPending.add(pollAction); return at },
    async waitForResponse(read) {
      if (wireSends === 1) { conn = false; return read() }
      await new Promise((r) => setTimeout(r, 40))
      now += 40
      pollAction.ack = now
      pollAction.replies.push({ status: 'completed', ms: now })
      return read()
    },
    async pause(delayMs) { now += delayMs; await new Promise((r) => setTimeout(r, 5)) },
    isConnected: () => conn,
    onAwaitReconnect: bindReconnectResumeHook(pollAction),
  })
  await new Promise((r) => setTimeout(r, 1))
  conn = true
  await new Promise((r) => setTimeout(r, 15))
  const recorded = resendPacedChatsAfterReconnect(pollPending, { phase: 'gateway_restart', gateway: 1, send: rawSend })
  const pollDelivery = await pollRun
  assert.equal(wireSends, 2)
  assert.equal(recorded, 1)
  assert.equal(pollDelivery.state, 'settled')

  // Confirmed via replayEcho during disconnect must never resend via poll or hook
  const replayAction = { id: 'act-replayed', started: 0, attempts: 0, replies: [] }
  const replayPending = new Set()
  let replaySends = 0
  let replayConn = true
  const replayRun = runPacedChat(replayAction, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() { if (!replayConn) return undefined; replaySends += 1; replayAction.attempts += 1; replayAction.firstDispatchAt ??= now; replayPending.add(replayAction); return now },
    async waitForResponse(read) { if (replaySends === 1) { replayConn = false; return read() } return read() },
    async pause(delayMs) { now += delayMs; await new Promise((r) => setTimeout(r, 5)) },
    isConnected: () => replayConn,
    onAwaitReconnect: bindReconnectResumeHook(replayAction),
  })
  await new Promise((r) => setTimeout(r, 1))
  replayAction.replayEcho = 25
  replayPending.delete(replayAction)
  replayConn = true
  const replayDelivery = await replayRun
  assert.equal(replaySends, 1)
  assert.equal(replayPending.has(replayAction), false)
  assert.equal(replayDelivery.state, 'settled')

  const confirmedHook = { id: 'act-confirmed-hook', started: 0, firstDispatchAt: 0, attempts: 1, ack: 10, replies: [] }
  let hookCalls = 0
  bindReconnectResumeHook(confirmedHook)(() => { hookCalls += 1; return 50 })
  assert.equal(resendPacedChatsAfterReconnect(new Set([confirmedHook]), { phase: 'client_wave', gateway: 1, send: () => 50 }), 0)
  assert.equal(hookCalls, 0)
})

test('stops waiting and suspend polling promptly when stopAt observation deadline elapses', async () => {
  const stopAt = 28_000
  let now = 17_900
  const action = { id: 'act-stop-at', started: now, attempts: 0, replies: [] }
  let connected = false

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    stopAt,
    send() {
      if (now > stopAt || !connected) return undefined
      action.attempts += 1
      action.firstDispatchAt ??= now
      action.replies.push({ status: 'queued', ttlMs: 30_000, ms: 10 })
      return now
    },
    waitForResponse: (read, deadline) => waitForPacedResponse(read, deadline, { now: () => now, pause: async (ms) => { now += ms } }),
    pause: async (ms) => { now += ms },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.ok(now <= stopAt + 50, `expected exit at stopAt=${stopAt}, exited at ${now}`)
  assert.equal(delivery.state, 'waiting_reconnect')
})

test('never resends an exhausted durable action on a subsequent reconnect', async () => {
  const action = { id: 'act-exhausted-reconnect', started: 0, attempts: 0, replies: [] }
  const pending = new Set()
  let now = 0
  let sends = 0

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send() {
      sends += 1
      action.attempts += 1
      action.firstDispatchAt ??= now
      pending.add(action)
      return now
    },
    waitForResponse(read, deadline) {
      if (action.replies.length === 0) {
        now = 10
        action.replies.push({ status: 'queued', ttlMs: 30_000, ms: 10 })
        return read()
      }
      now = deadline
      return undefined
    },
    pause: async (ms) => { now += ms },
    isConnected: () => true,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.equal(delivery.state, 'exhausted')
  delete action.resume
  now = 31_000
  const resent = resendPacedChatsAfterReconnect(pending, { phase: 'late_reconnect', gateway: 1, send: () => { sends += 1; return now } })
  assert.equal(resent, 0)
  assert.equal(sends, 1)
})

test('honors buffered busy or rejected replies even when socket disconnects before poll', async () => {
  for (const status of ['busy', 'rejected']) {
    const action = { id: `act-terminal-${status}`, started: 0, attempts: 0, replies: [] }
    const pending = new Set()
    let now = 0
    let connected = true
    let sends = 0
    let polls = 0

    const delivery = await runPacedChat(action, {
      now: () => now,
      durable: true,
      retryWindowMs: 30_000,
      send() {
        sends += 1
        action.attempts += 1
        action.firstDispatchAt ??= now
        pending.add(action)
        if (sends === 1) {
          action.replies.push({ status, ms: 10 })
          connected = false
        }
        return now
      },
      waitForResponse: (read, deadline) => waitForPacedResponse(read, deadline, {
        now: () => now,
        async pause(ms) {
          polls += 1
          now += ms
          if (polls === 1 && !connected) connected = true
        },
      }),
      async pause(ms) {
        now += ms
        connected = true
      },
      isConnected: () => connected,
      onAwaitReconnect: bindReconnectResumeHook(action),
    })

    assert.equal(delivery.state, 'exhausted')
    assert.equal(sends, 1)
    assert.equal(delivery.cause, status === 'busy' ? 'busy' : undefined)
  }
})

test('expires a stale poll acknowledgement instead of swallowing a later reconnect resend', async () => {
  const action = { id: 'act-stale-poll-ack', started: 0, attempts: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let connected = true
  let wireSends = 0
  let waitCalls = 0
  let swap2Done = false
  const send = () => {
    if (!connected) return undefined
    wireSends += 1
    action.attempts += 1
    action.firstDispatchAt ??= now
    pending.add(action)
    return now
  }

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send,
    async waitForResponse(read, deadlineAt) {
      waitCalls += 1
      if (waitCalls === 1) {
        connected = false
        return read()
      }
      // The suspend poll resumes attempt 2, so its stale poll acknowledgement
      // must not consume the unrelated swap below.
      return waitForPacedResponse(read, deadlineAt, {
        now: () => now,
        pause: async (delayMs) => {
          now += delayMs
          if (swap2Done || wireSends !== 2) return
          swap2Done = true
          connected = false
          now += 25
          connected = true
          const recorded = resendPacedChatsAfterReconnect(pending, { phase: 'swap2', gateway: 2, send })
          assert.equal(recorded, 1, 'swap 2 must still count as one resend')
          if (wireSends === 3) {
            action.ack = now
            action.replies.push({ status: 'completed', ms: now })
          }
        },
      })
    },
    async pause(delayMs) {
      now += delayMs
      connected = true
    },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.equal(wireSends, 3, 'the swap 2 resend must reach the wire')
  assert.equal(delivery.state, 'settled')
})

test('adopts a resend that lands inside the first confirmation poll window', async () => {
  const action = { id: 'act-fast-resend', started: 0, attempts: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let connected = true
  let reconnected = false
  let replyAdded = false
  const sentAt = []
  const send = () => {
    if (!connected) return undefined
    sentAt.push(now)
    action.attempts += 1
    action.firstDispatchAt ??= now
    pending.add(action)
    return now
  }

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send,
    waitForResponse: (read, deadlineAt) => waitForPacedResponse(read, deadlineAt, {
      now: () => now,
      pause: async (delayMs) => {
        now += delayMs
        if (!reconnected && now >= 8_000) {
          reconnected = true
          connected = false
          now = 7_970
          connected = true
          resendPacedChatsAfterReconnect(pending, { phase: 'client_wave', gateway: 1, send })
          now = 8_000
          return
        }
        if (reconnected && !replyAdded) {
          replyAdded = true
          action.ack = now
          action.replies.push({ status: 'completed', ms: now })
        }
      },
    }),
    async pause(delayMs) {
      now += delayMs
    },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.deepEqual(sentAt, [0, 7_970], 'the reconnect resend must be adopted instead of exhausting at 8_000ms')
  assert.equal(delivery.state, 'settled')
  assert.equal(action.exhausted, undefined)
})

test('adopts the latest resend reply index after multiple reconnects in backoff', async () => {
  const action = { id: 'act-multi-resend', started: 0, attempts: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  const connected = true
  const sentAt = []
  const wireSend = () => {
    sentAt.push(now)
    action.firstDispatchAt ??= now
    pending.add(action)
    return now
  }
  const send = () => {
    const dispatchAt = wireSend()
    action.attempts += 1
    return dispatchAt
  }

  let didReconnects = false
  const pause = async (delayMs) => {
    if (!didReconnects && delayMs === 750) {
      didReconnects = true
      now += 100
      resendPacedChatsAfterReconnect(pending, { phase: 'swap1', gateway: 1, send: wireSend })
      now += 10
      action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now })
      now += 100
      resendPacedChatsAfterReconnect(pending, { phase: 'swap2', gateway: 2, send: wireSend })
      now += 10
      action.replies.push({ status: 'queued', ttlMs: 30_000, ms: now })
      now += delayMs - 220
      return
    }
    now += delayMs
  }

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send,
    waitForResponse(read) {
      if (action.attempts === 1 && action.replies.length === 0) {
        now += 10
        action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now })
        return read()
      }
      const reply = read()
      if (reply !== undefined) return reply
      action.ack = now
      action.replies.push({ status: 'completed', ms: now })
      return read()
    },
    pause,
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.deepEqual(sentAt, [0, 110, 220], 'the latest resend replaces the earlier one instead of adding a fourth attempt')
  assert.equal(action.attempts, 3)
  assert.equal(delivery.state, 'settled')
})

test('does not skip retry or extend timeout when poll-ack stub absorbs a reconnect during waitForResponse', async () => {
  const action = { id: 'act-poll-stub-retry', started: 0, attempts: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let connected = true
  let waitCalls = 0
  let stubRecorded = 0
  const sentAt = []

  const send = () => {
    if (!connected) return undefined
    sentAt.push(now)
    action.attempts += 1
    action.firstDispatchAt ??= now
    pending.add(action)
    return now
  }

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    send,
    waitForResponse(read, deadlineAt) {
      waitCalls += 1
      if (waitCalls === 1) {
        connected = false
        return read()
      }
      if (waitCalls === 2) {
        return waitForPacedResponse(read, deadlineAt, {
          now: () => now,
          pause: async (delayMs) => {
            if (stubRecorded === 0) {
              now += 15
              stubRecorded = resendPacedChatsAfterReconnect(pending, { phase: 'overlap', gateway: 2, send })
              action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: now })
              return
            }
            now += delayMs
          },
        })
      }
      return waitForPacedResponse(read, deadlineAt, {
        now: () => now,
        pause: async (delayMs) => {
          now += delayMs
          if (action.ack === undefined) {
            action.ack = now
            action.replies.push({ status: 'completed', ms: now })
          }
        },
      })
    },
    async pause(delayMs) {
      connected = true
      now += delayMs
    },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.equal(stubRecorded, 1, 'poll acknowledgement absorbs the overlapping reconnect without extra wire send')
  assert.deepEqual(sentAt, [0, 50, 815], 'storage_unavailable must still trigger the 750ms backoff retry send')
  assert.equal(delivery.state, 'settled')
  assert.equal(delivery.retries, 1)
})

test('does not dispatch an out-of-band reconnect resend at or after windowEndsAt', async () => {
  const action = { id: 'act-expired-window', started: 0, attempts: 0, replies: [] }
  const pending = new Set([action])
  let now = 0
  let reconnected = false
  let reconnectCount = 0
  const sentAt = []

  const send = () => {
    sentAt.push(now)
    action.attempts += 1
    action.firstDispatchAt ??= now
    pending.add(action)
    return now
  }

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 1_000,
    send,
    waitForResponse(read) {
      if (action.replies.length === 0) {
        now = 900
        action.replies.push({ status: 'retry', code: 'storage_unavailable', ms: 900 })
      }
      return read()
    },
    async pause(delayMs) {
      if (!reconnected) {
        reconnected = true
        now += 100
        reconnectCount = resendPacedChatsAfterReconnect(pending, { phase: 'late_swap', gateway: 2, send })
        now += Math.max(0, delayMs - 100)
        return
      }
      now += delayMs
    },
    isConnected: () => true,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.equal(reconnectCount, 0)
  assert.deepEqual(sentAt, [0], 'no reconnect resend may fire once now() reaches windowEndsAt')
  assert.equal(action.reconnectResends, undefined)
  assert.equal(delivery.state, 'exhausted')
  assert.equal(action.exhausted, true)
})

test('exits immediately without extra confirmation polling when a late queued ack exhausts the window', async () => {
  const action = { id: 'act-late-queued', started: 0, attempts: 0, replies: [] }
  let now = 0
  let pollsAfterExhausted = 0

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 1_000,
    send() {
      action.attempts += 1
      action.firstDispatchAt ??= now
      return now
    },
    async waitForResponse(read, deadlineAt) {
      if (action.replies.length === 0) {
        now = 1_000
        action.replies.push({ status: 'queued', ttlMs: 30_000, ms: 999 })
        return read()
      }
      pollsAfterExhausted += 1
      now = deadlineAt
      return undefined
    },
    pause: async (ms) => { now += ms },
    isConnected: () => true,
  })

  assert.equal(delivery.state, 'exhausted')
  assert.equal(action.exhausted, true)
  assert.equal(pollsAfterExhausted, 0)
  assert.equal(now, 1_000)
})

test('transitions to exhausted when windowEndsAt expires while suspended waiting for reconnect', async () => {
  const action = { id: 'act-suspend-expiry', started: 0, attempts: 0, replies: [] }
  let now = 0
  let connected = true

  const delivery = await runPacedChat(action, {
    now: () => now,
    durable: true,
    retryWindowMs: 30_000,
    stopAt: 60_000,
    send() {
      action.attempts += 1
      action.firstDispatchAt ??= now
      return now
    },
    waitForResponse(read) {
      if (action.replies.length === 0) {
        now = 29_500
        connected = false
      }
      return read()
    },
    pause: async (ms) => { now += ms },
    isConnected: () => connected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  })

  assert.equal(now, 30_000)
  assert.equal(delivery.state, 'exhausted')
  assert.equal(delivery.cause, 'uncertain')
  assert.equal(action.exhausted, true)
})
