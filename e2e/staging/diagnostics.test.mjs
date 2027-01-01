import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOperationRecord } from './lifecycle.mjs'
import { createTimeline, validateTimeline, validateTimelineRecord } from './timeline.mjs'
import {
  attributionGate, classifyClientClosed, classifyErrorKind, collectDiagnosticsReport, inspectGatewayDrainProofs,
  sanitizeSetupFailure, summarizeAttribution, validateSetupFailure,
} from './diagnostics.mjs'
import { isSafeDiagnosticCode, isSafeErrorName } from './safe-diagnostics.mjs'
import { referenceScorecard } from './workload.mjs'

const RUN = 'diagnostics-run-1'
const SHA = '1234567890abcdef1234567890abcdef12345678'

function fakeClock(start = '2026-12-18T00:00:00.000Z') {
  let wall = Date.parse(start)
  let perf = 0
  return {
    clock: { now: () => perf, isoNow: () => new Date(wall).toISOString() },
    advance(ms = 100) { perf += ms; wall += ms },
  }
}

function timelineFixture() {
  const fake = fakeClock()
  const timeline = createTimeline({ runId: RUN, deploymentSha: SHA, clock: fake.clock })
  return { timeline, fake }
}

function operation(input) {
  return createOperationRecord({ runId: RUN, deploymentSha: SHA, evidence: {}, ...input })
}

test('timeline records are append-only, normalized, and bound to one run and revision', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  const first = timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  assert.equal(first.seq, 1)
  assert.equal(first.timelineId, 'tl-1')
  assert.equal(first.runId, RUN)
  assert.equal(first.deploymentSha, SHA)
  assert.equal(first.at, '2026-12-18T00:00:00.010Z')
  assert.equal(first.sinceStartMs, 10)
  assert.equal(Number.isFinite(first.sinceStartMs), true)
  first.phase = 'teardown'
  assert.equal(timeline.get('tl-1').phase, 'setup')

  fake.advance(90)
  const second = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    connectionId: 'conn-1', clientId: 7, roomId: 'fixture-room-1', replicaId: 'gateway-0',
    instanceId: 'gateway-0:old', revision: SHA, actionId: 'reconnect-1', durationMs: 12.3456,
  })
  assert.equal(second.seq, 2)
  assert.equal(second.durationMs, 12.3456)
  assert.equal(timeline.size, 2)
  const listed = timeline.list()
  listed[0].phase = 'tampered'
  assert.equal(timeline.get('tl-1').phase, 'setup')
  const records = timeline.list()
  assert.deepEqual(validateTimeline(records, { runId: RUN, deploymentSha: SHA }), { runId: RUN, deploymentSha: SHA })
  assert.ok(Object.isFrozen(validateTimelineRecord(records[1], { runId: RUN, deploymentSha: SHA })))

  assert.throws(
    () => validateTimeline(records, { runId: 'other-run', deploymentSha: SHA }),
    (error) => error.code === 'TIMELINE_BINDING_MISMATCH' && error.field === 'runId',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'provider', intent: 'synthetic_provider' }),
    (error) => error.code === 'TIMELINE_INVALID_FIELD' && error.field === 'initiator',
  )
  timeline.append({
    phase: 'paced', event: 'provider_mock_event', initiator: 'synthetic-keeper', intent: 'synthetic_provider',
    durationMs: 5,
  })
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', message: 'secret' }),
    (error) => error.code === 'TIMELINE_UNKNOWN_FIELD',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', runId: 'other' }),
    (error) => error.code === 'TIMELINE_RESERVED_FIELD',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', revision: 'f'.repeat(40) }),
    (error) => error.code === 'TIMELINE_REVISION_MISMATCH' && error.field === 'revision',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', durationMs: Infinity }),
    (error) => error.code === 'TIMELINE_INVALID_FIELD' && error.field === 'durationMs',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', causeTimelineId: 'tl-999' }),
    (error) => error.code === 'TIMELINE_CAUSE_UNKNOWN' && error.field === 'causeTimelineId',
  )
  assert.throws(
    () => timeline.append({ phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', code: 'sk_live_SENTINEL_123' }),
    (error) => error.code === 'TIMELINE_INVALID_FIELD' && error.field === 'code',
  )

  let regressingNow = 0
  const regressing = createTimeline({
    runId: RUN, deploymentSha: SHA,
    clock: { now: () => regressingNow, isoNow: () => '2026-12-18T00:00:00.000Z' },
  })
  regressingNow = 100
  regressing.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  regressingNow = 40
  assert.throws(
    () => regressing.append({ phase: 'setup', event: 'phase_changed', initiator: 'harness', intent: 'setup' }),
    (error) => error.code === 'TIMELINE_CLOCK_REGRESSION' && error.field === 'sinceStartMs',
  )
  assert.equal(regressing.size, 1)
})

test('setup failure sanitization keeps only trusted classifications and verifiable timeline evidence', () => {
  const sentinel = 'sentinel-setup-secret-9f3a'
  const error = Object.assign(new Error('raw driver text ' + sentinel), {
    code: 'join_timeout',
    cause: Object.assign(new Error('cause text ' + sentinel), { code: 'ECONNREFUSED' }),
  })
  error.stack = 'stack ' + sentinel
  const { timeline, fake } = timelineFixture()
  fake.advance(20)
  const first = sanitizeSetupFailure(error, {
    stage: 'traffic', phase: 'paced', initiator: 'harness', intent: 'setup', cleanup: 'completed',
    message: sentinel, token: sentinel,
  })
  assert.deepEqual(
    { stage: first.stage, code: first.code, name: first.name, causeCode: first.causeCode, cleanup: first.cleanup },
    { stage: 'traffic', code: 'join_timeout', name: 'Error', causeCode: 'ECONNREFUSED', cleanup: 'completed' },
  )
  const event = timeline.append({
    phase: first.phase, event: 'setup_failure', initiator: first.initiator, intent: first.intent,
    stage: first.stage, code: first.code, name: first.name, causeCode: first.causeCode, cleanup: first.cleanup,
  })
  const safe = sanitizeSetupFailure(error, {
    stage: 'traffic', phase: first.phase, initiator: first.initiator, intent: first.intent,
    at: event.at, timelineId: event.timelineId, cleanup: 'completed',
  })
  assert.deepEqual(safe, {
    stage: 'traffic', code: 'join_timeout', name: 'Error', phase: 'paced', initiator: 'harness', intent: 'setup',
    at: event.at, timelineId: 'tl-1', causeCode: 'ECONNREFUSED', cleanup: 'completed',
  })
  assert.equal(JSON.stringify(safe).includes(sentinel), false)
  assert.equal(JSON.stringify(timeline.list()).includes(sentinel), false)
  const validated = validateSetupFailure(safe, { timeline: timeline.list(), runId: RUN, deploymentSha: SHA })
  assert.equal(validated.complete, true)
  assert.equal(validated.referenceVerified, true)
  assert.equal(validated.status, 'complete')

  const legacy = validateSetupFailure({ stage: 'traffic', code: 'Error' }, { timeline: timeline.list(), runId: RUN, deploymentSha: SHA })
  assert.equal(legacy.complete, false)
  assert.equal(legacy.status, 'incomplete')
  for (const field of ['name', 'phase', 'initiator', 'intent', 'at', 'timelineId', 'causeCode', 'cleanup']) {
    assert.ok(legacy.missingFields.includes(field), field)
  }
  assert.equal(JSON.stringify(legacy).includes(sentinel), false)

  const extra = validateSetupFailure({ ...safe, message: sentinel }, { timeline: timeline.list(), runId: RUN, deploymentSha: SHA })
  assert.equal(extra.complete, false)
  assert.ok(extra.invalidFields.includes('unexpected_fields'))
  assert.equal(JSON.stringify(extra).includes(sentinel), false)

  const mismatch = validateSetupFailure({ ...safe, code: 'other_code' }, { timeline: timeline.list(), runId: RUN, deploymentSha: SHA })
  assert.equal(mismatch.complete, false)
  assert.ok(mismatch.invalidFields.includes('timelineId'))

  const hostileContext = sanitizeSetupFailure(error, {
    stage: sentinel, phase: sentinel, initiator: sentinel, intent: sentinel,
    cleanup: sentinel, at: sentinel, timelineId: sentinel,
  })
  assert.equal(JSON.stringify(hostileContext).includes(sentinel), false)
})

test('setup failure verification rejects forged timestamp, name, cause and cleanup', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const error = Object.assign(new Error('raw timeout text'), {
    code: 'join_timeout', name: 'TimeoutError',
    cause: Object.assign(new Error('raw cause text'), { code: 'ECONNREFUSED' }),
  })
  const draft = sanitizeSetupFailure(error, {
    stage: 'traffic', phase: 'paced', initiator: 'timeout', intent: 'timeout', cleanup: 'pending',
  })
  const event = timeline.append({
    phase: draft.phase, event: 'setup_failure', initiator: draft.initiator, intent: draft.intent,
    stage: draft.stage, code: draft.code, name: draft.name, causeCode: draft.causeCode, cleanup: draft.cleanup,
  })
  const failure = sanitizeSetupFailure(error, {
    stage: 'traffic', phase: draft.phase, initiator: draft.initiator, intent: draft.intent,
    at: event.at, timelineId: event.timelineId, cleanup: draft.cleanup,
  })
  const options = { timeline: timeline.list(), runId: RUN, deploymentSha: SHA }
  const verified = validateSetupFailure(failure, options)
  assert.equal(verified.complete, true)
  assert.equal(verified.referenceVerified, true)

  const forgeries = {
    at: '2030-01-01T00:00:00.000Z',
    name: 'RangeError',
    causeCode: 'ECONNRESET',
    cleanup: 'completed',
  }
  for (const [field, value] of Object.entries(forgeries)) {
    const result = validateSetupFailure({ ...failure, [field]: value }, options)
    assert.equal(result.complete, false, field)
    assert.equal(result.referenceVerified, false, field)
    assert.ok(result.invalidFields.includes('timelineId'), field)
  }
  const missingEvent = validateSetupFailure({ ...failure, timelineId: 'tl-999' }, options)
  assert.equal(missingEvent.complete, false)
  assert.ok(missingEvent.invalidFields.includes('timelineId'))
})

test('setup failure sanitizer only emits enumerated names codes and causes', () => {
  const sentinels = {
    code: 'sk_live_SENTINEL_SECRET_CODE_126',
    name: 'Secret_API_Key_SENTINEL_126',
    cause: 'sk_live_SENTINEL_CAUSE_126',
    message: 'sk_live_SENTINEL_MESSAGE_126',
    causeMessage: 'sk_live_SENTINEL_CAUSE_MESSAGE_126',
    stack: 'sk_live_SENTINEL_STACK_126',
  }
  assert.equal(isSafeDiagnosticCode('join_timeout'), true)
  assert.equal(isSafeDiagnosticCode('ECONNREFUSED'), true)
  assert.equal(isSafeDiagnosticCode('close_1006'), true)
  assert.equal(isSafeDiagnosticCode('http_503'), true)
  assert.equal(isSafeDiagnosticCode('API_HTTP_502'), true)
  assert.equal(isSafeDiagnosticCode(sentinels.code), false)
  assert.equal(isSafeDiagnosticCode('ERR_SENTINEL_UNKNOWN_126'), false)
  assert.equal(isSafeErrorName('TimeoutError'), true)
  assert.equal(isSafeErrorName(sentinels.name), false)

  const error = Object.assign(new Error(sentinels.message), {
    code: sentinels.code,
    name: sentinels.name,
    cause: Object.assign(new Error(sentinels.causeMessage), { code: sentinels.cause }),
  })
  error.stack = sentinels.stack
  const sanitized = sanitizeSetupFailure(error, { stage: 'traffic', phase: 'paced', cleanup: 'pending' })
  assert.equal(sanitized.code, 'ERROR')
  assert.equal(sanitized.name, 'Error')
  assert.equal(isSafeDiagnosticCode(sanitized.causeCode), true)
  const serialized = JSON.stringify(sanitized)
  for (const sentinel of Object.values(sentinels)) {
    assert.equal(serialized.includes(sentinel), false, sentinel)
  }

  const known = sanitizeSetupFailure(
    Object.assign(new Error('raw'), { code: 'join_timeout', name: 'TimeoutError', cause: { code: 'ECONNRESET' } }),
    { stage: 'traffic', phase: 'paced', cleanup: 'pending' },
  )
  assert.equal(known.code, 'join_timeout')
  assert.equal(known.name, 'TimeoutError')
  assert.equal(known.causeCode, 'ECONNRESET')
})

test('timeout errors stay distinct from explicit cancellation and both stay sanitized', () => {
  const sentinel = 'sentinel-timeout-secret-2b91'
  const timeout = new DOMException('timeout ' + sentinel, 'TimeoutError')
  const aborted = new DOMException('abort ' + sentinel, 'AbortError')
  assert.equal(classifyErrorKind(timeout), 'timeout')
  assert.equal(classifyErrorKind(aborted), 'cancelled')
  assert.equal(classifyErrorKind({ name: 'Error', code: 'join_timeout' }), 'timeout')
  assert.equal(classifyErrorKind({ name: 'Error', code: 'worker_recovery_timeout' }), 'timeout')
  assert.equal(classifyErrorKind(timeout, { signalAborted: true }), 'cancelled')
  assert.equal(classifyErrorKind({ name: 'Error', code: 'LIFECYCLE_ABORTED' }), 'cancelled')

  const sanitizedTimeout = sanitizeSetupFailure(timeout, { stage: 'traffic', phase: 'paced', cleanup: 'pending' })
  const sanitizedAbort = sanitizeSetupFailure(aborted, { stage: 'traffic', phase: 'paced', cleanup: 'pending' })
  assert.equal(sanitizedTimeout.name, 'TimeoutError')
  assert.equal(sanitizedTimeout.code, 'TimeoutError')
  assert.equal(sanitizedTimeout.intent, 'timeout')
  assert.equal(sanitizedTimeout.initiator, 'timeout')
  assert.equal(sanitizedAbort.name, 'AbortError')
  assert.equal(sanitizedAbort.code, 'AbortError')
  assert.equal(sanitizedAbort.intent, 'cancelled')
  assert.equal(sanitizedAbort.initiator, 'harness')
  assert.notEqual(sanitizedTimeout.intent, sanitizedAbort.intent)
  for (const value of [sanitizedTimeout, sanitizedAbort]) {
    assert.equal(JSON.stringify(value).includes(sentinel), false)
  }
})

function attributionTimeline() {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  fake.advance(10)
  const drainActionId = 'drain-gateway-0-1'
  const drainEvent = timeline.append({
    phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain',
    actionId: drainActionId, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA, role: 'gateway',
  })
  fake.advance(10)
  const drainClose = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
    actionId: drainActionId, connectionId: 'conn-drain', clientId: 1, replicaId: 'gateway-0',
    instanceId: 'gateway-0:old', revision: SHA,
  })
  fake.advance(10)
  const drainRecord = operation({
    actionId: drainActionId, operation: 'drainGateway', role: 'gateway', replicaId: 'gateway-0',
    previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:00.020Z', exitedAt: '2026-12-18T00:00:00.050Z', outcome: 'exited',
  })

  const reconnectClose = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    connectionId: 'conn-reconnect', clientId: 2, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  })
  fake.advance(10)
  const stopActionId = 'stop-room-worker-0-1'
  const stopRequest = timeline.append({
    phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop',
    actionId: stopActionId, replicaId: 'room-worker-0', instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  })
  fake.advance(10)
  const stopClose = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
    actionId: stopActionId, connectionId: 'conn-worker', clientId: 3, replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA,
  })
  const stopRecord = operation({
    actionId: stopActionId, operation: 'stopWorker', role: 'room-worker', replicaId: 'room-worker-0',
    previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:00.040Z', exitedAt: '2026-12-18T00:00:00.070Z', outcome: 'stopped',
  })
  fake.advance(10)
  const teardown = timeline.append({
    phase: 'teardown', event: 'teardown_started', initiator: 'harness', intent: 'teardown',
    actionId: 'teardown-clients-1',
  })
  const teardownClose = timeline.append({
    phase: 'teardown', event: 'client_closed', initiator: 'harness', intent: 'teardown',
    actionId: 'teardown-clients-1', connectionId: 'conn-teardown', clientId: 4, replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA, causeTimelineId: teardown.timelineId,
  })
  fake.advance(10)
  const timeoutClose = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'timeout', intent: 'timeout',
    connectionId: 'conn-timeout', clientId: 5, replicaId: 'gateway-1', instanceId: 'gateway-1:old',
    revision: SHA, code: 'TimeoutError',
  })
  const cancelledClose = timeline.append({
    phase: 'teardown', event: 'client_closed', initiator: 'harness', intent: 'cancelled',
    connectionId: 'conn-cancelled', clientId: 6, replicaId: 'gateway-1', instanceId: 'gateway-1:old',
    revision: SHA, code: 'AbortError',
  })
  fake.advance(10)
  const unexpectedClose = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'unknown', intent: 'unexpected',
    connectionId: 'conn-unexpected', clientId: 7, replicaId: 'gateway-1', instanceId: 'gateway-1:old',
    revision: SHA, code: 'close_1006',
  })
  return {
    timeline: timeline.list(), lifecycleEvents: [drainRecord, stopRecord],
    ids: {
      drainActionId, drainEvent: drainEvent.timelineId, drainClose: drainClose.timelineId,
      reconnectClose: reconnectClose.timelineId, stopActionId, stopRequest: stopRequest.timelineId,
      stopClose: stopClose.timelineId, teardownClose: teardownClose.timelineId,
      timeoutClose: timeoutClose.timelineId, cancelledClose: cancelledClose.timelineId,
      unexpectedClose: unexpectedClose.timelineId,
    },
  }
}

test('client_closed attribution matches exact timeline, action, or instance evidence', () => {
  const { timeline, lifecycleEvents, ids } = attributionTimeline()
  const options = { timeline, lifecycleEvents, runId: RUN, deploymentSha: SHA }
  const reconnect = classifyClientClosed({
    timelineId: ids.reconnectClose, connectionId: 'conn-reconnect', clientId: 2,
    replicaId: 'gateway-0', instanceId: 'gateway-0:old',
  }, options)
  assert.deepEqual(
    { classification: reconnect.classification, initiator: reconnect.initiator, phase: reconnect.phase,
      intent: reconnect.intent, matchedBy: reconnect.matchedBy, matchedTimelineId: reconnect.matchedTimelineId },
    { classification: 'planned_reconnect', initiator: 'harness', phase: 'paced', intent: 'planned_reconnect',
      matchedBy: 'timeline_id', matchedTimelineId: ids.reconnectClose },
  )

  const drain = classifyClientClosed({ timelineId: ids.drainClose, connectionId: 'conn-drain' }, options)
  assert.equal(drain.classification, 'gateway_drain')
  assert.equal(drain.matchedBy, 'timeline_id')
  assert.equal(drain.matchedTimelineId, ids.drainClose)
  const drainByAction = classifyClientClosed({
    actionId: ids.drainActionId, replicaId: 'gateway-0', instanceId: 'gateway-0:old',
  }, options)
  assert.equal(drainByAction.classification, 'gateway_drain')
  assert.equal(drainByAction.matchedBy, 'action_id')
  assert.ok([ids.drainEvent, ids.drainClose].includes(drainByAction.matchedTimelineId))
  const drainByInstance = classifyClientClosed({ replicaId: 'gateway-0', instanceId: 'gateway-0:old' }, options)
  assert.equal(drainByInstance.classification, 'gateway_drain')
  assert.equal(drainByInstance.matchedBy, 'instance_id')
  assert.equal(drainByInstance.matchedTimelineId, ids.drainEvent)

  const worker = classifyClientClosed({ timelineId: ids.stopClose, connectionId: 'conn-worker' }, options)
  assert.equal(worker.classification, 'worker_stop')
  assert.equal(worker.matchedBy, 'timeline_id')
  const workerByAction = classifyClientClosed({ actionId: ids.stopActionId, clientId: 3 }, options)
  assert.equal(workerByAction.classification, 'worker_stop')
  assert.equal(workerByAction.matchedBy, 'action_id')

  const teardown = classifyClientClosed({ timelineId: ids.teardownClose, connectionId: 'conn-teardown' }, options)
  assert.equal(teardown.classification, 'teardown')
  assert.equal(teardown.intent, 'teardown')
  const timeout = classifyClientClosed({ connectionId: 'conn-timeout' }, options)
  assert.equal(timeout.classification, 'timeout')
  assert.equal(timeout.intent, 'timeout')
  assert.equal(timeout.initiator, 'timeout')
  assert.equal(timeout.matchedBy, 'connection_id')
  assert.equal(timeout.matchedTimelineId, ids.timeoutClose)
  const cancelled = classifyClientClosed({ timelineId: ids.cancelledClose, connectionId: 'conn-cancelled' }, options)
  assert.equal(cancelled.classification, 'teardown')
  assert.equal(cancelled.intent, 'cancelled')
  assert.notEqual(cancelled.classification, timeout.classification)
  const unexpected = classifyClientClosed({ timelineId: ids.unexpectedClose, connectionId: 'conn-unexpected' }, options)
  assert.equal(unexpected.classification, 'unexpected')
  assert.equal(unexpected.intent, 'unexpected')

  const rows = [
    { timelineId: ids.reconnectClose }, { timelineId: ids.drainClose }, { timelineId: ids.stopClose },
    { timelineId: ids.teardownClose }, { timelineId: ids.timeoutClose }, { timelineId: ids.cancelledClose },
    { timelineId: ids.unexpectedClose },
  ]
  const summary = summarizeAttribution({ timeline, lifecycleEvents, clientClosed: rows, runId: RUN, deploymentSha: SHA })
  assert.equal(summary.clientClosed.total, 7)
  assert.equal(summary.clientClosed.unclassified, 0)
  assert.deepEqual(summary.clientClosed.classifiedCounts, {
    planned_reconnect: 1, gateway_drain: 1, worker_stop: 1, teardown: 2, timeout: 1, unexpected: 1,
  })
  assert.equal(attributionGate(summary).status, 'passed')
})

test('client_closed attribution refuses missing, ambiguous, stale, and wrong-run evidence', () => {
  const { timeline, lifecycleEvents, ids } = attributionTimeline()
  const options = { timeline, lifecycleEvents, runId: RUN, deploymentSha: SHA }
  const missing = classifyClientClosed({ timestamp: '2026-12-18T00:00:00.030Z', classification: 'unclassified' }, options)
  assert.equal(missing.classification, 'unclassified')
  assert.equal(missing.matchedBy, null)
  assert.equal(missing.matchedTimelineId, null)
  assert.equal(missing.reason, 'missing_correlation')

  const nearby = classifyClientClosed({ timestamp: '2026-12-18T00:00:00.030Z' }, {
    ...options,
    faultWindows: [{
      startIso: '2026-12-18T00:00:00.000Z', endIso: '2026-12-18T00:01:00.000Z',
      kind: 'worker0_sigkill',
    }],
  })
  assert.equal(nearby.classification, 'unclassified')
  assert.equal(nearby.reason, 'missing_correlation')

  const onlyClient = classifyClientClosed({ clientId: 1, timestamp: '2026-12-18T00:00:00.030Z' }, options)
  assert.equal(onlyClient.classification, 'unclassified')
  assert.equal(onlyClient.reason, 'missing_correlation')

  const oldInstanceRow = classifyClientClosed({
    actionId: ids.drainActionId, replicaId: 'gateway-0', instanceId: 'gateway-0:new',
  }, options)
  assert.equal(oldInstanceRow.classification, 'unclassified')
  const staleTimeline = classifyClientClosed({
    timelineId: ids.drainClose, connectionId: 'conn-drain', instanceId: 'gateway-0:new',
  }, options)
  assert.equal(staleTimeline.classification, 'unclassified')
  assert.equal(staleTimeline.reason, 'correlation_mismatch')

  const { timeline: ambiguousTimeline, fake } = timelineFixture()
  fake.advance(10)
  ambiguousTimeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  for (const clientId of [1, 2]) {
    ambiguousTimeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
      connectionId: 'conn-duplicate', clientId, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
    })
  }
  const ambiguous = classifyClientClosed({ connectionId: 'conn-duplicate' }, {
    timeline: ambiguousTimeline.list(), runId: RUN, deploymentSha: SHA,
  })
  assert.equal(ambiguous.classification, 'unclassified')
  assert.equal(ambiguous.reason, 'ambiguous')

  const abortClaimingTimeout = (() => {
    const { timeline: local, fake: localFake } = timelineFixture()
    localFake.advance(10)
    local.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
    return local.append({
      phase: 'teardown', event: 'client_closed', initiator: 'harness', intent: 'timeout',
      connectionId: 'conn-abort', clientId: 1, code: 'AbortError',
    })
  })()
  const rejectedTimeout = classifyClientClosed({ timelineId: abortClaimingTimeout.timelineId }, {
    timeline: [timeline[0], abortClaimingTimeout], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(rejectedTimeout.classification, 'unclassified')
  assert.equal(rejectedTimeout.reason, 'timeout_code_missing')

  const wrongRun = { ...timeline[1], runId: 'other-run' }
  assert.throws(
    () => classifyClientClosed({ timelineId: 'tl-2' }, { timeline: [timeline[0], wrongRun], runId: RUN, deploymentSha: SHA }),
    (error) => error.code === 'TIMELINE_BINDING_MISMATCH',
  )
  const wrongShaRecord = operation({
    actionId: ids.drainActionId, operation: 'drainGateway', role: 'gateway', replicaId: 'gateway-0',
    previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:00.020Z', exitedAt: '2026-12-18T00:00:00.050Z', outcome: 'exited',
  })
  wrongShaRecord.deploymentSha = 'f'.repeat(40)
  assert.throws(
    () => classifyClientClosed({ timelineId: ids.drainClose }, {
      timeline, lifecycleEvents: [wrongShaRecord], runId: RUN, deploymentSha: SHA,
    }),
    (error) => error.code === 'LIFECYCLE_EVENTS_INVALID' || error.code === 'LIFECYCLE_BINDING_MISMATCH',
  )

  const lifecycleMismatch = operation({
    actionId: ids.drainActionId, operation: 'drainGateway', role: 'gateway', replicaId: 'gateway-0',
    previousInstanceId: 'gateway-0:new', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:00.020Z', exitedAt: '2026-12-18T00:00:00.050Z', outcome: 'exited',
  })
  const incompatible = classifyClientClosed({ timelineId: ids.drainClose }, {
    timeline, lifecycleEvents: [lifecycleMismatch], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(incompatible.classification, 'unclassified')
  assert.equal(incompatible.reason, 'instance_mismatch')
})

test('client_closed attribution rejects contradictory row fields, duplicate candidates and stale worker identity', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const close = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    connectionId: 'conn-1', clientId: 7,
  })
  const options = { timeline: timeline.list(), runId: RUN, deploymentSha: SHA }
  const contradictoryRows = [
    { timelineId: close.timelineId, connectionId: 'conn-1', actionId: 'wrong-action' },
    { timelineId: close.timelineId, connectionId: 'conn-1', replicaId: 'stale-gateway-9' },
    { timelineId: close.timelineId, connectionId: 'conn-1', instanceId: 'stale-instance-9' },
    { timelineId: close.timelineId, connectionId: 'conn-1', code: 'ECONNRESET' },
    { connectionId: 'conn-1', actionId: 'wrong-action' },
  ]
  for (const row of contradictoryRows) {
    const result = classifyClientClosed(row, options)
    assert.equal(result.classification, 'unclassified')
    assert.equal(result.matchedBy, null)
  }
  assert.equal(classifyClientClosed(contradictoryRows[0], options).reason, 'correlation_mismatch')
  assert.equal(classifyClientClosed(contradictoryRows[4], options).reason, 'connection_not_found')

  const invalidCode = classifyClientClosed({ timelineId: close.timelineId, code: 'sk_live_SENTINEL_126' }, options)
  assert.equal(invalidCode.classification, 'unclassified')
  assert.equal(invalidCode.reason, 'invalid_row')

  const duplicateActionFixture = timelineFixture()
  duplicateActionFixture.fake.advance(10)
  duplicateActionFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  for (const [connectionId, clientId] of [['conn-a', 1], ['conn-b', 2]]) {
    duplicateActionFixture.timeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
      actionId: 'shared-action', connectionId, clientId,
    })
  }
  const duplicateAction = classifyClientClosed({ actionId: 'shared-action' }, {
    timeline: duplicateActionFixture.timeline.list(), runId: RUN, deploymentSha: SHA,
  })
  assert.equal(duplicateAction.classification, 'unclassified')
  assert.equal(duplicateAction.reason, 'ambiguous')

  const duplicateRequestFixture = timelineFixture()
  duplicateRequestFixture.fake.advance(10)
  duplicateRequestFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  for (const [connectionId, clientId] of [['conn-c', 3], ['conn-d', 4]]) {
    duplicateRequestFixture.timeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
      requestId: 'shared-request', connectionId, clientId,
    })
  }
  const duplicateRequest = classifyClientClosed({ requestId: 'shared-request' }, {
    timeline: duplicateRequestFixture.timeline.list(), runId: RUN, deploymentSha: SHA,
  })
  assert.equal(duplicateRequest.classification, 'unclassified')
  assert.equal(duplicateRequest.reason, 'ambiguous')

  const duplicateInstanceFixture = timelineFixture()
  duplicateInstanceFixture.fake.advance(10)
  duplicateInstanceFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  for (const actionId of ['drain-1', 'drain-2']) {
    duplicateInstanceFixture.timeline.append({
      phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain',
      actionId, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA, role: 'gateway',
    })
  }
  const duplicateInstance = classifyClientClosed({ replicaId: 'gateway-0', instanceId: 'gateway-0:old' }, {
    timeline: duplicateInstanceFixture.timeline.list(), runId: RUN, deploymentSha: SHA,
  })
  assert.equal(duplicateInstance.classification, 'unclassified')
  assert.equal(duplicateInstance.reason, 'ambiguous')

  const workerFixture = timelineFixture()
  workerFixture.fake.advance(10)
  workerFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  workerFixture.fake.advance(10)
  const stopRecord = operation({
    actionId: 'stop-worker-0', operation: 'stopWorker', role: 'room-worker', replicaId: 'room-worker-0',
    previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: '2026-12-18T00:00:00.020Z', exitedAt: '2026-12-18T00:00:00.050Z', outcome: 'stopped',
  })
  const matchedStop = workerFixture.timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
    actionId: 'stop-worker-0', connectionId: 'conn-worker-matched', clientId: 3,
    replicaId: 'room-worker-0', instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  })
  const staleStop = workerFixture.timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
    actionId: 'stop-worker-0', connectionId: 'conn-worker-stale', clientId: 4,
    replicaId: 'stale-worker-replica', instanceId: 'stale-worker-instance', revision: SHA, role: 'room-worker',
  })
  const missingIdentityStop = workerFixture.timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
    actionId: 'stop-worker-0', connectionId: 'conn-worker-missing', clientId: 5, role: 'room-worker',
  })
  const workerOptions = {
    timeline: workerFixture.timeline.list(), lifecycleEvents: [stopRecord], runId: RUN, deploymentSha: SHA,
  }
  const matched = classifyClientClosed({
    timelineId: matchedStop.timelineId, actionId: 'stop-worker-0', role: 'room-worker',
    replicaId: 'room-worker-0', instanceId: 'worker-old', revision: SHA,
  }, workerOptions)
  assert.equal(matched.classification, 'worker_stop')

  const stale = classifyClientClosed({ timelineId: staleStop.timelineId }, workerOptions)
  assert.equal(stale.classification, 'unclassified')
  assert.equal(stale.reason, 'replica_mismatch')

  const missingIdentity = classifyClientClosed({ timelineId: missingIdentityStop.timelineId }, workerOptions)
  assert.equal(missingIdentity.classification, 'unclassified')
  assert.equal(missingIdentity.reason, 'worker_identity_missing')

  const requestFixture = timelineFixture()
  requestFixture.fake.advance(10)
  requestFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  requestFixture.fake.advance(10)
  const rolelessRequest = requestFixture.timeline.append({
    phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop',
    actionId: 'stop-worker-0', replicaId: 'room-worker-0', instanceId: 'worker-old', revision: SHA,
  })
  const missingRequestRole = classifyClientClosed({ replicaId: 'room-worker-0', instanceId: 'worker-old' }, {
    timeline: requestFixture.timeline.list(), lifecycleEvents: [stopRecord], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(missingRequestRole.classification, 'unclassified')
  assert.equal(missingRequestRole.reason, 'worker_identity_missing')
})

test('attribution gate fails closed on missing timeline, incomplete setupFailure, and unattributed closes', () => {
  assert.deepEqual(attributionGate(undefined), { status: 'unmeasured', reasons: ['diagnostics_missing'], observed: null })
  const missingTimeline = summarizeAttribution({ clientClosed: [], runId: RUN, deploymentSha: SHA })
  const missingGate = attributionGate(missingTimeline)
  assert.equal(missingGate.status, 'unmeasured')
  assert.deepEqual(missingGate.reasons, ['timeline_missing'])

  const { timeline: local, fake } = timelineFixture()
  fake.advance(10)
  local.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const incomplete = summarizeAttribution({
    timeline: local.list(), clientClosed: [], setupFailure: { stage: 'traffic', code: 'Error' },
    runId: RUN, deploymentSha: SHA,
  })
  const incompleteGate = attributionGate(incomplete)
  assert.equal(incompleteGate.status, 'unmeasured')
  assert.ok(incompleteGate.reasons.some((reason) => reason.startsWith('setup_failure_incomplete:')))

  const unclassified = summarizeAttribution({
    timeline: local.list(), clientClosed: [{ timestamp: '2026-12-18T00:00:00.020Z' }],
    runId: RUN, deploymentSha: SHA,
  })
  const unclassifiedGate = attributionGate(unclassified)
  assert.equal(unclassifiedGate.status, 'missed')
  assert.deepEqual(unclassifiedGate.misses, ['client_closed_unclassified:1'])
  assert.equal(unclassifiedGate.observed.clientClosedUnclassified, 1)

  const clean = summarizeAttribution({ timeline: local.list(), clientClosed: [], runId: RUN, deploymentSha: SHA })
  assert.equal(attributionGate(clean).status, 'passed')
  const completeFixture = attributionTimeline()
  const completeRows = completeFixture.timeline
    .filter((event) => event.event === 'client_closed')
    .map((event) => ({ timelineId: event.timelineId }))
  const complete = summarizeAttribution({
    timeline: completeFixture.timeline, lifecycleEvents: completeFixture.lifecycleEvents,
    clientClosed: completeRows,
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(attributionGate(complete).status, 'passed')
})

test('attribution gate rejects inconsistent summaries and unbound diagnostics', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const passing = summarizeAttribution({ timeline: timeline.list(), clientClosed: [], runId: RUN, deploymentSha: SHA })
  assert.equal(attributionGate(passing).status, 'passed')

  const missingStatus = structuredClone(passing)
  missingStatus.timeline.status = 'missing'
  const missingStatusGate = attributionGate(missingStatus)
  assert.equal(missingStatusGate.status, 'unmeasured')
  assert.ok(missingStatusGate.reasons.includes('timeline_summary_mismatch'))

  const unboundTimeline = structuredClone(passing)
  unboundTimeline.timeline.bindingVerified = false
  const unboundTimelineGate = attributionGate(unboundTimeline)
  assert.equal(unboundTimelineGate.status, 'unmeasured')
  assert.ok(unboundTimelineGate.reasons.includes('timeline_binding_unverified'))

  const forgedCounts = structuredClone(passing)
  forgedCounts.clientClosed = {
    total: 1, classified: 999, classifiedCounts: { planned_reconnect: 999 }, unclassified: 0, unclassifiedRows: 0,
    rows: [{
      classification: 'planned_reconnect', initiator: 'harness', phase: 'paced', intent: 'planned_reconnect',
      matchedBy: 'timeline_id', matchedTimelineId: 'tl-999',
    }],
  }
  const forgedCountsGate = attributionGate(forgedCounts)
  assert.equal(forgedCountsGate.status, 'unmeasured')
  assert.ok(forgedCountsGate.reasons.includes('client_closed_summary_mismatch'))

  const forgedSetup = structuredClone(passing)
  forgedSetup.setupFailure = {
    present: true, complete: true, status: 'complete', referenceVerified: false,
    missingFields: [], invalidFields: [], sanitized: null,
  }
  const forgedSetupGate = attributionGate(forgedSetup)
  assert.equal(forgedSetupGate.status, 'unmeasured')
  assert.ok(forgedSetupGate.reasons.includes('setup_failure_summary_mismatch'))

  assert.deepEqual(attributionGate(passing, { requireBinding: true }), {
    status: 'unmeasured', reasons: ['attribution_binding_missing'], observed: null,
  })
  assert.deepEqual(attributionGate(passing, {
    expectedRunId: 'other-run', expectedDeploymentSha: SHA, requireBinding: true,
  }), { status: 'unmeasured', reasons: ['attribution_binding_mismatch'], observed: null })
  assert.deepEqual(attributionGate(passing, {
    expectedRunId: RUN, expectedDeploymentSha: 'f'.repeat(40), requireBinding: true,
  }), { status: 'unmeasured', reasons: ['attribution_binding_mismatch'], observed: null })
})

function scorecardAttribution(diagnostics) {
  return referenceScorecard({
    formats: [], preparedByFormat: {}, actual: {}, submissions: {}, initial: null, pacedStart: null,
    samples: [], scope: { runId: RUN, deploymentSha: SHA }, diagnostics,
  }).referenceWorkload.attribution
}

function appendSetupFailure(timeline, fake) {
  fake.advance(1000)
  const error = Object.assign(new Error('local database unavailable'), { code: 'ECONNREFUSED' })
  const details = sanitizeSetupFailure(error, {
    stage: 'preflight', phase: 'paced', initiator: 'harness', intent: 'setup',
    cleanup: 'pending', at: '2026-12-18T00:00:05.000Z',
  })
  const tuple = { ...details }
  delete tuple.timelineId
  delete tuple.at
  const event = timeline.append({ event: 'setup_failure', ...tuple })
  return { event, projection: { ...details, at: event.at, timelineId: event.timelineId } }
}

function drainAndSetupScenario() {
  const { timeline, fake } = timelineFixture()
  fake.advance(1000)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  fake.advance(1000)
  const requested = timeline.append({
    phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain',
    actionId: 'drain-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA, role: 'gateway',
  })
  fake.advance(1000)
  const close = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
    actionId: 'drain-1', connectionId: 'conn-drain', clientId: 1, replicaId: 'gateway-0',
    instanceId: 'gateway-0:old', revision: SHA,
  })
  fake.advance(1000)
  const completed = timeline.append({
    phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain',
    actionId: 'drain-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA, role: 'gateway',
  })
  const drain = operation({
    actionId: 'drain-1', operation: 'drainGateway', role: 'gateway', replicaId: 'gateway-0',
    previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: requested.at, exitedAt: completed.at, outcome: 'exited', evidence: { exitedObserved: true },
  })
  const setup = appendSetupFailure(timeline, fake)
  const scope = { runId: RUN, deploymentSha: SHA }
  const base = collectDiagnosticsReport({
    ...scope, timeline, lifecycleEvents: [drain], clientClosed: [{ timelineId: close.timelineId }],
    setupFailure: setup.projection,
  })
  return { timeline, close, drain, setup, scope, base }
}

const CAUSAL_BASE_MS = Date.parse('2026-12-18T00:00:00.000Z')
const causalAt = (seconds) => CAUSAL_BASE_MS + seconds * 1000
const causalIso = (seconds) => new Date(causalAt(seconds)).toISOString()

function causalTimeline(events) {
  let monotonicMs = 0
  const timeline = createTimeline({
    runId: RUN, deploymentSha: SHA,
    clock: { now: () => monotonicMs, isoNow: () => new Date(CAUSAL_BASE_MS + monotonicMs).toISOString() },
  })
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const byKey = {}
  for (const entry of [...events].sort((left, right) => left.atMs - right.atMs)) {
    monotonicMs = entry.atMs - CAUSAL_BASE_MS
    byKey[entry.key] = timeline.append(entry.input)
  }
  return { timeline, byKey }
}

function drainRecord({ requestedSeconds, exitedSeconds, actionId = 'drain-1' }) {
  return operation({
    actionId, operation: 'drainGateway', role: 'gateway', replicaId: 'gateway-0',
    previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: causalIso(requestedSeconds), exitedAt: causalIso(exitedSeconds),
    outcome: 'exited', evidence: { exitedObserved: true },
  })
}

test('finding #4 rejects missing timeline projections', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  fake.advance(10)
  const close = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    connectionId: 'conn-1', clientId: 1, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  })
  const scope = { runId: RUN, deploymentSha: SHA }
  const missingClose = collectDiagnosticsReport({ ...scope, timeline, clientClosed: [] })
  assert.equal(missingClose.attribution.status, 'unmeasured')
  assert.ok(missingClose.attribution.reasons.includes('client_closed_projection_missing'))
  assert.equal(scorecardAttribution(missingClose.diagnostics).status, 'unmeasured')

  const setup = appendSetupFailure(timeline, fake)
  const missingSetup = collectDiagnosticsReport({
    ...scope, timeline, clientClosed: [{ timelineId: close.timelineId }],
  })
  assert.equal(missingSetup.attribution.status, 'unmeasured')
  assert.ok(missingSetup.attribution.reasons.includes('setup_failure_projection_missing'))
  assert.equal(scorecardAttribution(missingSetup.diagnostics).status, 'unmeasured')

  const missingBoth = collectDiagnosticsReport({ ...scope, timeline, clientClosed: [] })
  assert.equal(missingBoth.attribution.status, 'unmeasured')
  assert.ok(missingBoth.attribution.reasons.includes('client_closed_projection_missing'))
  assert.ok(missingBoth.attribution.reasons.includes('setup_failure_projection_missing'))
  assert.equal(missingBoth.diagnostics.setupFailure.present, false)
  assert.equal(missingBoth.diagnostics.setupFailure.status, 'absent')
  assert.equal(scorecardAttribution(missingBoth.diagnostics).status, 'unmeasured')
  assert.equal(setup.event.event, 'setup_failure')
})

test('finding #4 accepts complete timeline projections', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  fake.advance(10)
  const close = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    connectionId: 'conn-1', clientId: 1, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  })
  const setup = appendSetupFailure(timeline, fake)
  const report = collectDiagnosticsReport({
    runId: RUN, deploymentSha: SHA, timeline,
    clientClosed: [{ timelineId: close.timelineId }], setupFailure: setup.projection,
  })
  assert.equal(report.diagnostics.clientClosed.total, 1)
  assert.equal(report.diagnostics.clientClosed.classified, 1)
  assert.equal(report.diagnostics.setupFailure.complete, true)
  assert.equal(report.attribution.status, 'passed')
  assert.equal(scorecardAttribution(report.diagnostics).status, 'passed')
})

test('finding #5 rejects contradictory attribution summaries', () => {
  const { close, setup, base } = drainAndSetupScenario()
  assert.equal(base.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')

  const missingOperation = structuredClone(base.diagnostics)
  missingOperation.lifecycle.records = 0
  const missingOperationGate = attributionGate(missingOperation)
  assert.equal(missingOperationGate.status, 'unmeasured')
  assert.ok(missingOperationGate.reasons.includes('lifecycle_summary_mismatch'))
  assert.equal(scorecardAttribution(missingOperation).status, 'unmeasured')

  const conflictingSetupId = structuredClone(base.diagnostics)
  conflictingSetupId.setupFailure.sanitized.timelineId = close.timelineId
  const conflictingSetupGate = attributionGate(conflictingSetupId)
  assert.equal(conflictingSetupGate.status, 'unmeasured')
  assert.ok(conflictingSetupGate.reasons.includes('setup_failure_summary_mismatch'))
  assert.equal(scorecardAttribution(conflictingSetupId).status, 'unmeasured')

  const overlappingTimelineId = structuredClone(base.diagnostics)
  overlappingTimelineId.timeline.setupFailures[0].timelineId = close.timelineId
  const overlappingGate = attributionGate(overlappingTimelineId)
  assert.equal(overlappingGate.status, 'unmeasured')
  assert.ok(overlappingGate.reasons.includes('timeline_summary_mismatch'))
  assert.equal(scorecardAttribution(overlappingTimelineId).status, 'unmeasured')

  const closeReferencesSetup = structuredClone(base.diagnostics)
  closeReferencesSetup.clientClosed.rows[0].matchedBy = 'instance_id'
  closeReferencesSetup.clientClosed.rows[0].matchedTimelineId = setup.event.timelineId
  const closeReferencesSetupGate = attributionGate(closeReferencesSetup)
  assert.equal(closeReferencesSetupGate.status, 'unmeasured')
  assert.ok(closeReferencesSetupGate.reasons.includes('client_closed_summary_mismatch'))
  assert.equal(scorecardAttribution(closeReferencesSetup).status, 'unmeasured')
})

test('finding #5 accepts consistent lifecycle and setup evidence', () => {
  const { base } = drainAndSetupScenario()
  assert.equal(base.diagnostics.lifecycle.records, 1)
  assert.equal(base.diagnostics.setupFailure.complete, true)
  assert.equal(base.attribution.status, 'passed')
  assert.equal(scorecardAttribution(base.diagnostics).status, 'passed')
})

test('finding #6 rejects impossible causal time ordering', () => {
  const identity = {
    actionId: 'drain-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  }
  const closeInput = {
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
    ...identity, connectionId: 'conn-drain', clientId: 1,
  }
  const requestedInput = {
    phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain',
    ...identity, role: 'gateway',
  }
  const completedInput = {
    phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain',
    ...identity, role: 'gateway',
  }
  const scope = { runId: RUN, deploymentSha: SHA }
  const scenarios = [
    {
      label: 'close before drain request',
      events: [
        { key: 'close', atMs: causalAt(1), input: closeInput },
        { key: 'requested', atMs: causalAt(2), input: requestedInput },
        { key: 'completed', atMs: causalAt(3), input: completedInput },
      ],
      record: drainRecord({ requestedSeconds: 2, exitedSeconds: 3 }),
    },
    {
      label: 'drain request one hour after close',
      events: [
        { key: 'close', atMs: causalAt(0), input: closeInput },
        { key: 'requested', atMs: causalAt(3600), input: requestedInput },
        { key: 'completed', atMs: causalAt(3610), input: completedInput },
      ],
      record: drainRecord({ requestedSeconds: 3600, exitedSeconds: 3610 }),
    },
    {
      label: 'close one hour after exit',
      events: [
        { key: 'requested', atMs: causalAt(0), input: requestedInput },
        { key: 'completed', atMs: causalAt(10), input: completedInput },
        { key: 'close', atMs: causalAt(3610), input: closeInput },
      ],
      record: drainRecord({ requestedSeconds: 0, exitedSeconds: 10 }),
    },
    {
      label: 'drain requested after close but inside lifecycle window',
      events: [
        { key: 'close', atMs: causalAt(3), input: closeInput },
        { key: 'requested', atMs: causalAt(5), input: requestedInput },
        { key: 'completed', atMs: causalAt(10), input: completedInput },
      ],
      record: drainRecord({ requestedSeconds: 0, exitedSeconds: 10 }),
    },
    {
      label: 'drain completed before close but inside lifecycle window',
      events: [
        { key: 'requested', atMs: causalAt(0), input: requestedInput },
        { key: 'completed', atMs: causalAt(3), input: completedInput },
        { key: 'close', atMs: causalAt(5), input: closeInput },
      ],
      record: drainRecord({ requestedSeconds: 0, exitedSeconds: 10 }),
    },
  ]
  for (const scenario of scenarios) {
    const { timeline, byKey } = causalTimeline(scenario.events)
    const options = { timeline: timeline.list(), lifecycleEvents: [scenario.record], ...scope }
    const classified = classifyClientClosed({ timelineId: byKey.close.timelineId }, options)
    assert.equal(classified.classification, 'unclassified', scenario.label)
    assert.equal(classified.reason, 'causal_time_order_mismatch', scenario.label)
    const report = collectDiagnosticsReport({
      ...scope, timeline, lifecycleEvents: [scenario.record],
      clientClosed: [{ timelineId: byKey.close.timelineId }],
    })
    assert.notEqual(report.attribution.status, 'passed', scenario.label)
    assert.equal(scorecardAttribution(report.diagnostics).status, 'missed', scenario.label)
  }
})

test('finding #6 accepts valid drain and worker stop ordering', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const drainIdentity = {
    actionId: 'drain-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  }
  const drainTimeline = causalTimeline([
    {
      key: 'requested', atMs: causalAt(2),
      input: {
        phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain',
        ...drainIdentity, role: 'gateway',
      },
    },
    {
      key: 'close', atMs: causalAt(3),
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
        ...drainIdentity, connectionId: 'conn-drain', clientId: 1,
      },
    },
    {
      key: 'completed', atMs: causalAt(4),
      input: {
        phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain',
        ...drainIdentity, role: 'gateway',
      },
    },
  ])
  const drain = drainRecord({ requestedSeconds: 2, exitedSeconds: 4 })
  const drainClassification = classifyClientClosed(
    { timelineId: drainTimeline.byKey.close.timelineId },
    { timeline: drainTimeline.timeline.list(), lifecycleEvents: [drain], ...scope },
  )
  assert.equal(drainClassification.classification, 'gateway_drain')
  assert.equal(drainClassification.matchedBy, 'timeline_id')
  const drainReport = collectDiagnosticsReport({
    ...scope, timeline: drainTimeline.timeline, lifecycleEvents: [drain],
    clientClosed: [{ timelineId: drainTimeline.byKey.close.timelineId }],
  })
  assert.equal(drainReport.attribution.status, 'passed')
  assert.equal(scorecardAttribution(drainReport.diagnostics).status, 'passed')

  const stopIdentity = {
    actionId: 'stop-1', replicaId: 'room-worker-0', instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  }
  const stopTimeline = causalTimeline([
    {
      key: 'requested', atMs: causalAt(2),
      input: {
        phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity,
      },
    },
    {
      key: 'close', atMs: causalAt(3),
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        actionId: 'stop-1', connectionId: 'conn-worker', clientId: 9, replicaId: 'gateway-1',
        instanceId: 'gateway-1:old', revision: SHA,
      },
    },
    {
      key: 'completed', atMs: causalAt(4),
      input: {
        phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity,
      },
    },
  ])
  const stopRecord = operation({
    actionId: 'stop-1', operation: 'stopWorker', role: 'room-worker', replicaId: 'room-worker-0',
    previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: causalIso(2), exitedAt: causalIso(4), outcome: 'stopped', evidence: { exitedObserved: true },
  })
  const stopClassification = classifyClientClosed(
    { timelineId: stopTimeline.byKey.close.timelineId },
    { timeline: stopTimeline.timeline.list(), lifecycleEvents: [stopRecord], ...scope },
  )
  assert.equal(stopClassification.classification, 'worker_stop')
  const stopReport = collectDiagnosticsReport({
    ...scope, timeline: stopTimeline.timeline, lifecycleEvents: [stopRecord],
    clientClosed: [{ timelineId: stopTimeline.byKey.close.timelineId }],
  })
  assert.equal(stopReport.attribution.status, 'passed')

  const stopBeforeRequest = causalTimeline([
    {
      key: 'close', atMs: causalAt(1),
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        actionId: 'stop-1', connectionId: 'conn-worker', clientId: 9, replicaId: 'gateway-1',
        instanceId: 'gateway-1:old', revision: SHA,
      },
    },
    {
      key: 'requested', atMs: causalAt(2),
      input: {
        phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity,
      },
    },
    {
      key: 'completed', atMs: causalAt(4),
      input: {
        phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity,
      },
    },
  ])
  const invalidStop = classifyClientClosed(
    { timelineId: stopBeforeRequest.byKey.close.timelineId },
    { timeline: stopBeforeRequest.timeline.list(), lifecycleEvents: [stopRecord], ...scope },
  )
  assert.equal(invalidStop.classification, 'unclassified')
  assert.equal(invalidStop.reason, 'causal_time_order_mismatch')
})

test('finding #7 rejects competing client_closed evidence across all selectors', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const first = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    actionId: 'shared-action', requestId: 'shared-request', connectionId: 'conn-conflict', clientId: 1,
    replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  })
  const second = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'network', intent: 'unexpected',
    actionId: 'shared-action', requestId: 'shared-request', connectionId: 'conn-conflict', clientId: 2,
    replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA, code: 'close_1006',
  })
  const options = { timeline: timeline.list(), runId: RUN, deploymentSha: SHA }
  const selectors = [
    { timelineId: first.timelineId },
    { timelineId: second.timelineId },
    { actionId: 'shared-action' },
    { requestId: 'shared-request' },
    { connectionId: 'conn-conflict' },
    { replicaId: 'gateway-0', instanceId: 'gateway-0:old' },
    { timelineId: first.timelineId, connectionId: 'conn-conflict', clientId: 1 },
  ]
  for (const selector of selectors) {
    const result = classifyClientClosed(selector, options)
    assert.equal(result.classification, 'unclassified')
    assert.equal(result.reason, 'ambiguous')
  }
  const report = collectDiagnosticsReport({
    runId: RUN, deploymentSha: SHA, timeline, clientClosed: selectors,
  })
  assert.equal(report.diagnostics.clientClosed.unclassified, selectors.length)
  assert.equal(report.attribution.status, 'missed')
  assert.equal(scorecardAttribution(report.diagnostics).status, 'missed')

  const sameClientFixture = timelineFixture()
  sameClientFixture.fake.advance(10)
  sameClientFixture.timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const sameClientFirst = sameClientFixture.timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect', clientId: 7,
  })
  sameClientFixture.timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'setup', clientId: 7,
  })
  const sameClient = classifyClientClosed({ timelineId: sameClientFirst.timelineId }, {
    timeline: sameClientFixture.timeline.list(), runId: RUN, deploymentSha: SHA,
  })
  assert.equal(sameClient.classification, 'unclassified')
  assert.equal(sameClient.reason, 'ambiguous')
})

test('finding #7 classifies a unique legal client_closed across all selectors', () => {
  const { timeline, fake } = timelineFixture()
  fake.advance(10)
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const close = timeline.append({
    phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'planned_reconnect',
    actionId: 'reconnect-1', requestId: 'request-1', connectionId: 'conn-unique', clientId: 11,
    replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  })
  const options = { timeline: timeline.list(), runId: RUN, deploymentSha: SHA }
  const selectors = [
    [{ timelineId: close.timelineId }, 'timeline_id'],
    [{ actionId: 'reconnect-1' }, 'action_id'],
    [{ requestId: 'request-1' }, 'request_id'],
    [{ connectionId: 'conn-unique' }, 'connection_id'],
    [{ replicaId: 'gateway-0', instanceId: 'gateway-0:old' }, 'instance_id'],
  ]
  for (const [selector, matchedBy] of selectors) {
    const result = classifyClientClosed(selector, options)
    assert.equal(result.classification, 'planned_reconnect')
    assert.equal(result.matchedBy, matchedBy)
    assert.equal(result.matchedTimelineId, close.timelineId)
  }
  const report = collectDiagnosticsReport({
    runId: RUN, deploymentSha: SHA, timeline, clientClosed: [{ timelineId: close.timelineId }],
  })
  assert.equal(report.attribution.status, 'passed')
  assert.equal(scorecardAttribution(report.diagnostics).status, 'passed')
})

test('worker_stop accepts a close bracketed by post-exit failover reconnect and accepts bracketed non-causalProof drain post-exit closes', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const stopIdentity = {
    actionId: 'stop-room-worker-0-8', replicaId: 'room-worker-0',
    instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  }
  const gatewayIdentity = {
    actionId: 'stop-room-worker-0-8', replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA,
  }
  const baseMs = Date.parse('2026-12-21T04:02:07.690Z')
  const stopRecord = operation({
    actionId: 'stop-room-worker-0-8', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 337).toISOString(),
    outcome: 'stopped', evidence: { exitedObserved: true },
  })
  for (const terminalEvent of ['reconnect_completed', 'reconnect_failed']) {
    const { timeline, byKey } = causalTimeline([
      {
        key: 'requested', atMs: baseMs,
        input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
      },
      {
        key: 'completed', atMs: baseMs + 336,
        input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
      },
      {
        key: 'rcStart', atMs: baseMs + 338,
        input: {
          phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
          ...gatewayIdentity, requestId: 'reconnect-c2-23', connectionId: 'conn-34', clientId: 2,
        },
      },
      {
        key: 'close', atMs: baseMs + 339,
        input: {
          phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
          ...gatewayIdentity, connectionId: 'conn-34', clientId: 2,
        },
      },
      {
        key: 'rcEnd', atMs: baseMs + 1355,
        input: {
          phase: 'paced', event: terminalEvent, initiator: 'harness', intent: 'worker_stop',
          actionId: 'stop-room-worker-0-8', replicaId: 'gateway-0', instanceId: 'gateway-0:new', revision: SHA,
          requestId: 'reconnect-c2-23', connectionId: terminalEvent === 'reconnect_completed' ? 'conn-55' : undefined, clientId: 2,
        },
      },
    ])
    const classified = classifyClientClosed(
      { timelineId: byKey.close.timelineId },
      { timeline: timeline.list(), lifecycleEvents: [stopRecord], ...scope },
    )
    assert.equal(classified.classification, 'worker_stop', terminalEvent)
    const report = collectDiagnosticsReport({
      ...scope, timeline, lifecycleEvents: [stopRecord],
      clientClosed: [{ timelineId: byKey.close.timelineId }],
    })
    assert.equal(report.attribution.status, 'passed', terminalEvent)
  }

  const unbracketed = causalTimeline([
    {
      key: 'requested', atMs: baseMs,
      input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'completed', atMs: baseMs + 336,
      input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'close', atMs: baseMs + 339,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, connectionId: 'conn-34', clientId: 2,
      },
    },
  ])
  const rejectedUnbracketed = classifyClientClosed(
    { timelineId: unbracketed.byKey.close.timelineId },
    { timeline: unbracketed.timeline.list(), lifecycleEvents: [stopRecord], ...scope },
  )
  assert.equal(rejectedUnbracketed.classification, 'unclassified')
  assert.equal(rejectedUnbracketed.reason, 'causal_time_order_mismatch')

  const mismatchedReconnect = causalTimeline([
    {
      key: 'requested', atMs: baseMs,
      input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'completed', atMs: baseMs + 336,
      input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'rcStart', atMs: baseMs + 338,
      input: {
        phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, requestId: 'reconnect-c2-23', connectionId: 'conn-other', clientId: 2,
      },
    },
    {
      key: 'close', atMs: baseMs + 339,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, connectionId: 'conn-34', clientId: 2,
      },
    },
    {
      key: 'rcEnd', atMs: baseMs + 500,
      input: {
        phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, requestId: 'reconnect-c2-23', connectionId: 'conn-55', clientId: 2,
      },
    },
  ])
  const rejectedMismatch = classifyClientClosed(
    { timelineId: mismatchedReconnect.byKey.close.timelineId },
    { timeline: mismatchedReconnect.timeline.list(), lifecycleEvents: [stopRecord], ...scope },
  )
  assert.equal(rejectedMismatch.classification, 'unclassified')
  assert.equal(rejectedMismatch.reason, 'causal_time_order_mismatch')

  const drainRecord = operation({
    actionId: 'drain-1', operation: 'drainGateway', role: 'gateway',
    replicaId: 'gateway-0', previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 400).toISOString(),
    outcome: 'exited', evidence: { exitedObserved: true },
  })
  const drainIdentity = {
    actionId: 'drain-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA,
  }
  const drainPostExit = causalTimeline([
    {
      key: 'requested', atMs: baseMs,
      input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
    {
      key: 'completed', atMs: baseMs + 399,
      input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
    {
      key: 'rcStart', atMs: baseMs + 401,
      input: {
        phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'gateway_drain',
        ...drainIdentity, requestId: 'reconnect-c1-1', connectionId: 'conn-1', clientId: 1,
      },
    },
    {
      key: 'close', atMs: baseMs + 402,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
        ...drainIdentity, connectionId: 'conn-1', clientId: 1,
      },
    },
    {
      key: 'rcEnd', atMs: baseMs + 500,
      input: {
        phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'gateway_drain',
        actionId: 'drain-1', replicaId: 'gateway-1', instanceId: 'gateway-1:live', revision: SHA,
        requestId: 'reconnect-c1-1', connectionId: 'conn-2', clientId: 1,
      },
    },
  ])
  const acceptedDrain = classifyClientClosed(
    { timelineId: drainPostExit.byKey.close.timelineId },
    { timeline: drainPostExit.timeline.list(), lifecycleEvents: [drainRecord], ...scope },
  )
  assert.equal(acceptedDrain.classification, 'gateway_drain')
  assert.equal(acceptedDrain.actionId, 'drain-1')
})

test('worker_stop failover bracket enforces initiator, seq order, timestamp bounds, uniqueness, correlation, and post-exit scope', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const baseMs = Date.parse('2026-12-21T04:02:07.690Z')
  const stopIdentity = {
    actionId: 'stop-room-worker-0-8', replicaId: 'room-worker-0',
    instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  }
  const gwOld = {
    actionId: 'stop-room-worker-0-8', replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA,
  }
  const gwNew = {
    actionId: 'stop-room-worker-0-8', replicaId: 'gateway-0',
    instanceId: 'gateway-0:new', revision: SHA,
  }
  const stopRecord = operation({
    actionId: 'stop-room-worker-0-8', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 337).toISOString(),
    outcome: 'stopped', evidence: { exitedObserved: true },
  })
  const baseEvents = () => [
    {
      key: 'requested', atMs: baseMs,
      input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'completed', atMs: baseMs + 336,
      input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'rcStart', atMs: baseMs + 338,
      input: {
        phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
        ...gwOld, roomId: 'room-2', requestId: 'reconnect-c2-23', connectionId: 'conn-34', clientId: 2,
      },
    },
    {
      key: 'close', atMs: baseMs + 339,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gwOld, roomId: 'room-2', connectionId: 'conn-34', clientId: 2,
      },
    },
    {
      key: 'rcEnd', atMs: baseMs + 500,
      input: {
        phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
        ...gwNew, roomId: 'room-2', requestId: 'reconnect-c2-23', connectionId: 'conn-55', clientId: 2,
      },
    },
  ]
  const checkRejected = (label, build) => {
    const built = build(baseEvents())
    let perf = 0
    let iso = new Date(baseMs).toISOString()
    const timeline = createTimeline({
      runId: RUN, deploymentSha: SHA,
      clock: { now: () => perf, isoNow: () => iso },
    })
    const byKey = {}
    for (const [index, entry] of built.entries()) {
      perf = entry.perfMs ?? (index + 1)
      iso = new Date(entry.atMs).toISOString()
      byKey[entry.key] = timeline.append(entry.input)
    }
    const classified = classifyClientClosed(
      { timelineId: byKey.close.timelineId },
      { timeline: timeline.list(), lifecycleEvents: [stopRecord], ...scope },
    )
    assert.equal(classified.classification, 'unclassified', label)
    assert.equal(classified.reason, 'causal_time_order_mismatch', label)
  }

  checkRejected('non-harness start initiator', (ev) => { ev[2].input.initiator = 'client'; return ev })
  checkRejected('non-harness end initiator', (ev) => { ev[4].input.initiator = 'network'; return ev })
  checkRejected('reversed seq at same ms', (ev) => {
    const [req, done, start, close, end] = ev
    return [req, done, { ...end, atMs: baseMs + 339 }, { ...close, atMs: baseMs + 339 }, { ...start, atMs: baseMs + 339 }]
  })
  checkRejected('reconnect_started before worker_stop_requested', (ev) => {
    ev[0].atMs = baseMs + 200
    ev[2].atMs = baseMs + 100
    return [ev[2], ev[0], ev[1], ev[3], ev[4]]
  })
  checkRejected('end plus 30 days', (ev) => { ev[4].atMs = baseMs + 30 * 86_400_000; return ev })
  checkRejected('future timestamps before earlier teardown', (ev) => {
    ev[2].atMs = Date.parse('2099-01-01T00:00:00.000Z')
    ev[3].atMs = Date.parse('2099-01-01T00:00:00.001Z')
    ev[4].atMs = Date.parse('2099-01-01T00:00:00.002Z')
    ev.push({
      key: 'teardown', atMs: baseMs + 1000,
      input: { phase: 'teardown', event: 'teardown_started', initiator: 'harness', intent: 'teardown', actionId: 'td-1' },
    })
    return ev
  })
  checkRejected('duplicate requestId across two starts', (ev) => {
    ev.splice(3, 0, {
      key: 'dupStart', atMs: baseMs + 338,
      input: { ...ev[2].input, connectionId: 'conn-other' },
    })
    return ev
  })
  checkRejected('competing start missing requestId', (ev) => {
    const dup = { ...ev[2].input }
    delete dup.requestId
    ev.splice(3, 0, { key: 'dupStart', atMs: baseMs + 338, input: dup })
    return ev
  })
  checkRejected('competing end missing requestId', (ev) => {
    const dup = { ...ev[4].input }
    delete dup.requestId
    ev.push({ key: 'dupEnd', atMs: baseMs + 501, input: dup })
    return ev
  })
  checkRejected('mismatched gateway replicaId on start', (ev) => {
    ev[2].input.replicaId = 'gateway-0'
    ev[2].input.instanceId = 'gateway-0:old'
    return ev
  })
  checkRejected('mismatched roomId on end', (ev) => { ev[4].input.roomId = 'room-wrong'; return ev })
  checkRejected('reused connectionId on reconnect_completed', (ev) => { ev[4].input.connectionId = 'conn-34'; return ev })
  checkRejected('close intent worker_fault vs reconnect worker_stop', (ev) => { ev[3].input.intent = 'worker_fault'; return ev })
  checkRejected('in-window bracketed close after worker_stop_completed', (ev) => {
    ev[1].atMs = baseMs + 100
    ev[2].atMs = baseMs + 150
    ev[3].atMs = baseMs + 200
    return ev
  })
  checkRejected('mixed in-window close before completed plus post-exit bracketed close', (ev) => {
    ev[1].atMs = baseMs + 50
    ev.splice(2, 0, {
      key: 'earlyClose', atMs: baseMs + 100,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gwOld, roomId: 'room-2', connectionId: 'conn-early', clientId: 3,
      },
    })
    return ev
  })
  checkRejected('missing worker_stop_requested event', (ev) => ev.filter((item) => item.key !== 'requested'))
  checkRejected('non-harness worker_stop_requested event', (ev) => {
    ev[0].input.initiator = 'client'
    return ev
  })
  checkRejected('wrong-intent worker_stop_requested event', (ev) => {
    ev[0].input.intent = 'unexpected'
    return ev
  })
  checkRejected('wrong-replica worker_stop_requested event', (ev) => {
    ev[0].input.replicaId = 'room-worker-9'
    return ev
  })
  checkRejected('wrong-instance worker_stop_requested event', (ev) => {
    ev[0].input.instanceId = 'worker-fake'
    return ev
  })
  checkRejected('wrong-role worker_stop_requested event', (ev) => {
    ev[0].input.role = 'gateway'
    return ev
  })
})

test('targetController observedCompletedAt bounds *_completed while keeping client_closed strict', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const baseMs = Date.parse('2026-12-21T09:58:49.730Z')
  const stopIdentity = {
    actionId: 'stop-target-1', replicaId: 'room-worker-0',
    instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  }
  const gwIdentity = {
    actionId: 'stop-target-1', replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA,
  }
  const targetStop = (observedOffsetMs, targetController = true) => operation({
    actionId: 'stop-target-1', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 140).toISOString(),
    outcome: 'stopped',
    evidence: {
      exitedObserved: true, targetController,
      ...(observedOffsetMs === null ? {} : { observedCompletedAt: new Date(baseMs + observedOffsetMs).toISOString() }),
    },
  })
  const stopTimeline = (completedOffsetMs) => causalTimeline([
    {
      key: 'requested', atMs: baseMs + 1,
      input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'rcStart', atMs: baseMs + 240,
      input: {
        phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
        ...gwIdentity, requestId: 'rc-1', connectionId: 'conn-1', clientId: 2,
      },
    },
    {
      key: 'close', atMs: baseMs + 241,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gwIdentity, connectionId: 'conn-1', clientId: 2,
      },
    },
    {
      key: 'completed', atMs: baseMs + completedOffsetMs,
      input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    {
      key: 'rcEnd', atMs: baseMs + Math.max(250, completedOffsetMs + 5),
      input: {
        phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
        actionId: 'stop-target-1', replicaId: 'gateway-0', instanceId: 'gateway-0:new', revision: SHA,
        requestId: 'rc-1', connectionId: 'conn-2', clientId: 2,
      },
    },
  ])
  const validStop = stopTimeline(245)
  assert.equal(
    classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
      timeline: validStop.timeline.list(), lifecycleEvents: [targetStop(250)], ...scope,
    }).classification,
    'worker_stop',
  )
  const localSame = classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
    timeline: validStop.timeline.list(), lifecycleEvents: [targetStop(250, false)], ...scope,
  })
  assert.equal(localSame.classification, 'unclassified')
  assert.equal(localSame.reason, 'causal_time_order_mismatch')
  const pastObserved = classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
    timeline: validStop.timeline.list(), lifecycleEvents: [targetStop(244)], ...scope,
  })
  assert.equal(pastObserved.classification, 'unclassified')
  assert.equal(pastObserved.reason, 'causal_time_order_mismatch')
  const tooLateObserved = classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
    timeline: validStop.timeline.list(), lifecycleEvents: [targetStop(140 + 60_001)], ...scope,
  })
  assert.equal(tooLateObserved.classification, 'unclassified')
  assert.equal(tooLateObserved.reason, 'causal_time_order_mismatch')

  // Remote clock ahead within LIFECYCLE_CLOCK_SKEW_MS (5000ms) yields observedCompletedAt < exitedAt.
  const skewStop = operation({
    actionId: 'stop-target-1', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 2245).toISOString(),
    outcome: 'stopped',
    evidence: { exitedObserved: true, targetController: true, observedCompletedAt: new Date(baseMs + 245).toISOString() },
  })
  assert.equal(
    classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
      timeline: validStop.timeline.list(), lifecycleEvents: [skewStop], ...scope,
    }).classification,
    'worker_stop',
  )
  const excessSkewStop = operation({
    actionId: 'stop-target-1', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 5246).toISOString(),
    outcome: 'stopped',
    evidence: { exitedObserved: true, targetController: true, observedCompletedAt: new Date(baseMs + 245).toISOString() },
  })
  assert.equal(
    classifyClientClosed({ timelineId: validStop.byKey.close.timelineId }, {
      timeline: validStop.timeline.list(), lifecycleEvents: [excessSkewStop], ...scope,
    }).classification,
    'unclassified',
  )

  const drainRecord = operation({
    actionId: 'drain-target-1', operation: 'drainGateway', role: 'gateway',
    replicaId: 'gateway-0', previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 140).toISOString(),
    outcome: 'exited',
    evidence: { exitedObserved: true, targetController: true, observedCompletedAt: new Date(baseMs + 250).toISOString() },
  })
  const drainIdentity = { actionId: 'drain-target-1', replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA }
  const drainPostExitClose = causalTimeline([
    {
      key: 'requested', atMs: baseMs + 1,
      input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
    {
      key: 'close', atMs: baseMs + 150,
      input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, connectionId: 'conn-d', clientId: 1 },
    },
    {
      key: 'completed', atMs: baseMs + 245,
      input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
  ])
  assert.equal(
    classifyClientClosed({ timelineId: drainPostExitClose.byKey.close.timelineId }, {
      timeline: drainPostExitClose.timeline.list(), lifecycleEvents: [drainRecord], ...scope,
    }).classification,
    'unclassified',
  )
  const drainInWindow = causalTimeline([
    {
      key: 'requested', atMs: baseMs + 1,
      input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
    {
      key: 'close', atMs: baseMs + 50,
      input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, connectionId: 'conn-d', clientId: 1 },
    },
    {
      key: 'completed', atMs: baseMs + 245,
      input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' },
    },
  ])
  assert.equal(
    classifyClientClosed({ timelineId: drainInWindow.byKey.close.timelineId }, {
      timeline: drainInWindow.timeline.list(), lifecycleEvents: [drainRecord], ...scope,
    }).classification,
    'gateway_drain',
  )
})

test('target worker failover uses the local completion observation when the remote clock is ahead', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const baseMs = Date.parse('2026-12-21T10:00:00.000Z')
  const stopIdentity = {
    actionId: 'stop-target-skew', replicaId: 'room-worker-0',
    instanceId: 'worker-old', revision: SHA, role: 'room-worker',
  }
  const gatewayIdentity = {
    actionId: 'stop-target-skew', replicaId: 'gateway-1',
    instanceId: 'gateway-1:old', revision: SHA,
  }
  const makeTimeline = ({ withReconnect = true, closeDelay = 1, requestedIdentity = stopIdentity } = {}) => causalTimeline([
    {
      key: 'requested', atMs: baseMs,
      input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...requestedIdentity },
    },
    {
      key: 'completed', atMs: baseMs + 99,
      input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity },
    },
    ...(withReconnect ? [{
      key: 'reconnect', atMs: baseMs + 100,
      input: {
        phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, requestId: 'rc-skew', connectionId: 'conn-old', clientId: 2,
      },
    }] : []),
    {
      key: 'close', atMs: baseMs + 100 + closeDelay,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, connectionId: 'conn-old', clientId: 2,
      },
    },
    ...(withReconnect ? [{
      key: 'reconnected', atMs: baseMs + 102 + closeDelay,
      input: {
        phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
        ...gatewayIdentity, requestId: 'rc-skew', connectionId: 'conn-new', clientId: 2,
      },
    }] : []),
  ])
  const stopRecord = (skewMs, targetController = true) => operation({
    actionId: 'stop-target-skew', operation: 'stopWorker', role: 'room-worker',
    replicaId: 'room-worker-0', previousInstanceId: 'worker-old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 100 + skewMs).toISOString(),
    outcome: 'stopped',
    evidence: { exitedObserved: true, targetController, observedCompletedAt: new Date(baseMs + 100).toISOString() },
  })
  const classify = (events, record) => classifyClientClosed({ timelineId: events.byKey.close.timelineId }, {
    timeline: events.timeline.list(), lifecycleEvents: [record], ...scope,
  })

  for (const closeDelay of [0, 1]) {
    for (const skewMs of [50, 2_000, 5_000]) {
      assert.equal(classify(makeTimeline({ closeDelay }), stopRecord(skewMs)).classification, 'worker_stop',
        `close delay ${closeDelay}ms, remote skew ${skewMs}ms`)
    }
  }
  assert.equal(classify(makeTimeline(), stopRecord(5_001)).classification, 'unclassified')
  assert.equal(classify(makeTimeline({ withReconnect: false }), stopRecord(50)).classification, 'unclassified')
  assert.equal(classify(makeTimeline({ requestedIdentity: { ...stopIdentity, instanceId: 'worker-other' } }), stopRecord(50)).classification, 'unclassified')
  assert.equal(classify(makeTimeline(), stopRecord(50, false)).classification, 'unclassified')
})

test('target v2 exit proof attributes worker_stop by local bracket and leaves an unwitnessed gateway_drain unclassified', () => {
  const baseMs = Date.parse('2026-12-21T10:00:00.000Z')
  const at = (ms) => new Date(baseMs + ms).toISOString()
  const request = {
    schemaVersion: 1, runId: RUN, deploymentSha: SHA, actionId: 'v2-drain',
    operation: 'drainGateway', replicaId: 'gateway-0', role: 'gateway', instanceId: 'gateway-old',
  }
  const causalProof = {
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-1',
    request, challengeId: 'challenge-1', acceptedSeq: 1,
    acknowledgement: {
      seq: 2, challengeId: 'challenge-1', controllerEpoch: 'epoch-1', runId: RUN,
      actionId: request.actionId, replicaId: request.replicaId, instanceId: request.instanceId,
    },
    exitObservedSeq: 3, exitedAt: at(140),
  }
  const record = operation({
    actionId: request.actionId, operation: request.operation, role: request.role,
    replicaId: request.replicaId, previousInstanceId: request.instanceId, previousRevision: SHA,
    requestedAt: at(0), exitedAt: at(140), outcome: 'exited',
    evidence: { targetController: true, observedCompletedAt: at(250), causalProof },
  })
  const identity = { actionId: request.actionId, replicaId: request.replicaId, instanceId: request.instanceId, revision: SHA }
  const events = causalTimeline([
    { key: 'request', atMs: baseMs + 1, input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...identity, role: 'gateway' } },
    { key: 'close', atMs: baseMs + 50, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...identity, connectionId: 'conn-v2', clientId: 1 } },
    { key: 'complete', atMs: baseMs + 245, input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...identity, role: 'gateway' } },
  ])
  const result = classifyClientClosed({ timelineId: events.byKey.close.timelineId }, {
    timeline: events.timeline.list(), lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(result.classification, 'unclassified')
  assert.equal(result.reason, 'causal_time_order_mismatch')

  const stopRequest = {
    schemaVersion: 1, runId: RUN, deploymentSha: SHA, actionId: 'v2-stop',
    operation: 'stopWorker', replicaId: 'room-worker-0', role: 'room-worker',
    instanceId: 'worker-old', killSignal: 'SIGKILL',
  }
  const stopProof = {
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-1',
    request: stopRequest, challengeId: 'challenge-2', acceptedSeq: 4,
    acknowledgement: {
      seq: 5, challengeId: 'challenge-2', controllerEpoch: 'epoch-1', runId: RUN,
      actionId: stopRequest.actionId, replicaId: stopRequest.replicaId, instanceId: stopRequest.instanceId,
    },
    exitObservedSeq: 6, exitedAt: at(195),
  }
  const stopRecord = operation({
    actionId: stopRequest.actionId, operation: stopRequest.operation, role: stopRequest.role,
    replicaId: stopRequest.replicaId, previousInstanceId: stopRequest.instanceId, previousRevision: SHA,
    requestedAt: at(200), exitedAt: at(195), outcome: 'stopped',
    evidence: { targetController: true, killSignal: 'SIGKILL', observedCompletedAt: at(220), causalProof: stopProof },
  })
  const stopIdentity = { actionId: stopRequest.actionId, replicaId: stopRequest.replicaId, instanceId: stopRequest.instanceId, revision: SHA }
  const gwIdentity = { actionId: stopRequest.actionId, replicaId: 'gateway-1', instanceId: 'gw-1-live', revision: SHA }
  const stopEvents = causalTimeline([
    { key: 'request', atMs: baseMs + 201, input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity, role: 'room-worker' } },
    { key: 'complete', atMs: baseMs + 219, input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity, role: 'room-worker' } },
    { key: 'rcStart', atMs: baseMs + 225, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop', ...gwIdentity, requestId: 'rc-v2', connectionId: 'conn-old', clientId: 2 } },
    { key: 'close', atMs: baseMs + 226, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop', ...gwIdentity, connectionId: 'conn-old', clientId: 2 } },
    { key: 'rcEnd', atMs: baseMs + 230, input: { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop', ...gwIdentity, requestId: 'rc-v2', connectionId: 'conn-new', clientId: 2 } },
  ])
  const stopResult = classifyClientClosed({ timelineId: stopEvents.byKey.close.timelineId }, {
    timeline: stopEvents.timeline.list(), lifecycleEvents: [stopRecord], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(stopResult.classification, 'worker_stop')
  assert.equal(stopResult.matchedBy, 'timeline_id')
  assert.equal(stopResult.actionId, 'v2-stop')
  assert.equal(stopRecord.exitedAt, at(195))
})

function v2WorkerStopFixture({
  actionId = 'v2-stop-p3',
  skewMs = 0,
  observedCompletedAtOffsetMs = 20,
  includeObservedCompletedAt = true,
  role = 'room-worker',
  replicaId = 'room-worker-0',
  instanceId = 'worker-old',
  killSignal = 'SIGKILL',
  gatewayFrom = { replicaId: 'gateway-1', instanceId: 'gw-1-live' },
  gatewayTo = { replicaId: 'gateway-1', instanceId: 'gw-1-live' },
  terminalEvent = 'reconnect_completed',
} = {}) {
  const baseMs = Date.parse('2026-12-21T10:00:00.000Z')
  const at = (ms) => new Date(baseMs + ms).toISOString()
  const request = {
    schemaVersion: 1, runId: RUN, deploymentSha: SHA, actionId,
    operation: 'stopWorker', replicaId, role, instanceId, killSignal,
  }
  const exitedAt = at(200 + skewMs)
  const causalProof = {
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-p3',
    request, challengeId: `challenge-${actionId}`, acceptedSeq: 10,
    acknowledgement: {
      seq: 11, challengeId: `challenge-${actionId}`, controllerEpoch: 'epoch-p3',
      runId: RUN, actionId, replicaId, instanceId,
    },
    exitObservedSeq: 12, exitedAt,
  }
  const evidence = {
    targetController: true,
    killSignal,
    ...(includeObservedCompletedAt ? { observedCompletedAt: at(200 + observedCompletedAtOffsetMs) } : {}),
    causalProof,
  }
  const record = operation({
    actionId, operation: 'stopWorker', role, replicaId,
    previousInstanceId: instanceId, previousRevision: SHA,
    requestedAt: at(200), exitedAt, outcome: 'stopped', evidence,
  })
  const stopIdentity = { actionId, replicaId, instanceId, revision: SHA, role }
  const startGw = { actionId, replicaId: gatewayFrom.replicaId, instanceId: gatewayFrom.instanceId, revision: SHA }
  const endGw = { actionId, replicaId: gatewayTo.replicaId, instanceId: gatewayTo.instanceId, revision: SHA }
  const terminalInput = terminalEvent === 'reconnect_completed'
    ? { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop', ...endGw, requestId: 'rc-p3', connectionId: 'conn-new', clientId: 7 }
    : { phase: 'paced', event: 'reconnect_failed', initiator: 'harness', intent: 'worker_stop', actionId, requestId: 'rc-p3', clientId: 7, code: 'join_timeout' }
  const entries = [
    { key: 'request', atMs: baseMs + 201, input: { phase: 'paced', event: 'worker_stop_requested', initiator: 'harness', intent: 'worker_stop', ...stopIdentity } },
    { key: 'complete', atMs: baseMs + 219, input: { phase: 'paced', event: 'worker_stop_completed', initiator: 'harness', intent: 'worker_stop', ...stopIdentity } },
    { key: 'rcStart', atMs: baseMs + 225, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop', ...startGw, requestId: 'rc-p3', connectionId: 'conn-old', clientId: 7 } },
    { key: 'close', atMs: baseMs + 226, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop', ...startGw, connectionId: 'conn-old', clientId: 7 } },
    { key: 'rcEnd', atMs: baseMs + 230, input: terminalInput },
  ]
  return { baseMs, at, exitedAt, record, stopIdentity, startGw, endGw, entries }
}

test('v2 worker_stop causal proof attributes across skew, missing calibration, cross-gateway failover, and reconnect_failed while preserving exitedAt', () => {
  const cases = [
    { label: 'negative -5ms skew', opts: { skewMs: -5 } },
    { label: 'negative -5000ms skew', opts: { skewMs: -5_000 } },
    { label: 'positive +50ms skew', opts: { skewMs: 50 } },
    { label: 'positive +5000ms skew', opts: { skewMs: 5_000 } },
    { label: 'extreme positive +120000ms skew', opts: { skewMs: 120_000 } },
    { label: 'no observedCompletedAt calibration', opts: { skewMs: -250, includeObservedCompletedAt: false } },
    {
      label: 'cross-gateway nextConnection failover',
      opts: {
        skewMs: 120_000,
        includeObservedCompletedAt: false,
        gatewayFrom: { replicaId: 'gateway-1', instanceId: 'gw-1-live' },
        gatewayTo: { replicaId: 'gateway-2', instanceId: 'gw-2-live' },
      },
    },
    { label: 'reconnect_failed terminal', opts: { skewMs: -100, terminalEvent: 'reconnect_failed' } },
  ]
  for (const { label, opts } of cases) {
    const fx = v2WorkerStopFixture(opts)
    const events = causalTimeline(fx.entries)
    const closeRow = { timelineId: events.byKey.close.timelineId }
    const result = classifyClientClosed(closeRow, {
      timeline: events.timeline.list(), lifecycleEvents: [fx.record], runId: RUN, deploymentSha: SHA,
    })
    assert.equal(result.classification, 'worker_stop', label)
    assert.equal(result.matchedBy, 'timeline_id', label)
    assert.equal(result.actionId, fx.record.actionId, label)
    assert.equal(fx.record.exitedAt, fx.exitedAt, `${label} must preserve exitedAt`)

    const report = collectDiagnosticsReport({
      timeline: events.timeline,
      lifecycleEvents: [fx.record],
      clientClosed: [closeRow],
      runId: RUN,
      deploymentSha: SHA,
    })
    assert.equal(report.attribution.status, 'passed', label)
    assert.equal(fx.record.exitedAt, fx.exitedAt, `${label} report must preserve exitedAt`)
  }

  const byInstanceFx = v2WorkerStopFixture({ skewMs: -200, includeObservedCompletedAt: false })
  const byInstanceEvents = causalTimeline(byInstanceFx.entries)
  const byAction = classifyClientClosed(
    { actionId: byInstanceFx.record.actionId },
    { timeline: byInstanceEvents.timeline.list(), lifecycleEvents: [byInstanceFx.record], runId: RUN, deploymentSha: SHA },
  )
  assert.equal(byAction.classification, 'worker_stop')
  assert.equal(byAction.matchedBy, 'action_id')
  const byConnection = classifyClientClosed(
    { connectionId: 'conn-old' },
    { timeline: byInstanceEvents.timeline.list(), lifecycleEvents: [byInstanceFx.record], runId: RUN, deploymentSha: SHA },
  )
  assert.equal(byConnection.classification, 'worker_stop')
  assert.equal(byConnection.matchedBy, 'connection_id')
  const byGatewayInstance = classifyClientClosed(
    { replicaId: byInstanceFx.startGw.replicaId, instanceId: byInstanceFx.startGw.instanceId },
    { timeline: byInstanceEvents.timeline.list(), lifecycleEvents: [byInstanceFx.record], runId: RUN, deploymentSha: SHA },
  )
  assert.equal(byGatewayInstance.classification, 'worker_stop')
  assert.equal(byGatewayInstance.matchedBy, 'instance_id')
  const byWorkerInstance = classifyClientClosed(
    { replicaId: byInstanceFx.record.replicaId, instanceId: byInstanceFx.record.previousInstanceId },
    { timeline: byInstanceEvents.timeline.list(), lifecycleEvents: [byInstanceFx.record], runId: RUN, deploymentSha: SHA },
  )
  assert.equal(byWorkerInstance.classification, 'unclassified')
  assert.equal(byWorkerInstance.reason, 'ambiguous')
})

test('v2 worker_stop causal proof fails closed on invalid identity, unrelated closes, bad brackets, late completion, and gateway_drain', () => {
  const classifyEntries = (entries, record, rowOverride) => {
    const events = causalTimeline(entries)
    const row = rowOverride ? rowOverride(events) : { timelineId: events.byKey.close.timelineId }
    return classifyClientClosed(row, {
      timeline: events.timeline.list(), lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
    })
  }

  const assertUnclassified = (label, mutateEntries, expectedReason = 'causal_time_order_mismatch', opts = {}) => {
    const fx = v2WorkerStopFixture(opts)
    const entries = mutateEntries(fx)
    const result = classifyEntries(entries, fx.record)
    assert.equal(result.classification, 'unclassified', label)
    assert.equal(result.reason, expectedReason, label)
    assert.equal(fx.record.exitedAt, fx.exitedAt, `${label} must preserve exitedAt`)
  }

  assertUnclassified('close carries stopped worker instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'rcStart' || e.key === 'close'
      ? { ...e, input: { ...e.input, instanceId: fx.record.previousInstanceId } }
      : e))
  assertUnclassified('close carries stopped worker replicaId', (fx) => fx.entries.map((e) =>
    e.key === 'rcStart' || e.key === 'close'
      ? { ...e, input: { ...e.input, replicaId: fx.record.replicaId } }
      : e))
  assertUnclassified('reconnect_completed carries stopped worker instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, input: { ...e.input, instanceId: fx.record.previousInstanceId } } : e))
  assertUnclassified('reconnect_completed carries stopped worker replicaId', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, input: { ...e.input, replicaId: fx.record.replicaId } } : e))
  assertUnclassified('reconnect_completed missing gateway identity', (fx) => fx.entries.map((e) => {
    if (e.key !== 'rcEnd') return e
    const { replicaId: _r, instanceId: _i, ...rest } = e.input
    return { ...e, input: rest }
  }))
  assertUnclassified('reconnect_completed reuses closed connectionId', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, input: { ...e.input, connectionId: 'conn-old' } } : e))
  assertUnclassified('close initiator is controller instead of harness', (fx) => fx.entries.map((e) =>
    e.key === 'close' ? { ...e, input: { ...e.input, initiator: 'controller' } } : e))
  assertUnclassified('worker_stop_requested mismatched instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'request' ? { ...e, input: { ...e.input, instanceId: 'worker-other' } } : e))
  assertUnclassified('worker_stop_completed mismatched instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'complete' ? { ...e, input: { ...e.input, instanceId: 'worker-other' } } : e))
  assertUnclassified('worker_stop_completed mismatched role', (fx) => fx.entries.map((e) =>
    e.key === 'complete' ? { ...e, input: { ...e.input, role: 'preparation-worker' } } : e))
  assertUnclassified('worker_stop_completed mismatched initiator', (fx) => fx.entries.map((e) =>
    e.key === 'complete' ? { ...e, input: { ...e.input, initiator: 'controller' } } : e))
  assertUnclassified('missing worker_stop_requested', (fx) => fx.entries.filter((e) => e.key !== 'request'))
  assertUnclassified('missing worker_stop_completed', (fx) => fx.entries.filter((e) => e.key !== 'complete'))
  assertUnclassified('duplicate worker_stop_completed', (fx) => [
    fx.entries[0],
    fx.entries[1],
    { key: 'completeDup', atMs: fx.baseMs + 220, input: { ...fx.entries[1].input } },
    ...fx.entries.slice(2),
  ])
  assertUnclassified('unrelated competing client_closed on same connection', (fx) => [
    ...fx.entries,
    {
      key: 'unrelated', atMs: fx.baseMs + 231,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'network', intent: 'unexpected',
        replicaId: fx.startGw.replicaId, instanceId: fx.startGw.instanceId, revision: SHA,
        connectionId: 'conn-old', clientId: 7,
      },
    },
  ], 'ambiguous')
  assertUnclassified('missing reconnect bracket', (fx) => fx.entries.filter((e) => e.key === 'request' || e.key === 'complete' || e.key === 'close'))
  assertUnclassified('out-of-order close before reconnect_started', (fx) => [
    fx.entries[0],
    fx.entries[1],
    { ...fx.entries[3], atMs: fx.baseMs + 224 },
    fx.entries[2],
    fx.entries[4],
  ])
  assertUnclassified('out-of-order close after reconnect_completed', (fx) => [
    fx.entries[0],
    fx.entries[1],
    fx.entries[2],
    { ...fx.entries[4], atMs: fx.baseMs + 226 },
    { ...fx.entries[3], atMs: fx.baseMs + 230 },
  ])
  assertUnclassified('worker_stop_completed after reconnect_started', (fx) => [
    fx.entries[0],
    { ...fx.entries[2], atMs: fx.baseMs + 219 },
    { ...fx.entries[1], atMs: fx.baseMs + 225 },
    fx.entries[3],
    fx.entries[4],
  ])
  assertUnclassified('worker_stop_completed before worker_stop_requested', (fx) => [
    { ...fx.entries[1], atMs: fx.baseMs + 201 },
    { ...fx.entries[0], atMs: fx.baseMs + 219 },
    ...fx.entries.slice(2),
  ])
  assertUnclassified('observedCompletedAt earlier than worker_stop_completed', (fx) => fx.entries, 'causal_time_order_mismatch', {
    observedCompletedAtOffsetMs: 18,
  })
  assertUnclassified('failover exceeds local 60s window after worker_stop_completed', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, atMs: fx.baseMs + 219 + 60_001 } : e))

  // Forged causalProof must be rejected at the diagnostics lifecycle boundary.
  const badFx = v2WorkerStopFixture()
  const forgedRecord = {
    ...badFx.record,
    evidence: {
      ...badFx.record.evidence,
      causalProof: { ...badFx.record.evidence.causalProof, acceptedSeq: 12, exitObservedSeq: 10 },
    },
  }
  assert.throws(
    () => classifyEntries(badFx.entries, forgedRecord),
    (error) => error.code === 'LIFECYCLE_EVENTS_INVALID',
  )
  const nonTargetRecord = {
    ...badFx.record,
    evidence: { ...badFx.record.evidence, targetController: false },
  }
  assert.throws(
    () => classifyEntries(badFx.entries, nonTargetRecord),
    (error) => error.code === 'LIFECYCLE_EVENTS_INVALID',
  )

  // A reconnect bracket without a notice is insufficient for a v2 gateway drain.
  const baseMs = Date.parse('2026-12-21T10:00:00.000Z')
  const at = (ms) => new Date(baseMs + ms).toISOString()
  const drainRequest = {
    schemaVersion: 1, runId: RUN, deploymentSha: SHA, actionId: 'v2-drain-bracket',
    operation: 'drainGateway', replicaId: 'gateway-0', role: 'gateway', instanceId: 'gateway-old',
  }
  const drainProof = {
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'epoch-p3',
    request: drainRequest, challengeId: 'challenge-drain-p3', acceptedSeq: 1,
    acknowledgement: {
      seq: 2, challengeId: 'challenge-drain-p3', controllerEpoch: 'epoch-p3',
      runId: RUN, actionId: drainRequest.actionId, replicaId: drainRequest.replicaId, instanceId: drainRequest.instanceId,
    },
    exitObservedSeq: 3, exitedAt: at(140),
  }
  const drainRecord = operation({
    actionId: drainRequest.actionId, operation: drainRequest.operation, role: drainRequest.role,
    replicaId: drainRequest.replicaId, previousInstanceId: drainRequest.instanceId, previousRevision: SHA,
    requestedAt: at(0), exitedAt: at(140), outcome: 'exited',
    evidence: { targetController: true, observedCompletedAt: at(250), causalProof: drainProof },
  })
  const drainIdentity = { actionId: drainRequest.actionId, replicaId: drainRequest.replicaId, instanceId: drainRequest.instanceId, revision: SHA }
  const drainResult = classifyEntries([
    { key: 'request', atMs: baseMs + 1, input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' } },
    { key: 'complete', atMs: baseMs + 245, input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' } },
    { key: 'rcStart', atMs: baseMs + 246, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, requestId: 'rc-drain', connectionId: 'conn-d1', clientId: 3 } },
    { key: 'close', atMs: baseMs + 247, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, connectionId: 'conn-d1', clientId: 3, closeCode: 1001, closeReason: 'gateway_drain' } },
    { key: 'rcEnd', atMs: baseMs + 248, input: { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'gateway_drain', actionId: drainRequest.actionId, replicaId: 'gateway-1', instanceId: 'gateway-1-live', revision: SHA, requestId: 'rc-drain', connectionId: 'conn-d2', clientId: 3 } },
  ], drainRecord)
  assert.equal(drainResult.classification, 'unclassified')
  assert.equal(drainResult.reason, 'causal_time_order_mismatch')
})

function nonCausalDrainFixture({
  actionId = 'drain-n2',
  requestedAtOffsetMs = 0,
  exitedAtOffsetMs = 571,
  completedAtOffsetMs = 571,
  observedCompletedAtOffsetMs = undefined,
  targetController = false,
  terminalEvent = 'reconnect_completed',
} = {}) {
  const baseMs = Date.parse('2026-12-24T13:05:30.438Z')
  const at = (ms) => new Date(baseMs + ms).toISOString()
  const drainIdentity = { actionId, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA }
  const survivorIdentity = { actionId, replicaId: 'gateway-1', instanceId: 'gateway-1:live', revision: SHA }
  const evidence = {
    exitedObserved: true,
    ...(targetController ? { targetController: true } : { local: true }),
    ...(observedCompletedAtOffsetMs !== undefined ? { observedCompletedAt: at(observedCompletedAtOffsetMs) } : {}),
  }
  const record = operation({
    actionId, operation: 'drainGateway', role: 'gateway',
    replicaId: 'gateway-0', previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: at(requestedAtOffsetMs), exitedAt: at(exitedAtOffsetMs), outcome: 'exited', evidence,
  })
  const terminalInput = terminalEvent === 'reconnect_completed'
    ? { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'gateway_drain', ...survivorIdentity, requestId: 'rc-n2-1', connectionId: 'conn-new-1', clientId: 13 }
    : { phase: 'paced', event: 'reconnect_failed', initiator: 'harness', intent: 'gateway_drain', actionId, requestId: 'rc-n2-1', clientId: 13, code: 'join_timeout' }
  const entries = [
    { key: 'requested', atMs: baseMs + 2, input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' } },
    { key: 'completed', atMs: baseMs + completedAtOffsetMs, input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, role: 'gateway' } },
    { key: 'rcStart', atMs: baseMs + 572, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, requestId: 'rc-n2-1', connectionId: 'conn-13', clientId: 13 } },
    { key: 'close', atMs: baseMs + 573, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainIdentity, connectionId: 'conn-13', clientId: 13 } },
    { key: 'rcEnd', atMs: baseMs + 580, input: terminalInput },
  ]
  return { baseMs, at, drainIdentity, survivorIdentity, record, entries }
}

test('non-causalProof gateway_drain accepts run-1 post-exit reconnect bracket and preserves attempt-3 FIN-before-exit behavior', () => {
  const scope = { runId: RUN, deploymentSha: SHA }

  // run-1 shape: exit before FIN, single client with reconnect_completed and reconnect_failed.
  for (const terminalEvent of ['reconnect_completed', 'reconnect_failed']) {
    const fx = nonCausalDrainFixture({ terminalEvent })
    const events = causalTimeline(fx.entries)
    const result = classifyClientClosed({ timelineId: events.byKey.close.timelineId }, {
      timeline: events.timeline.list(), lifecycleEvents: [fx.record], ...scope,
    })
    assert.equal(result.classification, 'gateway_drain', terminalEvent)
    assert.equal(result.actionId, fx.record.actionId, terminalEvent)
  }

  // run-1 shape with multiple clients closed 2-10 ms after exitedAt passes attributionGate.
  const baseMs = Date.parse('2026-12-24T13:05:30.438Z')
  const actionId = 'drain-n2-multi'
  const drainId = { actionId, replicaId: 'gateway-0', instanceId: 'gateway-0:old', revision: SHA }
  const survivorId = { actionId, replicaId: 'gateway-1', instanceId: 'gateway-1:live', revision: SHA }
  const multiRecord = operation({
    actionId, operation: 'drainGateway', role: 'gateway',
    replicaId: 'gateway-0', previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 571).toISOString(),
    outcome: 'exited', evidence: { exitedObserved: true, local: true },
  })
  const multiEvents = causalTimeline([
    { key: 'req', atMs: baseMs + 2, input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainId, role: 'gateway' } },
    { key: 'comp', atMs: baseMs + 571, input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainId, role: 'gateway' } },
    { key: 's1', atMs: baseMs + 572, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'gateway_drain', ...drainId, requestId: 'rc-m1', connectionId: 'conn-13', clientId: 13 } },
    { key: 'c1', atMs: baseMs + 573, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainId, connectionId: 'conn-13', clientId: 13 } },
    { key: 's2', atMs: baseMs + 580, input: { phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'gateway_drain', ...drainId, requestId: 'rc-m2', connectionId: 'conn-31', clientId: 31 } },
    { key: 'c2', atMs: baseMs + 581, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainId, connectionId: 'conn-31', clientId: 31 } },
    { key: 'e1', atMs: baseMs + 620, input: { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'gateway_drain', ...survivorId, requestId: 'rc-m1', connectionId: 'conn-45', clientId: 13 } },
    { key: 'e2', atMs: baseMs + 625, input: { phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'gateway_drain', ...survivorId, requestId: 'rc-m2', connectionId: 'conn-54', clientId: 31 } },
  ])
  const multiReport = collectDiagnosticsReport({
    timeline: multiEvents.timeline,
    lifecycleEvents: [multiRecord],
    clientClosed: [{ timelineId: multiEvents.byKey.c1.timelineId }, { timelineId: multiEvents.byKey.c2.timelineId }],
    ...scope,
  })
  assert.equal(multiReport.attribution.status, 'passed')
  assert.equal(multiReport.diagnostics.clientClosed.classifiedCounts.gateway_drain, 2)

  // non-causalProof targetController with observedCompletedAt still works when bracketed after completion.
  const targetFx = nonCausalDrainFixture({
    exitedAtOffsetMs: 571, completedAtOffsetMs: 590, observedCompletedAtOffsetMs: 600, targetController: true,
  })
  const targetEvents = causalTimeline(targetFx.entries.map((entry) =>
    entry.key === 'rcStart' ? { ...entry, atMs: targetFx.baseMs + 595 }
      : entry.key === 'close' ? { ...entry, atMs: targetFx.baseMs + 596 }
        : entry.key === 'rcEnd' ? { ...entry, atMs: targetFx.baseMs + 610 } : entry))
  assert.equal(
    classifyClientClosed({ timelineId: targetEvents.byKey.close.timelineId }, {
      timeline: targetEvents.timeline.list(), lifecycleEvents: [targetFx.record], ...scope,
    }).classification,
    'gateway_drain',
  )

  // attempt-3 shape: FIN arrives well before gateway_drain_completed without needing post-exit bracket.
  const finEvents = causalTimeline([
    { key: 'req', atMs: baseMs + 2, input: { phase: 'paced', event: 'gateway_drain_requested', initiator: 'harness', intent: 'gateway_drain', ...drainId, role: 'gateway' } },
    { key: 'c1', atMs: baseMs + 373, input: { phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain', ...drainId, connectionId: 'conn-13', clientId: 13 } },
    { key: 'comp', atMs: baseMs + 4039, input: { phase: 'paced', event: 'gateway_drain_completed', initiator: 'harness', intent: 'gateway_drain', ...drainId, role: 'gateway' } },
  ])
  const finRecord = operation({
    actionId, operation: 'drainGateway', role: 'gateway',
    replicaId: 'gateway-0', previousInstanceId: 'gateway-0:old', previousRevision: SHA,
    requestedAt: new Date(baseMs).toISOString(),
    exitedAt: new Date(baseMs + 4039).toISOString(),
    outcome: 'exited', evidence: { exitedObserved: true, local: true },
  })
  assert.equal(
    classifyClientClosed({ timelineId: finEvents.byKey.c1.timelineId }, {
      timeline: finEvents.timeline.list(), lifecycleEvents: [finRecord], ...scope,
    }).classification,
    'gateway_drain',
  )
})

test('non-causalProof gateway_drain post-exit bracket fails closed on invalid bracket, identity, initiator, competing close, and timeout', () => {
  const scope = { runId: RUN, deploymentSha: SHA }
  const assertUnclassified = (label, mutateEntries, expectedReason = 'causal_time_order_mismatch', opts = {}) => {
    const fx = nonCausalDrainFixture(opts)
    const entries = mutateEntries(fx)
    const events = causalTimeline(entries)
    const result = classifyClientClosed({ timelineId: events.byKey.close.timelineId }, {
      timeline: events.timeline.list(), lifecycleEvents: [fx.record], ...scope,
    })
    assert.equal(result.classification, 'unclassified', label)
    assert.equal(result.reason, expectedReason, label)
  }

  assertUnclassified('missing reconnect bracket', (fx) => fx.entries.filter((e) => ['requested', 'completed', 'close'].includes(e.key)))
  assertUnclassified('missing gateway_drain_requested', (fx) => fx.entries.filter((e) => e.key !== 'requested'))
  assertUnclassified('missing gateway_drain_completed', (fx) => fx.entries.filter((e) => e.key !== 'completed'))
  assertUnclassified('duplicate gateway_drain_completed', (fx) => [
    fx.entries[0],
    fx.entries[1],
    { key: 'completedDup', atMs: fx.baseMs + 571, input: { ...fx.entries[1].input } },
    ...fx.entries.slice(2),
  ])
  assertUnclassified('close before reconnect_started', (fx) => [
    fx.entries[0],
    fx.entries[1],
    { ...fx.entries[3], atMs: fx.baseMs + 572 },
    { ...fx.entries[2], atMs: fx.baseMs + 573 },
    fx.entries[4],
  ])
  assertUnclassified('close after reconnect_completed', (fx) => [
    fx.entries[0],
    fx.entries[1],
    fx.entries[2],
    { ...fx.entries[4], atMs: fx.baseMs + 573 },
    { ...fx.entries[3], atMs: fx.baseMs + 580 },
  ])
  assertUnclassified('gateway_drain_completed after reconnect_started', (fx) => [
    fx.entries[0],
    { ...fx.entries[2], atMs: fx.baseMs + 570 },
    { ...fx.entries[1], atMs: fx.baseMs + 571 },
    fx.entries[3],
    fx.entries[4],
  ])
  assertUnclassified('close initiator is controller instead of harness', (fx) => fx.entries.map((e) =>
    e.key === 'close' ? { ...e, input: { ...e.input, initiator: 'controller' } } : e))
  assertUnclassified('completed initiator is controller instead of harness', (fx) => fx.entries.map((e) =>
    e.key === 'completed' ? { ...e, input: { ...e.input, initiator: 'controller' } } : e))
  assertUnclassified('completed mismatched instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'completed' ? { ...e, input: { ...e.input, instanceId: 'gateway-0:other' } } : e))
  assertUnclassified('completed mismatched role', (fx) => fx.entries.map((e) =>
    e.key === 'completed' ? { ...e, input: { ...e.input, role: 'room-worker' } } : e))
  assertUnclassified('reconnect_completed returns to drained gateway instanceId', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, input: { ...e.input, replicaId: fx.drainIdentity.replicaId, instanceId: fx.drainIdentity.instanceId } } : e))
  assertUnclassified('reconnect_completed reuses closed connectionId', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, input: { ...e.input, connectionId: 'conn-13' } } : e))
  assertUnclassified('reconnect_completed missing gateway identity', (fx) => fx.entries.map((e) => {
    if (e.key !== 'rcEnd') return e
    const { replicaId: _r, instanceId: _i, ...rest } = e.input
    return { ...e, input: rest }
  }))
  assertUnclassified('competing unrelated close on same connection', (fx) => [
    ...fx.entries,
    {
      key: 'competing', atMs: fx.baseMs + 585,
      input: {
        phase: 'paced', event: 'client_closed', initiator: 'network', intent: 'unexpected',
        ...fx.drainIdentity, connectionId: 'conn-13', clientId: 13,
      },
    },
  ], 'ambiguous')
  assertUnclassified('reconnect exceeds 60s window after gateway_drain_completed', (fx) => fx.entries.map((e) =>
    e.key === 'rcEnd' ? { ...e, atMs: fx.baseMs + 571 + 60_001 } : e))

  // targetController without causalProof: observedCompletedAt <= close <= exitedAt must still require a bracket.
  const skewUnbracketedCases = [
    ['same-ms tie without bracket (exitedAt +700ms)', { exitedAtOffsetMs: 700, completedAtOffsetMs: 600, observedCompletedAtOffsetMs: 600, targetController: true }, 600],
    ['positive-skew tie without bracket (exitedAt +2245ms)', { exitedAtOffsetMs: 2245, completedAtOffsetMs: 245, observedCompletedAtOffsetMs: 245, targetController: true }, 245],
    ['between observedCompletedAt and exitedAt without bracket', { exitedAtOffsetMs: 2245, completedAtOffsetMs: 600, observedCompletedAtOffsetMs: 600, targetController: true }, 650],
  ]
  for (const [label, opts, closeOffsetMs] of skewUnbracketedCases) {
    assertUnclassified(label, (fx) => [
      fx.entries[0],
      fx.entries[1],
      { ...fx.entries[3], atMs: fx.baseMs + closeOffsetMs },
    ], 'causal_time_order_mismatch', opts)
  }

  // Same-ms tie with a valid post-completion reconnect bracket must still classify as gateway_drain.
  const tieBracketed = nonCausalDrainFixture({
    exitedAtOffsetMs: 700, completedAtOffsetMs: 600, observedCompletedAtOffsetMs: 600, targetController: true,
  })
  const tieEvents = causalTimeline(tieBracketed.entries.map((entry) =>
    entry.key === 'rcStart' ? { ...entry, atMs: tieBracketed.baseMs + 600 }
      : entry.key === 'close' ? { ...entry, atMs: tieBracketed.baseMs + 600 }
        : entry.key === 'rcEnd' ? { ...entry, atMs: tieBracketed.baseMs + 610 } : entry))
  assert.equal(
    classifyClientClosed({ timelineId: tieEvents.byKey.close.timelineId }, {
      timeline: tieEvents.timeline.list(), lifecycleEvents: [tieBracketed.record], ...scope,
    }).classification,
    'gateway_drain',
  )
})

function v2GatewayDrainFixture({ skewMs = -500, closeMs = 80, observed = true } = {}) {
  const request = {
    schemaVersion: 1, operation: 'drainGateway', role: 'gateway', runId: RUN, deploymentSha: SHA,
    actionId: 'drain-v2-notice', replicaId: 'gateway-0', instanceId: 'gateway-0:old',
  }
  const exitedAt = new Date(CAUSAL_BASE_MS + 100 + skewMs).toISOString()
  const controllerEpoch = 'drain-epoch-1'
  const causalProof = {
    schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch, challengeId: 'drain-challenge', request,
    acceptedSeq: 1, exitObservedSeq: 3, exitedAt,
    acknowledgement: {
      seq: 2, controllerEpoch, challengeId: 'drain-challenge', runId: RUN,
      actionId: request.actionId, replicaId: request.replicaId, instanceId: request.instanceId,
    },
  }
  const record = operation({
    actionId: request.actionId, operation: request.operation, role: request.role, replicaId: request.replicaId,
    previousInstanceId: request.instanceId, previousRevision: SHA, requestedAt: causalIso(0.01), exitedAt,
    outcome: 'exited', evidence: {
      targetController: true, causalProof, ...(observed ? { observedCompletedAt: causalIso(0.2) } : {}),
    },
  })
  const action = {
    phase: 'paced', intent: 'gateway_drain', actionId: request.actionId,
    replicaId: request.replicaId, instanceId: request.instanceId, revision: SHA,
  }
  const connection = { connectionId: 'conn-drain', clientId: 13, roomId: 'fixture-room-13' }
  const entry = (key, offsetMs, event, initiator, fields) => ({
    key, atMs: CAUSAL_BASE_MS + offsetMs, input: { ...action, event, initiator, ...fields },
  })
  const entries = [
    entry('request', 10, 'gateway_drain_requested', 'harness', { role: 'gateway' }),
    entry('notice', 40, 'gateway_drain_notice', 'gateway', { ...connection, controllerEpoch }),
    entry('close', closeMs, 'client_closed', 'harness', { ...connection, closeCode: 1001, closeReason: 'gateway_drain' }),
    entry('complete', 190, 'gateway_drain_completed', 'harness', { role: 'gateway' }),
  ]
  return { entries, record, exitedAt }
}

test('v2 gateway drain attributes a witnessed 1001 close with either sign of controller clock skew', () => {
  for (const options of [
    { skewMs: -500 },
    { skewMs: 500 },
    { skewMs: -500, closeMs: 195 },
    { skewMs: 500, observed: false },
    { skewMs: -500, closeMs: 40 },
  ]) {
    const { entries, record, exitedAt } = v2GatewayDrainFixture(options)
    const { timeline, byKey } = causalTimeline(entries)
    const report = collectDiagnosticsReport({
      timeline, lifecycleEvents: [record], clientClosed: [{ timelineId: byKey.close.timelineId }],
      runId: RUN, deploymentSha: SHA,
    })
    assert.equal(report.attribution.status, 'passed', JSON.stringify(options))
    assert.equal(report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')
    assert.equal(report.diagnostics.clientClosed.rows[0].matchedTimelineId, byKey.close.timelineId)
    assert.equal(record.exitedAt, exitedAt)
    assert.equal(record.evidence.causalProof.exitedAt, exitedAt)
  }
})

test('v2 gateway drain requires a matching notice and the observed 1001 gateway_drain close', () => {
  const cases = [
    ['missing notice', 'notice', null],
    ['wrong action', 'notice', { actionId: 'another-action' }],
    ['wrong replica', 'notice', { replicaId: 'gateway-1' }],
    ['wrong instance', 'notice', { instanceId: 'gateway-0:other' }],
    ['wrong controller epoch', 'notice', { controllerEpoch: 'another-epoch' }],
    ['wrong connection', 'notice', { connectionId: 'conn-other' }],
    ['wrong client', 'notice', { clientId: 14 }],
    ['wrong room', 'notice', { roomId: 'fixture-room-14' }],
    ['missing room', 'notice', { roomId: undefined }],
    ['abnormal close', 'close', { closeCode: 1006 }],
    ['missing close code', 'close', { closeCode: undefined }],
    ['missing close reason', 'close', { closeReason: undefined }],
    ['missing request', 'request', null],
    ['missing completion', 'complete', null],
    ['wrong completion instance', 'complete', { instanceId: 'gateway-0:other' }],
  ]
  for (const [label, key, replacement] of cases) {
    const { entries, record } = v2GatewayDrainFixture()
    const scenario = entries.flatMap((entry) => {
      if (entry.key !== key) return [entry]
      return replacement === null ? [] : [{ ...entry, input: { ...entry.input, ...replacement } }]
    })
    const { timeline, byKey } = causalTimeline(scenario)
    const result = classifyClientClosed({ timelineId: byKey.close.timelineId }, { timeline, lifecycleEvents: [record] })
    assert.equal(result.classification, 'unclassified', label)
    assert.equal(result.reason, 'causal_time_order_mismatch', label)
  }
})

test('v2 gateway drain refuses wrong order, duplicate notices, and a competing close', () => {
  const { entries, record } = v2GatewayDrainFixture()
  const [request, notice, close, complete] = entries
  const scenarios = [
    ['notice before request', [request, { ...notice, atMs: request.atMs - 1 }, close, complete]],
    ['notice after close in the same millisecond', [request, close, { ...notice, atMs: close.atMs }, complete]],
    ['completion before request', [request, notice, close, { ...complete, atMs: request.atMs - 1 }]],
    ['completion timestamp after local observation', [request, notice, close, { ...complete, atMs: CAUSAL_BASE_MS + 201 }]],
    ['duplicate notice for the connection', [...entries, { ...notice, key: 'duplicate' }]],
    ['competing close on the same connection', [...entries, {
      ...close, key: 'competing', atMs: close.atMs + 1, input: {
        ...close.input, initiator: 'network', intent: 'unexpected', actionId: undefined,
        closeCode: 1006, closeReason: undefined,
      },
    }], 'ambiguous'],
  ]
  for (const [label, scenario, reason = 'causal_time_order_mismatch'] of scenarios) {
    const { timeline, byKey } = causalTimeline(scenario)
    const result = classifyClientClosed({ timelineId: byKey.close.timelineId }, { timeline, lifecycleEvents: [record] })
    assert.equal(result.classification, 'unclassified', label)
    assert.equal(result.reason, reason, label)
  }
  const ordered = causalTimeline(entries)
  const contradictory = ordered.timeline.list().map((row) =>
    row.event === 'gateway_drain_notice' ? { ...row, at: causalIso(0.081) } : row)
  const outcome = classifyClientClosed({ timelineId: ordered.byKey.close.timelineId }, {
    timeline: contradictory, lifecycleEvents: [record],
  })
  assert.equal(outcome.classification, 'unclassified')
  assert.equal(outcome.reason, 'causal_time_order_mismatch')

  const laterRequest = operation({ ...record, requestedAt: causalIso(0.17) })
  const beforeRequest = classifyClientClosed({ timelineId: ordered.byKey.close.timelineId }, {
    timeline: ordered.timeline, lifecycleEvents: [laterRequest],
  })
  assert.equal(beforeRequest.classification, 'unclassified')
  assert.equal(beforeRequest.reason, 'causal_time_order_mismatch')
})

test('v2 gateway drain keeps evidence separate for clients of the same drain', () => {
  const { entries, record } = v2GatewayDrainFixture()
  const second = { connectionId: 'conn-drain-2', clientId: 14 }
  const other = entries.filter(({ key }) => key === 'notice' || key === 'close')
    .map((entry) => ({ ...entry, key: entry.key + '2', input: { ...entry.input, ...second } }))
  const classify = (input) => {
    const { timeline, byKey } = causalTimeline(input)
    return collectDiagnosticsReport({
      timeline, lifecycleEvents: [record],
      clientClosed: [byKey.close, byKey.close2].map(({ connectionId }) => ({ connectionId })),
    })
  }
  const report = classify([...entries, ...other])
  assert.equal(report.attribution.status, 'passed')
  assert.equal(report.diagnostics.clientClosed.classifiedCounts.gateway_drain, 2)
  const incomplete = classify([...entries, other[1]])
  assert.equal(incomplete.attribution.status, 'missed')
  assert.equal(incomplete.diagnostics.clientClosed.rows[1].classification, 'unclassified')
})

test('v2 gateway drain rejects foreign bindings and an invalid operation proof', () => {
  const { entries, record } = v2GatewayDrainFixture()
  const { timeline, byKey } = causalTimeline(entries)
  const classify = (records, lifecycle = record) => classifyClientClosed({ timelineId: byKey.close.timelineId }, {
    timeline: records, lifecycleEvents: [lifecycle], runId: RUN, deploymentSha: SHA,
  })
  for (const changed of [{ runId: 'another-run' }, { deploymentSha: 'a'.repeat(40) }]) {
    const records = timeline.list().map((event) =>
      event.event === 'gateway_drain_notice' ? { ...event, ...changed } : event)
    assert.throws(() => classify(records), { code: 'TIMELINE_BINDING_MISMATCH' })
  }
  const forgedProof = { ...record.evidence.causalProof, exitObservedSeq: 1 }
  const forged = { ...record, evidence: { ...record.evidence, causalProof: forgedProof } }
  assert.throws(() => classify(timeline.list(), forged), { code: 'LIFECYCLE_EVENTS_INVALID' })
})

test('inspectGatewayDrainProofs pinpoints failing connections while keeping action verdicts fail-closed', () => {
  const { entries, record } = v2GatewayDrainFixture()
  const badConnection = { connectionId: 'conn-drain-missing', clientId: 31 }
  const badClose = {
    key: 'badClose',
    atMs: CAUSAL_BASE_MS + 185,
    input: {
      phase: 'paced',
      event: 'client_closed',
      initiator: 'harness',
      intent: 'gateway_drain',
      actionId: record.actionId,
      replicaId: record.replicaId,
      instanceId: record.previousInstanceId,
      revision: SHA,
      connectionId: badConnection.connectionId,
      clientId: badConnection.clientId,
    },
  }
  const { timeline, byKey } = causalTimeline([...entries, badClose])
  const report = collectDiagnosticsReport({
    timeline,
    lifecycleEvents: [record],
    clientClosed: [
      { connectionId: byKey.close.connectionId, clientId: byKey.close.clientId, roomId: byKey.close.roomId, actionId: record.actionId },
      { connectionId: badConnection.connectionId, clientId: badConnection.clientId, actionId: record.actionId },
    ],
    runId: RUN,
    deploymentSha: SHA,
  })
  assert.equal(report.attribution.status, 'missed')
  assert.deepEqual(report.diagnostics.clientClosed.rows.map((row) => [row.classification, row.reason]), [
    ['unclassified', 'causal_time_order_mismatch'],
    ['unclassified', 'causal_time_order_mismatch'],
  ])

  const [proof] = inspectGatewayDrainProofs({
    timeline, lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(proof.actionId, record.actionId)
  assert.equal(proof.ok, false)
  assert.equal(proof.reason, 'causal_time_order_mismatch')
  assert.deepEqual(proof.actionIssues, [])
  assert.equal(proof.connections.length, 2)
  assert.deepEqual(proof.connections[0], {
    connectionId: 'conn-drain',
    clientId: 13,
    timelineId: byKey.close.timelineId,
    ok: true,
    noticeCount: 1,
    closeCode: 1001,
    closeReasonMatched: true,
    issues: [],
  })
  assert.deepEqual(proof.failingConnections, [{
    connectionId: 'conn-drain-missing',
    clientId: 31,
    timelineId: byKey.badClose.timelineId,
    ok: false,
    noticeCount: 0,
    closeCode: null,
    closeReasonMatched: false,
    issues: ['missing_close_code', 'bad_close_reason', 'missing_drain_notice'],
  }])
})

test('inspectGatewayDrainProofs reports bad close codes, reasons, duplicate notices, and sequence order mismatches', () => {
  const { entries, record } = v2GatewayDrainFixture()
  const [request, notice, close, complete] = entries

  const badCodeTimeline = causalTimeline([
    request,
    notice,
    { ...close, input: { ...close.input, closeCode: 1006, closeReason: undefined } },
    complete,
  ]).timeline
  const [badCode] = inspectGatewayDrainProofs({
    timeline: badCodeTimeline, lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(badCode.ok, false)
  assert.equal(badCode.reason, 'causal_time_order_mismatch')
  assert.equal(badCode.failingConnections[0].closeCode, 1006)
  assert.equal(badCode.failingConnections[0].closeReasonMatched, false)
  assert.deepEqual(badCode.failingConnections[0].issues, ['bad_close_code', 'bad_close_reason'])

  const badSeqTimeline = causalTimeline([
    request,
    close,
    { ...notice, atMs: close.atMs },
    complete,
  ]).timeline
  const [badSeq] = inspectGatewayDrainProofs({
    timeline: badSeqTimeline, lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(badSeq.ok, false)
  assert.deepEqual(badSeq.failingConnections[0].issues, ['seq_order_mismatch'])

  const duplicateNoticeTimeline = causalTimeline([
    ...entries,
    { ...notice, key: 'duplicate' },
  ]).timeline
  const [dup] = inspectGatewayDrainProofs({
    timeline: duplicateNoticeTimeline, lifecycleEvents: [record], runId: RUN, deploymentSha: SHA,
  })
  assert.equal(dup.ok, false)
  assert.equal(dup.failingConnections[0].noticeCount, 2)
  assert.deepEqual(dup.failingConnections[0].issues, ['duplicate_drain_notice'])

  const serialized = JSON.stringify([badCode, badSeq, dup])
  assert.doesNotMatch(serialized, /"closeReason"/)
})
