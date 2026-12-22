import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { requestChildCausalAck } from './target-causal-ack.mjs'

const keeperUrl = new URL('./keeper.mjs', import.meta.url)
const correlationFields = ['runId', 'actionId', 'replicaId', 'instanceId', 'challengeId', 'controllerEpoch']
const listenerEvents = ['message', 'exit', 'disconnect', 'close', 'error']
const baseRequest = Object.freeze({
  runId: 'run-126',
  actionId: 'action-1',
  replicaId: 'room-worker-0',
  instanceId: 'room-worker-0-instance-1',
  challengeId: 'challenge-1',
  controllerEpoch: 'controller-epoch-1',
  timeoutMs: 2000,
})

const childSource = String.raw`
  const mode = process.env.TEST_CHILD_MODE ?? 'echo'
  const fields = ['runId', 'actionId', 'replicaId', 'instanceId', 'challengeId', 'controllerEpoch']
  let heldAck = null

  function acknowledgement(message) {
    const ack = { type: 'lifecycle-causal-ack' }
    for (const field of fields) ack[field] = message[field]
    return ack
  }

  process.on('message', (message) => {
    if (message?.type === 'test:exit') {
      process.exit(0)
      return
    }
    if (message?.type === 'test:emit') {
      process.send(message.message)
      return
    }
    if (message?.type === 'test:release') {
      if (heldAck) process.send(heldAck)
      return
    }
    if (message?.type !== 'lifecycle-causal-challenge') return
    if (mode === 'ignore') return
    if (mode === 'exit') {
      process.exit(0)
      return
    }
    if (mode === 'gated') {
      heldAck = acknowledgement(message)
      return
    }
    if (mode === 'corrupt') {
      for (const field of ['type', ...fields]) {
        const ack = acknowledgement(message)
        if (field === 'type') ack.type = 'lifecycle-causal-ack-other'
        else ack[field] = ack[field] + '-other'
        process.send(ack)
      }
      const missing = acknowledgement(message)
      delete missing.controllerEpoch
      process.send(missing)
      process.send({ ...acknowledgement(message), extra: 'unexpected' })
      return
    }
    process.send(acknowledgement(message))
  })

  process.send({ type: 'test:ready' })
`

function expectedAckFor(request) {
  return {
    type: 'lifecycle-causal-ack',
    ...Object.fromEntries(correlationFields.map((field) => [field, request[field]])),
  }
}

function listenerCounts(child) {
  return Object.fromEntries(listenerEvents.map((event) => [event, child.listenerCount(event)]))
}

function waitForMessage(child, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      child.off('message', onMessage)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const finish = (error, message) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(message)
    }
    const onMessage = (message) => {
      if (predicate(message)) finish(null, message)
    }
    const onExit = (code, signal) => finish(new Error(`Child exited before message (code=${code}, signal=${signal})`))
    const onError = (error) => finish(error)
    child.on('message', onMessage)
    child.once('exit', onExit)
    child.once('error', onError)
    timer = setTimeout(() => finish(new Error(`Timed out waiting for child message after ${timeoutMs}ms`)), timeoutMs)
  })
}

async function startChild(t, mode = 'echo') {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    env: { ...process.env, TEST_CHILD_MODE: mode },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  })
  const closed = new Promise((resolve) => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await closed
  })
  await waitForMessage(child, (message) => message?.type === 'test:ready')
  return child
}

async function trackTimeout(timeoutMs, run) {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const scheduled = new Set()
  const cleared = new Set()
  globalThis.setTimeout = (callback, delay, ...args) => {
    const timer = originalSetTimeout(callback, delay, ...args)
    if (delay === timeoutMs) scheduled.add(timer)
    return timer
  }
  globalThis.clearTimeout = (timer) => {
    if (scheduled.has(timer)) cleared.add(timer)
    return originalClearTimeout(timer)
  }
  let value
  let error
  try {
    value = await run()
  } catch (caught) {
    error = caught
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
  return { value, error, scheduled, cleared }
}

function isPhysicallyExited(pid) {
  if (!Number.isInteger(pid)) return false
  if (process.platform === 'linux') {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const state = /^State:\s*(\S)/m.exec(status)?.[1]
      return state === 'Z' || state === 'X'
    } catch (error) {
      return error.code === 'ENOENT' || error.code === 'ESRCH'
    }
  }
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function cleanKeeperEnv(causalAck) {
  const env = {
    ...process.env,
    AIKP_SYNTHETIC_CHILD: '1',
    MOCK_AI: '1',
    AIKP_FIXTURE_SEED: '126',
  }
  for (const name of [
    'AIKP_TARGET_CAUSAL_ACK',
    'AIKP_FAULT_TRANSPORT',
    'AIKP_FAULT_RELAY_HOST',
    'AIKP_FAULT_RELAY_PORT',
    'AIKP_FAULT_RELAY_TOKEN',
    'AIKP_FAULT_RELAY_CA_FILE',
    'AIKP_RUN_ID',
    'AIKP_ROLE',
    'AIKP_REPLICA_ID',
    'AIKP_INSTANCE_ID',
    'AIKP_REVISION',
    'ROOM_RUNTIME',
  ]) delete env[name]
  if (causalAck !== undefined) env.AIKP_TARGET_CAUSAL_ACK = causalAck
  return env
}

async function startKeeperChild(t, causalAck) {
  const script = `
    await import(${JSON.stringify(keeperUrl.href)})
    process.send({ type: 'keeper:ready' })
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script,
  ], {
    env: cleanKeeperEnv(causalAck),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  })
  const closed = new Promise((resolve) => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await closed
  })
  await waitForMessage(child, (message) => message?.type === 'keeper:ready', 15000)
  return child
}

test('live child handshake returns the exact acknowledgement and cleans listeners and timer', async (t) => {
  const child = await startChild(t, 'echo')
  const request = { ...baseRequest, challengeId: 'challenge-live', controllerEpoch: 'controller-epoch-live', timeoutMs: 54_321 }
  const before = listenerCounts(child)
  const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
  assert.equal(tracked.error, undefined)
  assert.deepEqual(tracked.value, expectedAckFor(request))
  assert.equal(tracked.scheduled.size, 1)
  assert.equal(tracked.cleared.size, 1)
  assert.deepEqual(listenerCounts(child), before)
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
})

test('concurrent challenges bind to their own complete acknowledgements', async (t) => {
  const child = await startChild(t, 'echo')
  const first = { ...baseRequest, actionId: 'action-a', challengeId: 'challenge-a', controllerEpoch: 'epoch-a', timeoutMs: 3000 }
  const second = { ...baseRequest, actionId: 'action-b', challengeId: 'challenge-b', controllerEpoch: 'epoch-b', timeoutMs: 3000 }
  const before = listenerCounts(child)
  const [firstAck, secondAck] = await Promise.all([
    requestChildCausalAck({ child, ...first }),
    requestChildCausalAck({ child, ...second }),
  ])
  assert.deepEqual(firstAck, expectedAckFor(first))
  assert.deepEqual(secondAck, expectedAckFor(second))
  assert.deepEqual(listenerCounts(child), before)
})

test('a queued stale acknowledgement cannot satisfy a fresh challenge', async (t) => {
  const child = await startChild(t, 'gated')
  const staleAck = {
    type: 'lifecycle-causal-ack',
    runId: baseRequest.runId,
    actionId: 'stale-action',
    replicaId: baseRequest.replicaId,
    instanceId: baseRequest.instanceId,
    challengeId: 'stale-challenge',
    controllerEpoch: 'stale-controller-epoch',
  }
  child.send({ type: 'test:emit', message: staleAck })
  const blocker = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(blocker, 0, 0, 100)
  const request = {
    ...baseRequest,
    actionId: 'fresh-action',
    challengeId: 'fresh-challenge',
    controllerEpoch: 'fresh-controller-epoch',
    timeoutMs: 3000,
  }
  const pending = requestChildCausalAck({ child, ...request })
  const releaseTimer = setTimeout(() => {
    try { child.send({ type: 'test:release' }) } catch {}
  }, 100)
  try {
    assert.deepEqual(await pending, expectedAckFor(request))
  } finally {
    clearTimeout(releaseTimer)
  }
})

test('mismatched or incomplete acknowledgements never confirm', async (t) => {
  const child = await startChild(t, 'corrupt')
  const request = { ...baseRequest, challengeId: 'challenge-corrupt', controllerEpoch: 'controller-epoch-corrupt', timeoutMs: 271 }
  const before = listenerCounts(child)
  const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
  assert.equal(tracked.error?.code, 'CAUSAL_ACK_TIMEOUT')
  assert.equal(tracked.scheduled.size, 1)
  assert.equal(tracked.cleared.size, 1)
  assert.deepEqual(listenerCounts(child), before)
})

test('an acknowledgement from a different child is not accepted', async (t) => {
  const targetChild = await startChild(t, 'ignore')
  const otherChild = await startChild(t, 'echo')
  const request = { ...baseRequest, challengeId: 'challenge-other-child', controllerEpoch: 'controller-epoch-other-child', timeoutMs: 300 }
  const before = listenerCounts(targetChild)
  const pending = requestChildCausalAck({ child: targetChild, ...request })
  const otherAck = waitForMessage(otherChild, (message) => message?.type === 'lifecycle-causal-ack', 3000)
  otherChild.send({
    type: 'lifecycle-causal-challenge',
    runId: request.runId,
    actionId: request.actionId,
    replicaId: request.replicaId,
    instanceId: request.instanceId,
    challengeId: request.challengeId,
    controllerEpoch: request.controllerEpoch,
  })
  assert.deepEqual(await otherAck, expectedAckFor(request))
  await assert.rejects(pending, (error) => error.code === 'CAUSAL_ACK_TIMEOUT')
  assert.deepEqual(listenerCounts(targetChild), before)
})

test('a physically exited child cannot confirm even while its exit callback is pending', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    t.skip('physical exit probe covers Windows and Linux')
    return
  }
  const child = await startChild(t, 'ignore')
  let exitCallbackRan = false
  const onExit = () => { exitCallbackRan = true }
  child.on('exit', onExit)
  const before = listenerCounts(child)
  child.send({ type: 'test:exit' })
  const blocker = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + 5000
  while (!isPhysicallyExited(child.pid) && Date.now() < deadline) {
    Atomics.wait(blocker, 0, 0, 25)
  }
  assert.equal(isPhysicallyExited(child.pid), true, `Child ${child.pid} did not physically exit`)
  assert.equal(exitCallbackRan, false, 'Exit callback must still be pending after the blocked event loop')
  const request = { ...baseRequest, challengeId: 'challenge-exited', controllerEpoch: 'controller-epoch-exited', timeoutMs: 5217 }
  const startedAt = Date.now()
  const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
  assert.ok(tracked.error, 'An exited child must not acknowledge')
  assert.ok(
    ['CAUSAL_ACK_CHILD_EXITED', 'CAUSAL_ACK_IPC_DISCONNECTED', 'CAUSAL_ACK_SEND_FAILED'].includes(tracked.error.code),
    `Unexpected rejection code: ${tracked.error.code}`,
  )
  assert.ok(Date.now() - startedAt < 2500, 'An exited child should reject promptly')
  assert.equal(tracked.cleared.size, tracked.scheduled.size)
  assert.deepEqual(listenerCounts(child), before)
  child.off('exit', onExit)
})

test('a child that exits without acknowledging rejects promptly and cleans up', async (t) => {
  const child = await startChild(t, 'exit')
  const request = { ...baseRequest, challengeId: 'challenge-exit', controllerEpoch: 'controller-epoch-exit', timeoutMs: 5217 }
  const before = listenerCounts(child)
  const startedAt = Date.now()
  const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
  assert.ok(tracked.error)
  assert.ok(
    ['CAUSAL_ACK_CHILD_EXITED', 'CAUSAL_ACK_IPC_DISCONNECTED', 'CAUSAL_ACK_SEND_FAILED'].includes(tracked.error.code),
    `Unexpected rejection code: ${tracked.error.code}`,
  )
  assert.ok(Date.now() - startedAt < 2500, 'Exit should reject promptly')
  assert.equal(tracked.scheduled.size, 1)
  assert.equal(tracked.cleared.size, 1)
  assert.deepEqual(listenerCounts(child), before)
})

test('an IPC disconnect while waiting rejects promptly and cleans up', async (t) => {
  const child = await startChild(t, 'ignore')
  const request = { ...baseRequest, challengeId: 'challenge-disconnect', controllerEpoch: 'controller-epoch-disconnect', timeoutMs: 5217 }
  const before = listenerCounts(child)
  const startedAt = Date.now()
  const pending = requestChildCausalAck({ child, ...request })
  const disconnectTimer = setTimeout(() => {
    try { child.disconnect() } catch {}
  }, 25)
  try {
    await assert.rejects(pending, (error) =>
      ['CAUSAL_ACK_IPC_DISCONNECTED', 'CAUSAL_ACK_SEND_FAILED', 'CAUSAL_ACK_CHILD_EXITED'].includes(error.code))
  } finally {
    clearTimeout(disconnectTimer)
  }
  assert.ok(Date.now() - startedAt < 2500, 'Disconnect should reject promptly')
  assert.deepEqual(listenerCounts(child), before)
})

test('send failure rejects and removes listeners and timer', async () => {
  const request = { ...baseRequest, challengeId: 'challenge-send', controllerEpoch: 'controller-epoch-send', timeoutMs: 54_321 }
  for (const failure of ['callback', 'throw']) {
    const child = new EventEmitter()
    child.connected = true
    child.exitCode = null
    child.signalCode = null
    child.send = (_message, callback) => {
      if (failure === 'throw') throw new Error('synthetic send throw')
      callback(new Error('synthetic send error'))
    }
    const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
    assert.equal(tracked.error?.code, 'CAUSAL_ACK_SEND_FAILED')
    assert.equal(tracked.scheduled.size, 1)
    assert.equal(tracked.cleared.size, 1)
    assert.deepEqual(listenerCounts(child), { message: 0, exit: 0, disconnect: 0, close: 0, error: 0 })
  }
})

test('timeout rejects, removes listeners, and clears its timer', async (t) => {
  const child = await startChild(t, 'ignore')
  const request = { ...baseRequest, challengeId: 'challenge-timeout', controllerEpoch: 'controller-epoch-timeout', timeoutMs: 137 }
  const before = listenerCounts(child)
  const tracked = await trackTimeout(request.timeoutMs, () => requestChildCausalAck({ child, ...request }))
  assert.equal(tracked.error?.code, 'CAUSAL_ACK_TIMEOUT')
  assert.equal(tracked.scheduled.size, 1)
  assert.equal(tracked.cleared.size, 1)
  assert.deepEqual(listenerCounts(child), before)
})

test('keeper does not answer causal challenges without the exact opt-in', async (t) => {
  for (const causalAck of [undefined, 'true']) {
    const child = await startKeeperChild(t, causalAck)
    const request = {
      ...baseRequest,
      challengeId: `challenge-keeper-default-${causalAck ?? 'unset'}`,
      controllerEpoch: 'controller-epoch-keeper-default',
      timeoutMs: 150,
    }
    const before = listenerCounts(child)
    await assert.rejects(
      requestChildCausalAck({ child, ...request }),
      (error) => error.code === 'CAUSAL_ACK_TIMEOUT',
    )
    assert.deepEqual(listenerCounts(child), before)
  }
})

test('keeper opt-in answers causal challenges over direct IPC', async (t) => {
  const child = await startKeeperChild(t, '1')
  const first = { ...baseRequest, actionId: 'action-keeper-1', challengeId: 'challenge-keeper-1', controllerEpoch: 'controller-epoch-keeper-1', timeoutMs: 3000 }
  const second = { ...baseRequest, actionId: 'action-keeper-2', challengeId: 'challenge-keeper-2', controllerEpoch: 'controller-epoch-keeper-2', timeoutMs: 3000 }
  const before = listenerCounts(child)
  const [firstAck, secondAck] = await Promise.all([
    requestChildCausalAck({ child, ...first }),
    requestChildCausalAck({ child, ...second }),
  ])
  assert.deepEqual(firstAck, expectedAckFor(first))
  assert.deepEqual(secondAck, expectedAckFor(second))
  assert.deepEqual(listenerCounts(child), before)
})

test('keeper opt-in cannot respond without direct IPC', async () => {
  const script = `
    await import(${JSON.stringify(keeperUrl.href)})
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script,
  ], {
    env: cleanKeeperEnv('1'),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const code = await new Promise((resolve) => child.once('close', resolve))
  assert.notEqual(code, 0)
  assert.match(stderr, /Synthetic preload requires the isolated staging harness/)
})
