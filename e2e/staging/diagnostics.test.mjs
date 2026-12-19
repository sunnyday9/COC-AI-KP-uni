import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOperationRecord } from './lifecycle.mjs'
import { createTimeline, validateTimeline, validateTimelineRecord } from './timeline.mjs'
import {
  attributionGate, classifyClientClosed, classifyErrorKind, sanitizeSetupFailure,
  summarizeAttribution, validateSetupFailure,
} from './diagnostics.mjs'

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
    stage: first.stage, code: first.code,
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
  const complete = summarizeAttribution({
    timeline: completeFixture.timeline, lifecycleEvents: completeFixture.lifecycleEvents,
    clientClosed: [{ timelineId: completeFixture.ids.reconnectClose }],
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(attributionGate(complete).status, 'passed')
})
