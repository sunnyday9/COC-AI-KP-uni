import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  createBackedLifecycleController, createLocalLifecycleController, createOperationRecord, LifecycleError,
  LIFECYCLE_RECORD_VERSION, LIFECYCLE_ROLES, validateOperationRecord, validateReplicaView, validateRunContext,
} from './lifecycle.mjs'

const SHA = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'
const OTHER_SHA = '9458f48f7a0bcf4495fe70daf2118406fc9779f5'
const RUN_ID = 'unit3-lifecycle-test'
const CONTEXT = Object.freeze({ runId: RUN_ID, deploymentSha: SHA, startedAt: '2026-12-18T00:00:00.000Z' })
const TEST_CLOCK = Object.freeze({
  now: () => Date.parse(CONTEXT.startedAt),
  isoNow: () => CONTEXT.startedAt,
})
const FAST_TIMEOUTS = Object.freeze({
  resolveMs: 500, readyMs: 500, drainMs: 500, stopGraceMs: 200, stopKillMs: 100,
  cleanupMs: 100, pollMs: 5, probeMs: 50,
})
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

test('target proof cannot replace the caller action parameters with backend evidence', async () => {
  const exitedAt = '2026-12-18T00:00:09.995Z'
  const clock = { now: () => Date.parse('2026-12-18T00:00:10.000Z'), isoNow: () => '2026-12-18T00:00:10.000Z' }
  for (const operation of ['drainGateway', 'stopWorker']) {
    const gateway = operation === 'drainGateway'
    const view = gateway ? replicaView() : workerView()
    const actionId = `proof-${operation}`
    const request = {
      schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, actionId, operation,
      replicaId: view.replicaId, role: view.role, instanceId: view.instanceId,
      ...(gateway ? { reason: 'other-reason' } : { killSignal: 'SIGKILL' }),
    }
    const causalProof = {
      schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-1', request,
      challengeId: 'challenge-1', acceptedSeq: 1,
      acknowledgement: {
        seq: 2, challengeId: 'challenge-1', controllerEpoch: 'epoch-1', runId: RUN_ID,
        actionId, replicaId: view.replicaId, instanceId: view.instanceId,
      },
      exitObservedSeq: 3, exitedAt,
    }
    const result = { exited: true, exitedAt, evidence: {
      targetController: true, causalProof,
      ...(gateway ? { reason: 'other-reason' } : { killSignal: 'SIGKILL' }),
    } }
    const { backend } = makeBackend({ resolve: view, ...(gateway ? { drain: result } : { stop: result }) })
    const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock })
    const action = gateway
      ? controller.drainGateway({ replicaId: view.replicaId, actionId, reason: 'requested-reason' })
      : controller.stopWorker({ replicaId: view.replicaId, instanceId: view.instanceId, expectedRevision: SHA, actionId, killSignal: 'SIGTERM' })
    await assert.rejects(action, { code: 'LIFECYCLE_RECORD_INVALID', field: 'evidence.causalProof' }, operation)
  }
})

function assertUtc(value) {
  assert.match(value, UTC)
  assert.equal(new Date(value).toISOString(), value)
}

function replicaView(overrides = {}) {
  return {
    runId: RUN_ID,
    deploymentSha: SHA,
    replicaId: 'gateway-0',
    instanceId: 'gateway-instance-old',
    role: LIFECYCLE_ROLES.gateway,
    revision: SHA,
    ready: true,
    active: true,
    origin: 'https://gateway-0.staging.example.test',
    startedAt: '2026-12-18T00:00:00.000Z',
    readyAt: '2026-12-18T00:00:01.000Z',
    ...overrides,
  }
}

function workerView(overrides = {}) {
  return replicaView({
    replicaId: 'room-worker-0',
    instanceId: 'worker-instance-old',
    role: LIFECYCLE_ROLES.roomWorker,
    origin: undefined,
    host: 'room-worker-0.staging.example.test',
    ...overrides,
  })
}

function makeBackend(overrides = {}) {
  const calls = { list: [], resolve: [], drain: [], start: [], stop: [], close: 0 }
  const backend = {
    async listReplicas(args) {
      calls.list.push(args)
      return typeof overrides.list === 'function' ? overrides.list(args) : overrides.list ?? []
    },
    async resolveReplica(args) {
      calls.resolve.push(args)
      return typeof overrides.resolve === 'function' ? overrides.resolve(args) : overrides.resolve
    },
    async drainReplica(args) {
      calls.drain.push(args)
      if (typeof overrides.drain === 'function') return overrides.drain(args)
      return overrides.drain ?? {
        exited: true, exitCode: 0, exitedAt: '2026-12-18T00:00:02.000Z',
        evidence: { observedBy: 'fake-controller' },
      }
    },
    async startReplica(args) {
      calls.start.push(args)
      if (typeof overrides.start === 'function') return overrides.start(args)
      return overrides.start ?? {
        replica: replicaView({
          instanceId: 'gateway-instance-new',
          readyAt: '2026-12-18T00:00:03.000Z',
        }),
        evidence: { readyBy: 'fake-controller' },
      }
    },
    async stopReplica(args) {
      calls.stop.push(args)
      if (typeof overrides.stop === 'function') return overrides.stop(args)
      return overrides.stop ?? {
        exited: true, signal: 'SIGKILL', exitedAt: '2026-12-18T00:00:04.000Z',
        evidence: { killedBy: 'fake-controller' },
      }
    },
    async close(args) {
      calls.close++
      if (typeof overrides.close === 'function') return overrides.close(args)
    },
  }
  return { backend, calls }
}

async function expectCode(run, code) {
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof LifecycleError)
    assert.equal(error.code, code)
    return true
  })
}

class FakeChild extends EventEmitter {
  constructor({ pid, behavior = {} }) {
    super()
    this.pid = pid
    this.connected = true
    this.exitCode = null
    this.signalCode = null
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.sent = []
    this.killed = []
    this.behavior = behavior
    this.exitDone = false
  }

  send(message, callback) {
    this.sent.push(message)
    if (typeof callback === 'function') callback()
    if (message === 'drain' && this.behavior.drainExits !== false) {
      queueMicrotask(() => this.finish(this.behavior.drainExitCode ?? 0, null))
    }
    return true
  }

  kill(signal = 'SIGTERM') {
    this.killed.push(signal)
    if (signal === 'SIGTERM' && this.behavior.ignoreTerm) return true
    if (signal === 'SIGKILL' && this.behavior.ignoreKill) return true
    queueMicrotask(() => this.finish(signal === 'SIGKILL' ? null : 0, signal === 'SIGKILL' ? 'SIGKILL' : null))
    return true
  }

  finish(code, signal) {
    if (this.exitDone) return
    this.exitDone = true
    this.exitCode = code
    this.signalCode = signal
    this.connected = false
    this.emit('exit', code, signal)
  }
}

function createLocalHarness({
  behaviorFor, probeGateway, prepareProcess, allocatePort, timeouts = {}, resolveReplica,
} = {}) {
  const limits = { ...FAST_TIMEOUTS, ...timeouts }
  const spawned = []
  const prepared = []
  const observed = []
  let workerSequence = 0
  let nextPort = 4300
  const runtime = {
    timeouts: limits,
    async prepareProcess(input) {
      prepared.push(input)
      if (prepareProcess) return prepareProcess(input, prepared.length)
      return {
        command: 'fake-node',
        args: ['fake-entry', input.role, String(input.index)],
        options: { cwd: 'fake-dir', env: { AIKP_SYNTHETIC_CHILD: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
      }
    },
    async allocatePort() {
      const port = nextPort++
      return allocatePort ? allocatePort(port) : port
    },
    probeGateway: probeGateway ?? (async () => ({ ready: true, status: 200 })),
    spawn(command, args, options) {
      const sequence = spawned.length + 1
      const role = args[1]
      const index = Number(args[2])
      const behavior = behaviorFor?.({ role, index, sequence }) ?? {}
      const child = new FakeChild({ pid: 6000 + sequence, behavior })
      if (role === 'worker' && behavior.workerId !== null) {
        const workerId = behavior.workerId ?? `worker-instance-${++workerSequence}`
        queueMicrotask(() => {
          child.emit('message', { type: 'worker-identity', roomWorkerId: workerId })
          if (behavior.readySignal !== false) child.stdout.emit('data', Buffer.from('Room worker ready\n'))
        })
      }
      if (role === 'prep' && behavior.preparationReady !== false) {
        queueMicrotask(() => child.emit('message', { type: 'preparation-ready' }))
      }
      spawned.push({ child, command, args, options, role, index, behavior })
      return child
    },
    onProcess(record) {
      observed.push(record)
      record.child.on('message', (message) => {
        if (message?.type === 'fault') record.fault.set(message.id, message.stage)
      })
    },
  }
  const controller = createLocalLifecycleController({
    config: {}, runContext: CONTEXT, localRuntime: runtime, resolveReplica, timeouts: limits,
  })
  return { controller, runtime, spawned, prepared, observed, limits }
}

test('validates run context, queries, replica views, and operation records', async () => {
  for (const input of [null, {}, { runId: 'bad id', deploymentSha: SHA }, { runId: RUN_ID, deploymentSha: 'short' }]) {
    assert.throws(() => validateRunContext(input), (error) => error.code === 'LIFECYCLE_INVALID_RUN_CONTEXT')
  }
  assert.throws(() => validateRunContext({ ...CONTEXT, startedAt: '2026-12-18 00:00:00' }),
    (error) => error.code === 'LIFECYCLE_INVALID_RUN_CONTEXT')
  assert.throws(() => validateRunContext({ ...CONTEXT, manifestHash: 'sha256:short' }),
    (error) => error.code === 'LIFECYCLE_INVALID_RUN_CONTEXT')
  const manifestHash = 'sha256:' + 'a'.repeat(64)
  assert.equal(validateRunContext({ ...CONTEXT, manifestHash }).manifestHash, manifestHash)

  assert.throws(() => createBackedLifecycleController({ backend: {}, runContext: CONTEXT }),
    (error) => error.code === 'LIFECYCLE_BACKEND_INVALID')

  const view = validateReplicaView(replicaView(), CONTEXT)
  assert.equal(view.replicaId, 'gateway-0')
  for (const [patch, code] of [
    [{ runId: 'other-run' }, 'LIFECYCLE_RUN_ID_MISMATCH'],
    [{ deploymentSha: OTHER_SHA }, 'LIFECYCLE_SHA_MISMATCH'],
    [{ revision: OTHER_SHA }, 'LIFECYCLE_REVISION_MISMATCH'],
    [{ role: 'not-a-role' }, 'LIFECYCLE_ROLE_MISMATCH'],
    [{ ready: 'yes' }, 'LIFECYCLE_CONTROLLER_UNKNOWN'],
    [{ active: undefined }, 'LIFECYCLE_CONTROLLER_UNKNOWN'],
  ]) {
    assert.throws(() => validateReplicaView({ ...replicaView(), ...patch }, CONTEXT), (error) => error.code === code)
  }

  const record = createOperationRecord({
    actionId: 'drain-gateway-0-1', runId: RUN_ID, deploymentSha: SHA,
    operation: 'drainGateway', role: LIFECYCLE_ROLES.gateway, replicaId: 'gateway-0',
    previousInstanceId: 'gateway-instance-old', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:01.000Z', exitedAt: '2026-12-18T00:00:02.000Z',
    exitCode: 0, outcome: 'exited', evidence: { observedBy: 'fixture' },
  })
  assert.equal(record.schemaVersion, LIFECYCLE_RECORD_VERSION)
  assert.equal(validateOperationRecord(record), record)
  assert.throws(() => validateOperationRecord({ ...record, requestedAt: 'yesterday' }),
    (error) => error.code === 'LIFECYCLE_RECORD_INVALID')
  assert.throws(() => validateOperationRecord({ ...record, outcome: 'unknown' }),
    (error) => error.code === 'LIFECYCLE_RECORD_INVALID')
  assert.throws(() => createOperationRecord({
    ...record, evidence: { secret: BigInt(1) },
  }), (error) => error.code === 'LIFECYCLE_EVIDENCE_INVALID')

  const { backend } = makeBackend({ list: [replicaView()], resolve: replicaView() })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
  assert.deepEqual(await controller.initialize(), [view])
  assert.deepEqual(await controller.resolveReplica({ replicaId: 'gateway-0' }), view)
  assert.deepEqual(await controller.resolveReplica({ origin: 'https://gateway-0.staging.example.test' }), view)
  await expectCode(controller.resolveReplica({}), 'LIFECYCLE_INVALID_QUERY')
  await expectCode(controller.resolveReplica({ replicaId: 'gateway-0', origin: 'https://x.test' }), 'LIFECYCLE_INVALID_QUERY')

  const duplicate = makeBackend({ list: [replicaView(), replicaView()] })
  const duplicateController = createBackedLifecycleController({
    backend: duplicate.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  await expectCode(duplicateController.initialize(), 'LIFECYCLE_CONTROLLER_UNKNOWN')
})

test('drainGateway records exit evidence and is idempotent per actionId', async () => {
  const { backend, calls } = makeBackend({ resolve: replicaView() })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
  const record = await controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-0-1', reason: 'gateway_restart',
  })
  assert.equal(record.operation, 'drainGateway')
  assert.equal(record.role, LIFECYCLE_ROLES.gateway)
  assert.equal(record.replicaId, 'gateway-0')
  assert.equal(record.previousInstanceId, 'gateway-instance-old')
  assert.equal(record.previousRevision, SHA)
  assert.equal(record.exitCode, 0)
  assert.equal(record.outcome, 'exited')
  assert.equal(record.evidence.exitedObserved, true)
  assert.equal(record.evidence.observedBy, 'fake-controller')
  assert.equal(record.evidence.reason, 'gateway_restart')
  assertUtc(record.requestedAt)
  assertUtc(record.exitedAt)
  validateOperationRecord(record)
  assert.equal(calls.resolve.length, 1)
  assert.equal(calls.drain.length, 1)
  assert.equal(calls.drain[0].replica.instanceId, 'gateway-instance-old')
  assert.equal(calls.drain[0].reason, 'gateway_restart')

  const replay = await controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-0-1', reason: 'gateway_restart',
  })
  assert.equal(replay, record)
  assert.equal(calls.resolve.length, 1)
  assert.equal(calls.drain.length, 1)
  await expectCode(controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-0-1', reason: 'other-reason',
  }), 'LIFECYCLE_ACTION_CONFLICT')
  assert.equal(calls.drain.length, 1)
})

test('drainGateway validates role, revision, run, and live instance before drain', async () => {
  const scenarios = [
    {
      resolve: replicaView({ role: LIFECYCLE_ROLES.roomWorker, replicaId: 'room-worker-0', origin: undefined }),
      replicaId: 'room-worker-0',
    },
    { resolve: replicaView({ active: false }), replicaId: 'gateway-0' },
    { resolve: replicaView({ revision: OTHER_SHA }), replicaId: 'gateway-0' },
    { resolve: replicaView({ runId: 'other-run' }), replicaId: 'gateway-0' },
    { resolve: replicaView({ deploymentSha: OTHER_SHA }), replicaId: 'gateway-0' },
    { resolve: replicaView({ replicaId: 'gateway-1' }), replicaId: 'gateway-0' },
  ]
  const expected = [
    'LIFECYCLE_ROLE_MISMATCH', 'LIFECYCLE_INSTANCE_NOT_LIVE', 'LIFECYCLE_REVISION_MISMATCH',
    'LIFECYCLE_RUN_ID_MISMATCH', 'LIFECYCLE_SHA_MISMATCH', 'LIFECYCLE_REPLICA_MISMATCH',
  ]
  for (const [index, scenario] of scenarios.entries()) {
    const { backend, calls } = makeBackend({ resolve: scenario.resolve })
    const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
    await assert.rejects(controller.drainGateway({
      replicaId: scenario.replicaId, actionId: `drain-reject-${index}`,
    }), (error) => {
      assert.equal(error.code, expected[index])
      assert.ok(error.record)
      assert.equal(error.record.outcome, 'failed')
      validateOperationRecord(error.record)
      return true
    })
    assert.equal(calls.drain.length, 0)
  }
})

test('replaceGateway rejects stale, live, same-instance, wrong-revision, and unready replacements', async () => {
  const oldView = replicaView({
    instanceId: 'gateway-instance-old', active: false, ready: false,
    exitedAt: '2026-12-18T00:00:02.000Z', exitCode: 0,
  })
  const newView = replicaView({
    instanceId: 'gateway-instance-new', active: true, ready: true,
    readyAt: '2026-12-18T00:00:03.000Z',
  })
  const { backend, calls } = makeBackend({
    resolve: oldView,
    start: { replica: newView, evidence: { readyBy: 'fake-controller' } },
  })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
  const record = await controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: 'gateway-instance-old', actionId: 'replace-gateway-0-1',
  })
  assert.equal(record.operation, 'replaceGateway')
  assert.equal(record.previousInstanceId, 'gateway-instance-old')
  assert.equal(record.nextInstanceId, 'gateway-instance-new')
  assert.equal(record.previousRevision, SHA)
  assert.equal(record.nextRevision, SHA)
  assert.equal(record.readyAt, '2026-12-18T00:00:03.000Z')
  assert.equal(record.outcome, 'replaced')
  assert.equal(record.evidence.readyObserved, true)
  assert.equal(record.evidence.readyBy, 'fake-controller')
  assert.equal(record.evidence.previousExitCode, 0)
  assertUtc(record.requestedAt)
  validateOperationRecord(record)
  assert.equal(calls.start.length, 1)
  assert.equal(calls.start[0].role, LIFECYCLE_ROLES.gateway)
  assert.equal(calls.start[0].revision, SHA)
  assert.equal(calls.start[0].previousInstanceId, 'gateway-instance-old')

  const replay = await controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: 'gateway-instance-old', actionId: 'replace-gateway-0-1',
  })
  assert.equal(replay, record)
  assert.equal(calls.start.length, 1)

  const failureCases = [
    {
      name: 'stale',
      backend: makeBackend({ resolve: oldView, start: { replica: newView } }),
      previous: 'gateway-instance-stale',
      code: 'LIFECYCLE_STALE_INSTANCE',
    },
    {
      name: 'live',
      backend: makeBackend({ resolve: replicaView({ instanceId: 'gateway-instance-old' }), start: { replica: newView } }),
      previous: 'gateway-instance-old',
      code: 'LIFECYCLE_PREVIOUS_INSTANCE_LIVE',
    },
    {
      name: 'same-instance',
      backend: makeBackend({ resolve: oldView, start: { replica: replicaView({ instanceId: 'gateway-instance-old' }) } }),
      previous: 'gateway-instance-old',
      code: 'LIFECYCLE_SAME_INSTANCE',
    },
    {
      name: 'wrong-revision',
      backend: makeBackend({
        resolve: oldView,
        start: { replica: replicaView({ instanceId: 'gateway-instance-new', revision: OTHER_SHA }) },
      }),
      previous: 'gateway-instance-old',
      code: 'LIFECYCLE_REVISION_MISMATCH',
    },
    {
      name: 'not-ready',
      backend: makeBackend({
        resolve: oldView,
        start: { replica: replicaView({ instanceId: 'gateway-instance-new', ready: false }) },
      }),
      previous: 'gateway-instance-old',
      code: 'LIFECYCLE_NOT_READY',
    },
    {
      name: 'wrong-role',
      backend: makeBackend({ resolve: workerView(), start: { replica: newView } }),
      previous: 'worker-instance-old',
      code: 'LIFECYCLE_ROLE_MISMATCH',
    },
  ]
  for (const [index, entry] of failureCases.entries()) {
    const controller2 = createBackedLifecycleController({
      backend: entry.backend.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
    })
    await assert.rejects(controller2.replaceGateway({
      replicaId: entry.name === 'wrong-role' ? 'room-worker-0' : 'gateway-0',
      previousInstanceId: entry.previous, actionId: `replace-failure-${index}`,
    }), (error) => {
      assert.equal(error.code, entry.code, entry.name)
      assert.ok(error.record)
      assert.equal(error.record.operation, 'replaceGateway')
      validateOperationRecord(error.record)
      return true
    })
    if (entry.code === 'LIFECYCLE_STALE_INSTANCE' || entry.code === 'LIFECYCLE_PREVIOUS_INSTANCE_LIVE') {
      assert.equal(entry.backend.calls.start.length, 0)
    }
  }
})

test('worker stop and replacement require the exact live instance and expected revision', async () => {
  const oldWorker = workerView({
    instanceId: 'worker-instance-old', active: false, ready: false,
    exitedAt: '2026-12-18T00:00:02.000Z', signal: 'SIGKILL',
  })
  const newWorker = workerView({
    instanceId: 'worker-instance-new', active: true, ready: true,
    readyAt: '2026-12-18T00:00:03.000Z',
  })
  const stopBackend = makeBackend({
    resolve: workerView({ instanceId: 'worker-instance-old' }),
    stop: { exited: true, signal: 'SIGKILL', exitedAt: '2026-12-18T00:00:04.000Z', evidence: { forced: true } },
  })
  const stopController = createBackedLifecycleController({
    backend: stopBackend.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  const stopped = await stopController.stopWorker({
    replicaId: 'room-worker-0', instanceId: 'worker-instance-old', expectedRevision: SHA,
    actionId: 'stop-worker-0-1', killSignal: 'SIGKILL',
  })
  assert.equal(stopped.operation, 'stopWorker')
  assert.equal(stopped.role, LIFECYCLE_ROLES.roomWorker)
  assert.equal(stopped.previousInstanceId, 'worker-instance-old')
  assert.equal(stopped.previousRevision, SHA)
  assert.equal(stopped.signal, 'SIGKILL')
  assert.equal(stopped.outcome, 'stopped')
  assert.equal(stopped.evidence.exitedObserved, true)
  assert.equal(stopped.evidence.forced, true)
  assertUtc(stopped.requestedAt)
  assertUtc(stopped.exitedAt)
  validateOperationRecord(stopped)
  assert.equal(stopBackend.calls.stop.length, 1)
  assert.equal(stopBackend.calls.stop[0].killSignal, 'SIGKILL')
  const stopReplay = await stopController.stopWorker({
    replicaId: 'room-worker-0', instanceId: 'worker-instance-old', expectedRevision: SHA,
    actionId: 'stop-worker-0-1', killSignal: 'SIGKILL',
  })
  assert.equal(stopReplay, stopped)
  assert.equal(stopBackend.calls.stop.length, 1)

  const stopRejections = [
    {
      args: { instanceId: 'worker-instance-other' }, code: 'LIFECYCLE_INSTANCE_MISMATCH',
      resolve: workerView({ instanceId: 'worker-instance-old' }),
    },
    {
      args: { expectedRevision: OTHER_SHA }, code: 'LIFECYCLE_REVISION_MISMATCH',
      resolve: workerView({ instanceId: 'worker-instance-old' }), options: { resolveCalls: 0 },
    },
    {
      args: {}, code: 'LIFECYCLE_ROLE_MISMATCH', resolve: replicaView(),
      options: { replicaId: 'gateway-0', instanceId: 'gateway-instance-old' },
    },
    {
      args: {}, code: 'LIFECYCLE_INSTANCE_NOT_LIVE', resolve: oldWorker,
      options: { replicaId: 'room-worker-0', instanceId: 'worker-instance-old' },
    },
  ]
  for (const [index, entry] of stopRejections.entries()) {
    const fixture = makeBackend({ resolve: entry.resolve })
    const controller = createBackedLifecycleController({
      backend: fixture.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
    })
    const base = {
      replicaId: 'room-worker-0', instanceId: 'worker-instance-old', expectedRevision: SHA,
      actionId: `stop-reject-${index}`, killSignal: 'SIGTERM',
    }
    await assert.rejects(controller.stopWorker({ ...base, ...entry.args, ...entry.options }), (error) => {
      assert.equal(error.code, entry.code)
      assert.ok(error.record)
      validateOperationRecord(error.record)
      return true
    })
    if (entry.options?.resolveCalls === 0) assert.equal(fixture.calls.resolve.length, 0)
    assert.equal(fixture.calls.stop.length, 0)
  }

  let currentWorker = oldWorker
  const replaceBackend = makeBackend({
    resolve: () => currentWorker,
    start: { replica: newWorker, evidence: { readyBy: 'fake-controller' } },
  })
  const replaceController = createBackedLifecycleController({
    backend: replaceBackend.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  const replaced = await replaceController.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: 'worker-instance-old', actionId: 'replace-worker-0-1',
  })
  assert.equal(replaced.operation, 'replaceWorker')
  assert.equal(replaced.role, LIFECYCLE_ROLES.roomWorker)
  assert.equal(replaced.previousInstanceId, 'worker-instance-old')
  assert.equal(replaced.nextInstanceId, 'worker-instance-new')
  assert.equal(replaced.outcome, 'replaced')
  assertUtc(replaced.readyAt)
  validateOperationRecord(replaced)
  assert.equal(replaceBackend.calls.start[0].role, LIFECYCLE_ROLES.roomWorker)
  currentWorker = newWorker
  await expectCode(replaceController.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: 'worker-instance-old', actionId: 'replace-worker-0-2',
  }), 'LIFECYCLE_STALE_INSTANCE')
  await expectCode(replaceController.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: 'worker-instance-new', actionId: 'replace-worker-0-3',
  }), 'LIFECYCLE_PREVIOUS_INSTANCE_LIVE')
})

test('bounds stalled backend calls and aborts pending work with failure records', async () => {
  let capturedSignal
  const { backend } = makeBackend({
    resolve: replicaView(),
    drain: (args) => {
      capturedSignal = args.signal
      return new Promise(() => {})
    },
  })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
  const started = performance.now()
  await assert.rejects(controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-timeout-1', timeoutMs: 25,
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.record.outcome, 'timeout')
    assert.equal(error.record.operation, 'drainGateway')
    assert.equal(error.record.previousInstanceId, 'gateway-instance-old')
    assert.equal(error.record.evidence.errorCode, 'LIFECYCLE_TIMEOUT')
    assertUtc(error.record.requestedAt)
    validateOperationRecord(error.record)
    return true
  })
  assert.ok(performance.now() - started < 1000)
  assert.equal(capturedSignal?.aborted, true)

  let abortBackendSignal
  const never = makeBackend({
    resolve: replicaView(),
    drain: (args) => {
      abortBackendSignal = args.signal
      return new Promise(() => {})
    },
  })
  const abortSource = new AbortController()
  const abortLifecycle = createBackedLifecycleController({
    backend: never.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  const pending = abortLifecycle.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-abort-2', signal: abortSource.signal,
  })
  setTimeout(() => abortSource.abort(), 15)
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'LIFECYCLE_ABORTED')
    assert.equal(error.record.outcome, 'aborted')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(never.calls.drain.length, 1)
  assert.equal(abortBackendSignal?.aborted, true)

  const rejectedBefore = makeBackend({ resolve: replicaView(), drain: () => new Promise(() => {}) })
  const alreadyAborted = createBackedLifecycleController({
    backend: rejectedBefore.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  await assert.rejects(alreadyAborted.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-abort-3', signal: AbortSignal.abort(),
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_ABORTED')
    assert.equal(rejectedBefore.calls.resolve.length, 0)
    assert.equal(rejectedBefore.calls.drain.length, 0)
    validateOperationRecord(error.record)
    return true
  })
})

test('close is idempotent and rejects later controller operations', async () => {
  const { backend, calls } = makeBackend({ resolve: replicaView() })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK })
  await controller.close()
  await controller.close()
  assert.equal(calls.close, 1)
  await expectCode(controller.drainGateway({ replicaId: 'gateway-0', actionId: 'after-close' }), 'LIFECYCLE_CLOSED')
  await expectCode(controller.resolveReplica({ replicaId: 'gateway-0' }), 'LIFECYCLE_CLOSED')
  await expectCode(controller.initialize(), 'LIFECYCLE_CLOSED')
  assert.deepEqual(controller.listRecords(), [])

  const failingClose = makeBackend({ close: async () => { throw new Error('close failed') } })
  const bestEffort = createBackedLifecycleController({
    backend: failingClose.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock: TEST_CLOCK,
  })
  await bestEffort.close()
})

test('lifecycle records and replacement ready evidence enforce causal request times', async () => {
  const record = createOperationRecord({
    actionId: 'time-order-record', runId: RUN_ID, deploymentSha: SHA,
    operation: 'drainGateway', role: LIFECYCLE_ROLES.gateway, replicaId: 'gateway-0',
    previousInstanceId: 'gateway-instance-old', previousRevision: SHA,
    requestedAt: '2026-12-19T00:00:10.000Z', exitedAt: '2026-12-19T00:00:11.000Z',
    outcome: 'exited', evidence: {},
  })
  assert.throws(() => validateOperationRecord({ ...record, exitedAt: '2026-12-19T00:00:09.000Z' }),
    (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_RECORD_INVALID' &&
      error.field === 'exitedAt')
  assert.throws(() => validateOperationRecord({
    ...record, operation: 'replaceGateway', outcome: 'replaced', exitedAt: undefined,
    nextInstanceId: 'gateway-instance-new', nextRevision: SHA, readyAt: '2026-12-19T00:00:09.000Z',
  }), (error) => error.code === 'LIFECYCLE_RECORD_INVALID' && error.field === 'readyAt')
  assert.throws(() => validateReplicaView(replicaView({
    startedAt: '2026-12-19T00:00:05.000Z', readyAt: '2026-12-19T00:00:04.000Z',
  }), CONTEXT), (error) => error.code === 'LIFECYCLE_CONTROLLER_UNKNOWN' && error.field === 'readyAt')

  const clock = Object.freeze({
    now: () => Date.parse('2026-12-19T00:00:10.000Z'),
    isoNow: () => '2026-12-19T00:00:10.000Z',
  })
  const oldView = replicaView({
    active: false, ready: false, exitedAt: '2026-12-18T00:00:02.000Z',
  })
  for (const [label, drainTime, code] of [
    ['valid', '2026-12-19T00:00:11.000Z', null],
    ['old', '1999-01-01T00:00:00.000Z', 'LIFECYCLE_RECORD_INVALID'],
    ['future', '2099-01-01T00:00:00.000Z', 'LIFECYCLE_CONTROLLER_UNKNOWN'],
    ['reversed', '2026-12-19T00:00:09.000Z', 'LIFECYCLE_RECORD_INVALID'],
  ]) {
    const fixture = makeBackend({
      resolve: replicaView(),
      drain: { exited: true, exitCode: 0, exitedAt: drainTime, evidence: {} },
    })
    const controller = createBackedLifecycleController({
      backend: fixture.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock,
    })
    if (code === null) {
      const exited = await controller.drainGateway({ replicaId: 'gateway-0', actionId: `order-${label}` })
      assert.equal(exited.outcome, 'exited', label)
      assert.equal(exited.exitedAt, drainTime)
    } else {
      await assert.rejects(controller.drainGateway({
        replicaId: 'gateway-0', actionId: `order-${label}`,
      }), (error) => {
        assert.equal(error.code, code, label)
        assert.equal(error.record.outcome, 'failed')
        validateOperationRecord(error.record)
        return true
      })
    }
  }
  for (const [label, readyAt, code] of [
    ['valid', '2026-12-19T00:00:11.000Z', null],
    ['old', '1999-01-01T00:00:00.000Z', 'LIFECYCLE_CONTROLLER_UNKNOWN'],
    ['future', '2099-01-01T00:00:00.000Z', 'LIFECYCLE_CONTROLLER_UNKNOWN'],
    ['reversed', '2026-12-19T00:00:09.000Z', 'LIFECYCLE_RECORD_INVALID'],
  ]) {
    const nextView = replicaView({
      instanceId: 'gateway-instance-new', readyAt, active: true, ready: true,
    })
    const fixture = makeBackend({
      resolve: oldView,
      start: { replica: nextView, evidence: {} },
    })
    const controller = createBackedLifecycleController({
      backend: fixture.backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock,
    })
    if (code === null) {
      const replaced = await controller.replaceGateway({
        replicaId: 'gateway-0', previousInstanceId: 'gateway-instance-old', actionId: `ready-${label}`,
      })
      assert.equal(replaced.outcome, 'replaced', label)
      assert.equal(replaced.readyAt, readyAt)
    } else {
      await assert.rejects(controller.replaceGateway({
        replicaId: 'gateway-0', previousInstanceId: 'gateway-instance-old', actionId: `ready-${label}`,
      }), (error) => {
        assert.equal(error.code, code, label)
        assert.equal(error.record.outcome, 'failed')
        validateOperationRecord(error.record)
        return true
      })
    }
  }
})

test('local controller starts gateways through the injected runtime and records UTC readiness', async () => {
  let probes = 0
  const harness = createLocalHarness({
    probeGateway: async () => ({ ready: ++probes === 2, status: probes === 2 ? 200 : 503 }),
  })
  const { controller, spawned, prepared, observed } = harness
  const record = await controller.startReplica({ role: 'gateway', index: 0 })
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, 'fake-node')
  assert.deepEqual(spawned[0].args, ['fake-entry', 'gateway', '0'])
  assert.deepEqual(spawned[0].options.env, { AIKP_SYNTHETIC_CHILD: '1' })
  assert.equal(spawned[0].options.stdio[3], 'ipc')
  assert.equal(prepared[0].replicaId, 'gateway-0')
  assert.equal(prepared[0].lifecycleRole, LIFECYCLE_ROLES.gateway)
  assert.equal(prepared[0].port, 4300)
  assert.equal(observed[0], record)
  assert.equal(record.role, 'gateway')
  assert.equal(record.lifecycleRole, LIFECYCLE_ROLES.gateway)
  assert.equal(record.replicaId, 'gateway-0')
  assert.equal(record.index, 0)
  assert.equal(record.p, 4300)
  assert.equal(record.port, 4300)
  assert.equal(record.base, 'http://127.0.0.1:4300')
  assert.ok(record.fault instanceof Map)
  assert.equal(record.revision, SHA)
  assert.equal(record.runId, RUN_ID)
  assert.match(record.instanceId, /^gateway-0:pid-6001:at-\d{17}:seq-1$/)
  assert.equal(record.active, true)
  assert.equal(record.ready, true)
  assertUtc(record.startedAt)
  assertUtc(record.readyAt)

  const records = controller.listRecords()
  assert.equal(records.length, 1)
  const startRecord = records[0]
  assert.equal(startRecord.operation, 'startReplica')
  assert.equal(startRecord.outcome, 'ready')
  assert.equal(startRecord.role, LIFECYCLE_ROLES.gateway)
  assert.equal(startRecord.replicaId, 'gateway-0')
  assert.equal(startRecord.actionId, 'start-gateway-0-1')
  assert.equal(startRecord.previousInstanceId, null)
  assert.equal(startRecord.nextInstanceId, record.instanceId)
  assert.equal(startRecord.previousRevision, null)
  assert.equal(startRecord.nextRevision, SHA)
  assert.equal(startRecord.evidence.local, true)
  assert.equal(startRecord.evidence.readySignal, 'http_ready')
  assert.equal(startRecord.evidence.probeAttempts, 2)
  assert.equal(startRecord.evidence.lastProbeStatus, 200)
  assertUtc(startRecord.requestedAt)
  assertUtc(startRecord.readyAt)
  validateOperationRecord(startRecord)
  startRecord.evidence.local = false
  assert.equal(controller.listRecords()[0].evidence.local, true)

  const views = await controller.initialize()
  assert.equal(views.length, 1)
  assert.equal(views[0].instanceId, record.instanceId)
  assert.equal(views[0].ready, true)
  assert.equal(views[0].active, true)
  assert.equal(views[0].origin, 'http://127.0.0.1:4300')
  assert.deepEqual(await controller.resolveReplica({ replicaId: 'gateway-0' }), views[0])
  assert.deepEqual(await controller.resolveReplica({ origin: 'http://127.0.0.1:4300' }), views[0])
  await expectCode(controller.resolveReplica({ replicaId: 'gateway-9' }), 'LIFECYCLE_REPLICA_NOT_FOUND')

  const replay = await controller.startReplica({ role: 'gateway', index: 0, actionId: 'start-gateway-0-1' })
  assert.equal(replay, record)
  assert.equal(spawned.length, 1)
  await expectCode(controller.startReplica({ role: 'gateway', index: 1, actionId: 'start-gateway-0-1' }), 'LIFECYCLE_ACTION_CONFLICT')

  await controller.close()
  await controller.close()
  assert.equal(record.active, false)
  assert.equal(record.ready, false)
  assert.deepEqual(spawned[0].child.killed, ['SIGKILL'])
  await expectCode(controller.startReplica({ role: 'gateway', index: 1, actionId: 'start-after-close' }), 'LIFECYCLE_CLOSED')
})

test('local gateway drain and replacement wait for exit, reuse the port, and reject stale or live instances', async () => {
  const harness = createLocalHarness()
  const { controller, spawned } = harness
  const dead = await controller.startReplica({ role: 'gateway', index: 0 })
  const oldInstance = dead.instanceId
  const drain = await controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-0-1', reason: 'gateway_restart',
  })
  assert.deepEqual(dead.child.sent, ['drain'])
  assert.equal(dead.active, false)
  assert.equal(dead.ready, false)
  assert.equal(drain.operation, 'drainGateway')
  assert.equal(drain.role, LIFECYCLE_ROLES.gateway)
  assert.equal(drain.previousInstanceId, oldInstance)
  assert.equal(drain.previousRevision, SHA)
  assert.equal(drain.exitCode, 0)
  assert.equal(drain.outcome, 'exited')
  assert.equal(drain.evidence.exitedObserved, true)
  assert.equal(drain.evidence.drainMessage, 'drain')
  assertUtc(drain.requestedAt)
  assertUtc(drain.exitedAt)
  validateOperationRecord(drain)
  const drainReplay = await controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-0-1', reason: 'gateway_restart',
  })
  assert.equal(drainReplay, drain)
  assert.equal(dead.child.sent.length, 1)

  await expectCode(controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: 'gateway-instance-stale', actionId: 'replace-gateway-0-0',
  }), 'LIFECYCLE_STALE_INSTANCE')
  assert.equal(spawned.length, 1)

  const replace = await controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: oldInstance, actionId: 'replace-gateway-0-1',
  })
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].child.pid, 6002)
  assert.equal(harness.prepared[1].port, 4300)
  const gate = controller.getLocalProcess('gateway-0')
  assert.notEqual(gate, dead)
  assert.notEqual(gate.instanceId, oldInstance)
  assert.match(gate.instanceId, /^gateway-0:pid-6002:at-\d{17}:seq-2$/)
  assert.equal(gate.active, true)
  assert.equal(gate.ready, true)
  assert.equal(replace.operation, 'replaceGateway')
  assert.equal(replace.previousInstanceId, oldInstance)
  assert.equal(replace.nextInstanceId, gate.instanceId)
  assert.equal(replace.previousRevision, SHA)
  assert.equal(replace.nextRevision, SHA)
  assert.equal(replace.outcome, 'replaced')
  assert.equal(replace.evidence.readyObserved, true)
  assert.equal(replace.evidence.local, true)
  assert.equal(replace.evidence.previousExitCode, 0)
  assertUtc(replace.requestedAt)
  assertUtc(replace.readyAt)
  validateOperationRecord(replace)

  const replaceReplay = await controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: oldInstance, actionId: 'replace-gateway-0-1',
  })
  assert.equal(replaceReplay, replace)
  assert.equal(spawned.length, 2)
  await expectCode(controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: oldInstance, actionId: 'replace-gateway-0-2',
  }), 'LIFECYCLE_STALE_INSTANCE')
  await expectCode(controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: gate.instanceId, actionId: 'replace-gateway-0-3',
  }), 'LIFECYCLE_PREVIOUS_INSTANCE_LIVE')
  assert.equal(spawned.length, 2)
  await controller.close()
  assert.equal(gate.active, false)
  assert.deepEqual(spawned[1].child.killed, ['SIGKILL'])
})

test('local workers use real roomWorkerId identities, stop exactly, and replace with a new instance', async () => {
  const harness = createLocalHarness()
  const { controller, spawned } = harness
  const workerA = await controller.startReplica({ role: 'worker', index: 0 })
  const workerB = await controller.startReplica({ role: 'worker', index: 1 })
  assert.equal(workerA.replicaId, 'room-worker-0')
  assert.equal(workerA.lifecycleRole, LIFECYCLE_ROLES.roomWorker)
  assert.equal(workerA.role, 'worker')
  assert.equal(workerA.roomWorkerId, 'worker-instance-1')
  assert.equal(workerA.instanceId, 'worker-instance-1')
  assert.equal(workerA.ready, true)
  assert.equal(workerB.instanceId, 'worker-instance-2')
  assert.equal((await controller.resolveReplica({ replicaId: 'room-worker-0' })).role, LIFECYCLE_ROLES.roomWorker)

  await expectCode(controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: 'worker-instance-stale', expectedRevision: SHA,
    actionId: 'stop-worker-0-stale', killSignal: 'SIGKILL',
  }), 'LIFECYCLE_INSTANCE_MISMATCH')
  await expectCode(controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: workerA.instanceId, expectedRevision: OTHER_SHA,
    actionId: 'stop-worker-0-revision', killSignal: 'SIGKILL',
  }), 'LIFECYCLE_REVISION_MISMATCH')
  assert.equal(spawned[0].child.killed.length, 0)

  const stop = await controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: workerA.instanceId, expectedRevision: SHA,
    actionId: 'stop-worker-0-1', killSignal: 'SIGKILL',
  })
  assert.deepEqual(spawned[0].child.killed, ['SIGKILL'])
  assert.equal(workerA.active, false)
  assert.equal(workerA.ready, false)
  assert.equal(stop.operation, 'stopWorker')
  assert.equal(stop.role, LIFECYCLE_ROLES.roomWorker)
  assert.equal(stop.previousInstanceId, 'worker-instance-1')
  assert.equal(stop.previousRevision, SHA)
  assert.equal(stop.signal, 'SIGKILL')
  assert.equal(stop.outcome, 'stopped')
  assert.equal(stop.evidence.local, true)
  assert.equal(stop.evidence.killSignal, 'SIGKILL')
  assertUtc(stop.requestedAt)
  assertUtc(stop.exitedAt)
  validateOperationRecord(stop)
  const stopReplay = await controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: workerA.instanceId, expectedRevision: SHA,
    actionId: 'stop-worker-0-1', killSignal: 'SIGKILL',
  })
  assert.equal(stopReplay, stop)
  assert.deepEqual(spawned[0].child.killed, ['SIGKILL'])

  await expectCode(controller.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: 'worker-instance-stale', actionId: 'replace-worker-0-0',
  }), 'LIFECYCLE_STALE_INSTANCE')
  assert.equal(spawned.length, 2)
  const replace = await controller.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: workerA.instanceId, actionId: 'replace-worker-0-1',
  })
  assert.equal(spawned.length, 3)
  const replacement = controller.getLocalProcess('room-worker-0')
  assert.equal(replacement.instanceId, 'worker-instance-3')
  assert.equal(replacement.roomWorkerId, 'worker-instance-3')
  assert.equal(replacement.active, true)
  assert.equal(replace.operation, 'replaceWorker')
  assert.equal(replace.role, LIFECYCLE_ROLES.roomWorker)
  assert.equal(replace.previousInstanceId, 'worker-instance-1')
  assert.equal(replace.nextInstanceId, 'worker-instance-3')
  assert.equal(replace.outcome, 'replaced')
  assert.equal(replace.evidence.local, true)
  assertUtc(replace.requestedAt)
  assertUtc(replace.readyAt)
  validateOperationRecord(replace)
  await expectCode(controller.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: workerA.instanceId, actionId: 'replace-worker-0-2',
  }), 'LIFECYCLE_STALE_INSTANCE')
  await controller.close()
  assert.equal(replacement.active, false)
  assert.equal(workerB.active, false)
  assert.deepEqual(spawned[2].child.killed, ['SIGKILL'])
  assert.deepEqual(spawned[1].child.killed, ['SIGKILL'])
})

test('local preparation worker readiness and SIGTERM grace escalation are recorded', async () => {
  const harness = createLocalHarness({
    timeouts: { stopGraceMs: 20, stopKillMs: 100 },
    behaviorFor: ({ role }) => (role === 'worker' ? { ignoreTerm: true } : {}),
  })
  const { controller, spawned } = harness
  const prep = await controller.startReplica({ role: 'prep', index: 0 })
  assert.equal(prep.replicaId, 'prep-worker-0')
  assert.equal(prep.lifecycleRole, LIFECYCLE_ROLES.preparationWorker)
  assert.equal(prep.role, 'prep')
  assert.match(prep.instanceId, /^prep-worker-0:pid-6001:at-\d{17}:seq-1$/)
  assert.equal(prep.ready, true)
  const prepView = await controller.resolveReplica({ replicaId: 'prep-worker-0' })
  assert.equal(prepView.role, LIFECYCLE_ROLES.preparationWorker)
  assert.equal(prepView.host, '127.0.0.1')
  const prepStart = controller.listRecords().find((row) => row.replicaId === 'prep-worker-0')
  assert.equal(prepStart.role, LIFECYCLE_ROLES.preparationWorker)
  assert.equal(prepStart.evidence.readySignal, 'preparation_ready')
  validateOperationRecord(prepStart)

  const worker = await controller.startReplica({ role: 'worker', index: 0 })
  const started = performance.now()
  const stopped = await controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: worker.instanceId, expectedRevision: SHA,
    actionId: 'stop-worker-0-grace',
  })
  assert.ok(performance.now() - started >= 10)
  assert.deepEqual(spawned[1].child.killed, ['SIGTERM', 'SIGKILL'])
  assert.equal(stopped.signal, 'SIGKILL')
  assert.equal(stopped.evidence.killSignal, 'SIGTERM')
  assert.equal(stopped.evidence.forcedKill, true)
  assert.equal(stopped.outcome, 'stopped')
  validateOperationRecord(stopped)
  await controller.close()
})

test('local startup failures clean their own child and timeouts or aborts fail closed', async () => {
  const timeoutHarness = createLocalHarness({
    timeouts: { readyMs: 30, pollMs: 5 },
    probeGateway: async () => ({ ready: false, status: 503 }),
  })
  await assert.rejects(timeoutHarness.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'start-gateway-timeout',
  }), (error) => {
    assert.equal(error.code, 'gateway_startup')
    assert.equal(error.causeCode, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.localProcess.active, false)
    assert.equal(error.record.operation, 'startReplica')
    assert.equal(error.record.outcome, 'timeout')
    assert.equal(error.record.evidence.errorCode, 'gateway_startup')
    assert.equal(error.record.evidence.causeCode, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.record.evidence.stage, 'ready')
    assert.ok(error.record.evidence.attempts >= 1)
    assertUtc(error.record.requestedAt)
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(timeoutHarness.spawned.length, 1)
  assert.deepEqual(timeoutHarness.spawned[0].child.killed, ['SIGKILL'])
  assert.equal(timeoutHarness.controller.getLocalProcess('gateway-0'), undefined)

  const abortHarness = createLocalHarness({
    timeouts: { readyMs: 500, pollMs: 5 },
    probeGateway: async () => ({ ready: false, status: 503 }),
  })
  await assert.rejects(abortHarness.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'start-gateway-abort', signal: AbortSignal.timeout(20),
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_ABORTED')
    assert.equal(error.localProcess.active, false)
    assert.equal(error.record.outcome, 'aborted')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(abortHarness.spawned.length, 1)
  assert.deepEqual(abortHarness.spawned[0].child.killed, ['SIGKILL'])

  const preAborted = createLocalHarness()
  await assert.rejects(preAborted.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'start-gateway-pre-aborted', signal: AbortSignal.abort(),
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_ABORTED')
    assert.equal(error.record.outcome, 'aborted')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(preAborted.spawned.length, 0)

  const drainHarness = createLocalHarness({
    timeouts: { drainMs: 25 },
    behaviorFor: () => ({ drainExits: false }),
  })
  await drainHarness.controller.startReplica({ role: 'gateway', index: 0 })
  await assert.rejects(drainHarness.controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-gateway-timeout', reason: 'gateway_restart',
  }), (error) => {
    assert.equal(error.code, 'gateway_drain_timeout')
    assert.equal(error.causeCode, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.record.outcome, 'timeout')
    assert.equal(error.record.operation, 'drainGateway')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(drainHarness.controller.getLocalProcess('gateway-0').active, true)
  await drainHarness.controller.close()
  assert.equal(drainHarness.controller.getLocalProcess('gateway-0').active, false)
})

test('local worker replacement with a repeated instance id is rejected and cleaned up', async () => {
  const harness = createLocalHarness({
    behaviorFor: () => ({ workerId: 'worker-fixed' }),
  })
  const { controller, spawned } = harness
  const worker = await controller.startReplica({ role: 'worker', index: 0 })
  assert.equal(worker.instanceId, 'worker-fixed')
  await controller.stopWorker({
    replicaId: 'room-worker-0', instanceId: 'worker-fixed', expectedRevision: SHA,
    actionId: 'stop-worker-fixed', killSignal: 'SIGKILL',
  })
  await assert.rejects(controller.replaceWorker({
    replicaId: 'room-worker-0', previousInstanceId: 'worker-fixed', actionId: 'replace-worker-fixed',
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_SAME_INSTANCE')
    assert.equal(error.localProcess.active, false)
    assert.equal(error.record.operation, 'replaceWorker')
    assert.equal(error.record.outcome, 'failed')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(spawned.length, 2)
  assert.deepEqual(spawned[1].child.killed, ['SIGKILL'])
  assert.equal(controller.getLocalProcess('room-worker-0'), worker)
})

test('local startReplica bounds a stalled runtime prepare phase and cleans up', async () => {
  const harness = createLocalHarness({
    prepareProcess: () => new Promise(() => {}),
  })
  await assert.rejects(harness.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'start-stalled-prepare', timeoutMs: 25,
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.record.operation, 'startReplica')
    assert.equal(error.record.outcome, 'timeout')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(harness.spawned.length, 0)
  await harness.controller.close()
})

test('failed local replacement kills the new child, keeps the old record, and rejects wrong revision before spawn', async () => {
  let allowReady = true
  const harness = createLocalHarness({
    timeouts: { readyMs: 30, pollMs: 5, drainMs: 100 },
    probeGateway: async () => ({ ready: allowReady, status: allowReady ? 200 : 503 }),
  })
  const { controller, spawned, prepared } = harness
  const dead = await controller.startReplica({ role: 'gateway', index: 0 })
  await controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-gateway-0-fail' })
  allowReady = false
  await assert.rejects(controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: dead.instanceId, actionId: 'replace-gateway-fail',
  }), (error) => {
    assert.equal(error.code, 'gateway_startup')
    assert.equal(error.causeCode, 'LIFECYCLE_TIMEOUT')
    assert.equal(error.localProcess.active, false)
    assert.equal(error.record.operation, 'replaceGateway')
    assert.equal(error.record.outcome, 'timeout')
    assert.equal(error.record.previousInstanceId, dead.instanceId)
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(spawned.length, 2)
  assert.deepEqual(spawned[1].child.killed, ['SIGKILL'])
  assert.equal(controller.getLocalProcess('gateway-0'), dead)
  assert.equal(dead.active, false)

  allowReady = true
  const replacement = await controller.replaceGateway({
    replicaId: 'gateway-0', previousInstanceId: dead.instanceId, actionId: 'replace-gateway-retry',
  })
  assert.equal(spawned.length, 3)
  assert.equal(replacement.outcome, 'replaced')
  assert.equal(replacement.previousInstanceId, dead.instanceId)
  assert.equal(replacement.nextInstanceId, controller.getLocalProcess('gateway-0').instanceId)
  assert.equal(prepared[2].port, 4300)

  const wrongRevision = createLocalHarness({
    prepareProcess: (input) => ({
      command: 'fake-node', args: ['fake-entry', input.role, String(input.index)],
      options: { env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }, revision: OTHER_SHA,
    }),
  })
  await assert.rejects(wrongRevision.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'start-wrong-revision',
  }), (error) => {
    assert.equal(error.code, 'LIFECYCLE_REVISION_MISMATCH')
    assert.equal(error.record.outcome, 'failed')
    validateOperationRecord(error.record)
    return true
  })
  assert.equal(wrongRevision.spawned.length, 0)

  const staleView = createLocalHarness({
    resolveReplica: async () => replicaView({ revision: OTHER_SHA }),
  })
  await staleView.controller.startReplica({ role: 'gateway', index: 0 })
  await expectCode(staleView.controller.drainGateway({
    replicaId: 'gateway-0', actionId: 'drain-wrong-revision',
  }), 'LIFECYCLE_REVISION_MISMATCH')
  assert.equal(staleView.spawned[0].child.sent.length, 0)
  await harness.controller.close()
  await staleView.controller.close()
})

test('local close cancels pending starts or cleans spawned children before returning', async () => {
  let markPrepareEntered
  const prepareEntered = new Promise((resolve) => { markPrepareEntered = resolve })
  let releasePrepare
  const pendingPrepare = new Promise((resolve) => { releasePrepare = resolve })
  const prepareHarness = createLocalHarness({
    prepareProcess: async () => {
      markPrepareEntered()
      return await pendingPrepare
    },
  })
  const pendingStart = prepareHarness.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'close-during-prepare',
  }).then((record) => ({ status: 'ready', active: record.active }), (error) => ({
    status: 'error', code: error.code,
  }))
  await prepareEntered
  await prepareHarness.controller.close()
  assert.equal(prepareHarness.spawned.length, 0)
  await prepareHarness.controller.close()
  assert.equal(prepareHarness.spawned.length, 0)
  releasePrepare({ args: [] })
  await Promise.resolve()
  const prepareOutcome = await pendingStart
  assert.equal(prepareOutcome.status, 'error')
  assert.equal(prepareOutcome.code, 'LIFECYCLE_CLOSED')
  assert.equal(prepareHarness.spawned.length, 0)
  assert.equal(prepareHarness.controller.getLocalProcess('gateway-0'), undefined)
  assert.equal(prepareHarness.controller.getLocalProcesses().filter((record) => record.active).length, 0)

  let markProbeEntered
  const probeEntered = new Promise((resolve) => { markProbeEntered = resolve })
  let releaseProbe
  const pendingProbe = new Promise((resolve) => { releaseProbe = resolve })
  const readyHarness = createLocalHarness({
    probeGateway: async () => {
      markProbeEntered()
      return await pendingProbe
    },
  })
  const pendingReady = readyHarness.controller.startReplica({
    role: 'gateway', index: 0, actionId: 'close-during-readiness',
  }).then((record) => ({ status: 'ready', active: record.active }), (error) => ({
    status: 'error', code: error.code,
  }))
  await probeEntered
  assert.equal(readyHarness.spawned.length, 1)
  await readyHarness.controller.close()
  assert.ok(readyHarness.spawned[0].child.killed.length >= 1)
  assert.ok(readyHarness.spawned[0].child.killed.every((signal) => signal === 'SIGKILL'))
  const killedAtClose = readyHarness.spawned[0].child.killed.length
  await readyHarness.controller.close()
  assert.equal(readyHarness.spawned.length, 1)
  assert.equal(readyHarness.spawned[0].child.killed.length, killedAtClose)
  releaseProbe({ ready: true, status: 200 })
  await Promise.resolve()
  const readyOutcome = await pendingReady
  assert.equal(readyOutcome.status, 'error')
  assert.equal(readyOutcome.code, 'LIFECYCLE_CLOSED')
  assert.equal(readyHarness.spawned.length, 1)
  assert.equal(readyHarness.controller.getLocalProcess('gateway-0'), undefined)
  assert.equal(readyHarness.controller.getLocalProcesses().filter((record) => record.active).length, 0)
})

test('default timeout timers clear when bounded lifecycle operations finish', async () => {
  const activeTimeouts = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
  const before = activeTimeouts()
  const harness = createLocalHarness({
    timeouts: {
      resolveMs: 5_000, readyMs: 5_000, drainMs: 5_000,
      stopGraceMs: 5_000, stopKillMs: 5_000, cleanupMs: 5_000,
    },
  })
  const gateway = await harness.controller.startReplica({ role: 'gateway', index: 0 })
  const resolved = await harness.controller.resolveReplica({ replicaId: 'gateway-0' })
  assert.equal(resolved.instanceId, gateway.instanceId)
  await harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-default-timer-cleanup' })
  await harness.controller.close()
  const after = activeTimeouts()
  assert.ok(after <= before, `leaked timers: before=${before} after=${after}`)
})

function createExitEventHarness({ onOperationEvent, spawnBehavior = 'async' } = {}) {
  let wall = Date.parse(CONTEXT.startedAt)
  let perf = 0
  let nextPid = 9100
  let activeChild = null
  const clock = { now: () => perf, isoNow: () => new Date(wall).toISOString() }
  const controller = createLocalLifecycleController({
    runContext: CONTEXT,
    timeouts: FAST_TIMEOUTS,
    clock,
    onOperationEvent,
    localRuntime: {
      prepareProcess: async ({ role, index, port }) => ({
        command: process.execPath, args: [], options: { role, index, port },
      }),
      probeGateway: async () => ({ ready: true, status: 200 }),
      spawn(_command, _args, options) {
        const child = Object.assign(new EventEmitter(), {
          pid: nextPid++,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          connected: true,
          exitCode: null,
          finish(code = 0, signal = null) {
            perf += 5; wall += 5
            child.exitCode = code
            child.connected = false
            child.emit('exit', code, signal)
          },
          send(message) {
            if (message !== 'drain') return
            if (spawnBehavior === 'sync-drain') child.finish(0, null)
            else if (spawnBehavior === 'async') queueMicrotask(() => child.finish(0, null))
          },
          kill(signal) {
            if (spawnBehavior === 'sync-kill') child.finish(null, signal)
            else if (spawnBehavior === 'async') queueMicrotask(() => child.finish(null, signal))
          },
        })
        if (options?.role === 'worker') {
          queueMicrotask(() => {
            child.emit('message', { type: 'worker-identity', roomWorkerId: 'worker-race-1' })
            child.stdout.emit('data', 'Room worker ready\n')
          })
        }
        activeChild = child
        return child
      },
    },
  })
  return { controller, getChild: () => activeChild, advance: (ms) => { perf += ms; wall += ms } }
}

test('onOperationEvent completed errors are isolated across async, sync drain, and sync kill exits', async () => {
  for (const mode of ['async', 'sync-drain', 'sync-kill']) {
    const uncaught = []
    const onUncaught = (error) => uncaught.push(error.message)
    process.on('uncaughtException', onUncaught)
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: mode,
      onOperationEvent(event) {
        events.push(`${event.operation}:${event.phase}`)
        if (event.phase === 'completed') throw new Error(`completed-boom-${mode}`)
      },
    })
    try {
      if (mode === 'sync-kill') {
        const worker = await harness.controller.startReplica({ role: 'worker', index: 0, port: 41201, actionId: 'start-w' })
        await assert.rejects(
          () => harness.controller.stopWorker({
            replicaId: worker.replicaId, instanceId: worker.instanceId, expectedRevision: SHA,
            actionId: 'stop-boom', killSignal: 'SIGKILL',
          }),
          (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_BACKEND_FAILED' &&
            error.cause?.message === `completed-boom-${mode}`,
          mode,
        )
      } else {
        const gw = await harness.controller.startReplica({ role: 'gateway', index: 0, port: 41202, actionId: 'start-g' })
        await assert.rejects(
          () => harness.controller.drainGateway({ replicaId: gw.replicaId, actionId: 'drain-boom' }),
          (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_BACKEND_FAILED' &&
            error.cause?.message === `completed-boom-${mode}`,
          mode,
        )
      }
      assert.deepEqual(uncaught, [], mode)
      assert.equal(events.length, 2, mode)
    } finally {
      process.off('uncaughtException', onUncaught)
      await harness.controller.close()
    }
  }
})

test('concurrent local exit operations keep independent completed events and skip aborted ops', async () => {
  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent: (event) => events.push(`${event.actionId}:${event.phase}`),
    })
    await harness.controller.startReplica({ role: 'gateway', index: 0, port: 41203, actionId: 'start-g' })
    const p1 = harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-1' })
    const p2 = harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-2' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    harness.getChild().finish(0, null)
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.outcome, 'exited')
    assert.equal(r2.outcome, 'exited')
    assert.ok(events.includes('drain-1:completed'))
    assert.ok(events.includes('drain-2:completed'))
    await harness.controller.close()
  }

  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent: (event) => events.push(`${event.actionId}:${event.phase}`),
    })
    await harness.controller.startReplica({ role: 'gateway', index: 0, port: 41204, actionId: 'start-g' })
    const p1 = harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-keep' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const ac = new AbortController()
    const p2 = harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-abort', signal: ac.signal })
    await new Promise((resolve) => setTimeout(resolve, 5))
    ac.abort()
    await assert.rejects(() => p2, (error) => error.code === 'LIFECYCLE_ABORTED')
    harness.getChild().finish(0, null)
    const r1 = await p1
    assert.equal(r1.outcome, 'exited')
    assert.ok(events.includes('drain-keep:completed'))
    assert.ok(!events.includes('drain-abort:completed'))
    await harness.controller.close()
  }

  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent: (event) => events.push(`${event.actionId}:${event.phase}`),
    })
    await harness.controller.startReplica({ role: 'gateway', index: 0, port: 41205, actionId: 'start-g' })
    const ac = new AbortController()
    const p = harness.controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-abort-race', signal: ac.signal })
    await new Promise((resolve) => setTimeout(resolve, 5))
    ac.abort()
    harness.getChild().finish(null, 'SIGKILL')
    await assert.rejects(() => p, (error) => error.code === 'LIFECYCLE_ABORTED')
    assert.deepEqual(events, ['drain-abort-race:requested'])
    await harness.controller.close()
  }
})

test('onOperationEvent throw undefined, non-integer pid error exit, and exit-then-abort preserve exit and callback failures', async () => {
  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent(event) {
        events.push(`${event.actionId}:${event.phase}`)
        if (event.phase === 'completed') throw undefined
      },
    })
    const worker = await harness.controller.startReplica({ role: 'worker', index: 0, port: 41206, actionId: 'start-w' })
    const p = harness.controller.stopWorker({
      replicaId: worker.replicaId, instanceId: worker.instanceId, expectedRevision: SHA,
      actionId: 'stop-undef', killSignal: 'SIGKILL',
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    harness.getChild().finish(null, 'SIGKILL')
    await assert.rejects(() => p, (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_BACKEND_FAILED')
    assert.deepEqual(events, ['stop-undef:requested', 'stop-undef:completed'])
    assert.equal(harness.controller.listRecords().find((r) => r.actionId === 'stop-undef')?.outcome, 'failed')
    await harness.controller.close()
  }

  {
    const events = []
    let wall = Date.parse(CONTEXT.startedAt)
    let perf = 0
    let savedChild
    const controller = createLocalLifecycleController({
      runContext: CONTEXT,
      timeouts: FAST_TIMEOUTS,
      clock: { now: () => perf, isoNow: () => new Date(wall).toISOString() },
      onOperationEvent: (event) => events.push(`${event.actionId}:${event.phase}`),
      localRuntime: {
        prepareProcess: async ({ role, index, port }) => ({ command: process.execPath, args: [], options: { role, index, port } }),
        probeGateway: async () => ({ ready: true, status: 200 }),
        spawn() {
          savedChild = Object.assign(new EventEmitter(), {
            pid: undefined, stdout: new EventEmitter(), stderr: new EventEmitter(),
            connected: true, exitCode: null,
            send(message) {
              if (message === 'drain') {
                queueMicrotask(() => {
                  perf += 5; wall += 5
                  savedChild.emit('error', Object.assign(new Error('pipe failed'), { code: 'EPIPE' }))
                  savedChild.emit('exit', 0, null)
                })
              }
            },
            kill() {},
          })
          return savedChild
        },
      },
    })
    await controller.startReplica({ role: 'gateway', index: 0, port: 41207, actionId: 'start-g' })
    const drained = await controller.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-errpath' })
    assert.equal(drained.outcome, 'exited')
    assert.deepEqual(events, ['drain-errpath:requested', 'drain-errpath:completed'])
    await controller.close()
  }

  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent: (event) => events.push(`${event.actionId}:${event.phase}`),
    })
    const worker = await harness.controller.startReplica({ role: 'worker', index: 0, port: 41208, actionId: 'start-w' })
    const ac = new AbortController()
    const p = harness.controller.stopWorker({
      replicaId: worker.replicaId, instanceId: worker.instanceId, expectedRevision: SHA,
      actionId: 'stop-exit-then-abort', killSignal: 'SIGKILL', signal: ac.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    harness.getChild().finish(null, 'SIGKILL')
    ac.abort()
    const record = await p
    assert.equal(record.outcome, 'stopped')
    assert.deepEqual(events, ['stop-exit-then-abort:requested', 'stop-exit-then-abort:completed'])
    await harness.controller.close()
  }

  {
    const events = []
    const harness = createExitEventHarness({
      spawnBehavior: 'manual',
      onOperationEvent(event) {
        events.push(`${event.actionId}:${event.phase}`)
        if (event.phase === 'completed') throw new Error('boom-before-abort')
      },
    })
    const worker = await harness.controller.startReplica({ role: 'worker', index: 0, port: 41209, actionId: 'start-w' })
    const ac = new AbortController()
    const p = harness.controller.stopWorker({
      replicaId: worker.replicaId, instanceId: worker.instanceId, expectedRevision: SHA,
      actionId: 'stop-throw-then-abort', killSignal: 'SIGKILL', signal: ac.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    harness.getChild().finish(null, 'SIGKILL')
    ac.abort()
    await assert.rejects(() => p, (error) => error instanceof LifecycleError &&
      error.code === 'LIFECYCLE_BACKEND_FAILED' && error.cause?.message === 'boom-before-abort')
    assert.deepEqual(events, ['stop-throw-then-abort:requested', 'stop-throw-then-abort:completed'])
    await harness.controller.close()
  }
})

test('abort deferral timer stays refd and abort before microtask skips backend and requested events', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const lifecycleUrl = new URL('./lifecycle.mjs', import.meta.url).href
  const script = `
    import { createBackedLifecycleController } from ${JSON.stringify(lifecycleUrl)}
    const SHA = 'a'.repeat(40)
    const view = { runId: 'r', deploymentSha: SHA, replicaId: 'gateway-0', instanceId: 'gw-0', role: 'gateway', revision: SHA, ready: true, active: true }
    const ctrl = createBackedLifecycleController({
      runContext: { runId: 'r', deploymentSha: SHA },
      backend: {
        listReplicas: async () => [view],
        resolveReplica: async () => view,
        drainReplica: () => new Promise(() => {}),
        startReplica: async () => { throw new Error('unused') },
        stopReplica: async () => { throw new Error('unused') },
      },
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    try {
      await ctrl.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-hung', signal: ac.signal })
      process.exit(2)
    } catch (err) {
      if (err.code !== 'LIFECYCLE_ABORTED') process.exit(3)
      console.log('ABORT_SETTLED_OK')
    }
  `
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 })
  assert.match(stdout, /ABORT_SETTLED_OK/)

  const SHA_LOCAL = 'a'.repeat(40)
  const view = {
    runId: 'r', deploymentSha: SHA_LOCAL, replicaId: 'gateway-0', instanceId: 'gw-0',
    role: 'gateway', revision: SHA_LOCAL, ready: true, active: true,
  }
  let resolveCalls = 0
  const events = []
  const ctrl = createBackedLifecycleController({
    runContext: { runId: 'r', deploymentSha: SHA_LOCAL },
    onOperationEvent: (event) => events.push(event.phase),
    backend: {
      listReplicas: async () => [view],
      resolveReplica: async () => { resolveCalls++; return view },
      drainReplica: async () => ({ exited: true, exitedAt: new Date().toISOString() }),
      startReplica: async () => { throw new Error('unused') },
      stopReplica: async () => { throw new Error('unused') },
    },
  })
  const ac1 = new AbortController()
  const p1 = ctrl.resolveReplica({ replicaId: 'gateway-0' }, { signal: ac1.signal })
  ac1.abort()
  await assert.rejects(() => p1, (error) => error.code === 'LIFECYCLE_ABORTED')
  assert.equal(resolveCalls, 0)

  const ac2 = new AbortController()
  const ctrl2 = createBackedLifecycleController({
    runContext: { runId: 'r', deploymentSha: SHA_LOCAL },
    onOperationEvent: (event) => events.push(event.phase),
    backend: {
      listReplicas: async () => [view],
      resolveReplica: async () => { queueMicrotask(() => ac2.abort()); return view },
      drainReplica: async () => ({ exited: true, exitedAt: new Date().toISOString() }),
      startReplica: async () => { throw new Error('unused') },
      stopReplica: async () => { throw new Error('unused') },
    },
  })
  await assert.rejects(
    () => ctrl2.drainGateway({ replicaId: 'gateway-0', actionId: 'drain-abort-before-req', signal: ac2.signal }),
    (error) => error.code === 'LIFECYCLE_ABORTED',
  )
  assert.deepEqual(events, [])
})

test('unproven lifecycle records keep rejecting negative-skew exits while valid proofs stop at 5000ms', async () => {
  const requestedAt = '2026-12-18T00:00:10.000Z'
  const view = workerView()
  const request = {
    schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, actionId: 'proof-bound',
    operation: 'stopWorker', replicaId: view.replicaId, role: view.role,
    instanceId: view.instanceId, killSignal: 'SIGTERM',
  }
  const proofAt = (exitedAt) => ({
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-1', request,
    challengeId: 'challenge-1', acceptedSeq: 1,
    acknowledgement: {
      seq: 2, challengeId: 'challenge-1', controllerEpoch: 'epoch-1', runId: RUN_ID,
      actionId: request.actionId, replicaId: view.replicaId, instanceId: view.instanceId,
    },
    exitObservedSeq: 3, exitedAt,
  })
  const baseRecord = (exitedAt, evidence) => ({
    schemaVersion: LIFECYCLE_RECORD_VERSION, actionId: request.actionId, runId: RUN_ID,
    deploymentSha: SHA, operation: 'stopWorker', role: view.role, replicaId: view.replicaId,
    previousInstanceId: view.instanceId, previousRevision: SHA,
    requestedAt, exitedAt, outcome: 'stopped', evidence,
  })

  assert.throws(() => validateOperationRecord(baseRecord('2026-12-18T00:00:09.995Z', { killSignal: 'SIGTERM' })),
    { code: 'LIFECYCLE_RECORD_INVALID', field: 'exitedAt' })
  assert.throws(() => validateOperationRecord(baseRecord('2026-12-18T00:00:09.995Z', {
    killSignal: 'SIGTERM', causalProof: proofAt('2026-12-18T00:00:09.995Z'),
  })), { code: 'LIFECYCLE_RECORD_INVALID', field: 'evidence.causalProof' })
  assert.throws(() => validateOperationRecord(baseRecord('2026-12-18T00:00:09.995Z', {
    targetController: true, killSignal: 'SIGTERM',
    causalProof: { ...proofAt('2026-12-18T00:00:09.995Z'), exitObservedSeq: 1 },
  })), { code: 'LIFECYCLE_RECORD_INVALID', field: 'evidence.causalProof' })
  assert.throws(() => validateOperationRecord(baseRecord('2026-12-18T00:00:04.999Z', {
    targetController: true, killSignal: 'SIGTERM', causalProof: proofAt('2026-12-18T00:00:04.999Z'),
  })), { code: 'LIFECYCLE_RECORD_INVALID', field: 'exitedAt' })
  const accepted = validateOperationRecord(baseRecord('2026-12-18T00:00:05.000Z', {
    targetController: true, killSignal: 'SIGTERM', causalProof: proofAt('2026-12-18T00:00:05.000Z'),
  }))
  assert.equal(accepted.exitedAt, '2026-12-18T00:00:05.000Z')

  const clock = { now: () => Date.parse(requestedAt), isoNow: () => requestedAt }
  const { backend } = makeBackend({
    resolve: replicaView(),
    drain: { exited: true, exitedAt: '2026-12-18T00:00:09.995Z' },
  })
  const controller = createBackedLifecycleController({ backend, runContext: CONTEXT, timeouts: FAST_TIMEOUTS, clock })
  await assert.rejects(
    controller.drainGateway({ replicaId: 'gateway-0', actionId: 'local-no-proof' }),
    { code: 'LIFECYCLE_RECORD_INVALID', field: 'exitedAt' },
  )
})
