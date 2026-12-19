// Target gateway origin resolution and placement planning for the distributed
// staging runner. Origins are always mapped through explicit controller
// inventory; array positions are never treated as replica identity.

export const MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY = 1024
export const DEFAULT_PLACEMENT_POLICY = Object.freeze({
  multiplayerAcrossGateways: true,
  maxRoomSubscriptionsPerGateway: MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY,
})

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const GATEWAY_STATUSES = new Set(['ready', 'draining', 'unavailable'])

export class PlacementError extends Error {
  constructor(code, field = null) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'PlacementError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null) {
  throw new PlacementError(code, field)
}

function expectId(value, code, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail(code, field)
  return value
}

export function canonicalGatewayOrigin(value, field = 'origin') {
  if (typeof value !== 'string' || !value || value.length > 2048) fail('INVALID_ORIGIN', field)
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail('INVALID_ORIGIN', field)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.pathname !== '/' || parsed.origin !== value) {
    fail('INVALID_ORIGIN', field)
  }
  return parsed.origin
}

export function validatePlacementPolicy(policy = DEFAULT_PLACEMENT_POLICY) {
  if (!isPlainObject(policy)) fail('INVALID_PLACEMENT_POLICY')
  const keys = Object.keys(policy)
  if (keys.length !== 2 || !Object.hasOwn(policy, 'multiplayerAcrossGateways') ||
      !Object.hasOwn(policy, 'maxRoomSubscriptionsPerGateway')) {
    fail('INVALID_PLACEMENT_POLICY')
  }
  if (policy.multiplayerAcrossGateways !== true) {
    fail('INVALID_PLACEMENT_POLICY', 'multiplayerAcrossGateways')
  }
  if (policy.maxRoomSubscriptionsPerGateway !== MAX_ROOM_SUBSCRIPTIONS_PER_GATEWAY) {
    fail('INVALID_PLACEMENT_POLICY', 'maxRoomSubscriptionsPerGateway')
  }
  return DEFAULT_PLACEMENT_POLICY
}

function gatewayEntries(replicas, deploymentSha) {
  if (!Array.isArray(replicas)) fail('INVALID_REPLICA_INVENTORY', 'replicas')
  if (typeof deploymentSha !== 'string' || !SHA_PATTERN.test(deploymentSha)) {
    fail('INVALID_DEPLOYMENT_SHA', 'deploymentSha')
  }
  const replicaIds = new Set()
  const instanceIds = new Set()
  return replicas.map((replica, index) => {
    const field = `replicas[${index}]`
    if (!isPlainObject(replica)) fail('INVALID_REPLICA_INVENTORY', field)
    if (replica.role !== 'gateway') fail('INVALID_ROLE', `${field}.role`)
    const replicaId = expectId(replica.replicaId, 'INVALID_REPLICA_ID', `${field}.replicaId`)
    const instanceId = expectId(replica.instanceId, 'INVALID_INSTANCE_ID', `${field}.instanceId`)
    if (replica.revision !== deploymentSha) fail('REVISION_MISMATCH', `${field}.revision`)
    if (typeof replica.ready !== 'boolean') fail('INVALID_READINESS', `${field}.ready`)
    if (typeof replica.active !== 'boolean') fail('INVALID_ACTIVE_STATE', `${field}.active`)
    const origin = canonicalGatewayOrigin(replica.origin, `${field}.origin`)
    if (replicaIds.has(replicaId)) fail('DUPLICATE_REPLICA_ID', `${field}.replicaId`)
    if (instanceIds.has(instanceId)) fail('DUPLICATE_INSTANCE_ID', `${field}.instanceId`)
    replicaIds.add(replicaId)
    instanceIds.add(instanceId)
    return Object.freeze({
      replicaId,
      instanceId,
      role: 'gateway',
      revision: replica.revision,
      origin,
      ready: replica.ready,
      active: replica.active,
    })
  })
}

export function createGatewayResolver(replicas, { deploymentSha } = {}) {
  const entries = gatewayEntries(replicas, deploymentSha)
  const byReplicaId = new Map(entries.map((entry) => [entry.replicaId, entry]))
  const byOrigin = new Map()
  for (const entry of entries) {
    if (!byOrigin.has(entry.origin)) byOrigin.set(entry.origin, [])
    byOrigin.get(entry.origin).push(entry)
  }
  const revision = deploymentSha

  function resolved(entry, origin) {
    return {
      status: 'resolved',
      origin,
      replicaId: entry.replicaId,
      instanceId: entry.instanceId,
      role: entry.role,
      revision: entry.revision,
    }
  }

  function safeOrigin(value) {
    if (typeof value !== 'string' || !value) return null
    try {
      return canonicalGatewayOrigin(value)
    } catch {
      return null
    }
  }

  function unmeasured(origin, code, field = null) {
    return {
      status: 'unmeasured',
      code,
      origin: safeOrigin(origin),
      replicaId: null,
      instanceId: null,
      role: 'gateway',
      revision,
      ...(field ? { field } : {}),
    }
  }

  function resolveOrigin(value) {
    let origin
    try {
      origin = canonicalGatewayOrigin(value)
    } catch {
      return unmeasured(null, 'INVALID_ORIGIN')
    }
    const matches = byOrigin.get(origin) ?? []
    if (!matches.length) return unmeasured(origin, 'ORIGIN_NOT_FOUND')
    if (matches.length > 1) return unmeasured(origin, 'ORIGIN_AMBIGUOUS')
    const entry = matches[0]
    if (!entry.active || !entry.ready) return unmeasured(origin, 'GATEWAY_NOT_READY')
    return resolved(entry, origin)
  }

  function resolveReplica(value) {
    let replicaId
    try {
      replicaId = expectId(value, 'INVALID_REPLICA_ID', 'replicaId')
    } catch {
      return unmeasured(null, 'INVALID_REPLICA_ID', 'replicaId')
    }
    const entry = byReplicaId.get(replicaId)
    if (!entry) return unmeasured(null, 'REPLICA_NOT_FOUND', 'replicaId')
    if (!entry.active || !entry.ready) return unmeasured(entry.origin, 'GATEWAY_NOT_READY', 'replicaId')
    return resolved(entry, entry.origin)
  }

  return Object.freeze({
    deploymentSha,
    replicas: Object.freeze(entries),
    resolveOrigin,
    resolveReplica,
  })
}

export function recordGatewayConnection({
  origin, resolver, plannedReplicaId = null, plannedInstanceId = null, deploymentSha,
} = {}) {
  if (!isPlainObject(resolver) || typeof resolver.resolveOrigin !== 'function') {
    fail('INVALID_RESOLVER', 'resolver')
  }
  const result = resolver.resolveOrigin(origin)
  if (result?.status !== 'resolved') {
    if (result?.status !== 'unmeasured') fail('INVALID_RESOLVER', 'resolver')
    let safeOrigin = null
    if (typeof result.origin === 'string' && result.origin) {
      try {
        safeOrigin = canonicalGatewayOrigin(result.origin)
      } catch {
        safeOrigin = null
      }
    }
    return {
      status: 'unmeasured',
      code: typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(result.code)
        ? result.code : 'INVALID_ORIGIN',
      origin: safeOrigin,
      replicaId: null,
      instanceId: null,
      role: 'gateway',
      ...(typeof result.revision === 'string' && SHA_PATTERN.test(result.revision)
        ? { revision: result.revision } : {}),
      ...(typeof result.field === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(result.field)
        ? { field: result.field } : {}),
    }
  }
  const base = {
    status: 'passed',
    origin: result.origin,
    replicaId: result.replicaId,
    instanceId: result.instanceId,
    role: result.role,
    revision: result.revision,
    plannedReplicaId,
    plannedInstanceId,
  }
  if (deploymentSha !== undefined && result.revision !== deploymentSha) {
    return { ...base, status: 'missed', code: 'REVISION_MISMATCH' }
  }
  if (plannedReplicaId !== null && result.replicaId !== plannedReplicaId) {
    return { ...base, status: 'missed', code: 'UNEXPECTED_REPLICA' }
  }
  if (plannedInstanceId !== null && result.instanceId !== plannedInstanceId) {
    return { ...base, status: 'missed', code: 'UNEXPECTED_INSTANCE' }
  }
  return base
}

function normalizeGatewayIds(gatewayIds) {
  const values = gatewayIds instanceof Set ? [...gatewayIds] : gatewayIds
  if (!Array.isArray(values) || !values.length) fail('INVALID_GATEWAY_SET', 'gatewayIds')
  const seen = new Set()
  return values.map((value, index) => {
    const id = expectId(value, 'INVALID_GATEWAY_ID', `gatewayIds[${index}]`)
    if (seen.has(id)) fail('DUPLICATE_GATEWAY_ID', `gatewayIds[${index}]`)
    seen.add(id)
    return id
  })
}

function normalizePreferenceList(value, known, field) {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail('INVALID_PREFERRED_GATEWAYS', field)
  const seen = new Set()
  return value.map((entry, index) => {
    const id = expectId(entry, 'INVALID_GATEWAY_ID', `${field}[${index}]`)
    if (!known.has(id)) fail('UNKNOWN_GATEWAY', `${field}[${index}]`)
    if (seen.has(id)) fail('DUPLICATE_GATEWAY_ID', `${field}[${index}]`)
    seen.add(id)
    return id
  })
}

function normalizeRoomId(value, field = 'roomId') {
  if (value === null || value === undefined) return null
  return expectId(value, 'INVALID_ROOM_ID', field)
}

export function createGatewayPlacementPlanner({ gatewayIds, policy = DEFAULT_PLACEMENT_POLICY } = {}) {
  const order = normalizeGatewayIds(gatewayIds)
  const known = new Set(order)
  const position = new Map(order.map((id, index) => [id, index]))
  const validPolicy = validatePlacementPolicy(policy)
  const statuses = new Map(order.map((id) => [id, 'ready']))
  const gatewayRooms = new Map(order.map((id) => [id, new Set()]))
  const roomMembers = new Map()
  const clientPlacements = new Map()

  function assertGateway(value, field = 'gateway') {
    const id = expectId(value, 'INVALID_GATEWAY_ID', field)
    if (!known.has(id)) fail('UNKNOWN_GATEWAY', field)
    return id
  }

  function balanceOrder() {
    return [...order].sort((left, right) =>
      gatewayRooms.get(left).size - gatewayRooms.get(right).size ||
      position.get(left) - position.get(right))
  }

  function orderedCandidates(preferredIds) {
    const preferredSet = new Set(preferredIds)
    return [
      ...preferredIds,
      ...balanceOrder().filter((id) => !preferredSet.has(id)),
    ]
  }

  function candidateOrder(preferred) {
    return orderedCandidates(normalizePreferenceList(preferred, known, 'preferredGateways'))
  }

  function peerGateways(roomId, excludeClientId) {
    if (roomId === null) return new Set()
    const members = roomMembers.get(roomId)
    if (!members) return new Set()
    const peers = new Set()
    for (const [clientId, gateway] of members) {
      if (clientId !== excludeClientId) peers.add(gateway)
    }
    return peers
  }

  function canSubscribe(gateway, roomId) {
    if (roomId === null) return true
    const rooms = gatewayRooms.get(gateway)
    return rooms.has(roomId) || rooms.size < validPolicy.maxRoomSubscriptionsPerGateway
  }

  function reasonsFor(gateway, { roomId, peerSet, drainingSet }) {
    if (statuses.get(gateway) === 'draining' || drainingSet.has(gateway)) return 'GATEWAY_DRAINING'
    if (statuses.get(gateway) !== 'ready') return 'GATEWAY_UNAVAILABLE'
    if (roomId !== null && peerSet.has(gateway)) return 'PEER_GATEWAY_CONFLICT'
    if (!canSubscribe(gateway, roomId)) return 'SUBSCRIPTION_CAP'
    return null
  }

  function addPlacement(clientId, roomId, gateway) {
    clientPlacements.set(clientId, { roomId, gateway })
    if (roomId === null) return
    if (!roomMembers.has(roomId)) roomMembers.set(roomId, new Map())
    roomMembers.get(roomId).set(clientId, gateway)
    gatewayRooms.get(gateway).add(roomId)
  }

  function removePlacement(clientId) {
    const existing = clientPlacements.get(clientId)
    if (!existing) return null
    clientPlacements.delete(clientId)
    if (existing.roomId !== null) {
      const members = roomMembers.get(existing.roomId)
      members?.delete(clientId)
      if (members && members.size === 0) roomMembers.delete(existing.roomId)
      const remaining = members && [...members.values()].includes(existing.gateway)
      if (!remaining) gatewayRooms.get(existing.gateway).delete(existing.roomId)
    }
    return existing
  }

  function planInitialPlacement({ clientId, roomId = null, preferredGateways } = {}) {
    const normalizedClientId = expectId(clientId, 'INVALID_CLIENT_ID', 'clientId')
    const normalizedRoomId = normalizeRoomId(roomId)
    if (clientPlacements.has(normalizedClientId)) fail('CLIENT_ALREADY_PLACED', 'clientId')
    const peers = peerGateways(normalizedRoomId, normalizedClientId)
    const drainingSet = new Set()
    const candidates = candidateOrder(preferredGateways)
    const rejected = []
    for (const gateway of candidates) {
      const reason = reasonsFor(gateway, { roomId: normalizedRoomId, peerSet: peers, drainingSet })
      if (reason) {
        rejected.push({ gateway, reason })
        continue
      }
      addPlacement(normalizedClientId, normalizedRoomId, gateway)
      return {
        status: 'placed',
        clientId: normalizedClientId,
        roomId: normalizedRoomId,
        gateway,
        constraintException: null,
        rejected,
      }
    }
    return {
      status: 'unplaced',
      code: 'NO_PLACEMENT_AVAILABLE',
      clientId: normalizedClientId,
      roomId: normalizedRoomId,
      rejected,
    }
  }

  function planReconnect({
    clientId, roomId, fromGateway, drainingGateways = [], preferredGateways,
    allowSameGatewayPeer = false,
  } = {}) {
    const normalizedClientId = expectId(clientId, 'INVALID_CLIENT_ID', 'clientId')
    const existing = clientPlacements.get(normalizedClientId) ?? null
    const effectiveRoomId = roomId === undefined
      ? existing?.roomId ?? null
      : normalizeRoomId(roomId)
    if (fromGateway !== undefined && existing) {
      const from = assertGateway(fromGateway, 'fromGateway')
      if (existing.gateway !== from) fail('CLIENT_GATEWAY_MISMATCH', 'fromGateway')
    }
    if (!Array.isArray(drainingGateways)) fail('INVALID_DRAINING_GATEWAYS', 'drainingGateways')
    const drainingSet = new Set(drainingGateways.map((value, index) =>
      assertGateway(value, `drainingGateways[${index}]`)))
    const preferredIds = normalizePreferenceList(preferredGateways, known, 'preferredGateways')
    if (existing) removePlacement(normalizedClientId)
    const peers = peerGateways(effectiveRoomId, normalizedClientId)
    const candidates = orderedCandidates(preferredIds)
    const rejected = []
    for (const gateway of candidates) {
      const reason = reasonsFor(gateway, { roomId: effectiveRoomId, peerSet: peers, drainingSet })
      if (reason) {
        rejected.push({ gateway, reason })
        continue
      }
      addPlacement(normalizedClientId, effectiveRoomId, gateway)
      return {
        status: 'placed',
        clientId: normalizedClientId,
        roomId: effectiveRoomId,
        gateway,
        constraintException: null,
        rejected,
      }
    }
    const activeDrain = drainingSet.size > 0 &&
      [...drainingSet].every((gateway) => statuses.get(gateway) === 'draining')
    if (allowSameGatewayPeer && effectiveRoomId !== null && peers.size > 0 && activeDrain) {
      for (const gateway of candidates) {
        if (!peers.has(gateway) || drainingSet.has(gateway) || statuses.get(gateway) !== 'ready') continue
        if (!canSubscribe(gateway, effectiveRoomId)) continue
        addPlacement(normalizedClientId, effectiveRoomId, gateway)
        return {
          status: 'placed',
          clientId: normalizedClientId,
          roomId: effectiveRoomId,
          gateway,
          constraintException: {
            code: 'SAME_GATEWAY_PEER_DURING_DRAIN',
            peerGateways: [...peers].sort(),
            drainingGateways: [...drainingSet].sort(),
          },
          rejected,
        }
      }
    }
    return {
      status: 'unplaced',
      code: 'NO_RECONNECT_GATEWAY',
      clientId: normalizedClientId,
      roomId: effectiveRoomId,
      rejected,
    }
  }

  function disconnectClient({ clientId, fromGateway } = {}) {
    const normalizedClientId = expectId(clientId, 'INVALID_CLIENT_ID', 'clientId')
    const existing = clientPlacements.get(normalizedClientId)
    if (!existing) return null
    if (fromGateway !== undefined) {
      const from = assertGateway(fromGateway, 'fromGateway')
      if (existing.gateway !== from) fail('CLIENT_GATEWAY_MISMATCH', 'fromGateway')
    }
    return removePlacement(normalizedClientId)
  }

  function setGatewayStatus(replicaId, status) {
    const gateway = assertGateway(replicaId, 'replicaId')
    if (!GATEWAY_STATUSES.has(status)) fail('INVALID_GATEWAY_STATUS', 'status')
    statuses.set(gateway, status)
    return status
  }

  function snapshot() {
    return {
      gateways: order.map((gateway) => {
        const rooms = [...gatewayRooms.get(gateway)].sort()
        const sockets = [...clientPlacements.values()].filter((placement) => placement.gateway === gateway).length
        return {
          gateway,
          status: statuses.get(gateway),
          sockets,
          rooms,
          roomSubscriptions: rooms.length,
        }
      }),
      rooms: [...roomMembers.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([roomId, members]) => ({
        roomId,
        members: [...members.entries()].sort(([left], [right]) => left.localeCompare(right))
          .map(([clientId, gateway]) => ({ clientId, gateway })),
      })),
    }
  }

  return Object.freeze({
    policy: validPolicy,
    gatewayIds: Object.freeze(order),
    planInitialPlacement,
    planReconnect,
    disconnectClient,
    setGatewayStatus,
    markDraining: (replicaId) => setGatewayStatus(replicaId, 'draining'),
    markReady: (replicaId) => setGatewayStatus(replicaId, 'ready'),
    markUnavailable: (replicaId) => setGatewayStatus(replicaId, 'unavailable'),
    subscriptionCount: (replicaId) => gatewayRooms.get(assertGateway(replicaId, 'replicaId')).size,
    snapshot,
  })
}
