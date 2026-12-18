import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, connect as netConnect } from 'node:net'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import {
  FAULT_TRANSPORT_BOUNDARY, KEEPER_ENV, KEEPER_ROLES, FaultTransportError,
  assertStagingMockGuard, connectKeeperRelayFromEnv, connectKeeperRelayTransport,
  createFaultRelayServer, keeperTransportMode, resolveKeeperRelayEnv,
} from './fault-transport.mjs'

const keeperFixture = new URL('./keeper.mjs', import.meta.url)
const preparationReadyFixture = new URL('./preparation-ready.mjs', import.meta.url)
const kpAdmissionFixture = new URL('../../server/src/services/kpAdmission.ts', import.meta.url)
const tsxLoader = import.meta.resolve('tsx')

const TEST_RUN_ID = 'run-126-u4'
const TEST_SHA = 'a'.repeat(40)
const MOCK_ENV = Object.freeze({ MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1' })
const TOKEN_0 = 'worker-token-0-0123456789abcdef'
const TOKEN_1 = 'worker-token-1-0123456789abcdef'
const GATEWAY_TOKEN = 'gateway-token-0-0123456789abcdef'
const PREP_TOKEN = 'prep-token-0-0123456789abcdef'

const worker0 = Object.freeze({
  role: KEEPER_ROLES.roomWorker, replicaId: 'room-worker-0', instanceId: 'worker-instance-0', revision: TEST_SHA,
})
const worker1 = Object.freeze({
  role: KEEPER_ROLES.roomWorker, replicaId: 'room-worker-1', instanceId: 'worker-instance-1', revision: TEST_SHA,
})
const gateway0 = Object.freeze({
  role: KEEPER_ROLES.gateway, replicaId: 'gateway-0', instanceId: 'gateway-instance-0', revision: TEST_SHA,
})
const prep0 = Object.freeze({
  role: KEEPER_ROLES.preparationWorker, replicaId: 'prep-worker-0', instanceId: 'prep-instance-0', revision: TEST_SHA,
})

const withToken = (identity, token) => ({ ...identity, token })
const targetOf = (identity) => ({
  role: identity.role, replicaId: identity.replicaId, instanceId: identity.instanceId, revision: identity.revision,
})
const clientIdentity = (identity) => ({ runId: TEST_RUN_ID, ...targetOf(identity) })
const matcherIdentity = (identity) => (event) =>
  event.runId === TEST_RUN_ID && event.deploymentSha === TEST_SHA &&
  event.role === identity.role && event.replicaId === identity.replicaId &&
  event.instanceId === identity.instanceId && event.revision === identity.revision

function baseEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|tmpdir|userprofile|appdata|localappdata|homedrive|homepath|home|comspec)$/i.test(key)))
}

function relayEnv(identity, token, port) {
  return {
    [KEEPER_ENV.transport]: 'relay',
    [KEEPER_ENV.host]: '127.0.0.1',
    [KEEPER_ENV.port]: String(port),
    [KEEPER_ENV.token]: token,
    [KEEPER_ENV.runId]: TEST_RUN_ID,
    [KEEPER_ENV.role]: identity.role,
    [KEEPER_ENV.replicaId]: identity.replicaId,
    [KEEPER_ENV.instanceId]: identity.instanceId,
    [KEEPER_ENV.revision]: identity.revision,
  }
}

async function startRelay(t, overrides = {}) {
  const defaultIdentities = [
    withToken(worker0, TOKEN_0), withToken(worker1, TOKEN_1),
    withToken(gateway0, GATEWAY_TOKEN), withToken(prep0, PREP_TOKEN),
  ]
  const relay = createFaultRelayServer({
    boundary: FAULT_TRANSPORT_BOUNDARY,
    env: MOCK_ENV,
    runId: TEST_RUN_ID,
    deploymentSha: TEST_SHA,
    identities: defaultIdentities,
    maxConnections: 16,
    shutdownGraceMs: 200,
    ...overrides,
  })
  await relay.listen()
  assert.equal(relay.host, '127.0.0.1')
  t.after(() => relay.close())
  return relay
}

async function waitRelayEvent(relay, predicate, { timeoutMs = 6000, after = 0 } = {}) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const found = relay.events.find((event) => event.sequence > after && predicate(event))
    if (found) return found
    await delay(10)
  }
  throw new Error('Timed out waiting for relay event')
}

async function waitRelayEventCount(relay, predicate, count, { timeoutMs = 6000, after = 0 } = {}) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const found = relay.events.filter((event) => event.sequence > after && predicate(event))
    if (found.length >= count) return found
    await delay(10)
  }
  throw new Error('Timed out waiting for relay events')
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (predicate()) return true
    await delay(10)
  }
  throw new Error('Timed out waiting for condition')
}

function createInbox(child) {
  const pending = []
  const all = []
  const waiters = []
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })))
  child.on('message', (message) => {
    all.push(message)
    const index = waiters.findIndex((waiter) => waiter.predicate(message))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    } else {
      pending.push(message)
    }
  })
  function next(predicate = () => true, timeoutMs = 6000) {
    const index = pending.findIndex(predicate)
    if (index >= 0) return Promise.resolve(pending.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve }
      waiter.timer = setTimeout(() => {
        const slot = waiters.indexOf(waiter)
        if (slot >= 0) waiters.splice(slot, 1)
        reject(new Error('Timed out waiting for child message'))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  return { all, pending, next, closed }
}

async function startRelayChild(t, { relay, identity, token, script, extraEnv = {} }) {
  const env = {
    ...baseEnv(),
    MOCK_AI: '1',
    AIKP_SYNTHETIC_CHILD: '1',
    AIKP_FIXTURE_SEED: '126',
    KP_PROVIDER_RETRIES: '1',
    ...relayEnv(identity, token, relay.port),
    ...extraEnv,
  }
  const child = spawn(process.execPath, [
    '--import', tsxLoader, '--import', keeperFixture.href, '--input-type=module', '--eval', script,
  ], {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const inbox = createInbox(child)
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await inbox.closed
  })
  await inbox.next((message) => message?.type === 'test_ready', 15000)
  return { child, inbox, closed: inbox.closed }
}

function workerScript() {
  return `
    const { runKpTurn } = await import(${JSON.stringify(keeperFixture.href)})
    const { createKeeperExecution, keeperLane } = await import(${JSON.stringify(kpAdmissionFixture.href)})
    process.on('message', async (message) => {
      if (message?.type === 'probe') {
        await new Promise((resolve) => setTimeout(resolve, 120))
        process.send({ type: 'test_probe' })
        return
      }
      if (message?.type !== 'turn') return
      const ai = { protocol: 'openai_chat', baseUrl: 'http://127.0.0.1:1' }
      const controller = new AbortController()
      const execution = message.limit ? createKeeperExecution(ai, keeperLane(1, ai), controller.signal) : undefined
      try {
        await runKpTurn(1, { messages: [{ role: 'user', content: message.content }] }, {
          execution,
          activeCharacterId: 'test-character',
          mutatorFactory: () => ({ updateCharacterHP: (amount) => process.send({ type: 'test_hp', amount }) }),
          handlers: { onEnd: () => process.send({ type: 'test_ended' }) },
        })
      } catch (error) {
        process.send({ type: 'test_error', name: error?.name, code: error?.code ?? error?.reason, status: error?.status })
      } finally {
        controller.abort()
        execution?.close()
      }
    })
    process.on('SIGTERM', () => process.send({ type: 'test_sigterm' }))
    process.send({ type: 'test_ready' })
  `
}

const gatewayScript = `
  process.on('message', () => {})
  process.on('SIGTERM', () => process.send({ type: 'test_sigterm' }))
  process.send({ type: 'test_ready' })
`

function preparationScript() {
  const stub = 'data:text/javascript,' + encodeURIComponent(
    'export async function claimStoryPreparation(leaseMs) { return { leaseMs, claimed: false } }',
  )
  return `
    const { registerHooks } = await import('node:module')
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === '../../server/src/services/storyPreparationClaims.ts' &&
            context.parentURL?.endsWith('/preparation-ready.mjs')) {
          return { url: ${JSON.stringify(stub)}, shortCircuit: true }
        }
        return next(specifier, context)
      },
    })
    const { claimStoryPreparation } = await import(${JSON.stringify(preparationReadyFixture.href)})
    const result = await claimStoryPreparation(15000)
    process.send({ type: 'test_prep_result', result })
    process.on('message', () => {})
    process.on('SIGTERM', () => process.send({ type: 'test_sigterm' }))
    process.send({ type: 'test_ready' })
  `
}

function rawClient(port) {
  const socket = netConnect({ host: '127.0.0.1', port })
  let buffer = ''
  const frames = []
  const waiters = []
  const connected = new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const closed = new Promise((resolve) => socket.once('close', () => resolve(true)))
  socket.setEncoding('utf8')
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    buffer += chunk
    while (true) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = { raw: line }
      }
      frames.push(parsed)
      for (let index = waiters.length - 1; index >= 0; index--) {
        const waiter = waiters[index]
        if (!waiter.predicate(parsed)) continue
        waiters.splice(index, 1)
        clearTimeout(waiter.timer)
        waiter.resolve(parsed)
      }
    }
  })
  function send(value) {
    const line = typeof value === 'string' ? value : JSON.stringify(value)
    return new Promise((resolve, reject) => {
      socket.write(line.endsWith('\n') ? line : line + '\n', (error) => error ? reject(error) : resolve())
    })
  }
  function nextFrame(predicate = () => true, timeoutMs = 3000) {
    const index = frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve }
      waiter.timer = setTimeout(() => {
        const slot = waiters.indexOf(waiter)
        if (slot >= 0) waiters.splice(slot, 1)
        reject(new Error('Timed out waiting for raw frame'))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  async function waitClosed(timeoutMs = 3000) {
    return await Promise.race([
      closed,
      delay(timeoutMs).then(() => { throw new Error('Timed out waiting for raw close') }),
    ])
  }
  function destroy() {
    if (!socket.destroyed) socket.destroy()
  }
  return { socket, connected, frames, send, nextFrame, closed, waitClosed, destroy }
}

function helloFor(identity, token, overrides = {}) {
  return {
    kind: 'hello', version: 1, token, runId: TEST_RUN_ID,
    role: identity.role, replicaId: identity.replicaId, instanceId: identity.instanceId, revision: identity.revision,
    ...overrides,
  }
}

function eventFor(identity, message) {
  return {
    kind: 'event', version: 1, runId: TEST_RUN_ID,
    role: identity.role, replicaId: identity.replicaId, instanceId: identity.instanceId, revision: identity.revision,
    message,
  }
}

test('fault transport guard and configuration reject unsafe settings before any socket is opened', async () => {
  const base = {
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, runId: TEST_RUN_ID, deploymentSha: TEST_SHA,
    identities: [withToken(worker0, TOKEN_0)],
  }
  assert.throws(() => assertStagingMockGuard({ boundary: 'production', env: MOCK_ENV }),
    (error) => error instanceof FaultTransportError && error.code === 'STAGING_MOCK_GUARD_REQUIRED')
  assert.throws(() => assertStagingMockGuard({ boundary: FAULT_TRANSPORT_BOUNDARY, env: { MOCK_AI: '1' } }),
    (error) => error.code === 'STAGING_MOCK_GUARD_REQUIRED')
  assert.throws(() => createFaultRelayServer({ ...base, boundary: 'production' }),
    (error) => error.code === 'STAGING_MOCK_GUARD_REQUIRED')
  assert.throws(() => createFaultRelayServer({ ...base, env: { MOCK_AI: '1' } }),
    (error) => error.code === 'STAGING_MOCK_GUARD_REQUIRED')
  assert.throws(() => createFaultRelayServer({ ...base, host: '0.0.0.0' }),
    (error) => error.code === 'RELAY_TLS_REQUIRED')
  assert.throws(() => createFaultRelayServer({ ...base, host: '192.0.2.10' }),
    (error) => error.code === 'RELAY_TLS_REQUIRED')
  assert.throws(() => createFaultRelayServer({ ...base, identities: [withToken(worker0, TOKEN_0), withToken(worker0, TOKEN_1)] }),
    (error) => error.code === 'DUPLICATE_IDENTITY')
  assert.throws(() => createFaultRelayServer({ ...base, identities: [withToken(worker0, TOKEN_0), withToken(worker1, TOKEN_0)] }),
    (error) => error.code === 'DUPLICATE_TOKEN')
  assert.throws(() => createFaultRelayServer({ ...base, identities: [withToken(worker0, 'short')] }),
    (error) => error.code === 'INVALID_TOKEN')
  assert.throws(() => createFaultRelayServer({
    ...base, identities: [withToken({ ...worker0, revision: 'b'.repeat(40) }, TOKEN_0)],
  }), (error) => error.code === 'IDENTITY_REVISION_MISMATCH')
  assert.throws(() => createFaultRelayServer({ ...base, maxConnections: 0 }),
    (error) => error.code === 'INVALID_LIMIT')

  assert.equal(keeperTransportMode({}), 'ipc')
  assert.equal(keeperTransportMode({ AIKP_FAULT_TRANSPORT: 'relay' }), 'relay')
  assert.throws(() => keeperTransportMode({ AIKP_RUN_ID: TEST_RUN_ID }),
    (error) => error.code === 'RELAY_CONFIG_INVALID')
  assert.throws(() => keeperTransportMode({ AIKP_FAULT_TRANSPORT: 'http' }),
    (error) => error.code === 'RELAY_CONFIG_INVALID')

  const validEnv = relayEnv(worker0, TOKEN_0, 4321)
  assert.deepEqual(resolveKeeperRelayEnv(validEnv), {
    host: '127.0.0.1', port: 4321, token: TOKEN_0, identity: clientIdentity(worker0),
  })
  const missing = { ...validEnv, [KEEPER_ENV.port]: '' }
  delete missing[KEEPER_ENV.port]
  assert.throws(() => resolveKeeperRelayEnv(missing), (error) => {
    return error.code === 'RELAY_CONFIG_MISSING' && error.field === KEEPER_ENV.port && !error.message.includes(TOKEN_0)
  })
  assert.throws(() => resolveKeeperRelayEnv({ ...validEnv, [KEEPER_ENV.host]: '192.0.2.10' }),
    (error) => error.code === 'RELAY_TLS_REQUIRED')
  assert.throws(() => resolveKeeperRelayEnv({ ...validEnv, [KEEPER_ENV.revision]: 'not-a-sha' }),
    (error) => error.code === 'RELAY_CONFIG_INVALID')

  await assert.rejects(() => connectKeeperRelayFromEnv({ ...validEnv, [KEEPER_ENV.host]: '192.0.2.10' }),
    (error) => error.code === 'RELAY_TLS_REQUIRED')
  await assert.rejects(() => connectKeeperRelayFromEnv({ ...validEnv, [KEEPER_ENV.port]: '70000' }),
    (error) => error.code === 'RELAY_CONFIG_INVALID')
  await assert.rejects(() => connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: 1,
    token: TOKEN_0, identity: clientIdentity(worker0), tls: { rejectUnauthorized: false },
  }), (error) => error.code === 'RELAY_TLS_VERIFY_REQUIRED')
})

test('relay preload fails closed when explicit relay settings are incomplete or local IPC is absent', async () => {
  const run = (env, label) => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--import', tsxLoader, '--import', keeperFixture.href, '--input-type=module', '--eval', 'process.stdout.write("unexpected")',
    ], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('close', (code) => resolve({ code, stderr, label }))
  })

  const missingRelay = await run({
    ...baseEnv(), MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1',
    AIKP_FAULT_TRANSPORT: 'relay', [KEEPER_ENV.token]: TOKEN_0,
  }, 'missing-relay')
  assert.notEqual(missingRelay.code, 0)
  assert.match(missingRelay.stderr, /RELAY_CONFIG_MISSING/)
  assert.equal(missingRelay.stderr.includes(TOKEN_0), false)

  const missingIpc = await run({
    ...baseEnv(), MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1',
  }, 'missing-ipc')
  assert.notEqual(missingIpc.code, 0)
  assert.match(missingIpc.stderr, /Synthetic preload requires the isolated staging harness/)
})

test('relay carries all keeper flows, rate limits, both barriers and exact worker targeting', async (t) => {
  const relay = await startRelay(t)
  const w0 = await startRelayChild(t, {
    relay, identity: worker0, token: TOKEN_0, script: workerScript(), extraEnv: { ROOM_RUNTIME: 'worker' },
  })
  const w1 = await startRelayChild(t, {
    relay, identity: worker1, token: TOKEN_1, script: workerScript(), extraEnv: { ROOM_RUNTIME: 'worker' },
  })
  const gw = await startRelayChild(t, {
    relay, identity: gateway0, token: GATEWAY_TOKEN, script: gatewayScript, extraEnv: { ROOM_RUNTIME: 'gateway' },
  })
  const prep = await startRelayChild(t, {
    relay, identity: prep0, token: PREP_TOKEN, script: preparationScript(), extraEnv: { ROOM_RUNTIME: 'direct' },
  })

  const workerEvent0 = await waitRelayEvent(relay, (event) =>
    event.type === 'worker-identity' && matcherIdentity(worker0)(event))
  const workerEvent1 = await waitRelayEvent(relay, (event) =>
    event.type === 'worker-identity' && matcherIdentity(worker1)(event))
  assert.match(workerEvent0.roomWorkerId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
  assert.match(workerEvent1.roomWorkerId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
  assert.notEqual(workerEvent0.roomWorkerId, workerEvent1.roomWorkerId)
  for (const event of [workerEvent0, workerEvent1]) {
    assert.equal(event.source, 'relay')
    assert.equal(event.deploymentSha, TEST_SHA)
    assert.equal(Number.isInteger(event.sequence), true)
    assert.match(event.receivedAt, /^\d{4}-\d{2}-\d{2}T/)
  }

  const prepMessage = await prep.inbox.next((message) => message?.type === 'test_prep_result', 15000)
  assert.deepEqual(prepMessage.result, { leaseMs: 15000, claimed: false })
  const prepEvent = await waitRelayEvent(relay, (event) =>
    event.type === 'preparation-ready' && matcherIdentity(prep0)(event))
  assert.equal(prepEvent.role, KEEPER_ROLES.preparationWorker)

  for (const [identity, label] of [
    [worker0, 'sample-worker-0'],
    [gateway0, 'sample-gateway-0'],
    [prep0, 'sample-prep-0'],
  ]) {
    const receipt = await relay.dispatch(targetOf(identity), { type: 'sample' }, { requestId: label })
    assert.equal(receipt.requestId, label)
    assert.equal(receipt.replicaId, identity.replicaId)
    assert.match(receipt.sentAt, /^\d{4}-\d{2}-\d{2}T/)
    const sample = await waitRelayEvent(relay, (event) =>
      event.type === 'sample' && event.requestId === label && matcherIdentity(identity)(event))
    assert.equal(sample.requestId, label)
    assert.equal(sample.rss > 0, true)
    assert.equal(Number.isFinite(sample.eventLoopP99Ms), true)
    assert.equal(sample.sequence > receipt.sequence, true)
    if (identity.role === KEEPER_ROLES.roomWorker) {
      assert.equal(typeof sample.keeper.active, 'number')
    } else {
      assert.equal(Object.hasOwn(sample, 'keeper'), false)
    }
  }

  const limitBaseline = relay.events.reduce((max, event) => Math.max(max, event.sequence), 0)
  w0.child.send({ type: 'turn', content: 'I test load-limit-1', limit: true })
  const limitEnded = await w0.inbox.next((message) => message?.type === 'test_ended', 10000)
  assert.equal(limitEnded.type, 'test_ended')
  const limitProviders = await waitRelayEventCount(relay, (event) =>
    event.type === 'provider' && event.id === 'load-limit-1' && matcherIdentity(worker0)(event), 2,
    { timeoutMs: 10000, after: limitBaseline })
  assert.equal(limitProviders[0].rateLimit, true)
  assert.equal(limitProviders[1].rateLimit, false)
  assert.equal(limitProviders[0].sequence < limitProviders[1].sequence, true)
  assert.equal(relay.events.some((event) => event.type === 'fault' && event.id === 'load-limit-1'), false)

  const ackBaseline = relay.events.reduce((max, event) => Math.max(max, event.sequence), 0)
  const ackArm = await relay.dispatch(targetOf(worker0), { type: 'arm', id: 'load-ack-0' }, {
    actionId: 'ops-ack-0', operationId: 'op-ack-0',
  })
  assert.equal(ackArm.requestId, `cmd-${ackArm.sequence}`)
  assert.equal(ackArm.message.actionId, 'ops-ack-0')
  assert.equal(ackArm.message.operationId, 'op-ack-0')
  const mixedContent = 'I check the lock load-ack-0\nI examine the gallery load-paced-9'
  const w0EndedBeforeAck = w0.inbox.all.filter((message) => message?.type === 'test_ended').length
  w0.child.send({ type: 'turn', content: mixedContent })
  w1.child.send({ type: 'turn', content: mixedContent })
  const faultAck = await waitRelayEvent(relay, (event) =>
    event.type === 'fault' && event.stage === 'ack' && event.id === 'load-ack-0' &&
    matcherIdentity(worker0)(event) && event.sequence > ackBaseline)
  assert.equal(faultAck.actionId, 'ops-ack-0')
  assert.equal(faultAck.operationId, 'op-ack-0')
  assert.equal(faultAck.requestId, ackArm.requestId)
  assert.equal(faultAck.sequence > ackArm.sequence, true)
  const unaffectedEnded = await w1.inbox.next((message) =>
    message?.type === 'test_ended' || message?.type === 'test_error', 4000)
  assert.equal(unaffectedEnded.type, 'test_ended')
  assert.equal(relay.events.some((event) =>
    event.type === 'fault' && event.id === 'load-ack-0' && matcherIdentity(worker1)(event)), false)
  w0.child.send({ type: 'probe' })
  await w0.inbox.next((message) => message?.type === 'test_probe', 2000)
  assert.equal(w0.inbox.all.filter((message) => message?.type === 'test_ended').length, w0EndedBeforeAck)

  const disarmReceipt = await relay.dispatch(targetOf(worker0), { type: 'disarm', id: 'load-ack-0' }, {
    actionId: 'ops-ack-0',
  })
  const disarmed = await waitRelayEvent(relay, (event) =>
    event.type === 'disarmed' && event.id === 'load-ack-0' &&
    matcherIdentity(worker0)(event) && event.sequence > disarmReceipt.sequence)
  assert.equal(disarmed.requestId, disarmReceipt.requestId)
  assert.equal(disarmed.actionId, 'ops-ack-0')

  const effectBaseline = relay.events.reduce((max, event) => Math.max(max, event.sequence), 0)
  const effectArm = await relay.dispatch(targetOf(worker1), { type: 'arm', id: 'load-effect-1' }, {
    actionId: 'ops-effect-1', operationId: 'op-effect-1',
  })
  const effectContent = 'I examine the desk load-paced-9\nI open the lock load-effect-1 load-effect-1\nI search the drawer load-paced-10'
  const w1EndedBeforeEffect = w1.inbox.all.filter((message) => message?.type === 'test_ended').length
  w1.child.send({ type: 'turn', content: effectContent })
  const effectHp = await w1.inbox.next((message) => message?.type === 'test_hp', 4000)
  assert.deepEqual(effectHp, { type: 'test_hp', amount: -2 })
  const faultEffect = await waitRelayEvent(relay, (event) =>
    event.type === 'fault' && event.stage === 'effect' && event.id === 'load-effect-1' &&
    matcherIdentity(worker1)(event) && event.sequence > effectBaseline)
  assert.equal(faultEffect.actionId, 'ops-effect-1')
  assert.equal(faultEffect.operationId, 'op-effect-1')
  assert.equal(faultEffect.requestId, effectArm.requestId)
  w1.child.send({ type: 'probe' })
  await w1.inbox.next((message) => message?.type === 'test_probe', 2000)
  assert.equal(w1.inbox.all.filter((message) => message?.type === 'test_ended').length, w1EndedBeforeEffect)

  // Kill the held worker and verify a replacement with the same identity reconnects and replays the staged effect.
  w1.child.kill('SIGKILL')
  await w1.closed
  await waitFor(() => !relay.connections().some((connection) => connection.replicaId === worker1.replicaId))
  assert.equal(relay.connections().some((connection) => connection.replicaId === worker1.replicaId), false)
  const replayBaseline = relay.events.reduce((max, event) => Math.max(max, event.sequence), 0)
  const replay = await startRelayChild(t, {
    relay, identity: worker1, token: TOKEN_1, script: workerScript(), extraEnv: { ROOM_RUNTIME: 'worker' },
  })
  const replayIdentity = await waitRelayEvent(relay, (event) =>
    event.type === 'worker-identity' && matcherIdentity(worker1)(event) && event.sequence > replayBaseline)
  assert.equal(replayIdentity.replicaId, worker1.replicaId)
  replay.child.send({ type: 'turn', content: effectContent })
  const replayHp = await replay.inbox.next((message) => message?.type === 'test_hp', 4000)
  assert.deepEqual(replayHp, { type: 'test_hp', amount: -2 })
  const replayEnded = await replay.inbox.next((message) => message?.type === 'test_ended', 4000)
  assert.equal(replayEnded.type, 'test_ended')
  await delay(50)
  assert.equal(relay.events.some((event) =>
    event.type === 'fault' && event.stage === 'effect' && event.sequence > replayBaseline), false)

  await assert.rejects(() => relay.dispatch(targetOf(gateway0), { type: 'arm', id: 'load-ack-0' }),
    (error) => error.code === 'MESSAGE_NOT_AUTHORIZED')
  await assert.rejects(() => relay.dispatch(targetOf(prep0), { type: 'drain' }),
    (error) => error.code === 'MESSAGE_NOT_AUTHORIZED')
  await assert.rejects(() => relay.dispatch({ ...targetOf(worker0), instanceId: 'stale-worker-instance' }, { type: 'sample' }),
    (error) => error.code === 'TARGET_NOT_AUTHORIZED')
  await assert.rejects(() => relay.dispatch({ ...targetOf(worker0), revision: 'b'.repeat(40) }, { type: 'sample' }),
    (error) => error.code === 'TARGET_NOT_AUTHORIZED')

  const drainReceipt = await relay.dispatch(targetOf(gateway0), { type: 'drain' }, {
    actionId: 'ops-drain-0', operationId: 'op-drain-0',
  })
  assert.equal(drainReceipt.message.type, 'drain')
  assert.equal(drainReceipt.message.actionId, 'ops-drain-0')
  const drained = await gw.inbox.next((message) => message?.type === 'test_sigterm', 3000)
  assert.deepEqual(drained, { type: 'test_sigterm' })
  assert.equal(drainReceipt.sequence > 0, true)

  const events = relay.events
  for (let index = 1; index < events.length; index++) {
    assert.equal(events[index - 1].sequence < events[index].sequence, true)
  }
  for (const channel of [w0, w1, gw, prep, replay]) {
    assert.equal(channel.inbox.all.every((message) => typeof message?.type === 'string' && message.type.startsWith('test_')), true)
  }

  const tracePath = process.env.AIKP_UNIT4_TRACE_PATH
  if (tracePath) {
    await writeFile(tracePath, JSON.stringify({
      schemaVersion: 1, runId: TEST_RUN_ID, deploymentSha: TEST_SHA,
      events: events.map((event) => ({ ...event })),
    }, null, 2) + '\n')
  }
})

test('relay rejects invalid or missing authentication, wrong identity, unauthorized events and oversized input', async (t) => {
  const relay = await startRelay(t, {
    identities: [withToken(worker0, TOKEN_0), withToken(gateway0, GATEWAY_TOKEN)],
  })

  const rejectRaw = async (frameLines, expectedCode) => {
    const client = rawClient(relay.port)
    await client.connected
    for (const line of frameLines) await client.send(line)
    let closeError = null
    try {
      const errorFrame = await client.nextFrame((frame) => frame.kind === 'error', 3000)
      closeError = errorFrame.code
      await client.waitClosed(3000)
    } catch (error) {
      client.destroy()
      throw error
    }
    client.destroy()
    assert.equal(closeError, expectedCode)
  }

  await rejectRaw([helloFor(worker0, 'wrong-token-0123456789abcdef')], 'UNAUTHORIZED')
  await rejectRaw([helloFor(worker0, TOKEN_0, { runId: 'other-run' })], 'IDENTITY_MISMATCH')
  await rejectRaw([helloFor(worker0, TOKEN_0, { instanceId: 'old-instance' })], 'IDENTITY_MISMATCH')
  await rejectRaw([helloFor(worker0, TOKEN_0, { role: KEEPER_ROLES.gateway })], 'IDENTITY_MISMATCH')
  await rejectRaw([helloFor(worker0, TOKEN_0, { revision: 'b'.repeat(40) })], 'IDENTITY_MISMATCH')
  await rejectRaw([eventFor(worker0, { type: 'sample', rss: 1, eventLoopP99Ms: 0 })], 'INVALID_HELLO')
  await rejectRaw(['not-json'], 'INVALID_JSON')
  await rejectRaw([JSON.stringify({ kind: 'hello' })], 'INVALID_HELLO')

  const tampered = rawClient(relay.port)
  await tampered.connected
  await tampered.send(helloFor(worker0, TOKEN_0))
  await tampered.nextFrame((frame) => frame.kind === 'hello-ok')
  await tampered.send({
    ...eventFor(worker0, { type: 'sample', rss: 1, eventLoopP99Ms: 0 }),
    instanceId: 'tampered-worker-instance',
  })
  const tamperedFrame = await tampered.nextFrame((frame) => frame.kind === 'error')
  assert.equal(tamperedFrame.code, 'IDENTITY_MISMATCH')
  await tampered.waitClosed()
  tampered.destroy()
  assert.equal(relay.events.some((event) => event.type === 'sample'), false)

  const unauthorized = rawClient(relay.port)
  await unauthorized.connected
  await unauthorized.send(helloFor(gateway0, GATEWAY_TOKEN))
  await unauthorized.nextFrame((frame) => frame.kind === 'hello-ok')
  await unauthorized.send(eventFor(gateway0, { type: 'worker-identity', roomWorkerId: 'forged-worker' }))
  const unauthorizedFrame = await unauthorized.nextFrame((frame) => frame.kind === 'error')
  assert.equal(unauthorizedFrame.code, 'MESSAGE_NOT_AUTHORIZED')
  await unauthorized.waitClosed()
  unauthorized.destroy()

  const invalidMessage = rawClient(relay.port)
  await invalidMessage.connected
  await invalidMessage.send(helloFor(worker0, TOKEN_0))
  await invalidMessage.nextFrame((frame) => frame.kind === 'hello-ok')
  await invalidMessage.send(eventFor(worker0, { type: 'sample', rss: 1, eventLoopP99Ms: 0, injected: 'command' }))
  const invalidFrame = await invalidMessage.nextFrame((frame) => frame.kind === 'error')
  assert.equal(invalidFrame.code, 'INVALID_MESSAGE')
  await invalidMessage.waitClosed()
  invalidMessage.destroy()

  const oversized = rawClient(relay.port)
  await oversized.connected
  await oversized.send('x'.repeat(9000))
  const oversizedFrame = await oversized.nextFrame((frame) => frame.kind === 'error')
  assert.equal(oversizedFrame.code, 'MESSAGE_TOO_LARGE')
  await oversized.waitClosed()
  oversized.destroy()

  const first = rawClient(relay.port)
  await first.connected
  await first.send(helloFor(worker0, TOKEN_0))
  await first.nextFrame((frame) => frame.kind === 'hello-ok')
  const duplicate = rawClient(relay.port)
  await duplicate.connected
  await duplicate.send(helloFor(worker0, TOKEN_0))
  const duplicateFrame = await duplicate.nextFrame((frame) => frame.kind === 'error')
  assert.equal(duplicateFrame.code, 'DUPLICATE_IDENTITY_CONNECTION')
  await duplicate.waitClosed()
  duplicate.destroy()
  await first.send(eventFor(worker0, { type: 'sample', rss: 2, eventLoopP99Ms: 1 }))
  const stillHealthy = await waitRelayEvent(relay, (event) => event.type === 'sample' && matcherIdentity(worker0)(event))
  assert.equal(stillHealthy.rss, 2)
  first.destroy()

  await assert.rejects(() => connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: relay.port,
    token: 'wrong-token-0123456789abcdef', identity: clientIdentity(worker0),
  }), (error) => error.code === 'UNAUTHORIZED' && !error.message.includes('wrong-token-0123456789abcdef'))
})

test('relay retires stale instances and authorizes exact replacement instances', async (t) => {
  const oldIdentity = { ...worker0, instanceId: 'worker-instance-old' }
  const newIdentity = { ...worker0, instanceId: 'worker-instance-new' }
  const oldToken = 'old-worker-token-0123456789abcdef'
  const newToken = 'new-worker-token-0123456789abcdef'
  const relay = await startRelay(t, { identities: [withToken(oldIdentity, oldToken)] })

  const oldClient = await connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: relay.port,
    token: oldToken, identity: clientIdentity(oldIdentity),
  })
  assert.deepEqual(relay.connections(), [targetOf(oldIdentity)])
  assert.equal(relay.retireInstance({ replicaId: worker0.replicaId, instanceId: oldIdentity.instanceId }), 1)
  const oldClosed = await oldClient.closed
  assert.equal(oldClosed.code, 'IDENTITY_RETIRED')
  assert.equal(oldClosed.unexpected, true)
  await assert.rejects(() => oldClient.send({ type: 'sample', rss: 1, eventLoopP99Ms: 0 }),
    (error) => error.code === 'TRANSPORT_CLOSED')
  assert.deepEqual(relay.connections(), [])

  await assert.rejects(() => connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: relay.port,
    token: oldToken, identity: clientIdentity(oldIdentity),
  }), (error) => error.code === 'UNAUTHORIZED')
  assert.equal(relay.retireInstance({ replicaId: worker0.replicaId, instanceId: oldIdentity.instanceId }), 0)
  assert.deepEqual(relay.authorizeInstance(withToken(newIdentity, newToken)), targetOf(newIdentity))
  assert.throws(() => relay.authorizeInstance(withToken(newIdentity, newToken)),
    (error) => error.code === 'IDENTITY_EXISTS')

  const newClient = await connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: relay.port,
    token: newToken, identity: clientIdentity(newIdentity),
  })
  await newClient.send({ type: 'worker-identity', roomWorkerId: 'replacement-worker-id' })
  const newEvent = await waitRelayEvent(relay, (event) =>
    event.type === 'worker-identity' && matcherIdentity(newIdentity)(event))
  assert.equal(newEvent.roomWorkerId, 'replacement-worker-id')
  assert.equal(relay.events.some((event) => matcherIdentity(oldIdentity)(event)), false)
  await newClient.close()
  await waitFor(() => relay.connections().length === 0)
  assert.equal(relay.connections().length, 0)
})

test('relay enforces connection, auth, idle and shutdown limits and reports client connection failures', async (t) => {
  const authRelay = await startRelay(t, {
    identities: [withToken(worker0, TOKEN_0)],
    maxConnections: 4, authTimeoutMs: 100, idleTimeoutMs: 100, shutdownGraceMs: 50,
  })
  const silent = rawClient(authRelay.port)
  await silent.connected
  const authTimeout = await silent.nextFrame((frame) => frame.kind === 'error', 3000)
  assert.equal(authTimeout.code, 'AUTH_TIMEOUT')
  await silent.waitClosed()
  silent.destroy()

  const idle = rawClient(authRelay.port)
  await idle.connected
  await idle.send(helloFor(worker0, TOKEN_0))
  await idle.nextFrame((frame) => frame.kind === 'hello-ok')
  const idleTimeout = await idle.nextFrame((frame) => frame.kind === 'error', 3000)
  assert.equal(idleTimeout.code, 'IDLE_TIMEOUT')
  await idle.waitClosed()
  idle.destroy()

  await authRelay.close()
  assert.equal(authRelay.listening, false)
  await assert.rejects(() => authRelay.dispatch(targetOf(worker0), { type: 'sample' }),
    (error) => error.code === 'RELAY_CLOSED')
  assert.throws(() => authRelay.authorizeInstance(withToken({ ...worker0, instanceId: 'late' }, 'late-token-0123456789abcdef')),
    (error) => error.code === 'RELAY_CLOSED')
  await assert.rejects(() => connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: authRelay.port,
    token: TOKEN_0, identity: clientIdentity(worker0),
  }), (error) => error.code === 'RELAY_CONNECT_FAILED' && !error.message.includes(TOKEN_0))
  await authRelay.close()

  const limitedRelay = await startRelay(t, {
    identities: [withToken(worker0, TOKEN_0), withToken(gateway0, GATEWAY_TOKEN)],
    maxConnections: 1,
  })
  const first = rawClient(limitedRelay.port)
  await first.connected
  await first.send(helloFor(worker0, TOKEN_0))
  await first.nextFrame((frame) => frame.kind === 'hello-ok')
  const second = rawClient(limitedRelay.port)
  await second.connected
  const limited = await second.nextFrame((frame) => frame.kind === 'error', 3000)
  assert.equal(limited.code, 'TOO_MANY_CONNECTIONS')
  await second.waitClosed()
  second.destroy()
  await first.send(eventFor(worker0, { type: 'sample', rss: 1, eventLoopP99Ms: 0 }))
  await waitRelayEvent(limitedRelay, (event) => event.type === 'sample' && matcherIdentity(worker0)(event))
  first.destroy()
  await waitFor(() => limitedRelay.connections().length === 0)
  assert.equal(limitedRelay.connections().length, 0)
  await assert.rejects(() => limitedRelay.dispatch(targetOf(worker0), { type: 'sample' }),
    (error) => error.code === 'TARGET_NOT_CONNECTED')

  const client = await connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY, env: MOCK_ENV, host: '127.0.0.1', port: limitedRelay.port,
    token: GATEWAY_TOKEN, identity: clientIdentity(gateway0),
  })
  const closePromise = limitedRelay.close()
  const closed = await client.closed
  assert.equal(closed.code, 'RELAY_CLOSED')
  assert.equal(closed.unexpected, true)
  await closePromise
  assert.equal(limitedRelay.listening, false)
  await limitedRelay.close()
})

test('existing local child IPC keeper path still carries signals without relay configuration', async (t) => {
  const script = `
    const { runKpTurn } = await import(${JSON.stringify(keeperFixture.href)})
    process.on('message', async (message) => {
      if (message?.type !== 'turn') return
      try {
        await runKpTurn(1, { messages: [{ role: 'user', content: message.content }] }, {
          mutatorFactory: () => ({ updateCharacterHP: () => {} }),
          handlers: { onEnd: () => process.send({ type: 'test_ended' }) },
        })
      } catch (error) {
        process.send({ type: 'test_error', code: error?.code, name: error?.name })
      }
    })
    process.on('SIGTERM', () => process.send({ type: 'test_sigterm' }))
    process.send({ type: 'test_ready' })
  `
  const child = spawn(process.execPath, [
    '--import', tsxLoader, '--import', keeperFixture.href, '--input-type=module', '--eval', script,
  ], {
    env: {
      ...baseEnv(), MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1', AIKP_FIXTURE_SEED: '126',
      ROOM_RUNTIME: 'worker',
    },
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const inbox = createInbox(child)
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await inbox.closed
  })
  await inbox.next((message) => message?.type === 'test_ready', 15000)
  const identity = await inbox.next((message) => message?.type === 'worker-identity', 3000)
  assert.match(identity.roomWorkerId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)

  child.send('sample')
  const sample = await inbox.next((message) => message?.type === 'sample', 3000)
  assert.equal(sample.rss > 0, true)
  assert.equal(Number.isFinite(sample.eventLoopP99Ms), true)
  assert.equal(typeof sample.keeper.active, 'number')
  assert.equal(Object.hasOwn(sample, 'requestId'), false)

  child.send({ type: 'arm', id: 'load-ack-0' })
  child.send({ type: 'turn', content: 'I check the lock load-ack-0' })
  const fault = await inbox.next((message) => message?.type === 'fault', 3000)
  assert.deepEqual(fault, { type: 'fault', stage: 'ack', id: 'load-ack-0' })
  child.send({ type: 'disarm', id: 'load-ack-0' })
  const disarmed = await inbox.next((message) => message?.type === 'disarmed', 3000)
  assert.deepEqual(disarmed, { type: 'disarmed', id: 'load-ack-0' })
  await delay(50)
  assert.equal(inbox.all.filter((message) => message?.type === 'fault').length, 1)

  child.send('drain')
  const drained = await inbox.next((message) => message?.type === 'test_sigterm', 3000)
  assert.deepEqual(drained, { type: 'test_sigterm' })
})
