import { attributionGate } from './diagnostics.mjs'
import { MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY, validatePlacementPolicy } from './placement.mjs'

const referencePlayingRooms = 2500
const referenceMultiplayerRooms = 2000
const referenceIdleSockets = 500

export const referenceOccupancy = Object.freeze({
  openSockets: referencePlayingRooms + referenceMultiplayerRooms + referenceIdleSockets,
  idleSockets: referenceIdleSockets,
  playingRooms: referencePlayingRooms,
  fullMultiplayerRooms: referenceMultiplayerRooms,
  crossGatewayMultiplayerRooms: referenceMultiplayerRooms,
  roomSubscriptions: referencePlayingRooms + referenceMultiplayerRooms,
})

export const referencePacing = Object.freeze({
  durationSeconds: 1800,
  actionsPerSecond: 100,
  importsPerMinute: 2,
  minimumFirstSendsPerSecond: 90,
  maximumFirstSendGapMs: 1000,
})

const referenceMinimums = {
  metadataRows: 3_000_000,
  catalogOwners: 5000,
  largestLibrary: 250_000,
  warmupMs: 300_000,
  pacedMs: referencePacing.durationSeconds * 1000,
  pacedActions: referencePacing.durationSeconds * referencePacing.actionsPerSecond,
  pacedImports: Math.ceil(referencePacing.durationSeconds * referencePacing.importsPerMinute / 60),
  burstImports: 20,
  burstActions: 500,
  reconnectClients: 1000,
}

const GATEWAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function occupancyError(code, field) {
  const error = new Error(field ? `${code} at ${field}` : code)
  error.code = code
  error.field = field
  return error
}

export function occupancy(clients, gatewayDestination, openState) {
  const byReplicaId = Array.isArray(gatewayDestination) || gatewayDestination instanceof Set
  let gatewayKeys
  let gatewayIndex
  if (byReplicaId) {
    const values = gatewayDestination instanceof Set ? [...gatewayDestination] : gatewayDestination
    if (!values.length) throw occupancyError('INVALID_GATEWAY_SET', 'gatewayDestination')
    gatewayKeys = []
    gatewayIndex = new Map()
    for (const [index, value] of values.entries()) {
      if (typeof value !== 'string' || !GATEWAY_ID_PATTERN.test(value)) {
        throw occupancyError('INVALID_GATEWAY_ID', `gatewayDestination[${index}]`)
      }
      if (gatewayIndex.has(value)) throw occupancyError('DUPLICATE_GATEWAY_ID', `gatewayDestination[${index}]`)
      gatewayIndex.set(value, index)
      gatewayKeys.push(value)
    }
  } else if (Number.isSafeInteger(gatewayDestination) && gatewayDestination >= 1 && gatewayDestination <= 100_000) {
    gatewayKeys = Array.from({ length: gatewayDestination }, (_, gateway) => gateway)
  } else {
    throw occupancyError('INVALID_GATEWAY_SET', 'gatewayDestination')
  }
  const byGateway = gatewayKeys.map((gateway) => ({ gateway, sockets: 0, rooms: new Set() }))
  const playing = new Map()
  let openSockets = 0
  let idleSockets = 0
  for (const { room, socket, gateway } of clients) {
    if (socket?.readyState !== openState) continue
    const index = byReplicaId
      ? (typeof gateway === 'string' ? gatewayIndex.get(gateway) : undefined)
      : (Number.isSafeInteger(gateway) && gateway >= 0 && gateway < gatewayKeys.length ? gateway : undefined)
    if (index === undefined) throw occupancyError('UNKNOWN_GATEWAY', 'gateway')
    openSockets++
    byGateway[index].sockets++
    if (!room) idleSockets++
    if (!room || !socket.roomVerified) continue
    byGateway[index].rooms.add(room)
    if (socket.roomPhase !== 'playing') continue
    if (!playing.has(room)) playing.set(room, [])
    playing.get(room).push(byGateway[index].gateway)
  }
  const gateways = byGateway.map(({ gateway, sockets, rooms }) => ({ gateway, sockets, rooms: rooms.size }))
  const full = [...playing.values()].filter((placements) => placements.length === 2)
  return {
    openSockets,
    idleSockets,
    playingRooms: playing.size,
    fullMultiplayerRooms: full.length,
    crossGatewayMultiplayerRooms: full.filter(([first, second]) => first !== second).length,
    roomSubscriptions: gateways.reduce((sum, gateway) => sum + gateway.rooms, 0),
    gateways,
  }
}

export function summarizeOccupancy(samples) {
  return Object.fromEntries(['warmup', 'paced'].map((phase) => {
    const observed = samples.filter((sample) => sample.phase === phase)
    const range = (key) => observed.length
      ? { min: Math.min(...observed.map((sample) => sample[key])), max: Math.max(...observed.map((sample) => sample[key])) }
      : null
    return [phase, {
      samples: observed.length,
      maxSampleGapMs: observed.length > 1 ? Math.max(...observed.slice(1).map((sample, index) => sample.t - observed[index].t)) : null,
      openSockets: range('openSockets'),
      playingRooms: range('playingRooms'),
      crossGatewayMultiplayerRooms: range('crossGatewayMultiplayerRooms'),
      samplesWithReferenceSocketAndRoomCounts: observed.filter((sample) =>
        sample.openSockets === referenceOccupancy.openSockets && sample.playingRooms === referenceOccupancy.playingRooms).length,
    }]
  }))
}

export function createPacedRoomSelector(owners, seed, openState) {
  let nextAlternate = seed % owners.length
  const disruptionFor = (owner) => owner.plannedReconnect ?? (owner.socket?.gatewayFailure ? 'gateway_restart' : undefined)
  return (index) => {
    const preferred = owners[(index + seed) % owners.length]
    const disruption = disruptionFor(preferred)
    if (!disruption) return { preferred, owner: preferred }

    for (let checked = 0; checked < owners.length; checked++) {
      const owner = owners[nextAlternate]
      nextAlternate = (nextAlternate + 1) % owners.length
      const socket = owner.socket
      if (!disruptionFor(owner) && socket?.readyState === openState && socket.roomVerified && socket.roomPhase === 'playing') {
        return { preferred, owner, disruption }
      }
    }
    return { preferred, disruption }
  }
}

export function measureOffers(timestamps, start, durationMs) {
  const end = start + durationMs
  let first = Infinity
  let last = -Infinity
  let withinWindow = 0
  for (const time of timestamps) {
    first = Math.min(first, time)
    last = Math.max(last, time)
    if (time >= start && time < end) withinWindow++
  }
  return { windowStartMs: start, durationMs, offered: timestamps.length, withinWindow,
    offerSpanMs: timestamps.length ? last - first : null,
    offeredPerSecond: withinWindow / (durationMs / 1000) }
}

export function measureSubmissions(timestamps, start, durationMs) {
  const { offered, offerSpanMs, offeredPerSecond, ...window } = measureOffers(
    timestamps.filter(Number.isFinite), start, durationMs,
  )
  return { ...window, attempted: offered, attemptSpanMs: offerSpanMs, attemptedPerSecond: offeredPerSecond }
}

export function measurePacedActionSubmissions(rows, start, durationMs) {
  const end = start + durationMs
  const firstSendsBySecond = Array(Math.ceil(durationMs / 1000)).fill(0)
  const inWindow = []
  const plannedDisruptions = { affectedOffers: 0, reassignedWithinWindow: 0, gaps: 0 }
  for (const { firstDispatchAt, plannedDisruption } of rows) {
    const sentWithinWindow = firstDispatchAt >= start && firstDispatchAt < end
    if (plannedDisruption) {
      plannedDisruptions.affectedOffers++
      if (sentWithinWindow) plannedDisruptions.reassignedWithinWindow++
      else plannedDisruptions.gaps++
    }
    if (sentWithinWindow) {
      firstSendsBySecond[Math.floor((firstDispatchAt - start) / 1000)]++
      inWindow.push(firstDispatchAt)
    }
  }
  let longestGapMs = 0
  let previous = start
  for (const sentAt of inWindow.sort((left, right) => left - right)) {
    longestGapMs = Math.max(longestGapMs, sentAt - previous)
    previous = sentAt
  }
  return {
    submissions: {
      ...measureSubmissions(rows.map((row) => row.firstDispatchAt), start, durationMs),
      minimumPerSecond: Math.min(...firstSendsBySecond),
      longestGapMs: Math.max(longestGapMs, end - previous),
    },
    plannedDisruptions,
  }
}

export function pacedActionFailureCounts(rows) {
  let offered = 0
  let failed = 0
  for (const row of rows) {
    if (row.plannedDisruption && !row.sent) continue
    offered++
    if (row.turn === undefined) failed++
  }
  return { offered, failed }
}

export function summarizeClientWave(targetClientIds, reconnects) {
  const targets = new Set(targetClientIds)
  const attempted = new Set()
  const verifiedResumed = new Set()
  const verifiedResumedWithin30s = new Set()
  for (const row of reconnects) {
    if (row.phase !== 'client_wave' || !targets.has(row.clientId)) continue
    attempted.add(row.clientId)
    if (row.failure || (row.type !== 'room:state' && row.type !== 'room:sync:done')) continue
    verifiedResumed.add(row.clientId)
    if (Number.isFinite(row.ms) && row.ms >= 0 && row.ms <= 30_000) verifiedResumedWithin30s.add(row.clientId)
  }
  return {
    targeted: targets.size,
    attempted: attempted.size,
    verifiedResumed: verifiedResumed.size,
    verifiedResumedWithin30s: verifiedResumedWithin30s.size,
  }
}

const telemetryRequiredPhases = ['warmup', 'paced', 'recovery']

function combineStatus(statuses) {
  return statuses.includes('missed') ? 'missed'
    : statuses.includes('unmeasured') ? 'unmeasured' : 'passed'
}

function telemetryCheck(unmeasured, missed, observed = {}) {
  return {
    status: missed.length ? 'missed' : unmeasured.length ? 'unmeasured' : 'passed',
    ...(unmeasured.length ? { reasons: unmeasured } : {}),
    ...(missed.length ? { misses: missed } : {}),
    ...observed,
  }
}

function phaseCoverageReasons(coverage, label) {
  const reasons = []
  for (const phase of telemetryRequiredPhases) {
    const row = coverage?.[phase]
    if (!row?.complete) reasons.push(`${label}:${phase}:${row?.reason ?? 'missing_coverage'}`)
  }
  return reasons
}

function validBindingRunId(value) {
  return typeof value === 'string' && GATEWAY_ID_PATTERN.test(value)
}

function validBindingSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0{40}$/.test(value)
}

export function telemetryScorecard(telemetry, options = {}) {
  if (!telemetry || typeof telemetry !== 'object' || telemetry.schemaVersion !== 1) {
    const missing = { status: 'unmeasured', reasons: ['telemetry_missing'] }
    return {
      status: 'unmeasured',
      saturation: missing, replacements: missing, postgresHost: missing,
      objectStorage: missing, generator: missing, missing: [],
    }
  }
  const explicitScope = options !== null && typeof options === 'object' && Object.hasOwn(options, 'scope')
  const scope = explicitScope ? options.scope : null
  const bindingReasons = []
  const telemetryBindingValid = validBindingRunId(telemetry.runId) &&
    validBindingSha(telemetry.deploymentSha)
  if (!telemetryBindingValid) bindingReasons.push('telemetry_binding_missing')
  if (explicitScope) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
        !validBindingRunId(scope.runId) || !validBindingSha(scope.deploymentSha)) {
      bindingReasons.push('telemetry_scope_binding_missing')
    } else if (telemetryBindingValid) {
      if (scope.runId !== telemetry.runId) bindingReasons.push('telemetry_run_mismatch')
      if (scope.deploymentSha !== telemetry.deploymentSha) bindingReasons.push('telemetry_deployment_sha_mismatch')
    }
  }
  if (bindingReasons.length) {
    const unmeasured = () => ({ status: 'unmeasured', reasons: [...bindingReasons] })
    return {
      status: 'unmeasured',
      saturation: unmeasured(), replacements: unmeasured(), postgresHost: unmeasured(),
      objectStorage: unmeasured(), generator: unmeasured(), missing: [],
    }
  }

  const saturationReasons = []
  const saturationMisses = []
  const replicas = Array.isArray(telemetry.processes?.perReplica) ? telemetry.processes.perReplica : []
  if (!replicas.length) saturationReasons.push('process_replicas_missing')
  for (const replica of replicas) {
    const label = `${replica.role}:${replica.replicaId}`
    if (!replica.sampleCount) saturationReasons.push(`${label}:no_samples`)
    saturationReasons.push(...phaseCoverageReasons(replica.phaseCoverage, label))
    if (replica.missingFields?.length) {
      saturationReasons.push(`${label}:missing_metrics:${replica.missingFields.join(',')}`)
    }
    const post = replica.postWarmup ?? {}
    if (!post.sampleCount || post.sampleCount < 2) {
      saturationReasons.push(`${label}:post_warmup_samples_insufficient`)
    }
    if (post.memoryLimitMissing) saturationReasons.push(`${label}:memory_limit_missing`)
    if (post.memoryLimitMismatch) saturationMisses.push(`${label}:memory_limit_mismatch`)
    if (post.oomKilled) saturationMisses.push(`${label}:oom_killed`)
    if (Number(post.maxRestartCount) > 0) saturationMisses.push(`${label}:restart_count`)
    if (Number(post.unplannedExits) > 0) saturationMisses.push(`${label}:unplanned_exit`)
    if (Number(post.unattributedExits) > 0) saturationReasons.push(`${label}:unattributed_exit`)
    if (post.maxRssRatio == null) saturationReasons.push(`${label}:memory_ratio_missing`)
    else if (post.maxRssRatio >= 0.8) {
      saturationMisses.push(`${label}:memory_limit_exceeded:${Number(post.maxRssRatio.toFixed(4))}`)
    }
    if (post.queueGrowth === true) saturationMisses.push(`${label}:queue_growth`)
    if (post.oldestGrowth === true) saturationMisses.push(`${label}:oldest_queue_growth`)
    if (replica.role === 'room-worker') {
      if (!post.queueSampleCount) saturationReasons.push(`${label}:queue_samples_missing`)
      else if (post.queueGrowth === null) saturationReasons.push(`${label}:queue_growth_unmeasured`)
    }
  }
  const hasSetupPhase = telemetry.phases?.setup !== undefined
  if (hasSetupPhase) {
    for (const replica of replicas) {
      const label = `${replica.role}:${replica.replicaId}`
      if (!replica.phaseCoverageAll?.setup?.sampleCount) {
        saturationReasons.push(`${label}:setup_samples_missing`)
      }
    }
  }
  const postgres = telemetry.postgres
  if (!postgres || !postgres.sampleCount) saturationReasons.push('postgres:no_samples')
  else {
    saturationReasons.push(...phaseCoverageReasons(postgres.phaseCoverage, 'postgres'))
    if (hasSetupPhase && !postgres.setupSampleCount) saturationReasons.push('postgres:setup_samples_missing')
    if (postgres.missingFields?.length) {
      saturationReasons.push(`postgres:missing_metrics:${postgres.missingFields.join(',')}`)
    }
    if (postgres.growth === true) saturationMisses.push('postgres:queue_growth')
    else if (postgres.growth === null) saturationReasons.push('postgres:queue_growth_unmeasured')
  }
  const saturation = telemetryCheck(
    saturationReasons, saturationMisses,
    {
      observed: {
        replicas: replicas.map((replica) => ({
          replicaId: replica.replicaId,
          role: replica.role,
          memoryLimitBytes: replica.memoryLimitBytes,
          missingFields: replica.missingFields ?? [],
          postWarmup: replica.postWarmup ?? null,
        })),
        postgres: postgres ? {
          sampleCount: postgres.sampleCount,
          growth: postgres.growth,
          missingFields: postgres.missingFields ?? [],
        } : null,
      },
    },
  )

  const replacementReasons = []
  const replacementMisses = []
  const records = Array.isArray(telemetry.replacements) ? telemetry.replacements : []
  if (!records.length) replacementReasons.push('replacement_records_missing')
  for (const record of records) {
    const label = record.actionId ?? '<unknown>'
    if (!validBindingRunId(record.runId) || !validBindingSha(record.deploymentSha)) {
      replacementReasons.push(`${label}:binding_missing`)
    } else if (record.runId !== telemetry.runId || record.deploymentSha !== telemetry.deploymentSha) {
      replacementReasons.push(`${label}:binding_mismatch`)
    }
    if (record.outcomeClass === 'failed') {
      replacementMisses.push(`${label}:replacement_failed`)
      if (record.missing?.includes('failure_attribution')) {
        replacementReasons.push(`${label}:failure_unattributed`)
      }
      continue
    }
    if (record.outcomeClass !== 'succeeded') replacementReasons.push(`${label}:outcome_unknown`)
    if (record.missing?.length) {
      replacementReasons.push(`${label}:missing:${record.missing.join(',')}`)
    }
    if (!record.before?.sampleCount) replacementReasons.push(`${label}:before_samples_missing`)
    if (!record.after?.sampleCount) replacementReasons.push(`${label}:after_samples_missing`)
  }
  const expectedReplacements = scope?.expectedReplacements
  if (Number.isInteger(expectedReplacements) && expectedReplacements > records.length) {
    replacementReasons.push(`replacement_count_shortfall:${records.length}/${expectedReplacements}`)
  }
  const replacementsCheck = telemetryCheck(
    replacementReasons, replacementMisses,
    {
      observed: {
        count: records.length,
        records: records.map((record) => ({
          actionId: record.actionId, role: record.role, replicaId: record.replicaId,
          previousInstanceId: record.previousInstanceId, nextInstanceId: record.nextInstanceId,
          outcomeClass: record.outcomeClass,
          before: record.before, after: record.after, missing: record.missing,
        })),
      },
    },
  )

  const hostReasons = []
  const hostMisses = []
  if (!postgres || !postgres.sampleCount) hostReasons.push('postgres:no_samples')
  else {
    hostReasons.push(...phaseCoverageReasons(postgres.phaseCoverage, 'postgres-host'))
    if (postgres.hostMissingFields?.length) {
      hostReasons.push(`postgres-host:missing_metrics:${postgres.hostMissingFields.join(',')}`)
    }
  }
  const postgresHost = telemetryCheck(
    hostReasons, hostMisses,
    {
      observed: postgres ? {
        hostMetrics: postgres.hostMetrics === true,
        hostMissingFields: postgres.hostMissingFields ?? [],
        hostCpuPercent: postgres.maxima?.hostCpuPercent ?? null,
        hostIoWaitPercent: postgres.maxima?.hostIoWaitPercent ?? null,
        hostStorageLatencyMs: postgres.maxima?.hostStorageLatencyMs ?? null,
        connections: postgres.maxima?.connections ?? null,
        maxConnections: postgres.maxima?.maxConnections ?? null,
        lockWaits: postgres.maxima?.lockWaits ?? null,
        ioWaits: postgres.maxima?.ioWaits ?? null,
        oldestRegularCommandMs: postgres.maxima?.oldestRegularCommandMs ?? null,
        oldestImportMs: postgres.maxima?.oldestImportMs ?? null,
        queryLatencyAllSamples: postgres.maxima?.queryLatencyAllSamples ?? null,
        phases: postgres.phases ?? {},
        waitBreakdownPeaks: postgres.waitBreakdownPeaks ?? [],
      } : null,
    },
  )

  const objectReasons = []
  const objectMisses = []
  const objectStorage = telemetry.objectStorage
  if (!objectStorage || !objectStorage.probeCount) objectReasons.push('object-storage:no_probes')
  else {
    objectReasons.push(...phaseCoverageReasons(objectStorage.phaseCoverage, 'object-storage'))
    if (hasSetupPhase && !objectStorage.setupProbeCount) objectReasons.push('object-storage:setup_probe_missing')
    if (objectStorage.failedProbes > 0) objectMisses.push('object-storage:probe_failed')
    if (objectStorage.unverifiedProbes > 0) objectMisses.push('object-storage:probe_readback_unverified')
    if (objectStorage.uncleanedProbes > 0) objectMisses.push('object-storage:probe_cleanup_failed')
  }
  const operations = objectStorage?.operations ?? {}
  for (const operation of ['put', 'head', 'get', 'delete']) {
    if ((operations[operation]?.failed ?? 0) > 0) objectMisses.push(`object-storage:operation_failed:${operation}`)
  }
  if (!(operations.put?.count > 0)) objectReasons.push('object-storage:actual_put_missing')
  if (!(operations.get?.count > 0)) objectReasons.push('object-storage:actual_get_missing')
  else {
    if ((operations.get.unverified ?? 0) > 0) objectMisses.push('object-storage:actual_get_unverified')
    if (!(operations.get.verified > 0)) objectReasons.push('object-storage:actual_get_verification_missing')
  }
  const objectStorageCheck = telemetryCheck(
    objectReasons, objectMisses,
    {
      observed: objectStorage ? {
        probeCount: objectStorage.probeCount,
        failedProbes: objectStorage.failedProbes,
        unverifiedProbes: objectStorage.unverifiedProbes,
        uncleanedProbes: objectStorage.uncleanedProbes,
        probeLatencyAllSamples: objectStorage.probeLatencyAllSamples,
        operationCount: objectStorage.operationCount,
        operations,
        phases: objectStorage.phases ?? {},
      } : null,
    },
  )

  const generatorReasons = []
  const generatorMisses = []
  const generator = telemetry.generator
  if (!generator || !generator.sampleCount) generatorReasons.push('generator:no_samples')
  else {
    generatorReasons.push(...phaseCoverageReasons(generator.phaseCoverage, 'generator'))
    if (hasSetupPhase && !generator.setupSampleCount) generatorReasons.push('generator:setup_samples_missing')
    if (generator.missingFields?.length) {
      generatorReasons.push(`generator:missing_metrics:${generator.missingFields.join(',')}`)
    }
    const rates = generator.rates?.paced
    if (!rates || !Number.isFinite(rates.offeredPerSecond) || !Number.isFinite(rates.achievedPerSecond)) {
      generatorReasons.push('generator:paced_rates_missing')
    }
  }
  const generatorCheck = telemetryCheck(
    generatorReasons, generatorMisses,
    {
      observed: generator ? {
        sampleCount: generator.sampleCount,
        maxRssBytes: generator.maxRssBytes,
        maxCpuUtilization: generator.maxCpuUtilization,
        eventLoopP99AllSamples: generator.eventLoopP99AllSamples,
        rates: generator.rates ?? {},
        phases: generator.phases ?? {},
      } : null,
    },
  )

  return {
    status: combineStatus([
      saturation.status, replacementsCheck.status, postgresHost.status,
      objectStorageCheck.status, generatorCheck.status,
    ]),
    saturation,
    replacements: replacementsCheck,
    postgresHost,
    objectStorage: objectStorageCheck,
    generator: generatorCheck,
    missing: telemetry.missing ?? [],
  }
}

const GATEWAY_TELEMETRY_PHASES = new Set(['setup', 'warmup', 'paced', 'recovery'])
const GATEWAY_TELEMETRY_REQUIRED_PHASES = ['warmup', 'paced', 'recovery']
const GATEWAY_LIFECYCLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const GATEWAY_SHA_PATTERN = /^[0-9a-f]{40}$/
const GATEWAY_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const GATEWAY_BINDING_REASONS = new Set([
  'gateway_telemetry_schema_invalid', 'gateway_telemetry_run_missing', 'gateway_telemetry_run_mismatch',
  'gateway_telemetry_revision_missing', 'gateway_telemetry_revision_mismatch',
])

function validateGatewayTelemetry(input, expectedSet, { deploymentSha, runId } = {}) {
  const unmeasured = []
  const misses = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_missing'], misses, observed: null }
  }
  const allowed = new Set(['schemaVersion', 'runId', 'deploymentSha', 'samples'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { status: 'unmeasured', reasons: ['gateway_telemetry_schema_invalid'], misses, observed: null }
  }
  if (input.schemaVersion !== 1 || !Array.isArray(input.samples)) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_schema_invalid'], misses, observed: null }
  }
  if (input.runId !== undefined && !validBindingRunId(input.runId)) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_schema_invalid'], misses, observed: null }
  }
  if (input.deploymentSha !== undefined && !validBindingSha(input.deploymentSha)) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_schema_invalid'], misses, observed: null }
  }
  if (runId !== undefined) {
    if (input.runId === undefined) {
      return { status: 'unmeasured', reasons: ['gateway_telemetry_run_missing'], misses, observed: null }
    }
    if (input.runId !== runId) {
      return { status: 'unmeasured', reasons: ['gateway_telemetry_run_mismatch'], misses, observed: null }
    }
  }
  if (deploymentSha !== undefined && input.deploymentSha === undefined) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_revision_missing'], misses, observed: null }
  }
  if (deploymentSha !== undefined && input.deploymentSha !== deploymentSha) {
    return { status: 'unmeasured', reasons: ['gateway_telemetry_revision_mismatch'], misses, observed: null }
  }
  if (!input.samples.length) return { status: 'unmeasured', reasons: ['gateway_telemetry_empty'], misses, observed: null }
  const stats = new Map([...expectedSet].map((replicaId) => [replicaId, {
    replicaId,
    peakOpenSockets: null,
    peakRoomSubscriptions: null,
    phases: new Set(),
    instances: new Set(),
    revisions: new Set(),
  }]))
  let invalid = false
  let firstRevision = null
  for (const [index, sample] of input.samples.entries()) {
    const field = `gatewayTelemetry.samples[${index}]`
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
      invalid = true
      continue
    }
    const keys = Object.keys(sample)
    const required = ['replicaId', 'instanceId', 'revision', 'phase', 'at', 'openSockets', 'roomSubscriptions']
    if (keys.length !== required.length || required.some((key) => !Object.hasOwn(sample, key)) ||
        typeof sample.replicaId !== 'string' || !expectedSet.has(sample.replicaId) ||
        typeof sample.instanceId !== 'string' || !GATEWAY_LIFECYCLE_ID_PATTERN.test(sample.instanceId) ||
        typeof sample.revision !== 'string' || !GATEWAY_SHA_PATTERN.test(sample.revision) ||
        (deploymentSha !== undefined && sample.revision !== deploymentSha) ||
        !GATEWAY_TELEMETRY_PHASES.has(sample.phase) ||
        typeof sample.at !== 'string' || !GATEWAY_UTC_PATTERN.test(sample.at) || !Number.isFinite(Date.parse(sample.at)) ||
        !Number.isSafeInteger(sample.openSockets) || sample.openSockets < 0 ||
        !Number.isSafeInteger(sample.roomSubscriptions) || sample.roomSubscriptions < 0) {
      invalid = true
      continue
    }
    if (firstRevision === null) firstRevision = sample.revision
    else if (firstRevision !== sample.revision) return {
      status: 'unmeasured', reasons: ['gateway_telemetry_revision_mismatch'], misses, observed: null,
    }
    const entry = stats.get(sample.replicaId)
    entry.peakOpenSockets = entry.peakOpenSockets === null
      ? sample.openSockets : Math.max(entry.peakOpenSockets, sample.openSockets)
    entry.peakRoomSubscriptions = entry.peakRoomSubscriptions === null
      ? sample.roomSubscriptions : Math.max(entry.peakRoomSubscriptions, sample.roomSubscriptions)
    entry.phases.add(sample.phase)
    entry.instances.add(sample.instanceId)
    entry.revisions.add(sample.revision)
  }
  if (invalid) return { status: 'unmeasured', reasons: ['gateway_telemetry_sample_invalid'], misses, observed: null }
  for (const [replicaId, entry] of stats) {
    if (entry.peakRoomSubscriptions === null) unmeasured.push(`gateway_telemetry_missing_replica:${replicaId}`)
    for (const phase of GATEWAY_TELEMETRY_REQUIRED_PHASES) {
      if (entry.peakRoomSubscriptions !== null && !entry.phases.has(phase)) {
        unmeasured.push(`gateway_telemetry_missing_phase:${replicaId}:${phase}`)
      }
    }
    if (entry.peakRoomSubscriptions > MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY) {
      misses.push(`gateway_room_subscription_cap_exceeded:${replicaId}`)
    }
  }
  const observed = [...stats.values()].map((entry) => ({
    replicaId: entry.replicaId,
    peakOpenSockets: entry.peakOpenSockets,
    peakRoomSubscriptions: entry.peakRoomSubscriptions,
    phases: [...entry.phases].sort(),
    instanceIds: [...entry.instances].sort(),
    revision: entry.revisions.size === 1 ? [...entry.revisions][0] : null,
  }))
  return {
    status: misses.length ? 'missed' : unmeasured.length ? 'unmeasured' : 'passed',
    ...(unmeasured.length ? { reasons: unmeasured } : {}),
    ...(misses.length ? { misses } : {}),
    observed: { gateways: observed },
  }
}

export function gatewayOccupancyScorecard({
  samples, expectedGatewayIds, gatewayTelemetry, requiredCrossGatewayMultiplayerRooms,
  policy, deploymentSha, runId, requireBinding = false,
} = {}) {
  const setupReasons = []
  const bindingExpected = requireBinding === true || runId !== undefined ||
    deploymentSha !== undefined || gatewayTelemetry !== undefined
  if (bindingExpected && (!validBindingRunId(runId) || !validBindingSha(deploymentSha))) {
    setupReasons.push('gateway_scope_binding_missing')
  }
  let validPolicy = null
  try {
    validPolicy = validatePlacementPolicy(policy ?? undefined)
  } catch {
    setupReasons.push('placement_policy_invalid')
  }
  const expected = Array.isArray(expectedGatewayIds) ? expectedGatewayIds : []
  const expectedSet = new Set()
  for (const id of expected) {
    if (typeof id !== 'string' || !GATEWAY_LIFECYCLE_ID_PATTERN.test(id) || expectedSet.has(id)) {
      setupReasons.push('expected_gateways_invalid')
      break
    }
    expectedSet.add(id)
  }
  if (!expected.length) setupReasons.push('expected_gateways_missing')

  const sampleList = Array.isArray(samples) ? samples : []
  const peakByGateway = new Map(expected.map((id) => [id, null]))
  let maxCrossGateway = null
  let validSampleCount = 0
  for (const sample of sampleList) {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample) ||
        !Array.isArray(sample.gateways) || sample.gateways.length !== expected.length ||
        !Number.isSafeInteger(sample.crossGatewayMultiplayerRooms) || sample.crossGatewayMultiplayerRooms < 0) {
      continue
    }
    const seen = new Set()
    let valid = true
    for (const gateway of sample.gateways) {
      if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway) ||
          typeof gateway.gateway !== 'string' || !expectedSet.has(gateway.gateway) || seen.has(gateway.gateway) ||
          !Number.isSafeInteger(gateway.rooms) || gateway.rooms < 0 ||
          !Number.isSafeInteger(gateway.sockets) || gateway.sockets < 0) {
        valid = false
        break
      }
      seen.add(gateway.gateway)
    }
    if (!valid || seen.size !== expected.length) continue
    validSampleCount++
    maxCrossGateway = maxCrossGateway === null
      ? sample.crossGatewayMultiplayerRooms : Math.max(maxCrossGateway, sample.crossGatewayMultiplayerRooms)
    for (const gateway of sample.gateways) {
      const previous = peakByGateway.get(gateway.gateway)
      peakByGateway.set(gateway.gateway, previous === null ? gateway.rooms : Math.max(previous, gateway.rooms))
    }
  }
  const sustained = setupReasons.length
    ? { status: 'unmeasured', reasons: [...setupReasons], observed: null }
    : validateGatewayTelemetry(gatewayTelemetry, expectedSet, { deploymentSha, runId })
  const sampleReasons = [...setupReasons]
  if (sustained.status === 'unmeasured' && Array.isArray(sustained.reasons)) {
    for (const reason of sustained.reasons) {
      if (GATEWAY_BINDING_REASONS.has(reason)) sampleReasons.push(reason)
    }
  }
  for (const [replicaId, peak] of peakByGateway) {
    if (peak === null) sampleReasons.push(`sampled_gateway_missing:${replicaId}`)
  }
  if (!sampleList.length) sampleReasons.push('occupancy_samples_missing')
  else if (validSampleCount !== sampleList.length) sampleReasons.push('occupancy_sample_invalid')

  const crossReasons = [...sampleReasons]
  const crossMisses = []
  if (!Number.isSafeInteger(requiredCrossGatewayMultiplayerRooms) || requiredCrossGatewayMultiplayerRooms < 0) {
    crossReasons.push('required_cross_gateway_target_missing')
  } else if (maxCrossGateway !== null && maxCrossGateway < requiredCrossGatewayMultiplayerRooms) {
    crossMisses.push('cross_gateway_multiplayer_rooms_below_target')
  }
  const crossCheck = telemetryCheck(crossReasons, crossMisses, {
    target: Number.isSafeInteger(requiredCrossGatewayMultiplayerRooms) ? requiredCrossGatewayMultiplayerRooms : null,
    observed: maxCrossGateway,
  })

  const capReasons = [...sampleReasons]
  const capMisses = []
  let peakRoomSubscriptions = null
  for (const peak of peakByGateway.values()) {
    if (peak === null) continue
    peakRoomSubscriptions = peakRoomSubscriptions === null ? peak : Math.max(peakRoomSubscriptions, peak)
    if (peak > MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY) capMisses.push('sampled_gateway_room_subscription_cap_exceeded')
  }
  const capCheck = telemetryCheck(capReasons, [...new Set(capMisses)], {
    targetMaximum: MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY,
    observedPeak: peakRoomSubscriptions,
  })

  return {
    status: combineStatus([crossCheck.status, capCheck.status, sustained.status]),
    expectedGateways: expected,
    policy: validPolicy,
    sampled: {
      sampleCount: sampleList.length,
      validSampleCount,
      observed: {
        maxCrossGatewayMultiplayerRooms: maxCrossGateway,
        peakRoomSubscriptions: peakRoomSubscriptions,
        peakRoomSubscriptionsByGateway: Object.fromEntries(peakByGateway),
      },
      crossGatewayMultiplayerRooms: crossCheck,
      subscriptionCap: capCheck,
    },
    sustained,
  }
}

function normalizeAttributionCheck(scope, diagnostics) {
  return attributionGate(diagnostics, {
    expectedRunId: scope?.runId,
    expectedDeploymentSha: scope?.deploymentSha,
    requireBinding: true,
  })
}

export function referenceScorecard({
  formats, preparedByFormat, actual, submissions, initial, pacedStart, samples, scope,
  setupFailure, telemetry, gatewayTelemetry, diagnostics,
}) {
  const equals = (target, observed) => ({ target, observed: observed ?? null, status:
    observed == null ? 'unmeasured' : observed === target ? 'passed' : 'missed' })
  const atLeast = (target, observed) => ({ target, observed: observed ?? null, status:
    observed == null ? 'unmeasured' : observed >= target ? 'passed' : 'missed' })
  const atMost = (target, observed) => ({ target, observed: observed ?? null, status:
    observed == null ? 'unmeasured' : observed <= target ? 'passed' : 'missed' })
  const topology = (snapshot) => Object.fromEntries(Object.entries(referenceOccupancy).map(([key, count]) =>
    [key, equals(count, snapshot?.[key])]))
  const counts = Object.fromEntries(Object.entries(referenceMinimums).map(([key, count]) =>
    [key, atLeast(count, actual[key])]))
  const prepared = Object.fromEntries(formats.map((format) => [format, atLeast(40, preparedByFormat?.[format])]))
  const initialOccupancy = topology(initial)
  const pacedStartOccupancy = topology(pacedStart)
  const initialPlacement = equals(true, initial?.matchesPlannedGateways)
  const pacedReadyReplicas = {
    gateways: equals(6, scope.pacedReadyReplicas?.gateways),
    roomWorkers: equals(5, scope.pacedReadyReplicas?.roomWorkers),
    preparationWorkers: equals(2, scope.pacedReadyReplicas?.preparationWorkers),
  }
  const pacedRates = {
    actionOffersPerSecond: atLeast(referencePacing.actionsPerSecond, actual.pacedActionOffersPerSecond),
    importOffersPerMinute: atLeast(referencePacing.importsPerMinute, actual.pacedImportOffersPerMinute),
  }
  const submitted = {
    pacedActions: atLeast(referenceMinimums.pacedActions, submissions?.pacedActions?.withinWindow),
    pacedImports: atLeast(referenceMinimums.pacedImports, submissions?.pacedImports?.withinWindow),
    burstActions: atLeast(referenceMinimums.burstActions, submissions?.burstActions?.withinWindow),
    burstImports: atLeast(referenceMinimums.burstImports, submissions?.burstImports?.withinWindow),
    pacedActionsPerSecond: atLeast(referencePacing.actionsPerSecond, submissions?.pacedActions?.attemptedPerSecond),
    pacedActionsPerObservedSecond: atLeast(referencePacing.minimumFirstSendsPerSecond, submissions?.pacedActions?.minimumPerSecond),
    pacedActionSendGapMs: atMost(referencePacing.maximumFirstSendGapMs, submissions?.pacedActions?.longestGapMs),
    pacedImportsPerMinute: atLeast(referencePacing.importsPerMinute, submissions?.pacedImports && submissions.pacedImports.attemptedPerSecond * 60),
  }
  const occupancySamples = Array.isArray(samples) ? samples : []
  const peakRoomSubscriptions = occupancySamples.length ? occupancySamples.reduce((peak, sample) =>
    Math.max(peak, ...sample.gateways.map((gateway) => gateway.rooms)), 0) : null
  const sampledConfirmedSubscriptionCap = {
    targetMaximum: 1024, observedPeak: peakRoomSubscriptions,
    status: peakRoomSubscriptions === null ? 'unmeasured' : peakRoomSubscriptions <= 1024 ? 'passed' : 'missed',
  }
  const gatewayPlacement = Array.isArray(scope.gatewayReplicaIds)
    ? gatewayOccupancyScorecard({
      samples: occupancySamples,
      expectedGatewayIds: scope.gatewayReplicaIds,
      gatewayTelemetry,
      requiredCrossGatewayMultiplayerRooms: scope.requiredCrossGatewayMultiplayerRooms,
      policy: scope.placementPolicy,
      deploymentSha: scope.deploymentSha,
      runId: scope.runId,
      requireBinding: true,
    })
    : null
  const gatewayChecks = gatewayPlacement
    ? [gatewayPlacement.sampled.crossGatewayMultiplayerRooms, gatewayPlacement.sampled.subscriptionCap, gatewayPlacement.sustained]
    : []
  const attributionResult = normalizeAttributionCheck(scope, diagnostics)
  const checks = [
    ...Object.values(counts), ...Object.values(prepared), ...Object.values(initialOccupancy),
    ...Object.values(pacedStartOccupancy), ...Object.values(pacedReadyReplicas), ...Object.values(pacedRates),
    ...Object.values(submitted), initialPlacement, sampledConfirmedSubscriptionCap, ...gatewayChecks, attributionResult,
  ]
  const status = checks.some((check) => check.status === 'missed') ? 'missed'
    : setupFailure || checks.some((check) => check.status === 'unmeasured') ? 'unmeasured' : 'passed'
  const telemetryResult = telemetryScorecard(telemetry, { scope })
  return {
    referenceWorkload: { status, counts, prepared, initialOccupancy, pacedStartOccupancy, initialPlacement,
      pacedReadyReplicas, pacedRates, submitted, sampledConfirmedSubscriptionCap,
      gatewayPlacement, attribution: attributionResult,
      saturation: telemetryResult.saturation,
      telemetry: telemetryResult,
      sustainedOccupancy: gatewayPlacement ? {
        status: gatewayPlacement.sustained.status,
        ...(gatewayPlacement.sustained.reasons ? { reasons: gatewayPlacement.sustained.reasons } : {}),
        ...(gatewayPlacement.sustained.misses ? { misses: gatewayPlacement.sustained.misses } : {}),
        observed: gatewayPlacement.sustained.observed,
      } : {
        status: 'unmeasured',
        reason: 'Client samples describe occupancy at discrete instants. Intentional disconnects and faults interrupt occupancy during paced traffic.',
      } },
    referenceAcceptance: {
      status: 'unmeasured',
      reason: 'Generator, gateways and workers share one host and use loopback database and object storage endpoints. Distributed resource limits and live BYOK remain unmeasured.',
    },
  }
}
