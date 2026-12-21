import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { X509Certificate } from 'node:crypto'
import { createSecureContext } from 'node:tls'
import { Agent } from 'undici'
import { createFaultRelayServer } from './fault-transport.mjs'
import { canonicalGatewayOrigin, createGatewayResolver, recordGatewayConnection } from './placement.mjs'
import { collectSecretStrings, createTargetSecretResolver, resolveTargetDependencySecrets } from './target-dependencies.mjs'
import { createTargetLifecycleController } from './target-lifecycle.mjs'
import { createAuthorizedTelemetrySource } from './telemetry.mjs'

const ROLES = { gateway: 'gateway', 'room-worker': 'worker', 'preparation-worker': 'prep' }
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const TOKEN = /^[\x21-\x7e]{16,512}$/

class TargetRuntimeError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function requireTarget(condition, code) {
  if (!condition) throw new TargetRuntimeError(code)
}

function parseObject(text, code) {
  let value
  try { value = JSON.parse(text) } catch { throw new TargetRuntimeError(code) }
  requireTarget(value && typeof value === 'object' && !Array.isArray(value), code)
  return value
}

export async function loadTargetSecretStore(filename, read = readFile) {
  requireTarget(typeof filename === 'string' && filename.trim(), 'TARGET_SECRET_FILE_REQUIRED')
  let text
  try { text = await read(filename, 'utf8') } catch { throw new TargetRuntimeError('TARGET_SECRET_FILE_UNREADABLE') }
  const values = parseObject(text, 'TARGET_SECRET_FILE_INVALID')
  return async (ref) => {
    requireTarget(Object.hasOwn(values, ref) && typeof values[ref] === 'string' && values[ref].trim(),
      'TARGET_SECRET_MISSING')
    return values[ref]
  }
}

function checkedCa(pem) {
  if (pem === undefined) return undefined
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  try {
    requireTarget(blocks.length && blocks.every((part) => new X509Certificate(part).ca), 'TARGET_CA_INVALID')
  } catch {
    throw new TargetRuntimeError('TARGET_CA_INVALID')
  }
  return blocks.join('\n')
}

function relayPlan(manifest, text) {
  const { host, port, cert, key, credentials } = parseObject(text, 'TARGET_RELAY_CONFIG_INVALID')
  requireTarget(typeof host === 'string' && host.length && Number.isInteger(port) && port > 0 && port <= 65535 &&
    typeof cert === 'string' && typeof key === 'string' && Array.isArray(credentials), 'TARGET_RELAY_CONFIG_INVALID')
  try {
    createSecureContext({ cert, key })
  } catch {
    throw new TargetRuntimeError('TARGET_RELAY_CONFIG_INVALID')
  }
  const roster = [...manifest.gateways, ...manifest.roomWorkers, ...manifest.preparationWorkers]
  const neededReplacements = new Set([manifest.gateways[0], ...manifest.roomWorkers].map(({ replicaId }) => replicaId))
  requireTarget(credentials.length === roster.length + neededReplacements.size, 'TARGET_RELAY_CONFIG_INVALID')
  const initial = []
  const standby = new Map()
  const instances = new Set()
  const tokens = new Set()
  for (const row of credentials) {
    const replica = roster.find(({ replicaId }) => replicaId === row?.replicaId)
    requireTarget(replica && typeof row.instanceId === 'string' && ID.test(row.instanceId) &&
      typeof row.token === 'string' && TOKEN.test(row.token) &&
      !instances.has(row.instanceId) && !tokens.has(row.token), 'TARGET_RELAY_CONFIG_INVALID')
    const identity = {
      replicaId: row.replicaId, instanceId: row.instanceId, token: row.token,
      role: replica.role, revision: replica.revision,
    }
    instances.add(row.instanceId)
    tokens.add(row.token)
    if (row.instanceId === replica.instanceId) initial.push(identity)
    else {
      requireTarget(neededReplacements.has(row.replicaId) && !standby.has(row.replicaId),
        'TARGET_RELAY_CONFIG_INVALID')
      standby.set(row.replicaId, identity)
    }
  }
  requireTarget(initial.length === roster.length && standby.size === neededReplacements.size,
    'TARGET_RELAY_CONFIG_INVALID')
  return { host, port, cert, key, initial, standby, tokens: [...tokens] }
}

function publicIdentity({ replicaId, instanceId, role, revision }) {
  return { replicaId, instanceId, role, revision }
}

function verifyReplica(view, declared, instanceId = declared.instanceId) {
  requireTarget(view && view.active && view.ready && view.role === declared.role &&
    view.instanceId === instanceId && view.revision === declared.revision, 'TARGET_REPLICA_MISMATCH')
  if (view.role === 'gateway') {
    requireTarget(canonicalGatewayOrigin(view.origin) === canonicalGatewayOrigin(declared.origin),
      'TARGET_GATEWAY_ORIGIN_MISMATCH')
  } else {
    requireTarget(view.host === declared.host, 'TARGET_REPLICA_HOST_MISMATCH')
  }
}

export async function createTargetRuntime({
  manifest, secretStore, runContext, clock, onOperationEvent, onProvider = () => {},
}) {
  requireTarget(manifest.secrets.faultRelaySecretRef, 'TARGET_RELAY_CONFIG_REQUIRED')
  const { runId, deploymentSha } = runContext
  requireTarget(manifest.runId === runId && manifest.deploymentSha === deploymentSha, 'TARGET_RUNTIME_CONTEXT_MISMATCH')
  const resolve = createTargetSecretResolver(secretStore)
  const resolveCa = (service, field) => service.caSecretRef === undefined
    ? undefined : resolve(service.caSecretRef, field)
  const [dependencies, jwtSecret, relaySecret, telemetrySecret, telemetryCa, ...gatewayCas] = await Promise.all([
    resolveTargetDependencySecrets({ manifest, secretStore }),
    resolve(manifest.secrets.jwtSecretRef, 'secrets.jwtSecretRef'),
    resolve(manifest.secrets.faultRelaySecretRef, 'secrets.faultRelaySecretRef'),
    resolve(manifest.telemetry.credentialsSecretRef, 'telemetry.credentialsSecretRef'),
    resolveCa(manifest.telemetry, 'telemetry.caSecretRef'),
    ...manifest.gateways.map((gateway, index) => resolveCa(gateway, 'gateways[' + index + '].caSecretRef')),
  ])
  requireTarget(typeof jwtSecret === 'string' && jwtSecret.trim().length >= 32, 'TARGET_JWT_SECRET_INVALID')
  const { token } = parseObject(telemetrySecret, 'TARGET_TELEMETRY_SECRET_INVALID')
  requireTarget(typeof token === 'string' && TOKEN.test(token), 'TARGET_TELEMETRY_SECRET_INVALID')
  const telemetryCaPem = checkedCa(telemetryCa)
  const caByReplica = new Map(manifest.gateways.map(({ replicaId }, index) => [replicaId, checkedCa(gatewayCas[index])]))
  const plan = relayPlan(manifest, relaySecret)
  const roster = [...manifest.gateways, ...manifest.roomWorkers, ...manifest.preparationWorkers]
  const lifecycle = createTargetLifecycleController({
    manifest, secrets: dependencies, runContext,
    ...(clock !== undefined ? { clock } : {}),
    ...(onOperationEvent !== undefined ? { onOperationEvent } : {}),
  })
  const workerSignals = new Map()
  const preparationReady = new Set()
  const authorizedStandbys = new Set()
  const replacing = new Set()
  const live = new Map()
  const agents = new Map()
  let heartbeat
  let relayStarted = false
  const relay = createFaultRelayServer({
    boundary: 'staging-mock', env: { MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1' },
    runId, deploymentSha, identities: plan.initial, host: plan.host, port: plan.port,
    tls: { cert: plan.cert, key: plan.key }, idleTimeoutMs: 60000,
    onEvent(event) {
      if (event.type === 'worker-identity' && !workerSignals.has(event.instanceId)) {
        workerSignals.set(event.instanceId, event)
      }
      if (event.type === 'preparation-ready') preparationReady.add(event.instanceId)
      if (event.type === 'provider' && live.get(event.replicaId)?.instanceId === event.instanceId) onProvider(event)
    },
  })
  function dispatcher(ca) {
    if (!agents.has(ca)) agents.set(ca, new Agent({ connect: { ca, rejectUnauthorized: true } }))
    return agents.get(ca)
  }
  const telemetry = createAuthorizedTelemetrySource({
    endpoint: manifest.telemetry.endpoint, token, fetchOptions: { dispatcher: dispatcher(telemetryCaPem) },
  })

  async function attach(view, declared, index, signal) {
    const identity = publicIdentity(view)
    const deadline = performance.now() + 15000
    while (performance.now() < deadline) {
      signal?.throwIfAborted()
      const worker = workerSignals.get(view.instanceId)
      if (relay.connections().some(({ instanceId }) => instanceId === view.instanceId) &&
          (view.role !== 'room-worker' || worker?.replicaId === view.replicaId) &&
          (view.role !== 'preparation-worker' || preparationReady.has(view.instanceId))) {
        if (worker && [...live.values()].some((entry) =>
          entry.active && entry.instanceId !== view.instanceId && entry.roomWorkerId === worker.roomWorkerId)) {
          throw new TargetRuntimeError('TARGET_WORKER_IDENTITY_AMBIGUOUS')
        }
        const ca = caByReplica.get(view.replicaId)
        const record = {
          ...identity, identity, index, lifecycleRole: view.role, role: ROLES[view.role], active: true, ready: true,
          ...(view.role === 'gateway' ? { base: canonicalGatewayOrigin(declared.origin), ca, dispatcher: dispatcher(ca) } : {}),
          ...(worker ? { roomWorkerId: worker.roomWorkerId } : {}),
        }
        live.set(view.replicaId, record)
        return record
      }
      await wait(100, undefined, { signal })
    }
    throw new TargetRuntimeError('TARGET_RELAY_READY_TIMEOUT')
  }

  async function initialize({ signal }) {
    // Verify telemetry authorization and the run binding before enabling fault control.
    await telemetry.load({ runId, deploymentSha, phases: [], signal })
    await relay.listen()
    relayStarted = true
    heartbeat = setInterval(() => {
      for (const identity of relay.connections()) void relay.dispatch(identity, { type: 'sample' }).catch(() => {})
    }, 10000).unref()
    const deadline = performance.now() + 30000
    let byId
    for (;;) {
      const listed = await lifecycle.initialize({ signal })
      byId = new Map(listed.map((entry) => [entry.replicaId, entry]))
      requireTarget(listed.length === roster.length &&
        roster.every((declared) => {
          const view = byId.get(declared.replicaId)
          return view && view.instanceId === declared.instanceId &&
            view.revision === declared.revision && view.role === declared.role
        }), 'TARGET_REPLICA_MISMATCH')
      if (listed.every(({ ready, active }) => ready && active)) break
      requireTarget(performance.now() < deadline, 'TARGET_REPLICA_READY_TIMEOUT')
      await wait(250, undefined, { signal })
    }
    for (const declared of roster) verifyReplica(byId.get(declared.replicaId), declared)
    const group = (entries) => Promise.all(entries.map((entry, index) =>
      attach(byId.get(entry.replicaId), entry, index, signal)))
    const [gateways, workers, preparations] = await Promise.all([
      group(manifest.gateways), group(manifest.roomWorkers), group(manifest.preparationWorkers),
    ])
    return { gateways, workers, preparations }
  }

  async function replace(previous, actionId, signal) {
    const { replicaId, instanceId, lifecycleRole } = previous
    signal?.throwIfAborted()
    const next = plan.standby.get(replicaId)
    requireTarget(next && next.instanceId !== instanceId && live.get(replicaId) === previous && !replacing.has(replicaId),
      'TARGET_REPLACEMENT_UNAUTHORIZED')
    replacing.add(replicaId)
    try {
      const current = await lifecycle.resolveReplica({ replicaId }, { signal })
      const observedReplacement = lifecycle.listRecords().some((record) =>
        record.actionId === actionId && record.replicaId === replicaId && record.previousInstanceId === instanceId &&
        record.nextInstanceId === next.instanceId && record.outcome === 'replaced')
      requireTarget(current.role === lifecycleRole &&
        (current.instanceId === instanceId && !current.active ||
          current.instanceId === next.instanceId && observedReplacement), 'TARGET_REPLACEMENT_UNAUTHORIZED')
      signal?.throwIfAborted()
      // The controller confirmed the old instance stopped. Stage the next
      // credential before the start request so the preload can become ready.
      previous.active = false
      if (!authorizedStandbys.has(next.instanceId)) {
        relay.authorizeInstance(next)
        authorizedStandbys.add(next.instanceId)
      }
      const replaceReplica = lifecycleRole === 'gateway' ? lifecycle.replaceGateway : lifecycle.replaceWorker
      const operation = await replaceReplica({ replicaId, previousInstanceId: instanceId, actionId, signal })
      requireTarget(operation.nextInstanceId === next.instanceId, 'TARGET_REPLACEMENT_UNAUTHORIZED')
      const view = await lifecycle.resolveReplica({ replicaId }, { signal })
      const declared = roster.find((row) => row.replicaId === replicaId)
      verifyReplica(view, declared, next.instanceId)
      const replacement = await attach(view, declared, previous.index, signal)
      relay.retireInstance({ replicaId, instanceId })
      return { operation, replacement }
    } finally {
      replacing.delete(replicaId)
    }
  }

  function connectedInstances() {
    return new Set(relay.connections().map(({ instanceId }) => instanceId))
  }

  function connectionIdentity(gate) {
    const connections = connectedInstances()
    const resolver = createGatewayResolver([...live.values()].filter(({ role }) => role === 'gateway').map((record) => ({
      ...record.identity, origin: record.base, active: record.active, ready: record.ready && !record.draining && connections.has(record.instanceId),
    })), { deploymentSha })
    const connected = recordGatewayConnection({
      origin: gate.base, resolver, plannedReplicaId: gate.replicaId,
      plannedInstanceId: gate.instanceId, deploymentSha,
    })
    requireTarget(connected.status === 'passed', 'TARGET_GATEWAY_ORIGIN_MISMATCH')
    return publicIdentity(connected)
  }

  return {
    lifecycle, initialize, replace, connectionIdentity, jwtSecret,
    secretValues: collectSecretStrings([dependencies, jwtSecret, token, plan.tokens, plan.key, plan.cert, gatewayCas, telemetryCa]),
    loadTelemetry: (phases, signal) => telemetry.load({ runId, deploymentSha, phases, signal }),
    armFault: (replica, id) => relay.dispatch(replica.identity, { type: 'arm', id }, { actionId: id }),
    disarmFault: (replica, id) => relay.dispatch(replica.identity, { type: 'disarm', id }, { actionId: id }),
    faultReached: (replica, id, stage, requestId) => relay.events.some((event) => event.type === 'fault' &&
      event.replicaId === replica.replicaId && event.instanceId === replica.instanceId &&
      event.id === id && event.actionId === id && event.stage === stage && event.requestId === requestId),
    readyCount(role) {
      const connected = connectedInstances()
      return [...live.values()].filter((entry) => entry.lifecycleRole === role && entry.active &&
        entry.ready && !entry.draining && connected.has(entry.instanceId)).length
    },
    async quiesce() {
      if (!relayStarted) return
      clearInterval(heartbeat)
      await relay.close()
      const signal = AbortSignal.timeout(45000)
      for (;;) {
        const replicas = await lifecycle.initialize({ signal })
        const byId = new Map(replicas.map((entry) => [entry.replicaId, entry]))
        if (replicas.length === roster.length && roster.every((declared) => {
          const entry = byId.get(declared.replicaId)
          if (!entry || entry.role !== declared.role || entry.active) return false
          const standby = plan.standby.get(declared.replicaId)
          return entry.instanceId === declared.instanceId ||
            entry.instanceId === standby?.instanceId && authorizedStandbys.has(entry.instanceId)
        })) return
        await wait(300, undefined, { signal })
      }
    },
    async close() {
      clearInterval(heartbeat)
      await Promise.allSettled([relay.close(), lifecycle.close(), ...[...agents.values()].map((agent) => agent.destroy())])
    },
  }
}
