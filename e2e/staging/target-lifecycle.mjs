// HTTPS adapter from the deployment controller contract to the lifecycle
// backend expected by createBackedLifecycleController. The adapter never
// accepts unauthenticated, plaintext, oversized, or ambiguous controller data.
import { X509Certificate } from 'node:crypto'
import https from 'node:https'
import { LifecycleError, createBackedLifecycleController, validateReplicaView } from './lifecycle.mjs'
import { canonicalGatewayOrigin } from './placement.mjs'
import { validTargetExitProof } from './target-causal-proof.mjs'

export const TARGET_LIFECYCLE_VERSION = 1
export const TARGET_LIFECYCLE_WINDOW_SKEW_MS = 5000
export const TARGET_LIFECYCLE_MAX_INVENTORY_AGE_MS = 24 * 60 * 60 * 1000
export const TARGET_LIFECYCLE_PATHS = Object.freeze({
  replicas: '/v1/replicas',
  actions: '/v1/actions',
})

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SIGNAL_PATTERN = /^[A-Z0-9]{1,16}$/
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const TLS_ERROR_PATTERN = /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH|ERR_TLS_CERT)/

export class TargetLifecycleError extends Error {
  constructor(code, { field = null, status = null } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'TargetLifecycleError'
    this.code = code
    this.field = field || null
    if (Number.isSafeInteger(status)) this.status = status
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null, info = {}) {
  throw new TargetLifecycleError(code, { field, ...info })
}

function checkObject(value, field, required, optional = []) {
  if (!isPlainObject(value)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field ? `${field}.<unknown>` : '<unknown>')
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field ? `${field}.${key}` : key)
  }
  return value
}

function isUtcIso(value) {
  return typeof value === 'string' && UTC_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function validateTime(value, field) {
  if (!isUtcIso(value)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field)
  return value
}

function normalizeClock(clock) {
  if (clock === undefined) {
    return { isoNow: () => new Date().toISOString() }
  }
  if (!isPlainObject(clock) || (typeof clock.isoNow !== 'function' && typeof clock.now !== 'function')) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'clock')
  }
  return {
    isoNow: () => {
      let value
      try {
        value = typeof clock.isoNow === 'function'
          ? clock.isoNow()
          : new Date(clock.now()).toISOString()
      } catch {
        fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'clock')
      }
      if (!isUtcIso(value)) fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'clock')
      return value
    },
  }
}

function timeWindow(context, receivedAtIso) {
  const receivedAtMs = Date.parse(receivedAtIso)
  return {
    windowStartMs: context.startedAt === undefined
      ? receivedAtMs - TARGET_LIFECYCLE_MAX_INVENTORY_AGE_MS
      : Date.parse(context.startedAt),
    windowEndMs: receivedAtMs + TARGET_LIFECYCLE_WINDOW_SKEW_MS,
  }
}

function checkTimeInWindow(value, field, bounds) {
  const ms = Date.parse(value)
  if (ms < bounds.windowStartMs || ms > bounds.windowEndMs) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field)
  }
  return ms
}

function checkObservedTime(value, field, bounds, requestedAtIso) {
  const ms = checkTimeInWindow(value, field, bounds)
  if (requestedAtIso !== undefined && ms < Date.parse(requestedAtIso)) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', field)
  }
  return ms
}

function normalizeCertificatePem(text) {
  if (typeof text !== 'string') fail('TARGET_LIFECYCLE_SECRET_INVALID', 'secrets.controller.caPem')
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  if (!blocks.length) fail('TARGET_LIFECYCLE_SECRET_INVALID', 'secrets.controller.caPem')
  for (const block of blocks) {
    let certificate
    try {
      certificate = new X509Certificate(block)
    } catch {
      fail('TARGET_LIFECYCLE_SECRET_INVALID', 'secrets.controller.caPem')
    }
    if (!certificate.ca) fail('TARGET_LIFECYCLE_SECRET_INVALID', 'secrets.controller.caPem')
  }
  return blocks.join('\n') + '\n'
}

function validateEndpoint(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'manifest.controller.endpoint')
  }
  let endpoint
  try {
    endpoint = new URL(value)
  } catch {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'manifest.controller.endpoint')
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'manifest.controller.endpoint')
  }
  return {
    hostname: endpoint.hostname,
    port: endpoint.port || 443,
    basePath: endpoint.pathname.replace(/\/+$/, ''),
  }
}

function validateManifest(manifest, secrets) {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.controller) ||
      typeof manifest.runId !== 'string' || !ID_PATTERN.test(manifest.runId) ||
      typeof manifest.deploymentSha !== 'string' || !SHA_PATTERN.test(manifest.deploymentSha) ||
      /^0{40}$/.test(manifest.deploymentSha)) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'manifest')
  }
  const endpoint = validateEndpoint(manifest.controller.endpoint)
  const token = secrets?.controller?.token
  if (typeof token !== 'string' || !token.length || token.length > 8192 || /[\r\n]/.test(token)) {
    fail('TARGET_LIFECYCLE_SECRET_INVALID', 'secrets.controller.token')
  }
  const ca = secrets?.controller?.caPem === undefined
    ? undefined : normalizeCertificatePem(secrets.controller.caPem)
  return { runId: manifest.runId, deploymentSha: manifest.deploymentSha, endpoint, token, ca }
}

function mapTransportError(error, signal) {
  if (error instanceof TargetLifecycleError) return error
  if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return new TargetLifecycleError('TARGET_LIFECYCLE_ABORTED')
  }
  if (error?.code === 'ETIMEDOUT' || error?.code === 'ESOCKETTIMEDOUT') {
    return new TargetLifecycleError('TARGET_LIFECYCLE_TIMEOUT')
  }
  if (typeof error?.code === 'string' && TLS_ERROR_PATTERN.test(error.code)) {
    return new TargetLifecycleError('TARGET_LIFECYCLE_TLS')
  }
  return new TargetLifecycleError('TARGET_LIFECYCLE_UNAVAILABLE')
}

function validateTimeout(value, fallback) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'timeoutMs')
  }
  return value
}

function parseControllerReplica(raw, envelope, field, context) {
  checkObject(raw, field, ['replicaId', 'instanceId', 'role', 'revision', 'ready', 'active'],
    ['origin', 'host', 'startedAt', 'readyAt', 'exitedAt', 'exitCode', 'signal', 'pid', 'resources'])
  if (raw.resources !== undefined) {
    if (!isPlainObject(raw.resources)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.resources`)
    const resourceKeys = new Set(['cpuMillis', 'memoryBytes'])
    for (const key of Object.keys(raw.resources)) {
      if (!resourceKeys.has(key)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.resources.<unknown>`)
    }
    for (const key of ['cpuMillis', 'memoryBytes']) {
      if (raw.resources[key] !== undefined &&
          (!Number.isSafeInteger(raw.resources[key]) || raw.resources[key] < 1)) {
        fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.resources.${key}`)
      }
    }
  }
  let view
  try {
    view = validateReplicaView({
      ...raw,
      runId: envelope.runId,
      deploymentSha: envelope.deploymentSha,
    }, context)
  } catch (error) {
    if (error instanceof LifecycleError) {
      fail('TARGET_LIFECYCLE_REPLICA_INVALID', `${field}.${error.field ?? 'replica'}`)
    }
    throw error
  }
  if (view.role === 'gateway') {
    if (view.origin === undefined) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.origin`)
    let origin
    try {
      origin = canonicalGatewayOrigin(view.origin, `${field}.origin`)
    } catch {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.origin`)
    }
    if (!origin.startsWith('https://')) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.origin`)
  } else if (view.host === undefined) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `${field}.host`)
  }
  return view
}

function validateReplicaTimesInWindow(view, field, bounds) {
  for (const timeField of ['startedAt', 'readyAt', 'exitedAt']) {
    if (view[timeField] !== undefined) {
      checkTimeInWindow(view[timeField], `${field}.${timeField}`, bounds)
    }
  }
}

function parseReplicaEnvelope(text, context, manifest, receivedAtIso) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID')
  }
  checkObject(body, 'response', ['schemaVersion', 'runId', 'deploymentSha', 'replicas'], ['generatedAt'])
  if (body.schemaVersion !== TARGET_LIFECYCLE_VERSION) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.schemaVersion')
  }
  if (body.runId !== manifest.runId || body.runId !== context.runId) {
    fail('TARGET_LIFECYCLE_RUN_MISMATCH', 'response.runId')
  }
  if (body.deploymentSha !== manifest.deploymentSha || body.deploymentSha !== context.deploymentSha) {
    fail('TARGET_LIFECYCLE_SHA_MISMATCH', 'response.deploymentSha')
  }
  const bounds = timeWindow(context, receivedAtIso)
  if (body.generatedAt !== undefined) {
    validateTime(body.generatedAt, 'response.generatedAt')
    checkTimeInWindow(body.generatedAt, 'response.generatedAt', bounds)
  }
  if (!Array.isArray(body.replicas)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas')
  const replicaIds = new Set()
  const instanceIds = new Set()
  const replicas = body.replicas.map((raw, index) => {
    const view = parseControllerReplica(raw, body, `response.replicas[${index}]`, context)
    validateReplicaTimesInWindow(view, `response.replicas[${index}]`, bounds)
    if (replicaIds.has(view.replicaId)) {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `response.replicas[${index}].replicaId`)
    }
    if (instanceIds.has(view.instanceId)) {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', `response.replicas[${index}].instanceId`)
    }
    replicaIds.add(view.replicaId)
    instanceIds.add(view.instanceId)
    return view
  })
  return { runId: body.runId, deploymentSha: body.deploymentSha, replicas }
}

function parseActionResponse(text, request, manifest, context, timing) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID')
  }
  if (!isPlainObject(body)) fail('TARGET_LIFECYCLE_RESPONSE_INVALID')
  const replacing = request.operation === 'replaceGateway' || request.operation === 'replaceWorker'
  const v2 = body.schemaVersion === 2
  const required = ['schemaVersion', 'runId', 'deploymentSha', 'actionId', 'operation', 'replica']
  const optional = replacing ? ['readyAt'] : ['exit', ...(v2 ? ['causalProof'] : [])]
  checkObject(body, 'response', required, optional)
  if ((body.schemaVersion !== TARGET_LIFECYCLE_VERSION && !v2) || (v2 && replacing)) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.schemaVersion')
  }
  if (body.runId !== manifest.runId || body.runId !== context.runId) {
    fail('TARGET_LIFECYCLE_RUN_MISMATCH', 'response.runId')
  }
  if (body.deploymentSha !== manifest.deploymentSha || body.deploymentSha !== context.deploymentSha) {
    fail('TARGET_LIFECYCLE_SHA_MISMATCH', 'response.deploymentSha')
  }
  if (body.actionId !== request.actionId) fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.actionId')
  if (body.operation !== request.operation) fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.operation')
  const replica = parseControllerReplica(body.replica, {
    runId: body.runId, deploymentSha: body.deploymentSha,
  }, 'response.replica', context)
  if (replica.replicaId !== request.replicaId) {
    fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.replicaId')
  }
  if (replica.role !== request.role) {
    fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.role')
  }
  const bounds = timeWindow(context, timing.receivedAt)
  validateReplicaTimesInWindow(replica, 'response.replica', bounds)
  if (replacing) {
    if (!replica.active || !replica.ready) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replica.ready')
    if (replica.instanceId === request.previousInstanceId) {
      fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.instanceId')
    }
    if (body.readyAt !== undefined && replica.readyAt !== undefined && body.readyAt !== replica.readyAt) {
      fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.readyAt')
    }
    const readyAt = body.readyAt === undefined ? replica.readyAt : body.readyAt
    if (readyAt === undefined) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.readyAt')
    validateTime(readyAt, body.readyAt === undefined ? 'response.replica.readyAt' : 'response.readyAt')
    const readyAtMs = checkObservedTime(
      readyAt,
      body.readyAt === undefined ? 'response.replica.readyAt' : 'response.readyAt',
      bounds,
      timing.requestedAt,
    )
    if (replica.startedAt !== undefined && readyAtMs < Date.parse(replica.startedAt)) {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.readyAt')
    }
    return {
      replica,
      readyAt,
      evidence: { targetController: true, actionId: request.actionId, operation: request.operation },
    }
  }
  const exit = checkObject(body.exit, 'response.exit', ['exited'], ['exitCode', 'signal', 'exitedAt'])
  if (exit.exited !== true) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exited')
  if (replica.instanceId !== request.instanceId) {
    fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.instanceId')
  }
  if (replica.active) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replica.active')
  if (exit.exitCode !== undefined && (!Number.isSafeInteger(exit.exitCode) || exit.exitCode < 0)) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exitCode')
  }
  if (exit.signal !== undefined && (typeof exit.signal !== 'string' || !SIGNAL_PATTERN.test(exit.signal))) {
    fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.signal')
  }
  if (exit.exitedAt !== undefined && replica.exitedAt !== undefined &&
      exit.exitedAt !== replica.exitedAt) {
    fail('TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.exit.exitedAt')
  }
  const exitedAt = exit.exitedAt ?? replica.exitedAt
  if (exitedAt === undefined) fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exitedAt')
  const exitedField = exit.exitedAt === undefined ? 'response.replica.exitedAt' : 'response.exit.exitedAt'
  validateTime(exitedAt, exitedField)
  if (v2) {
    if (!validTargetExitProof(body.causalProof, request, exitedAt)) {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof')
    }
    const exitedAtMs = checkTimeInWindow(exitedAt, exitedField, bounds)
    if (exitedAtMs < Date.parse(timing.requestedAt) - TARGET_LIFECYCLE_WINDOW_SKEW_MS) {
      fail('TARGET_LIFECYCLE_RESPONSE_INVALID', exitedField)
    }
  } else {
    checkObservedTime(exitedAt, exitedField, bounds, timing.requestedAt)
  }
  if (!v2 && replica.exitedAt !== undefined) {
    checkObservedTime(replica.exitedAt, 'response.replica.exitedAt', bounds, timing.requestedAt)
  }
  return {
    exited: true,
    ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
    ...(exit.signal === undefined ? {} : { signal: exit.signal }),
    exitedAt,
    evidence: { targetController: true, actionId: request.actionId, operation: request.operation,
      ...(v2 ? { causalProof: body.causalProof } : {}) },
  }
}

function validateContextMatchesManifest(context, manifest) {
  if (!isPlainObject(context) || context.runId !== manifest.runId ||
      context.deploymentSha !== manifest.deploymentSha) {
    fail('TARGET_LIFECYCLE_CONTEXT_MISMATCH', 'context')
  }
  if (context.startedAt !== undefined && !isUtcIso(context.startedAt)) {
    fail('TARGET_LIFECYCLE_CONTEXT_MISMATCH', 'context.startedAt')
  }
}

function buildActionRequest(operation, input, context, manifest) {
  const base = {
    schemaVersion: TARGET_LIFECYCLE_VERSION,
    runId: manifest.runId,
    deploymentSha: manifest.deploymentSha,
    actionId: input.actionId,
  }
  if (typeof input.actionId !== 'string' || !ID_PATTERN.test(input.actionId)) {
    fail('TARGET_LIFECYCLE_REQUEST_INVALID', 'actionId')
  }
  if (operation === 'drainGateway') {
    const replica = input.replica
    if (!isPlainObject(replica) || replica.role !== 'gateway' ||
        typeof replica.replicaId !== 'string' || !ID_PATTERN.test(replica.replicaId) ||
        typeof replica.instanceId !== 'string' || !ID_PATTERN.test(replica.instanceId)) {
      fail('TARGET_LIFECYCLE_REQUEST_INVALID', 'replica')
    }
    if (input.reason !== undefined &&
        (typeof input.reason !== 'string' || !input.reason || input.reason.length > 256)) {
      fail('TARGET_LIFECYCLE_REQUEST_INVALID', 'reason')
    }
    return {
      request: {
        ...base,
        operation: 'drainGateway',
        replicaId: replica.replicaId,
        role: replica.role,
        instanceId: replica.instanceId,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
      operation: 'drainGateway',
    }
  }
  if (operation === 'replaceGateway' || operation === 'replaceWorker') {
    const workerRole = ['room-worker', 'preparation-worker'].includes(input.role)
    const validRole = operation === 'replaceGateway' ? input.role === 'gateway' : workerRole
    if (typeof input.replicaId !== 'string' || !ID_PATTERN.test(input.replicaId) ||
        typeof input.previousInstanceId !== 'string' || !ID_PATTERN.test(input.previousInstanceId) ||
        !validRole) {
      fail('TARGET_LIFECYCLE_REQUEST_INVALID')
    }
    return {
      request: {
        ...base,
        operation,
        replicaId: input.replicaId,
        role: input.role,
        previousInstanceId: input.previousInstanceId,
      },
      operation,
    }
  }
  if (operation === 'stopWorker') {
    const replica = input.replica
    if (!isPlainObject(replica) ||
        typeof replica.replicaId !== 'string' || !ID_PATTERN.test(replica.replicaId) ||
        typeof replica.instanceId !== 'string' || !ID_PATTERN.test(replica.instanceId) ||
        !['room-worker', 'preparation-worker'].includes(replica.role) ||
        typeof input.killSignal !== 'string' || !['SIGTERM', 'SIGKILL'].includes(input.killSignal)) {
      fail('TARGET_LIFECYCLE_REQUEST_INVALID')
    }
    return {
      request: {
        ...base,
        operation: 'stopWorker',
        replicaId: replica.replicaId,
        role: replica.role,
        instanceId: replica.instanceId,
        killSignal: input.killSignal,
      },
      operation: 'stopWorker',
    }
  }
  fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'operation')
}

export function createTargetLifecycleBackend({ manifest, secrets, timeoutMs = 15_000, clock } = {}) {
  const config = validateManifest(manifest, secrets)
  const defaultTimeout = validateTimeout(timeoutMs, 15_000)
  const time = normalizeClock(clock)

  function requestJson({ method, pathSuffix, body, signal, timeoutMs: callTimeoutMs }) {
    const requestTimeout = validateTimeout(callTimeoutMs, defaultTimeout)
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new TargetLifecycleError('TARGET_LIFECYCLE_ABORTED'))
        return
      }
      let settled = false
      let cleanup = () => {}
      const finish = (error, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve(value)
      }
      const relativePath = config.endpoint.basePath + pathSuffix
      if (relativePath.includes('..') || /[\r\n]/.test(relativePath)) {
        finish(new TargetLifecycleError('TARGET_LIFECYCLE_CONFIG_INVALID', { field: 'manifest.controller.endpoint' }))
        return
      }
      const payload = body === undefined ? null : JSON.stringify(body)
      const req = https.request({
        protocol: 'https:',
        hostname: config.endpoint.hostname,
        port: config.endpoint.port,
        path: relativePath,
        method,
        headers: {
          accept: 'application/json',
          authorization: 'Bearer ' + config.token,
          ...(payload === null ? {} : {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          }),
        },
        ...(config.ca === undefined ? {} : { ca: config.ca }),
        rejectUnauthorized: true,
        agent: false,
        timeout: requestTimeout,
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          finish(null, { status: res.statusCode, text: null })
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > MAX_RESPONSE_BYTES) {
            const error = new TargetLifecycleError('TARGET_LIFECYCLE_RESPONSE_TOO_LARGE')
            finish(error)
            res.destroy()
            req.destroy(error)
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => finish(null, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('aborted', () => finish(new TargetLifecycleError('TARGET_LIFECYCLE_UNAVAILABLE')))
        res.on('error', (error) => finish(mapTransportError(error, signal)))
      })
      const onAbort = () => {
        const error = new TargetLifecycleError('TARGET_LIFECYCLE_ABORTED')
        req.destroy(error)
        finish(error)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      cleanup = () => signal?.removeEventListener('abort', onAbort)
      req.on('timeout', () => {
        const error = new TargetLifecycleError('TARGET_LIFECYCLE_TIMEOUT')
        req.destroy(error)
        finish(error)
      })
      req.on('error', (error) => finish(mapTransportError(error, signal)))
      if (payload !== null) req.write(payload)
      req.end()
    })
  }

  async function fetchReplicas({ context, signal, timeoutMs: callTimeoutMs }) {
    validateContextMatchesManifest(context, manifest)
    const response = await requestJson({
      method: 'GET', pathSuffix: TARGET_LIFECYCLE_PATHS.replicas,
      signal, timeoutMs: callTimeoutMs,
    })
    const receivedAt = time.isoNow()
    if (response.status !== 200) {
      fail('TARGET_LIFECYCLE_REJECTED', 'controller', { status: response.status })
    }
    return parseReplicaEnvelope(response.text, context, manifest, receivedAt)
  }

  async function submitAction(request, { context, signal, timeoutMs: callTimeoutMs }) {
    validateContextMatchesManifest(context, manifest)
    const requestedAt = time.isoNow()
    const response = await requestJson({
      method: 'POST', pathSuffix: TARGET_LIFECYCLE_PATHS.actions,
      body: request, signal, timeoutMs: callTimeoutMs,
    })
    const receivedAt = time.isoNow()
    if (response.status !== 200) {
      fail('TARGET_LIFECYCLE_REJECTED', 'controller', { status: response.status })
    }
    return parseActionResponse(response.text, request, manifest, context, { requestedAt, receivedAt })
  }

  const backend = {
    async listReplicas({ context, signal, timeoutMs: callTimeoutMs }) {
      const envelope = await fetchReplicas({ context, signal, timeoutMs: callTimeoutMs })
      return envelope.replicas
    },
    async resolveReplica({ context, query, signal, timeoutMs: callTimeoutMs }) {
      validateContextMatchesManifest(context, manifest)
      const envelope = await fetchReplicas({ context, signal, timeoutMs: callTimeoutMs })
      if (query.replicaId !== undefined) {
        const match = envelope.replicas.find((replica) => replica.replicaId === query.replicaId)
        if (!match) fail('TARGET_LIFECYCLE_NOT_FOUND', 'replicaId')
        return match
      }
      const matches = envelope.replicas.filter((replica) => replica.origin === query.origin)
      if (!matches.length) fail('TARGET_LIFECYCLE_NOT_FOUND', 'origin')
      if (matches.length > 1) fail('TARGET_LIFECYCLE_ORIGIN_AMBIGUOUS', 'origin')
      return matches[0]
    },
    async drainReplica({ context, replica, actionId, reason, signal, timeoutMs: callTimeoutMs }) {
      const { request } = buildActionRequest('drainGateway', { replica, actionId, reason }, context, manifest)
      return submitAction(request, { context, signal, timeoutMs: callTimeoutMs })
    },
    async startReplica({ context, replicaId, role, previousInstanceId, actionId, signal, timeoutMs: callTimeoutMs }) {
      const operation = role === 'gateway' ? 'replaceGateway' : 'replaceWorker'
      const { request } = buildActionRequest(operation, {
        replicaId, role, previousInstanceId, actionId,
      }, context, manifest)
      return submitAction(request, { context, signal, timeoutMs: callTimeoutMs })
    },
    async stopReplica({ context, replica, actionId, killSignal, signal, timeoutMs: callTimeoutMs }) {
      const { request } = buildActionRequest('stopWorker', {
        replica, actionId, killSignal,
      }, context, manifest)
      return submitAction(request, { context, signal, timeoutMs: callTimeoutMs })
    },
    async close() {},
  }
  return backend
}

export function createTargetLifecycleController({ manifest, secrets, timeoutMs, ...controllerOptions } = {}) {
  const backend = createTargetLifecycleBackend({ manifest, secrets, timeoutMs, clock: controllerOptions.clock })
  if (!isPlainObject(controllerOptions.runContext)) {
    fail('TARGET_LIFECYCLE_CONFIG_INVALID', 'runContext')
  }
  return createBackedLifecycleController({ backend, ...controllerOptions })
}
