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

export function occupancy(clients, gatewayCount, openState) {
  const byGateway = Array.from({ length: gatewayCount }, (_, gateway) => ({
    gateway, sockets: 0, rooms: new Set(),
  }))
  const playing = new Map()
  let openSockets = 0
  let idleSockets = 0
  for (const { room, socket, gateway } of clients) {
    if (socket?.readyState !== openState) continue
    openSockets++
    byGateway[gateway].sockets++
    if (!room) idleSockets++
    if (!room || !socket.roomVerified) continue
    byGateway[gateway].rooms.add(room)
    if (socket.roomPhase !== 'playing') continue
    if (!playing.has(room)) playing.set(room, [])
    playing.get(room).push(gateway)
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

export function referenceScorecard({ formats, preparedByFormat, actual, submissions, initial, pacedStart, samples, scope, setupFailure }) {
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
  const peakRoomSubscriptions = samples.length ? samples.reduce((peak, sample) =>
    Math.max(peak, ...sample.gateways.map((gateway) => gateway.rooms)), 0) : null
  const sampledConfirmedSubscriptionCap = {
    targetMaximum: 1024, observedPeak: peakRoomSubscriptions,
    status: peakRoomSubscriptions === null ? 'unmeasured' : peakRoomSubscriptions <= 1024 ? 'passed' : 'missed',
  }
  const checks = [
    ...Object.values(counts), ...Object.values(prepared), ...Object.values(initialOccupancy),
    ...Object.values(pacedStartOccupancy), ...Object.values(pacedReadyReplicas), ...Object.values(pacedRates),
    ...Object.values(submitted), initialPlacement, sampledConfirmedSubscriptionCap,
  ]
  const status = checks.some((check) => check.status === 'missed') ? 'missed'
    : setupFailure || checks.some((check) => check.status === 'unmeasured') ? 'unmeasured' : 'passed'
  return {
    referenceWorkload: { status, counts, prepared, initialOccupancy, pacedStartOccupancy, initialPlacement,
      pacedReadyReplicas, pacedRates, submitted, sampledConfirmedSubscriptionCap,
      sustainedOccupancy: {
        status: 'unmeasured',
        reason: 'Client samples describe occupancy at discrete instants. Intentional disconnects and faults interrupt occupancy during paced traffic.',
      } },
    referenceAcceptance: {
      status: 'unmeasured',
      reason: 'Generator, gateways and workers share one host and use loopback database and object storage endpoints. Distributed resource limits and live BYOK remain unmeasured.',
    },
  }
}
