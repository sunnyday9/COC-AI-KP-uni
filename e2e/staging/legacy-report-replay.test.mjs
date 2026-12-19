import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createTimeline } from './timeline.mjs'
import {
  attributionGate, classifyClientClosed, replayLegacyReport, sanitizeSetupFailure, summarizeAttribution,
  validateSetupFailure,
} from './diagnostics.mjs'

const RUN = 'legacy-synthetic-run-1'
const SHA = '5bf86fbe2a63a0da34a0f687fe0718e16dd7af5a'

async function fixture(name) {
  return JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

test('legacy report projections are minimal, redacted, and preserve source hashes and counts', async () => {
  const fixture5 = await fixture('legacy-5bf86fb.json')
  const fixture4 = await fixture('legacy-4b931a1.json')
  for (const projection of [fixture5, fixture4]) {
    const serialized = JSON.stringify(projection)
    assert.equal(/postgres(?:ql)?:\/\/[^"\\s]+:[^"\\s]+@/i.test(serialized), false)
    assert.equal(/aws_access_key_id|secret_access_key|authorization:\s*bearer|\bsk-[A-Za-z0-9]/i.test(serialized), false)
    assert.equal(/https?:\/\/[A-Za-z0-9]/i.test(serialized), false)
    assert.equal(/C:\\|\.codex|artifacts|codespace|runDir|password|token=|jwt/i.test(serialized), false)
  }
  assert.equal(fixture5.source.revision, '5bf86fbe2a63a0da34a0f687fe0718e16dd7af5a')
  assert.equal(fixture5.source.reportSha256, '29FB1486A02E568F8BFFCEBF6A28766EE04CDFA9348217ED7842250504EC711C')
  assert.equal(fixture5.observed.workloadStatus, 'missed')
  assert.equal(fixture5.observed.hasTimeline, false)
  assert.equal(fixture5.observed.hasDiagnostics, false)
  assert.equal(fixture5.observed.hasSetupFailure, false)
  assert.equal(fixture5.observed.hasClientClosed, false)
  assert.equal(fixture5.observed.rawFailureCount, 8)
  assert.equal(fixture5.observed.failureCounts.reduce((sum, row) => sum + row.count, 0), 8)
  assert.deepEqual(fixture5.observed.reconnectCounts, { client_wave: 12, gateway_restart: 10, worker_failover: 2 })
  assert.equal(fixture5.observed.reconnectRowCount, 24)
  assert.equal(fixture5.observed.workerFailureCount, 2)
  assert.equal(fixture5.observed.gatewayFailure.affected, 10)
  assert.equal(Object.hasOwn(fixture5, 'timeline'), false)
  assert.equal(Object.hasOwn(fixture5, 'diagnostics'), false)

  assert.equal(fixture4.source.revision, '4b931a1f0f4abbd1510980be808090bfb3e3f702')
  assert.equal(fixture4.source.reportSha256, 'D26E48996F7453B035EC7074D1A00275980219233AB9AB2EF9BE61DC71C3D34A')
  assert.equal(fixture4.source.clientClosedSha256, '20E5C1C63AAC2E145170925B41A9A3E410E58F4D8C52BAC1C94D908A8F74E570')
  assert.deepEqual(fixture4.setupFailure, { stage: 'traffic', code: 'Error' })
  assert.equal(fixture4.clientClosed.total, 25)
  assert.equal(fixture4.clientClosed.unclassifiedCount, 25)
  assert.deepEqual(fixture4.clientClosed.counts, { unclassified: 25 })
  assert.equal(fixture4.clientClosed.rows.length, 25)
  assert.equal(fixture4.clientClosed.rows.every((row) => row.classification === 'unclassified' && row.matchedFault === null), true)
  assert.equal(fixture4.observed.rawFailureCount, 28)
  assert.equal(fixture4.observed.failureCounts[0].count, 28)
  assert.equal(fixture4.observed.summary.paced.accepted, 134)
})

test('5bf86fb legacy replay has no timeline, setupFailure or attribution evidence and cannot pass', async () => {
  const replay = replayLegacyReport(await fixture('legacy-5bf86fb.json'))
  assert.equal(replay.source.reportSha256, '29FB1486A02E568F8BFFCEBF6A28766EE04CDFA9348217ED7842250504EC711C')
  assert.equal(replay.attribution.timeline.events, 0)
  assert.equal(replay.attribution.timeline.status, 'missing')
  assert.equal(replay.attribution.timeline.bindingVerified, false)
  assert.equal(replay.attribution.clientClosed.total, 0)
  assert.equal(replay.attribution.setupFailure.present, false)
  assert.equal(replay.gate.status, 'unmeasured')
  assert.ok(replay.gate.reasons.includes('timeline_missing'))
  assert.equal(replay.gate.observed.timelineEvents, 0)
  assert.equal(replay.checks.reportHasTimeline, false)
  assert.equal(replay.checks.reportHasDiagnostics, false)
  assert.equal(replay.checks.reportHasSetupFailure, false)
  assert.equal(replay.checks.reportHasClientClosed, false)
})

test('4b931a1 legacy replay keeps all 25 client_closed unclassified and flags missing setupFailure fields', async () => {
  const projection = await fixture('legacy-4b931a1.json')
  const replay = replayLegacyReport(projection)
  assert.equal(replay.attribution.timeline.events, 0)
  assert.equal(replay.attribution.clientClosed.total, 25)
  assert.equal(replay.attribution.clientClosed.unclassified, 25)
  assert.equal(replay.attribution.clientClosed.classified, 0)
  assert.equal(replay.attribution.clientClosed.classifiedCounts.planned_reconnect, 0)
  assert.equal(replay.attribution.clientClosed.rows.every((row) =>
    row.classification === 'unclassified' && row.matchedBy === null && row.matchedTimelineId === null), true)
  assert.equal(replay.attribution.setupFailure.present, true)
  assert.equal(replay.attribution.setupFailure.complete, false)
  assert.equal(replay.attribution.setupFailure.referenceVerified, false)
  for (const field of ['name', 'phase', 'initiator', 'intent', 'at', 'timelineId', 'causeCode', 'cleanup']) {
    assert.ok(replay.attribution.setupFailure.missingFields.includes(field), field)
  }
  assert.equal(replay.gate.status, 'missed')
  assert.deepEqual(replay.gate.misses, ['client_closed_unclassified:25'])
  assert.ok(replay.gate.reasons.includes('timeline_missing'))
  assert.ok(replay.gate.reasons.some((reason) => reason.startsWith('setup_failure_incomplete:')))
  assert.equal(replay.checks.clientClosedTotal, true)
  assert.equal(replay.checks.clientClosedUnclassified, true)
  assert.equal(replay.checks.declaredCounts, true)

  const first = projection.clientClosed.rows[0]
  const nearbyWindow = classifyClientClosed(first, {
    timeline: [], lifecycleEvents: [], faultWindows: [projection.faultWindows],
    runId: 'legacy-' + projection.source.revision.slice(0, 12), deploymentSha: projection.source.revision,
  })
  assert.equal(nearbyWindow.classification, 'unclassified')
  assert.equal(nearbyWindow.matchedBy, null)
  assert.equal(nearbyWindow.matchedTimelineId, null)
  assert.equal(nearbyWindow.reason, 'missing_correlation')
})

test('a complete synthetic event fixture passes attribution while timeout setupFailure remains verifiable', () => {
  let wall = Date.parse('2026-12-18T00:00:00.000Z')
  let perf = 0
  const clock = { now: () => perf, isoNow: () => new Date(wall).toISOString() }
  const advance = (ms = 10) => { perf += ms; wall += ms }
  const timeline = createTimeline({ runId: RUN, deploymentSha: SHA, clock })
  advance()
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  advance()
  timeline.append({
    phase: 'startup', event: 'replica_ready', initiator: 'harness', intent: 'setup',
    actionId: 'start-gateway-0-1', replicaId: 'gateway-0', instanceId: 'gateway-0:one',
    revision: SHA, role: 'gateway',
  })
  advance()
  timeline.append({ phase: 'socket_setup', event: 'phase_changed', initiator: 'harness', intent: 'setup' })
  advance()
  const teardown = timeline.append({
    phase: 'teardown', event: 'teardown_started', initiator: 'harness', intent: 'teardown',
    actionId: 'teardown-clients-1',
  })
  advance()
  const close = timeline.append({
    phase: 'teardown', event: 'client_closed', initiator: 'harness', intent: 'teardown',
    actionId: 'teardown-clients-1', connectionId: 'conn-1', clientId: 1, roomId: 'fixture-room-1',
    replicaId: 'gateway-0', instanceId: 'gateway-0:one', revision: SHA, causeTimelineId: teardown.timelineId,
  })
  const normal = summarizeAttribution({
    timeline: timeline.list(), lifecycleEvents: [],
    clientClosed: [{
      timelineId: close.timelineId, connectionId: 'conn-1', clientId: 1, roomId: 'fixture-room-1',
      replicaId: 'gateway-0', instanceId: 'gateway-0:one', revision: SHA, actionId: 'teardown-clients-1',
    }],
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(attributionGate(normal).status, 'passed')
  assert.equal(normal.clientClosed.classifiedCounts.teardown, 1)

  advance()
  const timeoutError = new DOMException('timeout raw message', 'TimeoutError')
  const draft = sanitizeSetupFailure(timeoutError, {
    stage: 'traffic', phase: 'paced', initiator: 'timeout', intent: 'timeout', cleanup: 'pending',
  })
  const failureEvent = timeline.append({
    phase: 'paced', event: 'setup_failure', initiator: draft.initiator, intent: draft.intent,
    stage: draft.stage, code: draft.code, name: draft.name, causeCode: draft.causeCode, cleanup: draft.cleanup,
  })
  const setupFailure = sanitizeSetupFailure(timeoutError, {
    stage: 'traffic', phase: draft.phase, initiator: draft.initiator, intent: draft.intent,
    at: failureEvent.at, timelineId: failureEvent.timelineId, cleanup: 'pending',
  })
  assert.equal(validateSetupFailure(setupFailure, {
    timeline: timeline.list(), runId: RUN, deploymentSha: SHA,
  }).complete, true)
  const failed = summarizeAttribution({
    timeline: timeline.list(), clientClosed: [{ timelineId: close.timelineId }], setupFailure,
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(attributionGate(failed).status, 'passed')
})
