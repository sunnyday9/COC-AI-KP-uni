import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createPacedRoomSelector, measureOffers, measurePacedActionSubmissions, measureSubmissions,
  occupancy, pacedActionFailureCounts, referenceScorecard, summarizeClientWave, summarizeOccupancy,
  telemetryScorecard,
} from './workload.mjs'
import { TelemetryCollector } from './telemetry.mjs'
import { createTimeline } from './timeline.mjs'
import { summarizeAttribution } from './diagnostics.mjs'

const OPEN = 1
const formats = ['txt', 'docx', 'pdf']
const attributionRunId = 'workload-reference-fixture'
const attributionSha = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'
let passingAttribution

function passingDiagnostics() {
  if (!passingAttribution) {
    const timeline = createTimeline({
      runId: attributionRunId, deploymentSha: attributionSha,
      clock: { now: () => 0, isoNow: () => '2026-12-18T00:00:00.000Z' },
    })
    timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
    passingAttribution = summarizeAttribution({
      timeline: timeline.list(), runId: attributionRunId, deploymentSha: attributionSha,
    })
  }
  return passingAttribution
}

function referenceEvidence() {
  const clients = Array.from({ length: 5000 }, (_, index) => {
    const id = index + 1
    const multiGuest = id > 2500 && id <= 4500
    return {
      room: id <= 2500 ? id : multiGuest ? id - 2500 : null,
      gateway: multiGuest ? (id - 2500) % 6 : index % 6,
      socket: { readyState: OPEN, roomVerified: true, roomPhase: 'playing' },
    }
  })
  const initial = { ...occupancy(clients, 6, OPEN), matchesPlannedGateways: true }
  return {
    clients,
    formats,
    preparedByFormat: { txt: 40, docx: 40, pdf: 40 },
    actual: {
      metadataRows: 3_000_000, catalogOwners: 5000, largestLibrary: 250_000, warmupMs: 300_000,
      pacedMs: 1_800_000, pacedActions: 180_000, pacedImports: 60, burstImports: 20,
      burstActions: 500, reconnectClients: 1000, pacedActionOffersPerSecond: 100, pacedImportOffersPerMinute: 2,
    },
    submissions: {
      pacedActions: { withinWindow: 180_000, attemptedPerSecond: 100, minimumPerSecond: 100, longestGapMs: 10 },
      pacedImports: { withinWindow: 60, attemptedPerSecond: 2 / 60 },
      burstActions: { withinWindow: 500 },
      burstImports: { withinWindow: 20 },
    },
    initial,
    pacedStart: initial,
    samples: [initial],
    scope: {
      runId: attributionRunId, deploymentSha: attributionSha,
      pacedReadyReplicas: { gateways: 6, roomWorkers: 5, preparationWorkers: 2 },
    },
    diagnostics: passingDiagnostics(),
  }
}

test('reference workload attribution ignores caller overrides and requires bound diagnostics', () => {
  const evidence = referenceEvidence()
  const withoutDiagnostics = referenceScorecard({ ...evidence, diagnostics: undefined }).referenceWorkload
  assert.equal(withoutDiagnostics.attribution.status, 'unmeasured')
  assert.deepEqual(withoutDiagnostics.attribution.reasons, ['diagnostics_missing'])
  assert.equal(withoutDiagnostics.status, 'unmeasured')

  const overrideWithoutDiagnostics = referenceScorecard({
    ...evidence, diagnostics: undefined, attribution: { status: 'passed' },
  }).referenceWorkload
  assert.equal(overrideWithoutDiagnostics.attribution.status, 'unmeasured')
  assert.deepEqual(overrideWithoutDiagnostics.attribution.reasons, ['diagnostics_missing'])

  const timeline = createTimeline({
    runId: attributionRunId, deploymentSha: attributionSha,
    clock: { now: () => 0, isoNow: () => '2026-12-18T00:00:00.000Z' },
  })
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const unclassifiedDiagnostics = summarizeAttribution({
    timeline: timeline.list(), clientClosed: [{ timestamp: '2026-12-18T00:00:00.000Z' }],
    runId: attributionRunId, deploymentSha: attributionSha,
  })
  const withUnclassified = referenceScorecard({
    ...evidence, diagnostics: unclassifiedDiagnostics,
    attribution: { status: 'passed', observed: { clientClosedUnclassified: 0 } },
  })
  assert.equal(withUnclassified.referenceWorkload.attribution.status, 'missed')
  assert.deepEqual(withUnclassified.referenceWorkload.attribution.misses, ['client_closed_unclassified:1'])
  assert.equal(withUnclassified.referenceWorkload.status, 'missed')
  assert.equal(withUnclassified.referenceAcceptance.status, 'unmeasured')

  const missingScope = referenceScorecard({
    ...evidence, scope: { pacedReadyReplicas: evidence.scope.pacedReadyReplicas },
  }).referenceWorkload
  assert.equal(missingScope.attribution.status, 'unmeasured')
  assert.deepEqual(missingScope.attribution.reasons, ['attribution_binding_missing'])
  assert.equal(missingScope.status, 'unmeasured')

  const foreignRunTimeline = createTimeline({
    runId: 'foreign-reference-run', deploymentSha: attributionSha,
    clock: { now: () => 0, isoNow: () => '2026-12-18T00:00:00.000Z' },
  })
  foreignRunTimeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const foreignRunDiagnostics = summarizeAttribution({
    timeline: foreignRunTimeline.list(), clientClosed: [],
    runId: 'foreign-reference-run', deploymentSha: attributionSha,
  })
  const withForeignRun = referenceScorecard({ ...evidence, diagnostics: foreignRunDiagnostics }).referenceWorkload
  assert.equal(withForeignRun.attribution.status, 'unmeasured')
  assert.deepEqual(withForeignRun.attribution.reasons, ['attribution_binding_mismatch'])
  assert.equal(withForeignRun.status, 'unmeasured')

  const foreignSha = 'f'.repeat(40)
  const foreignShaTimeline = createTimeline({
    runId: attributionRunId, deploymentSha: foreignSha,
    clock: { now: () => 0, isoNow: () => '2026-12-18T00:00:00.000Z' },
  })
  foreignShaTimeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const foreignShaDiagnostics = summarizeAttribution({
    timeline: foreignShaTimeline.list(), clientClosed: [],
    runId: attributionRunId, deploymentSha: foreignSha,
  })
  const withForeignSha = referenceScorecard({ ...evidence, diagnostics: foreignShaDiagnostics }).referenceWorkload
  assert.equal(withForeignSha.attribution.status, 'unmeasured')
  assert.deepEqual(withForeignSha.attribution.reasons, ['attribution_binding_mismatch'])
  assert.equal(withForeignSha.status, 'unmeasured')

  const incompleteSetup = summarizeAttribution({
    timeline: timeline.list(), setupFailure: { stage: 'traffic', code: 'Error' },
    runId: attributionRunId, deploymentSha: attributionSha,
  })
  const withIncompleteSetup = referenceScorecard({ ...evidence, diagnostics: incompleteSetup })
  assert.equal(withIncompleteSetup.referenceWorkload.attribution.status, 'unmeasured')
  assert.ok(withIncompleteSetup.referenceWorkload.attribution.reasons.some((reason) =>
    reason.startsWith('setup_failure_incomplete:')))
  assert.equal(withIncompleteSetup.referenceWorkload.status, 'unmeasured')
  assert.equal(withIncompleteSetup.referenceAcceptance.status, 'unmeasured')
})

test('the observed reference workload can pass while deployment acceptance remains unmeasured', () => {
  const evidence = referenceEvidence()
  const recovery = structuredClone(evidence.initial)
  recovery.openSockets = 4300
  recovery.playingRooms = 2300
  recovery.gateways[1].rooms = 1010
  evidence.samples.push(recovery)
  const { referenceWorkload, referenceAcceptance } = referenceScorecard(evidence)
  assert.deepEqual(evidence.initial.gateways.map((gateway) => gateway.rooms), [750, 751, 751, 750, 749, 749])
  assert.equal(referenceWorkload.sampledConfirmedSubscriptionCap.observedPeak, 1010)
  assert.equal(referenceWorkload.sustainedOccupancy.status, 'unmeasured')
  assert.equal(referenceWorkload.status, 'passed')
  assert.equal(referenceAcceptance.status, 'unmeasured')
})

test('open sockets without verified playing rooms cannot fill the reference workload', () => {
  const evidence = referenceEvidence()
  evidence.preparedByFormat = { txt: 80, docx: 39, pdf: 1 }
  evidence.actual.pacedMs = 60_000
  evidence.clients[0].socket.roomVerified = false
  evidence.clients[2501].gateway = 1
  evidence.clients[2000].socket.roomPhase = 'lobby'
  evidence.initial = { ...occupancy(evidence.clients, 6, OPEN), matchesPlannedGateways: false }
  const { referenceWorkload, referenceAcceptance } = referenceScorecard(evidence)
  assert.equal(referenceWorkload.initialOccupancy.openSockets.status, 'passed')
  assert.equal(referenceWorkload.initialOccupancy.playingRooms.observed, 2499)
  assert.equal(referenceWorkload.initialOccupancy.fullMultiplayerRooms.observed, 1999)
  assert.equal(referenceWorkload.initialOccupancy.crossGatewayMultiplayerRooms.observed, 1998)
  assert.equal(referenceWorkload.initialPlacement.status, 'missed')
  assert.equal(referenceWorkload.prepared.docx.status, 'missed')
  assert.equal(referenceWorkload.prepared.pdf.status, 'missed')
  assert.equal(referenceWorkload.counts.pacedMs.status, 'missed')
  assert.equal(referenceWorkload.status, 'missed')
  assert.equal(referenceAcceptance.status, 'unmeasured')
})

test('the occupancy summary and paced scorecard report the same reference targets', () => {
  const evidence = referenceEvidence()
  const sample = { ...evidence.initial, phase: 'paced', t: 0 }
  const socketShortfall = { ...sample, openSockets: 4999, t: 1000 }
  const roomShortfall = { ...sample, playingRooms: 2499, t: 2000 }
  const samples = [sample, socketShortfall, roomShortfall]
  const summary = summarizeOccupancy(samples)
  const { referenceWorkload } = referenceScorecard({ ...evidence, pacedStart: sample, samples })
  const { pacedStartOccupancy, pacedRates, submitted } = referenceWorkload

  assert.equal(summary.paced.samplesWithReferenceSocketAndRoomCounts, 1)
  assert.equal(summary.warmup.samplesWithReferenceSocketAndRoomCounts, 0)
  assert.deepEqual(summary.paced.openSockets, { min: 4999, max: 5000 })
  assert.deepEqual(summary.paced.playingRooms, { min: 2499, max: 2500 })
  assert.equal(pacedStartOccupancy.openSockets.target, 5000)
  assert.equal(pacedStartOccupancy.playingRooms.target, 2500)
  assert.equal(pacedRates.actionOffersPerSecond.target, 100)
  assert.equal(submitted.pacedActionsPerSecond.target, 100)
  assert.equal(pacedRates.importOffersPerMinute.target, 2)
  assert.equal(submitted.pacedImportsPerMinute.target, 2)
})

test('an aborted run cannot earn a reference workload pass', () => {
  const evidence = referenceEvidence()
  const { referenceWorkload } = referenceScorecard({ ...evidence, setupFailure: { stage: 'reconcile' } })
  assert.equal(referenceWorkload.status, 'unmeasured')
})

test('longer low-rate traffic and late burst offers miss the reference offer rates and counts', () => {
  const evidence = referenceEvidence()
  const slowPacedActions = measureOffers(Array.from({ length: 180_000 }, (_, index) => index * 40), 0, 7_200_000)
  const slowPacedImports = measureOffers(Array.from({ length: 60 }, (_, index) => index * 120_000), 0, 7_200_000)
  const lateBurst = measureOffers([...Array.from({ length: 499 }, (_, index) => 20_000 + index * 2), 21_001], 20_000, 1000)
  Object.assign(evidence.actual, {
    pacedMs: 7_200_000,
    pacedActions: slowPacedActions.withinWindow,
    pacedImports: slowPacedImports.withinWindow,
    pacedActionOffersPerSecond: slowPacedActions.offeredPerSecond,
    pacedImportOffersPerMinute: slowPacedImports.offeredPerSecond * 60,
    burstActions: lateBurst.withinWindow,
  })
  const { referenceWorkload } = referenceScorecard(evidence)
  assert.equal(referenceWorkload.counts.pacedActions.status, 'passed')
  assert.equal(referenceWorkload.pacedRates.actionOffersPerSecond.observed, 25)
  assert.equal(referenceWorkload.pacedRates.actionOffersPerSecond.status, 'missed')
  assert.equal(referenceWorkload.pacedRates.importOffersPerMinute.status, 'missed')
  assert.equal(lateBurst.offerSpanMs, 1001)
  assert.equal(referenceWorkload.counts.burstActions.observed, 499)
  assert.equal(referenceWorkload.status, 'missed')
})

test('reference workload requires preparation readiness when paced traffic starts', () => {
  const evidence = referenceEvidence()
  evidence.scope.pacedReadyReplicas.preparationWorkers = 1
  const { referenceWorkload } = referenceScorecard(evidence)
  assert.equal(referenceWorkload.pacedReadyReplicas.preparationWorkers.status, 'missed')
  assert.equal(referenceWorkload.status, 'missed')
})

test('intent without dispatch cannot fill the reference burst and import workload', () => {
  const evidence = referenceEvidence()
  const start = 20_000
  const burstIntents = Array.from({ length: 500 }, (_, index) => start + index * 2)
  const burstDispatches = [...burstIntents.slice(0, 498), undefined, start + 1001]
  evidence.submissions.burstActions = measureSubmissions(burstDispatches, start, 1000)
  evidence.submissions.burstImports = measureSubmissions(Array(20).fill(undefined), start, 60_000)
  const { referenceWorkload } = referenceScorecard(evidence)
  assert.equal(measureOffers(burstIntents, start, 1000).withinWindow, 500)
  assert.equal(referenceWorkload.counts.burstActions.status, 'passed')
  assert.equal(referenceWorkload.submitted.burstActions.observed, 498)
  assert.equal(evidence.submissions.burstActions.attempted, 499)
  assert.equal(evidence.submissions.burstActions.attemptSpanMs, 1001)
  assert.equal(referenceWorkload.submitted.burstImports.observed, 0)
  assert.equal(referenceWorkload.status, 'missed')
})

test('one thousand failed reconnect attempts miss the reference reconnect count', () => {
  const evidence = referenceEvidence()
  const targets = Array.from({ length: 1000 }, (_, index) => index + 1)
  const attempts = targets.map((clientId) => ({ phase: 'client_wave', clientId, failure: 'join_timeout' }))
  const wave = summarizeClientWave(targets, attempts)
  evidence.actual.reconnectClients = wave.verifiedResumed
  const { referenceWorkload } = referenceScorecard(evidence)

  assert.deepEqual(wave, { targeted: 1000, attempted: 1000, verifiedResumed: 0, verifiedResumedWithin30s: 0 })
  assert.deepEqual(referenceWorkload.counts.reconnectClients, { target: 1000, observed: 0, status: 'missed' })
  assert.equal(referenceWorkload.status, 'missed')
})

test('the reconnect wave counts a target once across retries and verified room responses', () => {
  const wave = summarizeClientWave([1, 2, 3, 4], [
    { phase: 'client_wave', clientId: 1, failure: 'join_timeout' },
    { phase: 'client_wave', clientId: 1, type: 'room:state', ms: 30_000 },
    { phase: 'client_wave', clientId: 1, type: 'room:sync:done', ms: 500 },
    { phase: 'client_wave', clientId: 2, type: 'room:sync:done', ms: 30_001 },
    { phase: 'client_wave', clientId: 3, type: 'idle', ms: 100 },
    { phase: 'gateway_restart', clientId: 4, type: 'room:state', ms: 100 },
    { phase: 'client_wave', clientId: 5, type: 'room:state', ms: 100 },
  ])

  assert.deepEqual(wave, { targeted: 4, attempted: 3, verifiedResumed: 2, verifiedResumedWithin30s: 1 })
})

test('one thousand verified room resumes meet the reference count independently of recovery time', () => {
  const evidence = referenceEvidence()
  const targets = Array.from({ length: 1000 }, (_, index) => index + 1)
  const attempts = targets.map((clientId) => ({
    phase: 'client_wave', clientId,
    type: clientId % 2 ? 'room:state' : 'room:sync:done',
    ms: clientId <= 980 ? 2500 : 31_000,
  }))
  const wave = summarizeClientWave(targets, attempts)
  evidence.actual.reconnectClients = wave.verifiedResumed
  const { referenceWorkload } = referenceScorecard(evidence)

  assert.deepEqual(wave, { targeted: 1000, attempted: 1000, verifiedResumed: 1000, verifiedResumedWithin30s: 980 })
  assert.deepEqual(referenceWorkload.counts.reconnectClients, { target: 1000, observed: 1000, status: 'passed' })
  assert.equal(referenceWorkload.status, 'passed')
})

test('a planned disconnect shifts only its scheduled actions to verified playing rooms', () => {
  const ready = { readyState: OPEN, roomVerified: true, roomPhase: 'playing' }
  const disconnected = { id: 1, plannedReconnect: 'client_wave', socket: { readyState: 3 } }
  const unexpected = { id: 2, socket: { readyState: 3 } }
  const joining = { id: 3, socket: { readyState: OPEN } }
  const draining = { id: 4, socket: { ...ready, gatewayFailure: true } }
  const first = { id: 5, socket: { ...ready } }
  const second = { id: 6, socket: { ...ready } }
  const owners = [disconnected, unexpected, joining, draining, first, second]
  const choose = createPacedRoomSelector(owners, 0, OPEN)

  assert.deepEqual(choose(0), { preferred: disconnected, owner: first, disruption: 'client_wave' })
  assert.deepEqual(choose(6), { preferred: disconnected, owner: second, disruption: 'client_wave' })
  assert.deepEqual(choose(1), { preferred: unexpected, owner: unexpected })
  first.socket.readyState = second.socket.readyState = 3
  assert.deepEqual(choose(3), { preferred: draining, disruption: 'gateway_restart' })
  delete disconnected.plannedReconnect
  disconnected.socket = ready
  assert.deepEqual(choose(12), { preferred: disconnected, owner: disconnected })
})

test('reports paced dispatches and planned disruption gaps independently of service replies', () => {
  const rows = [
    { scheduledAt: 0, firstDispatchAt: 1, plannedDisruption: 'client_wave', replies: [{ code: 'storage_unavailable' }] },
    { scheduledAt: 500, plannedDisruption: 'gateway_restart' },
    { scheduledAt: 1000 },
    { scheduledAt: 1500, firstDispatchAt: 2001 },
  ]
  const { submissions, plannedDisruptions } = measurePacedActionSubmissions(rows, 0, 2000)
  assert.equal(submissions.attempted, 2)
  assert.equal(submissions.withinWindow, 1)
  assert.equal(submissions.minimumPerSecond, 0)
  assert.equal(submissions.longestGapMs, 1999)
  assert.deepEqual(plannedDisruptions, { affectedOffers: 2, reassignedWithinWindow: 1, gaps: 1 })
})

test('reference workload misses a genuine send shortfall and a catch-up burst', () => {
  const evidence = referenceEvidence()
  const duration = 1_800_000
  const rows = Array.from({ length: 180_000 }, (_, index) => ({
    scheduledAt: index * 10,
    firstDispatchAt: index > 0 && index < 100 ? 1000 : index * 10,
  }))
  evidence.submissions.pacedActions = measurePacedActionSubmissions(rows, 0, duration).submissions

  const uneven = referenceScorecard(evidence).referenceWorkload
  assert.equal(uneven.submitted.pacedActions.status, 'passed')
  assert.equal(uneven.submitted.pacedActionsPerSecond.status, 'passed')
  assert.deepEqual(uneven.submitted.pacedActionsPerObservedSecond, { target: 90, observed: 1, status: 'missed' })
  assert.equal(uneven.status, 'missed')

  for (const row of rows) row.firstDispatchAt = row.scheduledAt
  rows[0].firstDispatchAt = undefined
  evidence.submissions.pacedActions = measurePacedActionSubmissions(rows, 0, duration).submissions
  const underDriven = referenceScorecard(evidence).referenceWorkload
  assert.deepEqual(underDriven.submitted.pacedActions, { target: 180_000, observed: 179_999, status: 'missed' })
  assert.equal(underDriven.submitted.pacedActionsPerObservedSecond.status, 'passed')
  assert.equal(underDriven.status, 'missed')
})

test('a silent gap across second boundaries misses the reference despite full counts in each second', () => {
  const evidence = referenceEvidence()
  const rows = Array.from({ length: 180_000 }, (_, index) => {
    const second = Math.floor(index / 100)
    return { firstDispatchAt: second * 1000 + (second % 2 ? 999 : 0) }
  })
  evidence.submissions.pacedActions = measurePacedActionSubmissions(rows, 0, 1_800_000).submissions
  const { referenceWorkload } = referenceScorecard(evidence)
  assert.equal(referenceWorkload.submitted.pacedActions.status, 'passed')
  assert.equal(referenceWorkload.submitted.pacedActionsPerObservedSecond.status, 'passed')
  assert.deepEqual(referenceWorkload.submitted.pacedActionSendGapMs, { target: 1000, observed: 1999, status: 'missed' })
  assert.equal(referenceWorkload.status, 'missed')
})

test('application failures include attempted service errors and unexpected gaps, with planned no-send gaps tracked separately', () => {
  const failures = pacedActionFailureCounts([
    { plannedDisruption: 'gateway_restart', sent: false },
    { plannedDisruption: 'client_wave', sent: true, replies: [{ code: 'storage_unavailable' }] },
    { sent: false },
    { sent: true, turn: 250 },
  ])
  assert.deepEqual(failures, { offered: 3, failed: 2 })
})

const telemetryRun = attributionRunId
const telemetrySha = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'
const telemetryStart = Date.parse('2026-12-18T00:00:00.000Z')
const telemetryAt = (seconds) => new Date(telemetryStart + seconds * 1000).toISOString()
const telemetryPhaseTimes = {
  setup: [5],
  warmup: [10, 15, 20, 25, 30, 35, 40],
  paced: [40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100],
  recovery: [100, 105, 110, 115, 120, 125, 130],
}

function completeTelemetrySummary({ modify = (sample) => sample } = {}) {
  const collector = new TelemetryCollector({
    runId: telemetryRun, deploymentSha: telemetrySha, startedAt: telemetryAt(0),
    maxSampleGapMs: 5000, minSustainedGrowthMs: 3000,
    expectedReplicas: [
      {
        replicaId: 'gateway-1', instanceId: 'gateway-1-instance-0', role: 'gateway',
        revision: telemetrySha, memoryBytes: 1000, cpuMillis: 2000,
      },
      {
        replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0', role: 'room-worker',
        revision: telemetrySha, memoryBytes: 2000, cpuMillis: 4000,
      },
    ],
  })
  collector.beginPhase('setup', telemetryAt(0))
  collector.beginPhase('warmup', telemetryAt(10))
  collector.beginPhase('paced', telemetryAt(40))
  collector.beginPhase('recovery', telemetryAt(100))
  collector.endPhase(telemetryAt(130))
  collector.recordReplacement({
    actionId: 'gateway-replace-1', runId: telemetryRun, deploymentSha: telemetrySha,
    operation: 'drain-replace', role: 'gateway', replicaId: 'gateway-1',
    previousInstanceId: 'gateway-1-instance-0', nextInstanceId: 'gateway-1-instance-1',
    previousRevision: telemetrySha, nextRevision: telemetrySha,
    requestedAt: telemetryAt(58), exitedAt: telemetryAt(60), readyAt: telemetryAt(65),
    outcome: 'succeeded',
  })
  const ingest = (sample) => {
    const changed = modify(sample)
    if (changed) collector.ingest(changed)
  }
  for (const phase of ['setup', 'warmup', 'paced', 'recovery']) {
    for (const seconds of telemetryPhaseTimes[phase]) {
      for (const [replicaId, role, memoryBytes, instanceId] of [
        ['gateway-1', 'gateway', 1000, 'gateway-1-instance-0'],
        ['room-worker-1', 'room-worker', 2000, 'room-worker-1-instance-0'],
      ]) {
        ingest({
          runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
          source: 'process', role, replicaId,
          instanceId: replicaId === 'gateway-1' && seconds >= 65 ? 'gateway-1-instance-1' : instanceId,
          revision: telemetrySha, rssBytes: 500, memoryLimitBytes: memoryBytes,
          eventLoopP99Ms: 10, cpuUtilization: 0.25, restartCount: 0, oomKilled: false,
          ...(role === 'room-worker' ? { keeper: { active: 1, pending: 0, queue: {} }, queueOldestMs: 0 } : {}),
        })
      }
      ingest({
        runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
        source: 'postgres', role: 'postgres', replicaId: 'postgres-primary',
        connections: 10, serverConnections: 12, maxConnections: 160, lockWaits: 0, ioWaits: 0,
        pendingCommands: 0, pendingRooms: 0, pendingImports: 0, oldestRegularCommandMs: 0, oldestImportMs: 0,
        queryLatencyMs: 100, hostCpuPercent: 20, hostIoWaitPercent: 1, hostStorageLatencyMs: 2,
      })
      ingest({
        runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
        source: 'object-storage', role: 'object-storage', replicaId: 'object-storage',
        kind: 'probe', probeId: 'probe-' + phase + '-' + seconds,
        putMs: 4, headMs: 2, getMs: 3, deleteMs: 1, bytes: 32, readbackVerified: true, cleaned: true,
      })
      ingest({
        runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
        source: 'object-storage', role: 'object-storage', replicaId: 'object-storage',
        kind: 'operation', operation: 'put', operationId: 'put-' + phase + '-' + seconds,
        latencyMs: 5, bytes: 32, verified: true,
      })
      ingest({
        runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
        source: 'object-storage', role: 'object-storage', replicaId: 'object-storage',
        kind: 'operation', operation: 'get', operationId: 'get-' + phase + '-' + seconds,
        latencyMs: 4, bytes: 32, verified: true,
      })
      ingest({
        runId: telemetryRun, deploymentSha: telemetrySha, at: telemetryAt(seconds), phase,
        source: 'generator', role: 'generator', replicaId: 'generator',
        rssBytes: 300, eventLoopP99Ms: 10, cpuUtilization: 0.5,
      })
    }
  }
  collector.recordGeneratorRates({ phase: 'paced', offeredPerSecond: 100, achievedPerSecond: 95 })
  return collector.summarize()
}

test('telemetry checks are additive and keep deployment acceptance unmeasured', () => {
  const evidence = referenceEvidence()
  const missing = telemetryScorecard(undefined)
  assert.equal(missing.status, 'unmeasured')
  assert.equal(missing.saturation.status, 'unmeasured')

  const withoutTelemetry = referenceScorecard(evidence).referenceWorkload
  assert.equal(withoutTelemetry.status, 'passed')
  assert.equal(withoutTelemetry.saturation.status, 'unmeasured')
  assert.equal(withoutTelemetry.telemetry.status, 'unmeasured')

  const complete = completeTelemetrySummary()
  assert.equal(telemetryScorecard(complete).status, 'passed')
  const withTelemetry = referenceScorecard({ ...evidence, telemetry: complete })
  assert.equal(withTelemetry.referenceWorkload.status, 'passed')
  assert.equal(withTelemetry.referenceWorkload.saturation.status, 'passed')
  assert.equal(withTelemetry.referenceWorkload.telemetry.status, 'passed')
  assert.equal(withTelemetry.referenceAcceptance.status, 'unmeasured')

  const oom = completeTelemetrySummary({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === telemetryAt(20) ? { ...sample, oomKilled: true } : sample,
  })
  const withOom = referenceScorecard({ ...evidence, telemetry: oom })
  assert.equal(withOom.referenceWorkload.saturation.status, 'missed')
  assert.equal(withOom.referenceWorkload.telemetry.status, 'missed')
  assert.equal(withOom.referenceAcceptance.status, 'unmeasured')
})

test('telemetry scorecard keeps missing sources and phases unmeasured', () => {
  const complete = completeTelemetrySummary()
  const noGenerator = completeTelemetrySummary({
    modify: (sample) => sample.source === 'generator' ? null : sample,
  })
  const checks = telemetryScorecard(noGenerator)
  assert.equal(checks.generator.status, 'unmeasured')
  assert.equal(checks.status, 'unmeasured')

  const missingHost = completeTelemetrySummary({
    modify: (sample) => {
      if (sample.source !== 'postgres') return sample
      const { hostStorageLatencyMs, ...rest } = sample
      return rest
    },
  })
  const hostChecks = telemetryScorecard(missingHost)
  assert.equal(hostChecks.postgresHost.status, 'unmeasured')
  assert.ok(hostChecks.postgresHost.reasons.some((reason) => reason.includes('hostStorageLatencyMs')))
  assert.equal(hostChecks.status, 'unmeasured')
  assert.equal(telemetryScorecard(complete).generator.status, 'passed')
})

function completeGatewayOccupancyTelemetry() {
  return {
    schemaVersion: 1, runId: telemetryRun, deploymentSha: telemetrySha,
    samples: ['gateway-1', 'gateway-2'].flatMap((replicaId) =>
      ['warmup', 'paced', 'recovery'].map((phase, index) => ({
        replicaId, instanceId: `${replicaId}-instance-0`, revision: telemetrySha, phase,
        at: telemetryAt([15, 55, 115][index]), openSockets: 2, roomSubscriptions: 2,
      }))),
  }
}

function gatewayOccupancyReferenceArgs() {
  const evidence = referenceEvidence()
  return {
    ...evidence,
    scope: {
      ...evidence.scope,
      gatewayReplicaIds: ['gateway-1', 'gateway-2'],
      requiredCrossGatewayMultiplayerRooms: 2,
    },
    samples: [{
      crossGatewayMultiplayerRooms: 2,
      gateways: [
        { gateway: 'gateway-1', rooms: 2, sockets: 2 },
        { gateway: 'gateway-2', rooms: 2, sockets: 2 },
      ],
    }],
    telemetry: completeTelemetrySummary(),
    gatewayTelemetry: completeGatewayOccupancyTelemetry(),
  }
}

test('finding #9 rejects foreign or unbound telemetry and occupancy scopes', () => {
  const args = gatewayOccupancyReferenceArgs()

  const foreignRunTelemetry = { ...args.telemetry, runId: 'foreign-run' }
  const foreignRunCheck = telemetryScorecard(foreignRunTelemetry, { scope: args.scope })
  assert.equal(foreignRunCheck.status, 'unmeasured')
  assert.ok(foreignRunCheck.saturation.reasons.includes('telemetry_run_mismatch'))
  assert.ok(foreignRunCheck.replacements.reasons.includes('telemetry_run_mismatch'))
  const foreignRunReference = referenceScorecard({ ...args, telemetry: foreignRunTelemetry })
  assert.equal(foreignRunReference.referenceWorkload.telemetry.status, 'unmeasured')
  assert.equal(foreignRunReference.referenceWorkload.saturation.status, 'unmeasured')
  assert.equal(foreignRunReference.referenceAcceptance.status, 'unmeasured')

  const wrongShaTelemetry = { ...args.telemetry, deploymentSha: 'e'.repeat(40) }
  const wrongShaCheck = telemetryScorecard(wrongShaTelemetry, { scope: args.scope })
  assert.equal(wrongShaCheck.status, 'unmeasured')
  assert.ok(wrongShaCheck.saturation.reasons.includes('telemetry_deployment_sha_mismatch'))

  const missingRunTelemetry = structuredClone(args.telemetry)
  delete missingRunTelemetry.runId
  const missingRunCheck = telemetryScorecard(missingRunTelemetry, { scope: args.scope })
  assert.equal(missingRunCheck.status, 'unmeasured')
  assert.ok(missingRunCheck.saturation.reasons.includes('telemetry_binding_missing'))

  const missingScopeRun = telemetryScorecard(args.telemetry, {
    scope: { ...args.scope, runId: undefined },
  })
  assert.equal(missingScopeRun.status, 'unmeasured')
  assert.ok(missingScopeRun.saturation.reasons.includes('telemetry_scope_binding_missing'))
  const missingScopeSha = telemetryScorecard(args.telemetry, {
    scope: { ...args.scope, deploymentSha: undefined },
  })
  assert.equal(missingScopeSha.status, 'unmeasured')
  assert.ok(missingScopeSha.saturation.reasons.includes('telemetry_scope_binding_missing'))

  const foreignGatewayRun = referenceScorecard({
    ...args,
    gatewayTelemetry: { ...args.gatewayTelemetry, runId: 'foreign-run' },
  }).referenceWorkload
  assert.equal(foreignGatewayRun.gatewayPlacement.status, 'unmeasured')
  assert.equal(foreignGatewayRun.gatewayPlacement.sampled.crossGatewayMultiplayerRooms.status, 'unmeasured')
  assert.equal(foreignGatewayRun.sustainedOccupancy.status, 'unmeasured')
  assert.equal(foreignGatewayRun.status, 'unmeasured')
  assert.ok(foreignGatewayRun.gatewayPlacement.sustained.reasons.includes('gateway_telemetry_run_mismatch'))

  const missingGatewayRunTelemetry = structuredClone(args.gatewayTelemetry)
  delete missingGatewayRunTelemetry.runId
  const missingGatewayRun = referenceScorecard({
    ...args, gatewayTelemetry: missingGatewayRunTelemetry,
  }).referenceWorkload
  assert.equal(missingGatewayRun.gatewayPlacement.status, 'unmeasured')
  assert.ok(missingGatewayRun.gatewayPlacement.sustained.reasons.includes('gateway_telemetry_run_missing'))

  const wrongGatewayShaTelemetry = structuredClone(args.gatewayTelemetry)
  wrongGatewayShaTelemetry.deploymentSha = 'e'.repeat(40)
  for (const sample of wrongGatewayShaTelemetry.samples) sample.revision = 'e'.repeat(40)
  const wrongGatewaySha = referenceScorecard({
    ...args, gatewayTelemetry: wrongGatewayShaTelemetry,
  }).referenceWorkload
  assert.equal(wrongGatewaySha.gatewayPlacement.status, 'unmeasured')
  assert.ok(wrongGatewaySha.gatewayPlacement.sustained.reasons.includes('gateway_telemetry_revision_mismatch'))

  const missingScopeBinding = referenceScorecard({
    ...args, scope: { ...args.scope, runId: undefined },
  })
  assert.equal(missingScopeBinding.referenceWorkload.gatewayPlacement.status, 'unmeasured')
  assert.ok(missingScopeBinding.referenceWorkload.gatewayPlacement.sustained.reasons
    .includes('gateway_scope_binding_missing'))
  assert.equal(missingScopeBinding.referenceWorkload.telemetry.status, 'unmeasured')
  assert.equal(missingScopeBinding.referenceAcceptance.status, 'unmeasured')
})

test('finding #9 accepts matching telemetry and occupancy bindings while acceptance stays unmeasured', () => {
  const args = gatewayOccupancyReferenceArgs()
  const telemetryCheck = telemetryScorecard(args.telemetry, { scope: args.scope })
  assert.equal(telemetryCheck.status, 'passed')
  assert.equal(telemetryCheck.saturation.status, 'passed')
  assert.equal(telemetryCheck.replacements.status, 'passed')

  const scored = referenceScorecard(args)
  assert.equal(scored.referenceWorkload.telemetry.status, 'passed')
  assert.equal(scored.referenceWorkload.saturation.status, 'passed')
  assert.equal(scored.referenceWorkload.gatewayPlacement.status, 'passed')
  assert.equal(scored.referenceWorkload.gatewayPlacement.sampled.crossGatewayMultiplayerRooms.status, 'passed')
  assert.equal(scored.referenceWorkload.sustainedOccupancy.status, 'passed')
  assert.equal(scored.referenceWorkload.attribution.status, 'passed')
  assert.equal(scored.referenceWorkload.status, 'passed')
  assert.equal(scored.referenceAcceptance.status, 'unmeasured')
})
