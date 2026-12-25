import { randomUUID, timingSafeEqual } from 'node:crypto'
import https from 'node:https'
import { canonicalGatewayOrigin } from './placement.mjs'
import { requestChildCausalAck } from './target-causal-ack.mjs'
import { validTargetExitProof } from './target-causal-proof.mjs'

export const DEFAULT_CONTROLLER_LIMITS = Object.freeze({
  maxBodyBytes: 64 * 1024,
  ackTimeoutMs: 3_000,
  sendTimeoutMs: 3_000,
  exitTimeoutMs: 15_000,
})

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SIGNAL_PATTERN = /^[A-Z0-9]{1,16}$/
const CODE_PATTERN = /^[A-Z0-9_]{1,64}$/
const BASE_PATH_PATTERN = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/
const TOKEN_PATTERN = /^[\x21-\x7e]{16,}$/
const ALL_ROLES = new Set(['gateway', 'room-worker', 'preparation-worker'])
const WORKER_ROLES = new Set(['room-worker', 'preparation-worker'])
const KILL_SIGNALS = new Set(['SIGTERM', 'SIGKILL'])
const DRAIN_KEYS = [
  'schemaVersion', 'runId', 'deploymentSha', 'actionId', 'operation', 'replicaId', 'role', 'instanceId',
]
const STOP_KEYS = [...DRAIN_KEYS, 'killSignal']
const REPLACE_KEYS = [
  'schemaVersion', 'runId', 'deploymentSha', 'actionId', 'operation', 'replicaId', 'role', 'previousInstanceId',
]

export class ReferenceControllerError extends Error {
  constructor(code, status = 400) {
    super(code)
    this.name = 'ReferenceControllerError'
    this.code = code
    this.status = status
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype

const isUtcIso = (value) =>
  typeof value === 'string' && UTC_PATTERN.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

const isValidId = (value) => typeof value === 'string' && ID_PATTERN.test(value)
const isValidSha = (value) => typeof value === 'string' && SHA_PATTERN.test(value) && !/^0{40}$/.test(value)
const isPositiveInt = (value) => Number.isSafeInteger(value) && value > 0

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}'
}

function sameKeys(value, expected) {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}

function normalizeBasePath(value) {
  if (value === '' || value === undefined) return ''
  if (
    typeof value !== 'string' ||
    !BASE_PATH_PATTERN.test(value) ||
    value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new ReferenceControllerError('INVALID_BASE_PATH')
  }
  return value === '/' ? '' : value
}

function normalizeLimits(input) {
  const limits = { ...DEFAULT_CONTROLLER_LIMITS, ...(input ?? {}) }
  for (const key of Object.keys(DEFAULT_CONTROLLER_LIMITS)) {
    if (!isPositiveInt(limits[key])) {
      throw new ReferenceControllerError('INVALID_LIMIT')
    }
  }
  return Object.freeze(limits)
}

function validateResources(resources) {
  if (resources === undefined) return undefined
  if (!isPlainObject(resources)) throw new ReferenceControllerError('INVALID_RESOURCES')
  const normalized = {}
  for (const key of Object.keys(resources)) {
    if (key !== 'cpuMillis' && key !== 'memoryBytes') {
      throw new ReferenceControllerError('INVALID_RESOURCES')
    }
    if (resources[key] !== undefined) {
      if (!isPositiveInt(resources[key])) throw new ReferenceControllerError('INVALID_RESOURCES')
      normalized[key] = resources[key]
    }
  }
  return Object.keys(normalized).length ? normalized : undefined
}

function validateChild(child) {
  if (!child || typeof child.send !== 'function' || typeof child.on !== 'function' ||
      typeof child.once !== 'function' || typeof child.off !== 'function' ||
      typeof child.kill !== 'function') {
    throw new ReferenceControllerError('INVALID_CHILD_HANDLE')
  }
}

function validateActionRequest(request) {
  if (!isPlainObject(request) || request.schemaVersion !== 1) return { ok: false, code: 'INVALID_REQUEST' }
  if (!isValidId(request.runId) || !isValidSha(request.deploymentSha) ||
      !isValidId(request.actionId) || !isValidId(request.replicaId)) {
    return { ok: false, code: 'INVALID_REQUEST' }
  }
  if (request.operation === 'drainGateway') {
    const keys = Object.hasOwn(request, 'reason') ? [...DRAIN_KEYS, 'reason'] : DRAIN_KEYS
    if (!sameKeys(request, keys) || request.role !== 'gateway' || !isValidId(request.instanceId)) {
      return { ok: false, code: 'INVALID_REQUEST' }
    }
    if (Object.hasOwn(request, 'reason') &&
        (typeof request.reason !== 'string' || request.reason.length === 0 || request.reason.length > 256)) {
      return { ok: false, code: 'INVALID_REQUEST' }
    }
    return { ok: true, kind: 'drain' }
  }
  if (request.operation === 'stopWorker') {
    if (!sameKeys(request, STOP_KEYS) || !WORKER_ROLES.has(request.role) ||
        !isValidId(request.instanceId) || !KILL_SIGNALS.has(request.killSignal)) {
      return { ok: false, code: 'INVALID_REQUEST' }
    }
    return { ok: true, kind: 'stop' }
  }
  if (request.operation === 'replaceGateway' || request.operation === 'replaceWorker') {
    const validRole = request.operation === 'replaceGateway'
      ? request.role === 'gateway'
      : WORKER_ROLES.has(request.role)
    if (!sameKeys(request, REPLACE_KEYS) || !validRole || !isValidId(request.previousInstanceId)) {
      return { ok: false, code: 'INVALID_REQUEST' }
    }
    return { ok: true, kind: 'replace' }
  }
  return { ok: false, code: 'INVALID_OPERATION' }
}

function sendRaw(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  if (!res.headersSent) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      ...extraHeaders,
    })
  }
  res.end(text)
}

function sendJson(res, body, status = 200, extraHeaders = {}) {
  sendRaw(res, status, JSON.stringify(body), extraHeaders)
}

function readRequestBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > maxBodyBytes) {
        finish(new ReferenceControllerError('BODY_TOO_LARGE', 413))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => finish(new ReferenceControllerError('REQUEST_ERROR', 400)))
  })
}

function sendChildMessage(child, message, timeoutMs) {
  if (child.connected === false || child.exitCode != null || child.signalCode != null) {
    return Promise.reject(new ReferenceControllerError('IPC_DISCONNECTED', 409))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => finish(new ReferenceControllerError('IPC_SEND_TIMEOUT', 409)), timeoutMs)
    timer.unref?.()
    try {
      child.send(message, (error) => {
        if (error) finish(new ReferenceControllerError('IPC_SEND_FAILED', 409))
        else finish(null)
      })
    } catch {
      finish(new ReferenceControllerError('IPC_SEND_FAILED', 409))
    }
  })
}

function publicReplica(record) {
  return {
    replicaId: record.replicaId,
    instanceId: record.instanceId,
    role: record.role,
    revision: record.revision,
    ready: record.ready,
    active: record.active,
    ...(record.origin === undefined ? {} : { origin: record.origin }),
    ...(record.host === undefined ? {} : { host: record.host }),
    ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
    ...(record.readyAt === undefined ? {} : { readyAt: record.readyAt }),
    ...(record.exitedAt === undefined ? {} : { exitedAt: record.exitedAt }),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    ...(record.signal === undefined ? {} : { signal: record.signal }),
    ...(record.pid === undefined ? {} : { pid: record.pid }),
    ...(record.resources === undefined ? {} : { resources: record.resources }),
  }
}

export async function createReferenceTargetController({
  runId,
  deploymentSha,
  token,
  tls,
  basePath = '',
  host = '127.0.0.1',
  port = 0,
  controllerEpoch = randomUUID(),
  limits: rawLimits,
  onEvent = () => {},
  spawnReplica = null,
  confirmFixture = null,
} = {}) {
  if (!isValidId(runId)) throw new ReferenceControllerError('INVALID_RUN_ID')
  if (!isValidSha(deploymentSha)) throw new ReferenceControllerError('INVALID_DEPLOYMENT_SHA')
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new ReferenceControllerError('INVALID_TOKEN')
  }
  if (!isValidId(controllerEpoch)) throw new ReferenceControllerError('INVALID_CONTROLLER_EPOCH')
  if (!isPlainObject(tls) || (!Buffer.isBuffer(tls.cert) && typeof tls.cert !== 'string') ||
      (!Buffer.isBuffer(tls.key) && typeof tls.key !== 'string')) {
    throw new ReferenceControllerError('INVALID_TLS_CONFIG')
  }
  if (typeof host !== 'string' || host.length === 0) throw new ReferenceControllerError('INVALID_HOST')
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new ReferenceControllerError('INVALID_PORT')
  if (spawnReplica !== null && typeof spawnReplica !== 'function') {
    throw new ReferenceControllerError('INVALID_SPAWN_CALLBACK')
  }
  if (confirmFixture !== null && typeof confirmFixture !== 'function') {
    throw new ReferenceControllerError('INVALID_CONFIRM_CALLBACK')
  }

  const normalizedBasePath = normalizeBasePath(basePath)
  const limits = normalizeLimits(rawLimits)
  const expectedAuth = Buffer.from('Bearer ' + token, 'utf8')
  const replicas = new Map()
  const seenInstanceIds = new Set()
  const actions = new Map()
  const inFlightActions = new Set()
  const inFlightReplicas = new Set()
  let seq = 0

  const emit = (kind, fields = {}) => {
    try { onEvent({ timestamp: new Date().toISOString(), kind, ...fields }) } catch {}
  }

  function authorized(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const actual = Buffer.from(header, 'utf8')
    return actual.length === expectedAuth.length && timingSafeEqual(actual, expectedAuth)
  }

  function rejectAction(res, request, code, status = 409, extra = {}) {
    emit('reject', {
      runId,
      actionId: isValidId(request?.actionId) ? request.actionId : null,
      replicaId: isValidId(request?.replicaId) ? request.replicaId : null,
      instanceId: isValidId(request?.instanceId) ? request.instanceId : null,
      code,
    })
    sendJson(res, { code, ...extra }, status)
  }

  function cleanupRejectedChild(child) {
    if (child && typeof child.kill === 'function' && child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }

  function buildRecord(input, { allowReplaceInactive = false, requireReady = false, expectedRevision = null } = {}) {
    if (!isPlainObject(input)) throw new ReferenceControllerError('INVALID_REPLICA')
    const {
      replicaId,
      instanceId,
      role,
      revision = deploymentSha,
      origin,
      host: replicaHost,
      child,
      ready = true,
      startedAt,
      readyAt,
      resources,
    } = input
    if (!isValidId(replicaId) || !isValidId(instanceId) || !ALL_ROLES.has(role) || !isValidSha(revision)) {
      throw new ReferenceControllerError('INVALID_REPLICA')
    }
    if (expectedRevision !== null && revision !== expectedRevision) {
      throw new ReferenceControllerError('REVISION_MISMATCH', 409)
    }
    if (typeof ready !== 'boolean') {
      throw new ReferenceControllerError('INVALID_READY')
    }
    if (seenInstanceIds.has(instanceId)) {
      throw new ReferenceControllerError('DUPLICATE_INSTANCE', 409)
    }
    const existing = replicas.get(replicaId)
    if (existing) {
      if (!allowReplaceInactive || existing.active) {
        throw new ReferenceControllerError('REPLICA_ACTIVE', 409)
      }
    }
    validateChild(child)
    let normalizedOrigin
    if (role === 'gateway') {
      if (typeof origin !== 'string') throw new ReferenceControllerError('INVALID_ORIGIN')
      normalizedOrigin = canonicalGatewayOrigin(origin, 'origin')
      if (!normalizedOrigin.startsWith('https://')) throw new ReferenceControllerError('INVALID_ORIGIN')
    } else if (typeof replicaHost !== 'string' || replicaHost.length === 0) {
      throw new ReferenceControllerError('INVALID_HOST')
    }
    if (startedAt !== undefined && !isUtcIso(startedAt)) throw new ReferenceControllerError('INVALID_TIMESTAMP')
    if (readyAt !== undefined && !isUtcIso(readyAt)) throw new ReferenceControllerError('INVALID_TIMESTAMP')
    const normalizedResources = validateResources(resources)
    const alreadyExited = child.exitCode != null || child.signalCode != null
    const nowIso = new Date().toISOString()
    const resolvedStartedAt = startedAt ?? nowIso
    const resolvedReadyAt = alreadyExited ? readyAt : (ready ? (readyAt ?? resolvedStartedAt) : readyAt)
    if (resolvedReadyAt !== undefined && Date.parse(resolvedReadyAt) < Date.parse(resolvedStartedAt)) {
      throw new ReferenceControllerError('INVALID_TIMESTAMP')
    }
    if (requireReady && (alreadyExited || !ready || !resolvedReadyAt)) {
      throw new ReferenceControllerError('REPLACE_NOT_READY', 409)
    }
    return {
      replicaId,
      instanceId,
      role,
      revision,
      ready: alreadyExited ? false : ready,
      active: !alreadyExited,
      origin: role === 'gateway' ? normalizedOrigin : undefined,
      host: role === 'gateway' ? undefined : replicaHost,
      startedAt: resolvedStartedAt,
      readyAt: resolvedReadyAt,
      exitedAt: alreadyExited ? nowIso : undefined,
      exitCode: alreadyExited && Number.isSafeInteger(child.exitCode) && child.exitCode >= 0 ? child.exitCode : undefined,
      signal: alreadyExited && typeof child.signalCode === 'string' && SIGNAL_PATTERN.test(child.signalCode)
        ? child.signalCode
        : undefined,
      pid: isPositiveInt(child.pid) ? child.pid : undefined,
      resources: normalizedResources,
      child,
      exitPromise: null,
    }
  }

  function commitRecord(record) {
    const alreadyExited = !record.active
    record.exitPromise = alreadyExited
      ? Promise.resolve({
        exitedAt: record.exitedAt,
        exitCode: record.exitCode,
        signal: record.signal,
      })
      : new Promise((resolve) => {
        record.child.once('exit', (code, signal) => {
          const exitedAt = new Date().toISOString()
          record.active = false
          record.ready = false
          record.exitedAt = exitedAt
          if (Number.isSafeInteger(code) && code >= 0) record.exitCode = code
          if (typeof signal === 'string' && SIGNAL_PATTERN.test(signal)) record.signal = signal
          resolve({
            exitedAt,
            exitCode: record.exitCode,
            signal: record.signal,
          })
        })
      })
    seenInstanceIds.add(record.instanceId)
    replicas.set(record.replicaId, record)
    return record
  }

  function registerReplica(input, options) {
    return publicReplica(commitRecord(buildRecord(input, options)))
  }

  async function waitForRecordExit(record) {
    let timer
    try {
      return await Promise.race([
        record.exitPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), limits.exitTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async function handleExitAction(request, record, res) {
    const { actionId, operation, replicaId, instanceId } = request
    if (record.instanceId !== instanceId) {
      rejectAction(res, request, 'STALE_INSTANCE')
      return
    }
    if (!record.active || record.child.exitCode != null || record.child.signalCode != null) {
      rejectAction(res, request, 'ALREADY_EXITED')
      return
    }
    const acceptedSeq = ++seq
    emit('accept', { runId, actionId, operation, replicaId, instanceId })
    const challengeId = randomUUID()
    let ack
    try {
      ack = await requestChildCausalAck({
        child: record.child,
        runId,
        actionId,
        replicaId,
        instanceId,
        challengeId,
        controllerEpoch,
        timeoutMs: limits.ackTimeoutMs,
      })
    } catch (error) {
      const reason = typeof error?.code === 'string' && CODE_PATTERN.test(error.code)
        ? error.code
        : 'CAUSAL_ACK_FAILED'
      rejectAction(res, request, 'CAUSAL_ACK_FAILED', 409, { reason })
      return
    }
    const ackSeq = ++seq
    emit('ack', { runId, actionId, replicaId, instanceId, challengeId })
    if (!record.active || record.child.exitCode != null || record.child.signalCode != null) {
      rejectAction(res, request, 'ALREADY_EXITED')
      return
    }
    if (operation === 'drainGateway') {
      const notice = {
        runId,
        deploymentSha,
        actionId,
        replicaId,
        instanceId,
        controllerEpoch,
      }
      try {
        await sendChildMessage(record.child, { type: 'drain', notice }, limits.sendTimeoutMs)
      } catch {
        rejectAction(res, request, 'DRAIN_DELIVERY_FAILED')
        return
      }
    } else {
      let killed = false
      try { killed = record.child.kill(request.killSignal) } catch {}
      if (!killed && record.child.exitCode === null && record.child.signalCode === null) {
        rejectAction(res, request, 'SIGNAL_FAILED')
        return
      }
    }
    const exit = await waitForRecordExit(record)
    if (!exit) {
      rejectAction(res, request, 'EXIT_TIMEOUT', 504)
      return
    }
    const exitObservedSeq = ++seq
    emit('exit', {
      runId,
      actionId,
      replicaId,
      instanceId,
      exitCode: exit.exitCode ?? null,
      signal: exit.signal ?? null,
      exitedAt: exit.exitedAt,
    })
    const causalProof = {
      schemaVersion: 1,
      kind: 'child-ipc-ack',
      controllerEpoch,
      request,
      challengeId: ack.challengeId,
      acceptedSeq,
      acknowledgement: {
        seq: ackSeq,
        challengeId: ack.challengeId,
        controllerEpoch: ack.controllerEpoch,
        runId: ack.runId,
        actionId: ack.actionId,
        replicaId: ack.replicaId,
        instanceId: ack.instanceId,
      },
      exitObservedSeq,
      exitedAt: exit.exitedAt,
    }
    if (!validTargetExitProof(causalProof, request, exit.exitedAt)) {
      rejectAction(res, request, 'PROOF_BUILD_FAILED', 500)
      return
    }
    const bodyText = JSON.stringify({
      schemaVersion: 2,
      runId,
      deploymentSha,
      actionId,
      operation,
      replica: publicReplica(record),
      exit: {
        exited: true,
        exitedAt: exit.exitedAt,
        ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
        ...(exit.signal === undefined ? {} : { signal: exit.signal }),
      },
      causalProof,
    })
    actions.set(actionId, { request, bodyText })
    sendRaw(res, 200, bodyText)
  }

  async function handleReplaceAction(request, record, res) {
    const { actionId, operation, replicaId, role, previousInstanceId } = request
    if (record.instanceId !== previousInstanceId) {
      rejectAction(res, request, 'STALE_INSTANCE')
      return
    }
    if (record.active) {
      rejectAction(res, request, 'REPLICA_ACTIVE')
      return
    }
    if (!spawnReplica) {
      rejectAction(res, request, 'REPLACE_UNAVAILABLE')
      return
    }
    emit('replace_start', { runId, actionId, operation, replicaId, previousInstanceId })
    let spawned
    try {
      spawned = await spawnReplica({ replicaId, role, previousInstanceId, runId, deploymentSha })
    } catch (error) {
      const reason = typeof error?.code === 'string' && CODE_PATTERN.test(error.code)
        ? error.code
        : 'REPLACE_FAILED'
      rejectAction(res, request, 'REPLACE_FAILED', 409, { reason })
      return
    }
    if (!isPlainObject(spawned) || spawned.instanceId === previousInstanceId) {
      cleanupRejectedChild(spawned?.child)
      rejectAction(res, request, 'REPLACE_INVALID_INSTANCE')
      return
    }
    let replacement
    try {
      replacement = commitRecord(buildRecord({
        ...spawned,
        replicaId,
        role,
        revision: spawned.revision === undefined ? deploymentSha : spawned.revision,
        ready: spawned.ready === undefined ? true : spawned.ready,
      }, { allowReplaceInactive: true, requireReady: true, expectedRevision: deploymentSha }))
    } catch (error) {
      cleanupRejectedChild(spawned.child)
      const code = error instanceof ReferenceControllerError ? error.code : 'REPLACE_INVALID_INSTANCE'
      rejectAction(res, request, code)
      return
    }
    emit('replace_ready', {
      runId,
      actionId,
      operation,
      replicaId,
      previousInstanceId,
      instanceId: replacement.instanceId,
      readyAt: replacement.readyAt,
    })
    const bodyText = JSON.stringify({
      schemaVersion: 1,
      runId,
      deploymentSha,
      actionId,
      operation,
      replica: publicReplica(replacement),
      readyAt: replacement.readyAt,
    })
    actions.set(actionId, { request, bodyText })
    sendRaw(res, 200, bodyText)
  }

  async function handleAction(request, res) {
    if (isPlainObject(request) && typeof request.actionId === 'string' && request.actionId.length > 0) {
      const cached = actions.get(request.actionId)
      if (cached) {
        if (stableJson(cached.request) === stableJson(request)) {
          emit('replay', {
            runId,
            actionId: request.actionId,
            operation: cached.request.operation,
            replicaId: cached.request.replicaId,
          })
          sendRaw(res, 200, cached.bodyText)
          return
        }
        rejectAction(res, request, 'ACTION_CONFLICT')
        return
      }
      if (inFlightActions.has(request.actionId)) {
        rejectAction(res, request, 'ACTION_IN_PROGRESS')
        return
      }
    }
    const validated = validateActionRequest(request)
    if (!validated.ok) {
      rejectAction(res, request, validated.code, 400)
      return
    }
    if (request.runId !== runId) {
      rejectAction(res, request, 'RUN_MISMATCH')
      return
    }
    if (request.deploymentSha !== deploymentSha) {
      rejectAction(res, request, 'SHA_MISMATCH')
      return
    }
    const { actionId, replicaId, role } = request
    if (inFlightReplicas.has(replicaId)) {
      rejectAction(res, request, 'ACTION_IN_PROGRESS')
      return
    }
    const record = replicas.get(replicaId)
    if (!record) {
      rejectAction(res, request, 'REPLICA_CONFLICT')
      return
    }
    if (record.role !== role) {
      rejectAction(res, request, 'ROLE_MISMATCH')
      return
    }
    inFlightActions.add(actionId)
    inFlightReplicas.add(replicaId)
    try {
      if (validated.kind === 'replace') await handleReplaceAction(request, record, res)
      else await handleExitAction(request, record, res)
    } finally {
      inFlightActions.delete(actionId)
      inFlightReplicas.delete(replicaId)
    }
  }

  async function handleRequest(req, res) {
    if (!authorized(req)) {
      sendJson(res, { code: 'UNAUTHORIZED' }, 401)
      return
    }
    const requestPath = (req.url ?? '').split('?')[0]
    const replicasPath = normalizedBasePath + '/v1/replicas'
    const actionsPath = normalizedBasePath + '/v1/actions'
    const confirmPath = normalizedBasePath + '/v1/staging-fixture/confirm'

    if (requestPath === replicasPath) {
      if (req.method !== 'GET') {
        sendJson(res, { code: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'GET' })
        return
      }
      sendJson(res, {
        schemaVersion: 1,
        runId,
        deploymentSha,
        generatedAt: new Date().toISOString(),
        replicas: [...replicas.values()].map(publicReplica),
      })
      return
    }

    if (requestPath === actionsPath) {
      if (req.method !== 'POST') {
        sendJson(res, { code: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'POST' })
        return
      }
      let rawBody
      try {
        rawBody = await readRequestBody(req, limits.maxBodyBytes)
      } catch (error) {
        const status = error instanceof ReferenceControllerError ? error.status : 400
        const code = error instanceof ReferenceControllerError ? error.code : 'REQUEST_ERROR'
        sendJson(res, { code }, status)
        return
      }
      let parsed
      try { parsed = JSON.parse(rawBody) } catch {
        sendJson(res, { code: 'INVALID_JSON' }, 400)
        return
      }
      await handleAction(parsed, res)
      return
    }

    if (requestPath === confirmPath) {
      if (!confirmFixture) {
        sendJson(res, { code: 'NOT_FOUND' }, 404)
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, { code: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'POST' })
        return
      }
      let rawBody
      try {
        rawBody = await readRequestBody(req, limits.maxBodyBytes)
      } catch (error) {
        const status = error instanceof ReferenceControllerError ? error.status : 400
        const code = error instanceof ReferenceControllerError ? error.code : 'REQUEST_ERROR'
        sendJson(res, { code }, status)
        return
      }
      let parsed
      try { parsed = JSON.parse(rawBody) } catch {
        sendJson(res, { code: 'INVALID_JSON' }, 400)
        return
      }
      try {
        const response = await confirmFixture(parsed)
        if (!isPlainObject(response)) {
          sendJson(res, { code: 'CONFIRM_INVALID' }, 500)
          return
        }
        sendJson(res, response, 200)
      } catch (error) {
        const status = error instanceof ReferenceControllerError ? error.status : 409
        const code = typeof error?.code === 'string' && CODE_PATTERN.test(error.code)
          ? error.code
          : 'CONFIRM_FAILED'
        sendJson(res, { code }, status)
      }
      return
    }

    sendJson(res, { code: 'NOT_FOUND' }, 404)
  }

  const server = https.createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, (req, res) => {
    void handleRequest(req, res).catch(() => {
      sendJson(res, { code: 'INTERNAL_ERROR' }, 500)
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const displayHost = address.family === 'IPv6' ? `[${address.address}]` : address.address
  const endpoint = `https://${displayHost}:${address.port}${normalizedBasePath}`

  return {
    endpoint,
    controllerEpoch,
    registerReplica,
    listReplicas: () => [...replicas.values()].map(publicReplica),
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
}
