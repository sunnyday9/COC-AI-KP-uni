import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createPacedRoomSelector, measureOffers, measurePacedActionSubmissions, measureSubmissions,
  occupancy, pacedActionFailureCounts, referenceScorecard, summarizeClientWave, summarizeOccupancy,
} from './workload.mjs'

const OPEN = 1
const formats = ['txt', 'docx', 'pdf']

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
    scope: { pacedReadyReplicas: { gateways: 6, roomWorkers: 5, preparationWorkers: 2 } },
  }
}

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
