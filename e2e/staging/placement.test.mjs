import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  PlacementError, createGatewayPlacementPlanner, createGatewayResolver,
  recordGatewayConnection, validatePlacementPolicy,
} from './placement.mjs'
import { PreflightRunError, runStagingPreflight } from './preflight-runner.mjs'
import { gatewayOccupancyScorecard, occupancy } from './workload.mjs'

const SHA = 'a'.repeat(40)
const RUN = 'run-126'
const OPEN = 1

function gatewayReplica(index, overrides = {}) {
  return {
    replicaId: `gateway-${index}`,
    instanceId: `gateway-${index}-instance-1`,
    role: 'gateway',
    revision: SHA,
    origin: `https://gateway-${index}.staging.example.test`,
    ready: true,
    active: true,
    ...overrides,
  }
}

function assertPlacementError(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof PlacementError)
    assert.equal(error.code, code)
    return true
  })
}

test('resolves the connected origin to controller replica identity, never array index', () => {
  const replicas = [
    gatewayReplica(1),
    gatewayReplica(0, { instanceId: 'gateway-0-instance-7' }),
  ]
  const resolver = createGatewayResolver(replicas, { deploymentSha: SHA })
  assert.deepEqual(resolver.resolveOrigin('https://gateway-0.staging.example.test'), {
    status: 'resolved',
    origin: 'https://gateway-0.staging.example.test',
    replicaId: 'gateway-0',
    instanceId: 'gateway-0-instance-7',
    role: 'gateway',
    revision: SHA,
  })
  assert.equal(resolver.resolveOrigin('https://gateway-1.staging.example.test').replicaId, 'gateway-1')
  assert.equal(resolver.resolveOrigin('https://unknown.staging.example.test').code, 'ORIGIN_NOT_FOUND')
  assert.equal(resolver.resolveOrigin('https://gateway-0.staging.example.test/path').code, 'INVALID_ORIGIN')
  assert.equal(resolver.resolveReplica('gateway-0').instanceId, 'gateway-0-instance-7')
  assert.equal(resolver.resolveReplica('gateway-9').code, 'REPLICA_NOT_FOUND')
})

test('shared origins, duplicate identities, wrong revisions and inactive replicas fail closed', () => {
  const shared = createGatewayResolver([
    gatewayReplica(0, { origin: 'https://shared.staging.example.test' }),
    gatewayReplica(1, { origin: 'https://shared.staging.example.test' }),
  ], { deploymentSha: SHA })
  assert.equal(shared.resolveOrigin('https://shared.staging.example.test').code, 'ORIGIN_AMBIGUOUS')

  assertPlacementError(() => createGatewayResolver([
    gatewayReplica(0), gatewayReplica(0, { instanceId: 'gateway-0-instance-2' }),
  ], { deploymentSha: SHA }), 'DUPLICATE_REPLICA_ID')
  assertPlacementError(() => createGatewayResolver([
    gatewayReplica(0), gatewayReplica(1, { instanceId: 'gateway-0-instance-1' }),
  ], { deploymentSha: SHA }), 'DUPLICATE_INSTANCE_ID')
  assertPlacementError(() => createGatewayResolver([
    gatewayReplica(0, { revision: 'b'.repeat(40) }),
  ], { deploymentSha: SHA }), 'REVISION_MISMATCH')
  assertPlacementError(() => createGatewayResolver([
    gatewayReplica(0, { role: 'room-worker' }),
  ], { deploymentSha: SHA }), 'INVALID_ROLE')

  const inactive = createGatewayResolver([
    gatewayReplica(0, { active: false, ready: false }),
    gatewayReplica(1),
  ], { deploymentSha: SHA })
  assert.equal(inactive.resolveOrigin('https://gateway-0.staging.example.test').code, 'GATEWAY_NOT_READY')
  assert.equal(inactive.resolveReplica('gateway-0').code, 'GATEWAY_NOT_READY')
})

test('records connection identity only when the public origin resolves to the planned replica', () => {
  const resolver = createGatewayResolver([gatewayReplica(0), gatewayReplica(1)], { deploymentSha: SHA })
  const passed = recordGatewayConnection({
    origin: 'https://gateway-1.staging.example.test',
    resolver,
    plannedReplicaId: 'gateway-1',
    plannedInstanceId: 'gateway-1-instance-1',
    deploymentSha: SHA,
  })
  assert.equal(passed.status, 'passed')
  assert.equal(passed.replicaId, 'gateway-1')
  assert.equal(recordGatewayConnection({
    origin: 'https://gateway-1.staging.example.test', resolver, plannedReplicaId: 'gateway-0',
  }).code, 'UNEXPECTED_REPLICA')
  assert.equal(recordGatewayConnection({
    origin: 'https://gateway-1.staging.example.test', resolver, plannedInstanceId: 'gateway-1-instance-old',
  }).code, 'UNEXPECTED_INSTANCE')
  assert.equal(recordGatewayConnection({
    origin: 'https://missing.staging.example.test', resolver,
  }).status, 'unmeasured')
})

test('plans initial cross-gateway multiplayer placement and avoids draining and peer gateways', () => {
  const planner = createGatewayPlacementPlanner({
    gatewayIds: ['gateway-0', 'gateway-1', 'gateway-2'],
  })
  assert.equal(planner.planInitialPlacement({ clientId: 'owner-room-1', roomId: 'room-1' }).gateway, 'gateway-0')
  assert.equal(planner.planInitialPlacement({ clientId: 'member-room-1', roomId: 'room-1' }).gateway, 'gateway-1')
  const second = planner.planInitialPlacement({ clientId: 'owner-room-2', roomId: 'room-2' })
  assert.equal(second.gateway, 'gateway-2')
  assert.equal(planner.subscriptionCount('gateway-0'), 1)
  assert.equal(planner.subscriptionCount('gateway-1'), 1)

  planner.markDraining('gateway-1')
  const reconnect = planner.planReconnect({
    clientId: 'member-room-1',
    fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'],
    preferredGateways: ['gateway-0'],
  })
  assert.equal(reconnect.status, 'placed')
  assert.equal(reconnect.gateway, 'gateway-2')
  assert.equal(reconnect.constraintException, null)
  assert.ok(reconnect.rejected.some((entry) => entry.gateway === 'gateway-0' && entry.reason === 'PEER_GATEWAY_CONFLICT'))
  assert.ok(reconnect.rejected.some((entry) => entry.gateway === 'gateway-1' && entry.reason === 'GATEWAY_DRAINING'))
})

test('records same-gateway peer traffic during drain as an explicit constraint exception', () => {
  const planner = createGatewayPlacementPlanner({ gatewayIds: ['gateway-0', 'gateway-1'] })
  assert.equal(planner.planInitialPlacement({
    clientId: 'owner', roomId: 'room-x', preferredGateways: ['gateway-0'],
  }).gateway, 'gateway-0')
  assert.equal(planner.planInitialPlacement({ clientId: 'member', roomId: 'room-x' }).gateway, 'gateway-1')
  planner.markDraining('gateway-1')

  const unplaced = planner.planReconnect({
    clientId: 'member', roomId: 'room-x', fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'],
  })
  assert.equal(unplaced.status, 'unplaced')
  assert.equal(unplaced.code, 'NO_RECONNECT_GATEWAY')
  assert.ok(unplaced.rejected.some((entry) => entry.reason === 'PEER_GATEWAY_CONFLICT'))

  const degraded = planner.planReconnect({
    clientId: 'member', roomId: 'room-x', fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'], allowSameGatewayPeer: true,
  })
  assert.equal(degraded.status, 'placed')
  assert.equal(degraded.gateway, 'gateway-0')
  assert.equal(degraded.constraintException.code, 'SAME_GATEWAY_PEER_DURING_DRAIN')
  assert.deepEqual(degraded.constraintException.peerGateways, ['gateway-0'])
  assert.equal(planner.subscriptionCount('gateway-0'), 1)

  planner.markReady('gateway-1')
  const restored = planner.planReconnect({
    clientId: 'member', roomId: 'room-x', fromGateway: 'gateway-0', allowSameGatewayPeer: true,
  })
  assert.equal(restored.status, 'placed')
  assert.equal(restored.gateway, 'gateway-1')
  assert.equal(restored.constraintException, null)
  assert.equal(planner.subscriptionCount('gateway-0'), 1)
  assert.equal(planner.subscriptionCount('gateway-1'), 1)
  assert.equal(planner.snapshot().rooms.find((room) => room.roomId === 'room-x').members.length, 2)
})

test('same-gateway peer reconnect exception requires a verifiable active drain', () => {
  const outage = createGatewayPlacementPlanner({ gatewayIds: ['gateway-a', 'gateway-b'] })
  outage.planInitialPlacement({ clientId: 'owner', roomId: 'room-1' })
  outage.planInitialPlacement({ clientId: 'member', roomId: 'room-1' })
  outage.markUnavailable('gateway-b')
  const missing = outage.planReconnect({
    clientId: 'member', roomId: 'room-1', fromGateway: 'gateway-b', allowSameGatewayPeer: true,
  })
  assert.equal(missing.status, 'unplaced')
  assert.equal(missing.code, 'NO_RECONNECT_GATEWAY')
  assert.equal(missing.constraintException, undefined)
  assert.ok(missing.rejected.some((entry) =>
    entry.gateway === 'gateway-a' && entry.reason === 'PEER_GATEWAY_CONFLICT'))

  const capped = createGatewayPlacementPlanner({ gatewayIds: ['gateway-a', 'gateway-b'] })
  capped.planInitialPlacement({ clientId: 'owner', roomId: 'room-1', preferredGateways: ['gateway-a'] })
  capped.planInitialPlacement({ clientId: 'member', roomId: 'room-1', preferredGateways: ['gateway-b'] })
  capped.disconnectClient({ clientId: 'member', fromGateway: 'gateway-b' })
  for (let index = 0; index < 1024; index++) {
    const placed = capped.planInitialPlacement({
      clientId: `filler-${index}`, roomId: `filled-${index}`, preferredGateways: ['gateway-b'],
    })
    assert.equal(placed.status, 'placed')
  }
  assert.equal(capped.subscriptionCount('gateway-b'), 1024)
  const cappedResult = capped.planReconnect({
    clientId: 'member', roomId: 'room-1', fromGateway: 'gateway-b', allowSameGatewayPeer: true,
  })
  assert.equal(cappedResult.status, 'unplaced')
  assert.equal(cappedResult.code, 'NO_RECONNECT_GATEWAY')
  assert.equal(cappedResult.constraintException, undefined)
  assert.equal(capped.subscriptionCount('gateway-b'), 1024)
  assert.ok(cappedResult.rejected.some((entry) =>
    entry.gateway === 'gateway-b' && entry.reason === 'SUBSCRIPTION_CAP'))

  const notDraining = createGatewayPlacementPlanner({ gatewayIds: ['gateway-0', 'gateway-1'] })
  notDraining.planInitialPlacement({ clientId: 'owner', roomId: 'room-x', preferredGateways: ['gateway-0'] })
  notDraining.planInitialPlacement({ clientId: 'member', roomId: 'room-x', preferredGateways: ['gateway-1'] })
  const claimed = notDraining.planReconnect({
    clientId: 'member', roomId: 'room-x', fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'], allowSameGatewayPeer: true,
  })
  assert.equal(claimed.status, 'unplaced')
  assert.equal(claimed.code, 'NO_RECONNECT_GATEWAY')
  assert.equal(claimed.constraintException, undefined)

  notDraining.markDraining('gateway-1')
  const realDrain = notDraining.planReconnect({
    clientId: 'member', roomId: 'room-x', fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'], allowSameGatewayPeer: true,
  })
  assert.equal(realDrain.status, 'placed')
  assert.equal(realDrain.gateway, 'gateway-0')
  assert.deepEqual(realDrain.constraintException, {
    code: 'SAME_GATEWAY_PEER_DURING_DRAIN',
    peerGateways: ['gateway-0'],
    drainingGateways: ['gateway-1'],
  })
  assert.equal(notDraining.subscriptionCount('gateway-0'), 1)
})

test('allows exactly 1024 unique room subscriptions and rejects a 1025th room', () => {
  const planner = createGatewayPlacementPlanner({ gatewayIds: ['gateway-0'] })
  for (let index = 0; index < 1024; index++) {
    const placed = planner.planInitialPlacement({
      clientId: `client-${index}`, roomId: `room-${index}`, preferredGateways: ['gateway-0'],
    })
    assert.equal(placed.status, 'placed')
  }
  assert.equal(planner.subscriptionCount('gateway-0'), 1024)
  const overflow = planner.planInitialPlacement({ clientId: 'client-overflow', roomId: 'room-overflow' })
  assert.equal(overflow.status, 'unplaced')
  assert.equal(overflow.code, 'NO_PLACEMENT_AVAILABLE')
  assert.ok(overflow.rejected.some((entry) => entry.reason === 'SUBSCRIPTION_CAP'))

  const cross = createGatewayPlacementPlanner({ gatewayIds: ['gateway-0', 'gateway-1'] })
  cross.planInitialPlacement({ clientId: 'owner-room-x', roomId: 'room-x', preferredGateways: ['gateway-0'] })
  for (let index = 0; index < 1023; index++) {
    cross.planInitialPlacement({
      clientId: `owner-${index}`, roomId: `owned-${index}`, preferredGateways: ['gateway-0'],
    })
  }
  assert.equal(cross.subscriptionCount('gateway-0'), 1024)
  cross.planInitialPlacement({ clientId: 'member-room-x', roomId: 'room-x', preferredGateways: ['gateway-1'] })
  cross.markDraining('gateway-1')
  const reconnectSameRoom = cross.planReconnect({
    clientId: 'member-room-x', roomId: 'room-x', fromGateway: 'gateway-1',
    drainingGateways: ['gateway-1'], allowSameGatewayPeer: true,
  })
  assert.equal(reconnectSameRoom.status, 'placed')
  assert.equal(reconnectSameRoom.gateway, 'gateway-0')
  assert.equal(reconnectSameRoom.constraintException.code, 'SAME_GATEWAY_PEER_DURING_DRAIN')
  assert.equal(cross.subscriptionCount('gateway-0'), 1024)
  assert.equal(cross.planInitialPlacement({
    clientId: 'fresh', roomId: 'fresh-room', preferredGateways: ['gateway-0', 'gateway-1'],
  }).status, 'unplaced')
})

test('placement policy keeps cross-gateway multiplayer and the 1024 cap fixed', () => {
  assert.deepEqual(validatePlacementPolicy(undefined), {
    multiplayerAcrossGateways: true, maxRoomSubscriptionsPerGateway: 1024,
  })
  assertPlacementError(() => validatePlacementPolicy({
    multiplayerAcrossGateways: false, maxRoomSubscriptionsPerGateway: 1024,
  }), 'INVALID_PLACEMENT_POLICY')
  assertPlacementError(() => validatePlacementPolicy({
    multiplayerAcrossGateways: true, maxRoomSubscriptionsPerGateway: 1025,
  }), 'INVALID_PLACEMENT_POLICY')
})

test('occupancy keeps numeric gateway indexes and accepts real replica ID collections', () => {
  const socket = { readyState: OPEN, roomVerified: true, roomPhase: 'playing' }
  const numericClients = [
    { room: 'room-1', gateway: 0, socket },
    { room: 'room-1', gateway: 1, socket },
    { room: 'room-2', gateway: 0, socket },
    { room: null, gateway: 1, socket },
  ]
  const numeric = occupancy(numericClients, 2, OPEN)
  assert.deepEqual(numeric, {
    openSockets: 4,
    idleSockets: 1,
    playingRooms: 2,
    fullMultiplayerRooms: 1,
    crossGatewayMultiplayerRooms: 1,
    roomSubscriptions: 3,
    gateways: [
      { gateway: 0, sockets: 2, rooms: 2 },
      { gateway: 1, sockets: 2, rooms: 1 },
    ],
  })

  const byReplica = occupancy(numericClients.map((client) => ({
    ...client, gateway: `gateway-${client.gateway}`,
  })), ['gateway-1', 'gateway-0'], OPEN)
  assert.deepEqual(byReplica.gateways, [
    { gateway: 'gateway-1', sockets: 2, rooms: 1 },
    { gateway: 'gateway-0', sockets: 2, rooms: 2 },
  ])
  assert.equal(byReplica.crossGatewayMultiplayerRooms, 1)
  assert.equal(byReplica.roomSubscriptions, 3)
  assert.deepEqual(occupancy(numericClients.map((client) => ({
    ...client, gateway: `gateway-${client.gateway}`,
  })), new Set(['gateway-0', 'gateway-1']), OPEN).gateways.map((gateway) => gateway.gateway),
  ['gateway-0', 'gateway-1'])

  assert.throws(() => occupancy([
    { room: 'room-1', gateway: 'gateway-unknown', socket },
  ], ['gateway-0'], OPEN), (error) => error.code === 'UNKNOWN_GATEWAY')
  assert.throws(() => occupancy([], ['gateway-0', 'gateway-0'], OPEN),
    (error) => error.code === 'DUPLICATE_GATEWAY_ID')
  assert.throws(() => occupancy([], [], OPEN), (error) => error.code === 'INVALID_GATEWAY_SET')
})

function telemetrySample(replicaId, instanceId, phase, overrides = {}) {
  return {
    replicaId,
    instanceId,
    revision: SHA,
    phase,
    at: '2026-12-18T00:00:00.000Z',
    openSockets: 4,
    roomSubscriptions: 2,
    ...overrides,
  }
}

function completeGatewayTelemetry(overrides = {}) {
  const samples = []
  for (const replicaId of ['gateway-0', 'gateway-1']) {
    for (const phase of ['warmup', 'paced', 'recovery']) {
      samples.push(telemetrySample(replicaId, `${replicaId}-instance-1`, phase, {
        openSockets: replicaId === 'gateway-0' ? 4 : 3,
        roomSubscriptions: 2,
        ...(overrides.modify?.(replicaId, phase) ?? {}),
      }))
    }
  }
  return { schemaVersion: 1, runId: RUN, deploymentSha: SHA, samples }
}

const gatewaySamples = [
  {
    crossGatewayMultiplayerRooms: 2,
    gateways: [
      { gateway: 'gateway-0', rooms: 2, sockets: 2 },
      { gateway: 'gateway-1', rooms: 2, sockets: 2 },
    ],
  },
]

test('gateway occupancy leaves sustained status unmeasured until complete gateway telemetry exists', () => {
  const missing = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    requiredCrossGatewayMultiplayerRooms: 2,
  })
  assert.equal(missing.sampled.crossGatewayMultiplayerRooms.status, 'passed')
  assert.equal(missing.sampled.subscriptionCap.status, 'passed')
  assert.equal(missing.sustained.status, 'unmeasured')
  assert.ok(missing.sustained.reasons.includes('gateway_telemetry_missing'))
  assert.equal(missing.status, 'unmeasured')

  const missingPhase = completeGatewayTelemetry()
  missingPhase.samples = missingPhase.samples.filter((sample) =>
    !(sample.replicaId === 'gateway-1' && sample.phase === 'recovery'))
  const phaseResult = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: missingPhase,
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(phaseResult.sustained.status, 'unmeasured')
  assert.ok(phaseResult.sustained.reasons.includes('gateway_telemetry_missing_phase:gateway-1:recovery'))

  const complete = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry(),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(complete.status, 'passed')
  assert.equal(complete.sustained.status, 'passed')
  assert.equal(complete.sustained.observed.gateways.length, 2)
})

test('gateway occupancy enforces the 1024 subscription cap and cross-gateway placement', () => {
  const exactCap = gatewayOccupancyScorecard({
    samples: [{
      crossGatewayMultiplayerRooms: 2,
      gateways: [
        { gateway: 'gateway-0', rooms: 1024, sockets: 1024 },
        { gateway: 'gateway-1', rooms: 1024, sockets: 1024 },
      ],
    }],
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry({ modify: () => ({
      openSockets: 1024, roomSubscriptions: 1024,
    }) }),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(exactCap.status, 'passed')
  assert.equal(exactCap.sampled.subscriptionCap.observedPeak, 1024)

  const sampleOverCap = gatewayOccupancyScorecard({
    samples: [{
      crossGatewayMultiplayerRooms: 2,
      gateways: [
        { gateway: 'gateway-0', rooms: 1025, sockets: 1025 },
        { gateway: 'gateway-1', rooms: 2, sockets: 2 },
      ],
    }],
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry(),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(sampleOverCap.sampled.subscriptionCap.status, 'missed')
  assert.equal(sampleOverCap.status, 'missed')

  const telemetryOverCap = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry({ modify: (replicaId) =>
      replicaId === 'gateway-1' ? { openSockets: 1025, roomSubscriptions: 1025 } : {} }),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(telemetryOverCap.sustained.status, 'missed')
  assert.ok(telemetryOverCap.sustained.misses.some((miss) => miss.includes('cap_exceeded')))
  assert.equal(telemetryOverCap.status, 'missed')

  const crossMissed = gatewayOccupancyScorecard({
    samples: [{ ...gatewaySamples[0], crossGatewayMultiplayerRooms: 1 }],
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry(),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(crossMissed.sampled.crossGatewayMultiplayerRooms.status, 'missed')
  assert.equal(crossMissed.status, 'missed')

  const unknownReplica = completeGatewayTelemetry()
  unknownReplica.samples.push(telemetrySample('gateway-9', 'gateway-9-instance-1', 'paced'))
  const unknownResult = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: unknownReplica,
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  })
  assert.equal(unknownResult.sustained.status, 'unmeasured')
  assert.equal(unknownResult.status, 'unmeasured')
})

test('finding #9 gateway occupancy enforces run and deployment SHA binding', () => {
  const base = {
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry(),
    requiredCrossGatewayMultiplayerRooms: 2,
    deploymentSha: SHA,
    runId: RUN,
  }
  const matched = gatewayOccupancyScorecard(base)
  assert.equal(matched.status, 'passed')
  assert.equal(matched.sampled.crossGatewayMultiplayerRooms.status, 'passed')
  assert.equal(matched.sustained.status, 'passed')

  const foreignTelemetry = completeGatewayTelemetry()
  foreignTelemetry.runId = 'foreign-run'
  const foreign = gatewayOccupancyScorecard({ ...base, gatewayTelemetry: foreignTelemetry })
  assert.equal(foreign.status, 'unmeasured')
  assert.equal(foreign.sampled.crossGatewayMultiplayerRooms.status, 'unmeasured')
  assert.equal(foreign.sampled.subscriptionCap.status, 'unmeasured')
  assert.equal(foreign.sustained.status, 'unmeasured')
  assert.ok(foreign.sustained.reasons.includes('gateway_telemetry_run_mismatch'))

  const wrongShaTelemetry = completeGatewayTelemetry()
  wrongShaTelemetry.deploymentSha = 'f'.repeat(40)
  for (const sample of wrongShaTelemetry.samples) sample.revision = 'f'.repeat(40)
  const wrongSha = gatewayOccupancyScorecard({ ...base, gatewayTelemetry: wrongShaTelemetry })
  assert.equal(wrongSha.status, 'unmeasured')
  assert.equal(wrongSha.sampled.crossGatewayMultiplayerRooms.status, 'unmeasured')
  assert.equal(wrongSha.sustained.status, 'unmeasured')
  assert.ok(wrongSha.sustained.reasons.includes('gateway_telemetry_revision_mismatch'))

  const missingRunTelemetry = completeGatewayTelemetry()
  delete missingRunTelemetry.runId
  const missingRun = gatewayOccupancyScorecard({ ...base, gatewayTelemetry: missingRunTelemetry })
  assert.equal(missingRun.status, 'unmeasured')
  assert.equal(missingRun.sustained.status, 'unmeasured')
  assert.ok(missingRun.sustained.reasons.includes('gateway_telemetry_run_missing'))

  const missingScopeRun = gatewayOccupancyScorecard({ ...base, runId: undefined })
  assert.equal(missingScopeRun.status, 'unmeasured')
  assert.equal(missingScopeRun.sampled.crossGatewayMultiplayerRooms.status, 'unmeasured')
  assert.equal(missingScopeRun.sustained.status, 'unmeasured')
  assert.ok(missingScopeRun.sustained.reasons.includes('gateway_scope_binding_missing'))

  const missingScopeSha = gatewayOccupancyScorecard({ ...base, deploymentSha: undefined })
  assert.equal(missingScopeSha.status, 'unmeasured')
  assert.ok(missingScopeSha.sustained.reasons.includes('gateway_scope_binding_missing'))

  const unbound = gatewayOccupancyScorecard({
    samples: gatewaySamples,
    expectedGatewayIds: ['gateway-0', 'gateway-1'],
    gatewayTelemetry: completeGatewayTelemetry(),
    requiredCrossGatewayMultiplayerRooms: 2,
  })
  assert.equal(unbound.status, 'unmeasured')
  assert.equal(unbound.sampled.crossGatewayMultiplayerRooms.status, 'unmeasured')
  assert.equal(unbound.sustained.status, 'unmeasured')
  assert.ok(unbound.sustained.reasons.includes('gateway_scope_binding_missing'))
})

test('preflight runner captures raw JSON and exact 0/1/2 exit codes without echoing credentials', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-preflight-runner-'))
  try {
    const scriptPath = path.join(temp, 'fake-preflight.mjs')
    await writeFile(scriptPath, [
      'const args = process.argv.slice(2)',
      'const read = (name) => args[args.indexOf(name) + 1]',
      'const room = read(`--room`)',
      'const credentialsPresent = Boolean(process.env.STAGING_PREFLIGHT_USERNAME && process.env.STAGING_PREFLIGHT_PASSWORD)',
      'if (!credentialsPresent) process.exit(3)',
      'const status = room === `fail-room` ? `failed` : room === `invalid-room` ? `invalid_input` : `passed`',
      'const failed = status === `failed`',
      'const passedSteps = () => [`http_readiness`, `login`, `websocket_handshake`, `room_subscription`].map((step) => ({ step, status: `passed` }))',
      'const failedSteps = () => [`http_readiness`, `login`, `websocket_handshake`, `room_subscription`].map((step, index) => index === 0',
      '  ? { step, status: `failed`, code: `NOT_READY` }',
      '  : { step, status: `skipped`, blockedBy: `http_readiness` })',
      'const report = status === `invalid_input`',
      '  ? { schemaVersion: 1, status, code: `INVALID_GATEWAY_ORIGIN` }',
      '  : { schemaVersion: 1, status, roomId: room, revision: room === `mismatch-room` ? `0`.repeat(40) : read(`--revision`), identitySource: `operator`, gateways: [',
      '    { gateway: `A`, origin: read(`--gateway-a`), instance: read(`--instance-a`), steps: passedSteps(), failureStep: null, status: `passed` },',
      '    { gateway: `B`, origin: read(`--gateway-b`), instance: read(`--instance-b`), steps: failed ? failedSteps() : passedSteps(), failureStep: failed ? `http_readiness` : null, status: failed ? `failed` : `passed` },',
      '  ], crossGatewaySubscription: failed',
      '    ? { status: `failed`, code: `GATEWAY_STEP_FAILED`, failedGateways: [{ gateway: `B`, step: `http_readiness` }] }',
      '    : { status: `passed`, bothSocketsOpen: true, sameAccount: true } }',
      'process.stdout.write(JSON.stringify(report) + String.fromCharCode(10))',
      'process.exitCode = status === `passed` ? 0 : status === `failed` ? 1 : 2',
    ].join('\n'))
    const base = {
      gatewayA: { origin: 'https://a.staging.example.test', instanceId: 'instance-a' },
      gatewayB: { origin: 'https://b.staging.example.test', instanceId: 'instance-b' },
      revision: SHA,
      credentials: { username: 'preflight_user', password: 'sentinel-password-value' },
      scriptPath,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    }
    const passed = await runStagingPreflight({ ...base, roomId: 'pass-room' })
    assert.equal(passed.exitCode, 0)
    assert.equal(passed.report.status, 'passed')
    assert.equal(passed.rawJson, JSON.stringify(passed.report) + String.fromCharCode(10))
    assert.ok(!passed.rawJson.includes('sentinel-password-value'))

    const failed = await runStagingPreflight({ ...base, roomId: 'fail-room' })
    assert.equal(failed.exitCode, 1)
    assert.equal(failed.report.status, 'failed')
    assert.equal(failed.report.gateways[1].status, 'failed')

    const invalid = await runStagingPreflight({ ...base, roomId: 'invalid-room' })
    assert.equal(invalid.exitCode, 2)
    assert.equal(invalid.report.status, 'invalid_input')

    await assert.rejects(runStagingPreflight({ ...base, roomId: 'mismatch-room' }),
      (error) => error instanceof PreflightRunError && error.code === 'PREFLIGHT_REPORT_MISMATCH')
    await assert.rejects(runStagingPreflight({
      ...base, gatewayB: { ...base.gatewayB, origin: base.gatewayA.origin }, roomId: 'pass-room',
    }), (error) => error instanceof PreflightRunError && error.code === 'PREFLIGHT_INPUT_INVALID')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('preflight runner rejects inconsistent report metadata and accepts account mismatch', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-preflight-metadata-'))
  try {
    const scriptPath = path.join(temp, 'fake-preflight-metadata.mjs')
    await writeFile(scriptPath, [
      'const args = process.argv.slice(2)',
      'const read = (name) => args[args.indexOf(name) + 1]',
      'const scenario = read(`--room`)',
      'const gatewayA = { gateway: `A`, origin: read(`--gateway-a`), instance: read(`--instance-a`), steps: [], failureStep: null, status: `passed` }',
      'const gatewayB = { gateway: `B`, origin: read(`--gateway-b`), instance: read(`--instance-b`), steps: [], failureStep: null, status: `passed` }',
      'const report = { schemaVersion: 1, status: `passed`, roomId: scenario, revision: read(`--revision`), identitySource: `operator`, gateways: [gatewayA, gatewayB], crossGatewaySubscription: { status: `passed`, bothSocketsOpen: true, sameAccount: true } }',
      'let exitCode = 0',
      'if (scenario === `wrong-room`) report.roomId = `other-room`',
      'else if (scenario === `dup-gateway`) report.gateways[1] = { ...gatewayA }',
      'else if (scenario === `gateway-failed-zero`) Object.assign(gatewayB, { status: `failed`, failureStep: `http_readiness` })',
      'else if (scenario === `cross-failed-zero`) report.crossGatewaySubscription = { status: `failed`, code: `ACCOUNT_MISMATCH`, failedGateways: [] }',
      'else if (scenario === `missing-gateway-status`) { delete gatewayA.status; delete gatewayB.status }',
      'else if (scenario === `gateway-step-mismatch`) Object.assign(gatewayB, { status: `failed`, failureStep: null })',
      'else if (scenario === `cross-details-mismatch`) { report.status = `failed`; report.crossGatewaySubscription.status = `failed`; exitCode = 1; Object.assign(gatewayB, { status: `failed`, failureStep: `http_readiness` }); report.crossGatewaySubscription = { status: `failed`, code: `GATEWAY_STEP_FAILED`, failedGateways: [{ gateway: `A`, step: `http_readiness` }] } }',
      'else if (scenario === `failed-without-cross`) { report.status = `failed`; exitCode = 1; Object.assign(gatewayB, { status: `failed`, failureStep: `http_readiness` }) }',
      'else if (scenario === `valid-account-mismatch`) { report.status = `failed`; report.crossGatewaySubscription = { status: `failed`, code: `ACCOUNT_MISMATCH`, failedGateways: [] }; exitCode = 1 }',
      'process.stdout.write(JSON.stringify(report) + String.fromCharCode(10))',
      'process.exitCode = exitCode',
    ].join('\n'))
    const base = {
      gatewayA: { origin: 'https://a.staging.example.test', instanceId: 'instance-a' },
      gatewayB: { origin: 'https://b.staging.example.test', instanceId: 'instance-b' },
      revision: SHA,
      credentials: { username: 'preflight_user', password: 'sentinel-password-value' },
      scriptPath,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    }
    for (const scenario of [
      'wrong-room', 'dup-gateway', 'gateway-failed-zero', 'cross-failed-zero',
      'missing-gateway-status', 'gateway-step-mismatch', 'cross-details-mismatch', 'failed-without-cross',
    ]) {
      await assert.rejects(
        runStagingPreflight({ ...base, roomId: scenario }),
        (error) => error instanceof PreflightRunError && error.code === 'PREFLIGHT_REPORT_MISMATCH',
      )
    }

    const accountMismatch = await runStagingPreflight({ ...base, roomId: 'valid-account-mismatch' })
    assert.equal(accountMismatch.exitCode, 1)
    assert.equal(accountMismatch.report.status, 'failed')
    assert.equal(accountMismatch.report.crossGatewaySubscription.code, 'ACCOUNT_MISMATCH')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('preflight runner rejects credential echoes in report, raw JSON, stderr and malformed output', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-preflight-cred-'))
  try {
    const usernameMarker = 'u' + randomBytes(8).toString('hex')
    const passwordMarker = randomBytes(16).toString('hex')
    const scriptPath = path.join(temp, 'fake-preflight-cred.mjs')
    await writeFile(scriptPath, `
const args = process.argv.slice(2)
const read = (name) => args[args.indexOf(name) + 1]
const room = read('--room')
const username = process.env.STAGING_PREFLIGHT_USERNAME
const password = process.env.STAGING_PREFLIGHT_PASSWORD
if (!username || !password) process.exit(3)
const stepNames = ['http_readiness', 'login', 'websocket_handshake', 'room_subscription']
const passedSteps = () => stepNames.map((step) => ({ step, status: 'passed' }))
const failedSteps = (failureStep) => {
  let failed = false
  return stepNames.map((step) => {
    if (step === failureStep) {
      failed = true
      return { step, status: 'failed', code: 'NOT_READY' }
    }
    return failed ? { step, status: 'skipped', blockedBy: failureStep } : { step, status: 'passed' }
  })
}
const gatewayA = { gateway: 'A', origin: read('--gateway-a'), instance: read('--instance-a'), steps: passedSteps(), failureStep: null, status: 'passed' }
const gatewayB = { gateway: 'B', origin: read('--gateway-b'), instance: read('--instance-b'), steps: passedSteps(), failureStep: null, status: 'passed' }
const report = { schemaVersion: 1, status: 'passed', roomId: room, revision: read('--revision'), identitySource: 'operator', gateways: [gatewayA, gatewayB], crossGatewaySubscription: { status: 'passed', bothSocketsOpen: true, sameAccount: true } }
let exitCode = 0
if (room === 'clean-fail') {
  report.status = 'failed'
  gatewayB.status = 'failed'
  gatewayB.failureStep = 'http_readiness'
  gatewayB.steps = failedSteps('http_readiness')
  report.crossGatewaySubscription = { status: 'failed', code: 'GATEWAY_STEP_FAILED', failedGateways: [{ gateway: 'B', step: 'http_readiness' }] }
  exitCode = 1
} else if (room === 'clean-invalid') {
  report.status = 'invalid_input'
  delete report.roomId
  delete report.revision
  delete report.gateways
  report.code = 'INVALID_GATEWAY_ORIGIN'
  exitCode = 2
} else if (room === 'echo-password-report') {
  report.echo = password
} else if (room === 'echo-username-report') {
  report.echo = username
} else if (room === 'unicode-password-report') {
  report.echo = password
} else if (room === 'echo-password-stderr') {
  process.stderr.write('warn ' + password + String.fromCharCode(10))
} else if (room === 'echo-username-stderr') {
  process.stderr.write(username + String.fromCharCode(10))
}
let text = JSON.stringify(report)
if (room === 'unicode-password-report') {
  const escaped = password.split('').map((ch) => String.fromCharCode(92) + 'u' + ch.charCodeAt(0).toString(16).padStart(4, '0')).join('')
  text = text.replace(password, escaped)
}
if (room === 'malformed-password') {
  text = '{"broken":"' + password
  exitCode = 1
}
if (room === 'unexpected-exit-password') {
  text = password
  exitCode = 7
}
process.stdout.write(text + String.fromCharCode(10))
process.exitCode = exitCode
`)
    const base = {
      gatewayA: { origin: 'https://a.staging.example.test', instanceId: 'instance-a' },
      gatewayB: { origin: 'https://b.staging.example.test', instanceId: 'instance-b' },
      revision: SHA,
      credentials: { username: usernameMarker, password: passwordMarker },
      scriptPath,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    }
    for (const [roomId, expectedExit, expectedStatus] of [
      ['clean-pass', 0, 'passed'],
      ['clean-fail', 1, 'failed'],
      ['clean-invalid', 2, 'invalid_input'],
    ]) {
      const result = await runStagingPreflight({ ...base, roomId })
      assert.equal(result.exitCode, expectedExit)
      assert.equal(result.status, expectedStatus)
      const rendered = JSON.stringify(result)
      assert.ok(!rendered.includes(passwordMarker))
      assert.ok(!rendered.includes(usernameMarker))
    }
    for (const roomId of [
      'echo-password-report', 'echo-username-report', 'unicode-password-report',
      'echo-password-stderr', 'echo-username-stderr', 'malformed-password',
      'unexpected-exit-password',
    ]) {
      await assert.rejects(runStagingPreflight({ ...base, roomId }), (error) => {
        assert.ok(error instanceof PreflightRunError)
        assert.equal(error.code, 'PREFLIGHT_REPORT_INVALID')
        const rendered = JSON.stringify({
          name: error.name, message: error.message, ...error, stack: error.stack,
        })
        assert.ok(!rendered.includes(passwordMarker))
        assert.ok(!rendered.includes(usernameMarker))
        return true
      })
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('preflight runner validates step, gateway and cross-gateway failure consistency', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-preflight-consistency-'))
  try {
    const scriptPath = path.join(temp, 'fake-preflight-consistency.mjs')
    await writeFile(scriptPath, `
const args = process.argv.slice(2)
const read = (name) => args[args.indexOf(name) + 1]
const scenario = read('--room')
const stepNames = ['http_readiness', 'login', 'websocket_handshake', 'room_subscription']
const passedSteps = () => stepNames.map((step) => ({ step, status: 'passed' }))
const failedSteps = (failureStep) => {
  let failed = false
  return stepNames.map((step) => {
    if (step === failureStep) {
      failed = true
      return { step, status: 'failed', code: 'NOT_READY' }
    }
    return failed ? { step, status: 'skipped', blockedBy: failureStep } : { step, status: 'passed' }
  })
}
const gateway = (label) => ({
  gateway: label, origin: read('--gateway-' + label.toLowerCase()),
  instance: read('--instance-' + label.toLowerCase()),
  steps: passedSteps(), failureStep: null, status: 'passed',
})
let report = {
  schemaVersion: 1, status: 'passed', roomId: scenario, revision: read('--revision'),
  identitySource: 'operator', elapsedMs: 1, gateways: [gateway('A'), gateway('B')],
  crossGatewaySubscription: { status: 'passed', bothSocketsOpen: true, sameAccount: true },
}
let exitCode = 0
const failB = (failureStep) => {
  const row = report.gateways[1]
  row.status = 'failed'
  row.failureStep = failureStep
  row.steps = failedSteps(failureStep)
  report.status = 'failed'
  report.crossGatewaySubscription = {
    status: 'failed', code: 'GATEWAY_STEP_FAILED',
    failedGateways: [{ gateway: 'B', step: failureStep }],
  }
  exitCode = 1
}
if (scenario === 'passed') {
} else if (scenario === 'gateway-step-failed') {
  failB('room_subscription')
} else if (scenario === 'account-mismatch') {
  report.status = 'failed'
  report.crossGatewaySubscription = { status: 'failed', code: 'ACCOUNT_MISMATCH', failedGateways: [] }
  exitCode = 1
} else if (scenario === 'invalid-input') {
  report = { schemaVersion: 1, status: 'invalid_input', code: 'INVALID_GATEWAY_ORIGIN' }
  exitCode = 2
} else if (scenario === 'contradictory-step') {
  report.gateways[1].steps[3] = { step: 'room_subscription', status: 'failed', code: 'ROOM_JOIN_REJECTED' }
} else if (scenario === 'skipped-without-failure') {
  report.gateways[1].steps[1] = { step: 'login', status: 'skipped', blockedBy: 'http_readiness' }
} else if (scenario === 'failed-without-step') {
  failB('http_readiness')
  report.gateways[1].steps = passedSteps()
} else if (scenario === 'missing-steps') {
  report.status = 'failed'
  report.gateways[1].status = 'failed'
  report.gateways[1].failureStep = 'http_readiness'
  delete report.gateways[1].steps
  report.crossGatewaySubscription = {
    status: 'failed', code: 'GATEWAY_STEP_FAILED',
    failedGateways: [{ gateway: 'B', step: 'http_readiness' }],
  }
  exitCode = 1
} else if (scenario === 'two-failed-steps') {
  failB('http_readiness')
  report.gateways[1].steps[1] = { step: 'login', status: 'failed', code: 'NOT_READY' }
} else if (scenario === 'passed-after-failure') {
  failB('http_readiness')
  report.gateways[1].steps[1] = { step: 'login', status: 'passed' }
} else if (scenario === 'bad-skipped-blocker') {
  failB('http_readiness')
  report.gateways[1].steps[1].blockedBy = 'login'
} else if (scenario === 'wrong-failure-step') {
  failB('http_readiness')
  report.gateways[1].failureStep = 'login'
  report.crossGatewaySubscription.failedGateways = [{ gateway: 'B', step: 'login' }]
} else if (scenario === 'cross-code-on-pass') {
  report.crossGatewaySubscription.code = 'GATEWAY_STEP_FAILED'
  report.crossGatewaySubscription.failedGateways = [{ gateway: 'B', step: 'room_subscription' }]
} else if (scenario === 'cross-failed-details-mismatch') {
  failB('http_readiness')
  report.crossGatewaySubscription.failedGateways = [{ gateway: 'A', step: 'http_readiness' }]
} else if (scenario === 'cross-missing-details') {
  failB('http_readiness')
  report.crossGatewaySubscription.failedGateways = []
} else if (scenario === 'account-mismatch-with-gateway-failure') {
  failB('http_readiness')
  report.crossGatewaySubscription = { status: 'failed', code: 'ACCOUNT_MISMATCH', failedGateways: [] }
}
process.stdout.write(JSON.stringify(report) + String.fromCharCode(10))
process.exitCode = exitCode
`)
    const base = {
      gatewayA: { origin: 'https://a.staging.example.test', instanceId: 'instance-a' },
      gatewayB: { origin: 'https://b.staging.example.test', instanceId: 'instance-b' },
      revision: SHA,
      credentials: { username: 'preflight_user', password: 'synthetic-preflight-password' },
      scriptPath,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    }
    for (const [roomId, expectedExit, expectedStatus] of [
      ['passed', 0, 'passed'],
      ['gateway-step-failed', 1, 'failed'],
      ['account-mismatch', 1, 'failed'],
      ['invalid-input', 2, 'invalid_input'],
    ]) {
      const result = await runStagingPreflight({ ...base, roomId })
      assert.equal(result.exitCode, expectedExit, roomId)
      assert.equal(result.status, expectedStatus, roomId)
      if (roomId === 'gateway-step-failed') {
        const failedGateway = result.report.gateways.find((gateway) => gateway.gateway === 'B')
        assert.equal(failedGateway.failureStep, 'room_subscription')
        assert.deepEqual(failedGateway.steps.map((step) => step.status),
          ['passed', 'passed', 'passed', 'failed'])
        assert.deepEqual(result.report.crossGatewaySubscription.failedGateways,
          [{ gateway: 'B', step: 'room_subscription' }])
      }
    }
    for (const scenario of [
      'contradictory-step', 'skipped-without-failure', 'failed-without-step', 'missing-steps',
      'two-failed-steps', 'passed-after-failure', 'bad-skipped-blocker', 'wrong-failure-step',
      'cross-code-on-pass', 'cross-failed-details-mismatch', 'cross-missing-details',
      'account-mismatch-with-gateway-failure',
    ]) {
      await assert.rejects(runStagingPreflight({ ...base, roomId: scenario }), (error) => {
        assert.ok(error instanceof PreflightRunError, scenario)
        assert.equal(error.code, 'PREFLIGHT_REPORT_MISMATCH', scenario)
        return true
      })
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('preflight runner accepts legitimate fixed reports for short synthetic usernames without allowing secrets', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-preflight-short-user-'))
  try {
    const passwordMarker = 'p@ss word/' + randomBytes(12).toString('hex')
    const scriptPath = path.join(temp, 'fake-preflight-short-user.mjs')
    await writeFile(scriptPath, `
const args = process.argv.slice(2)
const read = (name) => args[args.indexOf(name) + 1]
const room = read('--room')
const username = process.env.STAGING_PREFLIGHT_USERNAME
const password = process.env.STAGING_PREFLIGHT_PASSWORD
if (!username || !password) process.exit(3)
const stepNames = ['http_readiness', 'login', 'websocket_handshake', 'room_subscription']
const passedSteps = () => stepNames.map((step) => ({ step, status: 'passed' }))
const failedSteps = (failureStep) => {
  let failed = false
  return stepNames.map((step) => {
    if (step === failureStep) {
      failed = true
      return { step, status: 'failed', code: 'NOT_READY' }
    }
    return failed ? { step, status: 'skipped', blockedBy: failureStep } : { step, status: 'passed' }
  })
}
const gateway = (label) => ({
  gateway: label, origin: read('--gateway-' + label.toLowerCase()),
  instance: read('--instance-' + label.toLowerCase()),
  steps: passedSteps(), failureStep: null, status: 'passed',
})
let report = {
  schemaVersion: 1, status: 'passed', roomId: room, revision: read('--revision'),
  identitySource: 'operator', elapsedMs: 1, gateways: [gateway('A'), gateway('B')],
  crossGatewaySubscription: { status: 'passed', bothSocketsOpen: true, sameAccount: true },
}
let exitCode = 0
if (room === 'fail') {
  report.status = 'failed'
  report.gateways[1].status = 'failed'
  report.gateways[1].failureStep = 'http_readiness'
  report.gateways[1].steps = failedSteps('http_readiness')
  report.crossGatewaySubscription = {
    status: 'failed', code: 'GATEWAY_STEP_FAILED',
    failedGateways: [{ gateway: 'B', step: 'http_readiness' }],
  }
  exitCode = 1
} else if (room === 'invalid') {
  report = { schemaVersion: 1, status: 'invalid_input', code: 'INVALID_GATEWAY_ORIGIN' }
  exitCode = 2
} else if (room === 'credential-field') {
  report.password = password
} else if (room === 'username-field') {
  report.username = username
} else if (room === 'echo-unknown') {
  report.detail = username
} else if (room === 'password-stdout') {
  process.stdout.write(password + String.fromCharCode(10))
} else if (room === 'password-uri') {
  report.detail = encodeURIComponent(password)
}
process.stdout.write(JSON.stringify(report) + String.fromCharCode(10))
process.exitCode = exitCode
`)
    const base = {
      gatewayA: { origin: 'https://a.staging.example.test', instanceId: 'instance-a' },
      gatewayB: { origin: 'https://b.staging.example.test', instanceId: 'instance-b' },
      revision: SHA,
      scriptPath,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    }
    for (const username of [
      'status', 'A', 'passed', 'a', 'room_subscription', 'operator', 'failed', 'gateway', 'type',
    ]) {
      for (const [roomId, expectedExit, expectedStatus] of [
        ['ok', 0, 'passed'], ['fail', 1, 'failed'], ['invalid', 2, 'invalid_input'],
      ]) {
        const result = await runStagingPreflight({
          ...base, roomId, credentials: { username, password: passwordMarker },
        })
        assert.equal(result.exitCode, expectedExit, `${username}/${roomId}`)
        assert.equal(result.status, expectedStatus, `${username}/${roomId}`)
        const rendered = JSON.stringify(result)
        assert.ok(!rendered.includes(passwordMarker), `${username}/${roomId}`)
        assert.ok(!rendered.includes(encodeURIComponent(passwordMarker)), `${username}/${roomId}`)
      }
    }
    for (const [username, roomId] of [
      ['status', 'credential-field'], ['username', 'username-field'], ['a', 'echo-unknown'],
      ['status', 'echo-unknown'], ['preflight_user', 'password-stdout'],
      ['preflight_user', 'password-uri'],
    ]) {
      await assert.rejects(runStagingPreflight({
        ...base, roomId, credentials: { username, password: passwordMarker },
      }), (error) => {
        assert.ok(error instanceof PreflightRunError)
        assert.equal(error.code, 'PREFLIGHT_REPORT_INVALID')
        const rendered = JSON.stringify({
          name: error.name, message: error.message, ...error, stack: error.stack,
        })
        assert.ok(!rendered.includes(passwordMarker))
        assert.ok(!rendered.includes(encodeURIComponent(passwordMarker)))
        return true
      })
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('rejected placement origins never echo URL credentials or raw invalid input', () => {
  const marker = randomBytes(12).toString('hex')
  const badOrigin = `https://fixture-user:${marker}@gateway-1.staging.example.test/path?token=${marker}`
  const resolver = createGatewayResolver([gatewayReplica(0), gatewayReplica(1)], { deploymentSha: SHA })
  const rejected = resolver.resolveOrigin(badOrigin)
  assert.equal(rejected.status, 'unmeasured')
  assert.equal(rejected.code, 'INVALID_ORIGIN')
  assert.equal(rejected.origin, null)
  assert.deepEqual(Object.keys(rejected).sort(), [
    'code', 'instanceId', 'origin', 'replicaId', 'revision', 'role', 'status',
  ])
  const rejectedText = JSON.stringify(rejected)
  assert.ok(!rejectedText.includes(marker))
  assert.ok(!rejectedText.includes('fixture-user'))

  const recorded = recordGatewayConnection({ origin: badOrigin, resolver })
  assert.equal(recorded.status, 'unmeasured')
  assert.equal(recorded.code, 'INVALID_ORIGIN')
  assert.equal(recorded.origin, null)
  assert.ok(!JSON.stringify(recorded).includes(marker))

  const unsafeResolver = {
    resolveOrigin: () => ({
      status: 'unmeasured', code: 'INVALID_ORIGIN', origin: badOrigin,
      replicaId: null, instanceId: null, role: 'gateway', revision: SHA, raw: badOrigin,
    }),
  }
  const sanitized = recordGatewayConnection({ origin: badOrigin, resolver: unsafeResolver })
  assert.equal(sanitized.status, 'unmeasured')
  assert.equal(sanitized.origin, null)
  assert.equal(Object.hasOwn(sanitized, 'raw'), false)
  assert.ok(!JSON.stringify(sanitized).includes(marker))

  const rawInvalid = `not a url ${marker}`
  assert.ok(!JSON.stringify(resolver.resolveOrigin(rawInvalid)).includes(marker))
  const usernameOnly = `https://${marker}@gateway-1.staging.example.test`
  const userRejected = resolver.resolveOrigin(usernameOnly)
  assert.equal(userRejected.code, 'INVALID_ORIGIN')
  assert.ok(!JSON.stringify(userRejected).includes(marker))

  const unknown = resolver.resolveOrigin(`https://unknown-${marker}.staging.example.test`)
  assert.equal(unknown.code, 'ORIGIN_NOT_FOUND')
  assert.equal(unknown.origin, `https://unknown-${marker}.staging.example.test`)
})

test('invalid reconnect preferences leave the existing placement intact', () => {
  const planner = createGatewayPlacementPlanner({ gatewayIds: ['gateway-0', 'gateway-1'] })
  planner.planInitialPlacement({ clientId: 'owner', roomId: 'room-x', preferredGateways: ['gateway-0'] })
  planner.planInitialPlacement({ clientId: 'member', roomId: 'room-x', preferredGateways: ['gateway-1'] })
  const before = planner.snapshot()
  assert.throws(
    () => planner.planReconnect({ clientId: 'member', preferredGateways: ['gateway-9'] }),
    (error) => error instanceof PlacementError && error.code === 'UNKNOWN_GATEWAY',
  )
  assert.deepEqual(planner.snapshot(), before)
  assert.equal(planner.subscriptionCount('gateway-1'), 1)
})
