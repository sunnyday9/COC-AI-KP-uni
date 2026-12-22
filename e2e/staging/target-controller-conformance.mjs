#!/usr/bin/env node
// Conformance probe for the external staging target controller v2 causal-proof
// contract. Runs bounded HTTPS checks without echoing tokens, CA PEMs, or raw
// response bodies into reports or errors.
import { X509Certificate, randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import https from 'node:https'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { LifecycleError, validateReplicaView } from './lifecycle.mjs'
import { canonicalGatewayOrigin } from './placement.mjs'
import { validTargetExitProof } from './target-causal-proof.mjs'
import {
  TARGET_LIFECYCLE_MAX_INVENTORY_AGE_MS,
  TARGET_LIFECYCLE_PATHS,
  TARGET_LIFECYCLE_VERSION,
  TARGET_LIFECYCLE_WINDOW_SKEW_MS,
} from './target-lifecycle.mjs'

const REPORT_SCHEMA_VERSION = 1
const REPORT_SCOPE = 'target-controller-v2-conformance'
const LOOPBACK_NOTICE =
  'Passing against a loopback mock verifies probe logic only, not external staging controller compliance.'
const DEFAULT_TIMEOUT_MS = 5000
const MAX_TIMEOUT_MS = 300_000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SIGNAL_PATTERN = /^[A-Z0-9]{1,16}$/
const HEADER_SAFE_ASCII_PATTERN = /^[\x20-\x7e]+$/
const TLS_ERROR_PATTERN =
  /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH|ERR_TLS_CERT)/
const WORKER_ROLES = ['room-worker', 'preparation-worker']
const KILL_SIGNALS = ['SIGTERM', 'SIGKILL']
const LIB_CONFIG_KEYS = new Set([
  'endpoint',
  'token',
  'caPem',
  'runId',
  'deploymentSha',
  'startedAt',
  'timeoutMs',
  'requireAll',
  'drainTarget',
  'stopTarget',
  'staleStopTarget',
])
const CLI_CONFIG_KEYS = new Set([
  'endpoint',
  'caFile',
  'runId',
  'deploymentSha',
  'startedAt',
  'timeoutMs',
  'requireAll',
  'drainTarget',
  'stopTarget',
  'staleStopTarget',
])
const DRAIN_TARGET_KEYS = new Set(['replicaId', 'instanceId', 'actionId', 'reason'])
const STOP_TARGET_KEYS = new Set(['replicaId', 'instanceId', 'actionId', 'killSignal'])
const REPLICA_OPTIONAL_KEYS = [
  'origin',
  'host',
  'startedAt',
  'readyAt',
  'exitedAt',
  'exitCode',
  'signal',
  'pid',
  'resources',
]
const REPLICA_REQUIRED_KEYS = ['replicaId', 'instanceId', 'role', 'revision', 'ready', 'active']
const RESOURCE_KEYS = new Set(['cpuMillis', 'memoryBytes'])

export class ConformanceConfigError extends Error {
  constructor(code, field = null) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'ConformanceConfigError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype

function failConfig(code, field = null) {
  throw new ConformanceConfigError(code, field)
}

function isUtcIso(value) {
  return (
    typeof value === 'string' &&
    UTC_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  )
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key]))
      .join(',') +
    '}'
  )
}

function checkAllowedKeys(value, allowed, field) {
  if (!isPlainObject(value)) failConfig('CONFIG_INVALID', field)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) failConfig('CONFIG_UNKNOWN_FIELD', field ? `${field}.${key}` : key)
  }
}

function validateId(value, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) failConfig('CONFIG_INVALID', field)
  return value
}

function validateSha(value, field) {
  if (typeof value !== 'string' || !SHA_PATTERN.test(value) || /^0{40}$/.test(value)) {
    failConfig('CONFIG_INVALID', field)
  }
  return value
}

function validateEndpoint(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\r\n]/.test(value)) {
    failConfig('ENDPOINT_INVALID', 'endpoint')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    failConfig('ENDPOINT_INVALID', 'endpoint')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    failConfig('ENDPOINT_INVALID', 'endpoint')
  }
  const basePath = parsed.pathname.replace(/\/+$/, '')
  if (basePath.includes('..') || /[\r\n]/.test(basePath)) {
    failConfig('ENDPOINT_INVALID', 'endpoint')
  }
  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
    port: parsed.port || 443,
    basePath,
  }
}

function validateToken(value) {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > 8192 ||
    /[\r\n]/.test(value) ||
    !HEADER_SAFE_ASCII_PATTERN.test(value) ||
    !value.trim().length
  ) {
    failConfig('SECRET_INVALID', 'token')
  }
  return value
}

function validateCaPem(text) {
  if (typeof text !== 'string') failConfig('CA_INVALID', 'caPem')
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  if (!blocks.length) failConfig('CA_INVALID', 'caPem')
  for (const block of blocks) {
    let certificate
    try {
      certificate = new X509Certificate(block)
    } catch {
      failConfig('CA_INVALID', 'caPem')
    }
    if (!certificate.ca) failConfig('CA_INVALID', 'caPem')
  }
  return blocks.join('\n') + '\n'
}

function validateDrainTarget(raw) {
  if (raw === undefined) return null
  checkAllowedKeys(raw, DRAIN_TARGET_KEYS, 'drainTarget')
  const replicaId = validateId(raw.replicaId, 'drainTarget.replicaId')
  const instanceId = validateId(raw.instanceId, 'drainTarget.instanceId')
  const actionId =
    raw.actionId === undefined
      ? `conformance-drain-${randomUUID()}`
      : validateId(raw.actionId, 'drainTarget.actionId')
  const reason = raw.reason === undefined ? 'conformance-drain' : raw.reason
  if (typeof reason !== 'string' || !reason.length || reason.length > 256) {
    failConfig('CONFIG_INVALID', 'drainTarget.reason')
  }
  return { replicaId, instanceId, actionId, reason }
}

function validateStopTarget(raw, field) {
  if (raw === undefined) return null
  checkAllowedKeys(raw, STOP_TARGET_KEYS, field)
  const replicaId = validateId(raw.replicaId, `${field}.replicaId`)
  const instanceId = validateId(raw.instanceId, `${field}.instanceId`)
  const actionId =
    raw.actionId === undefined
      ? `conformance-${field === 'stopTarget' ? 'stop' : 'stale-stop'}-${randomUUID()}`
      : validateId(raw.actionId, `${field}.actionId`)
  const killSignal = raw.killSignal === undefined ? 'SIGTERM' : raw.killSignal
  if (typeof killSignal !== 'string' || !KILL_SIGNALS.includes(killSignal)) {
    failConfig('CONFIG_INVALID', `${field}.killSignal`)
  }
  return { replicaId, instanceId, actionId, killSignal }
}

function validateConfig(options) {
  if (!isPlainObject(options)) failConfig('CONFIG_INVALID')
  checkAllowedKeys(options, LIB_CONFIG_KEYS, '')
  const endpoint = validateEndpoint(options.endpoint)
  const token = validateToken(options.token)
  const caPem = options.caPem === undefined ? undefined : validateCaPem(options.caPem)
  const runId = validateId(options.runId, 'runId')
  const deploymentSha = validateSha(options.deploymentSha, 'deploymentSha')
  if (options.startedAt !== undefined && !isUtcIso(options.startedAt)) {
    failConfig('CONFIG_INVALID', 'startedAt')
  }
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    failConfig('CONFIG_INVALID', 'timeoutMs')
  }
  if (options.requireAll !== undefined && typeof options.requireAll !== 'boolean') {
    failConfig('CONFIG_INVALID', 'requireAll')
  }
  const drainTarget = validateDrainTarget(options.drainTarget)
  const stopTarget = validateStopTarget(options.stopTarget, 'stopTarget')
  const staleStopTarget = validateStopTarget(options.staleStopTarget, 'staleStopTarget')
  const seenActionIds = new Set()
  const seenReplicaIds = new Set()
  for (const [name, target] of [
    ['drainTarget', drainTarget],
    ['stopTarget', stopTarget],
    ['staleStopTarget', staleStopTarget],
  ]) {
    if (!target) continue
    if (seenActionIds.has(target.actionId)) failConfig('CONFIG_DUPLICATE_ACTION_ID', `${name}.actionId`)
    if (seenReplicaIds.has(target.replicaId)) failConfig('CONFIG_DUPLICATE_REPLICA_ID', `${name}.replicaId`)
    seenActionIds.add(target.actionId)
    seenReplicaIds.add(target.replicaId)
  }
  return {
    endpoint,
    endpointOrigin: endpoint.origin,
    token,
    caPem,
    runId,
    deploymentSha,
    startedAt: options.startedAt,
    timeoutMs,
    requireAll: Boolean(options.requireAll),
    drainTarget,
    stopTarget,
    staleStopTarget,
  }
}

function makeResult(id, status, code, { field = null, httpStatus = null, detail, observedSkewMs } = {}) {
  return {
    id,
    status,
    code,
    field,
    httpStatus,
    detail,
    ...(observedSkewMs === undefined ? {} : { observedSkewMs }),
  }
}

function checkObjectShape(value, field, required, optional = []) {
  if (!isPlainObject(value)) return { ok: false, code: 'RESPONSE_INVALID', field }
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      return { ok: false, code: 'RESPONSE_INVALID', field: field ? `${field}.<unknown>` : '<unknown>' }
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      return { ok: false, code: 'RESPONSE_INVALID', field: field ? `${field}.${key}` : key }
    }
  }
  return { ok: true }
}

function timeWindow(config, receivedAtIso) {
  const receivedAtMs = Date.parse(receivedAtIso)
  return {
    windowStartMs:
      config.startedAt === undefined
        ? receivedAtMs - TARGET_LIFECYCLE_MAX_INVENTORY_AGE_MS
        : Date.parse(config.startedAt),
    windowEndMs: receivedAtMs + TARGET_LIFECYCLE_WINDOW_SKEW_MS,
  }
}

function validateReplicaEntry(raw, config, field, bounds) {
  const shape = checkObjectShape(raw, field, REPLICA_REQUIRED_KEYS, REPLICA_OPTIONAL_KEYS)
  if (!shape.ok) return shape
  if (raw.resources !== undefined) {
    if (!isPlainObject(raw.resources)) {
      return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.resources` }
    }
    for (const key of Object.keys(raw.resources)) {
      if (!RESOURCE_KEYS.has(key)) {
        return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.resources.<unknown>` }
      }
    }
    for (const key of RESOURCE_KEYS) {
      if (
        raw.resources[key] !== undefined &&
        (!Number.isSafeInteger(raw.resources[key]) || raw.resources[key] < 1)
      ) {
        return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.resources.${key}` }
      }
    }
  }
  let view
  try {
    view = validateReplicaView(
      { ...raw, runId: config.runId, deploymentSha: config.deploymentSha },
      {
        runId: config.runId,
        deploymentSha: config.deploymentSha,
        ...(config.startedAt === undefined ? {} : { startedAt: config.startedAt }),
      },
    )
  } catch (error) {
    if (error instanceof LifecycleError) {
      return { ok: false, code: 'REPLICA_INVALID', field: `${field}.${error.field ?? 'replica'}` }
    }
    throw error
  }
  if (view.role === 'gateway') {
    if (view.origin === undefined) {
      return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.origin` }
    }
    let origin
    try {
      origin = canonicalGatewayOrigin(view.origin, `${field}.origin`)
    } catch {
      return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.origin` }
    }
    if (!origin.startsWith('https://')) {
      return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.origin` }
    }
  } else if (view.host === undefined) {
    return { ok: false, code: 'RESPONSE_INVALID', field: `${field}.host` }
  }
  for (const timeField of ['startedAt', 'readyAt', 'exitedAt']) {
    if (view[timeField] !== undefined) {
      const ms = Date.parse(view[timeField])
      if (ms < bounds.windowStartMs || ms > bounds.windowEndMs) {
        return { ok: false, code: 'CLOCK_SKEW_OUT_OF_RANGE', field: `${field}.${timeField}` }
      }
    }
  }
  return { ok: true, view }
}

function mapTransportFailure(error) {
  if (error?.code === 'ETIMEDOUT' || error?.code === 'ESOCKETTIMEDOUT' || error?.code === 'REQUEST_TIMEOUT') {
    return 'REQUEST_TIMEOUT'
  }
  if (error?.code === 'RESPONSE_TOO_LARGE') return 'RESPONSE_TOO_LARGE'
  if (typeof error?.code === 'string' && TLS_ERROR_PATTERN.test(error.code)) return 'TLS_ERROR'
  return 'TRANSPORT_ERROR'
}

function requestJson(config, { method, pathSuffix, body }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = https.request(
      {
        protocol: 'https:',
        hostname: config.endpoint.hostname,
        port: config.endpoint.port,
        path: config.endpoint.basePath + pathSuffix,
        method,
        headers: {
          accept: 'application/json',
          authorization: 'Bearer ' + config.token,
          ...(payload === null
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }),
        },
        ...(config.caPem === undefined ? {} : { ca: config.caPem }),
        rejectUnauthorized: true,
        agent: false,
        timeout: config.timeoutMs,
      },
      (res) => {
        const httpStatus = res.statusCode ?? null
        if (httpStatus !== 200) {
          res.resume()
          finish({ ok: true, httpStatus, text: null })
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > MAX_RESPONSE_BYTES) {
            const error = new Error('response exceeded cap')
            error.code = 'RESPONSE_TOO_LARGE'
            res.destroy()
            req.destroy(error)
            finish({ ok: false, errorCode: 'RESPONSE_TOO_LARGE', httpStatus })
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => finish({ ok: true, httpStatus, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('aborted', () => finish({ ok: false, errorCode: 'TRANSPORT_ERROR', httpStatus }))
        res.on('error', (error) => finish({ ok: false, errorCode: mapTransportFailure(error), httpStatus }))
      },
    )
    req.on('timeout', () => {
      const error = new Error('request timed out')
      error.code = 'REQUEST_TIMEOUT'
      req.destroy(error)
      finish({ ok: false, errorCode: 'REQUEST_TIMEOUT', httpStatus: null })
    })
    req.on('error', (error) => finish({ ok: false, errorCode: mapTransportFailure(error), httpStatus: null }))
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function parseJsonBody(text) {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function containsSecret(value, token) {
  return typeof value === 'string' && value.includes(token)
}

function buildDrainRequest(config, target, reason = target.reason) {
  return {
    schemaVersion: TARGET_LIFECYCLE_VERSION,
    runId: config.runId,
    deploymentSha: config.deploymentSha,
    actionId: target.actionId,
    operation: 'drainGateway',
    replicaId: target.replicaId,
    role: 'gateway',
    instanceId: target.instanceId,
    reason,
  }
}

function buildStopRequest(config, target, role, killSignal = target.killSignal) {
  return {
    schemaVersion: TARGET_LIFECYCLE_VERSION,
    runId: config.runId,
    deploymentSha: config.deploymentSha,
    actionId: target.actionId,
    operation: 'stopWorker',
    replicaId: target.replicaId,
    role,
    instanceId: target.instanceId,
    killSignal,
  }
}

function validateV2ActionBody(body, request, config, timing) {
  if (!isPlainObject(body)) {
    return { ok: false, code: 'RESPONSE_INVALID', field: 'response', detail: 'Action response is not an object.' }
  }
  if (body.schemaVersion === 1) {
    return {
      ok: false,
      code: 'CONTROLLER_V2_REQUIRED',
      field: 'response.schemaVersion',
      detail: 'Controller returned schemaVersion 1; external v2 causal proof is required.',
    }
  }
  const shape = checkObjectShape(
    body,
    'response',
    ['schemaVersion', 'runId', 'deploymentSha', 'actionId', 'operation', 'replica'],
    ['exit', 'causalProof'],
  )
  if (!shape.ok) return { ...shape, detail: 'Action response shape is invalid.' }
  if (body.schemaVersion !== 2) {
    return {
      ok: false,
      code: 'RESPONSE_INVALID',
      field: 'response.schemaVersion',
      detail: 'Expected schemaVersion 2 on exit action response.',
    }
  }
  if (body.runId !== config.runId) {
    return { ok: false, code: 'RUN_MISMATCH', field: 'response.runId', detail: 'Action runId mismatch.' }
  }
  if (body.deploymentSha !== config.deploymentSha) {
    return {
      ok: false,
      code: 'SHA_MISMATCH',
      field: 'response.deploymentSha',
      detail: 'Action deploymentSha mismatch.',
    }
  }
  if (body.actionId !== request.actionId) {
    return { ok: false, code: 'RESPONSE_MISMATCH', field: 'response.actionId', detail: 'Action actionId mismatch.' }
  }
  if (body.operation !== request.operation) {
    return { ok: false, code: 'RESPONSE_MISMATCH', field: 'response.operation', detail: 'Action operation mismatch.' }
  }
  const bounds = timeWindow(config, timing.receivedAt)
  const replicaCheck = validateReplicaEntry(body.replica, config, 'response.replica', bounds)
  if (!replicaCheck.ok) {
    return { ...replicaCheck, detail: 'Action response replica entry is invalid.' }
  }
  const replica = replicaCheck.view
  if (replica.replicaId !== request.replicaId) {
    return {
      ok: false,
      code: 'RESPONSE_MISMATCH',
      field: 'response.replica.replicaId',
      detail: 'Action replicaId mismatch.',
    }
  }
  if (replica.role !== request.role) {
    return { ok: false, code: 'RESPONSE_MISMATCH', field: 'response.replica.role', detail: 'Action role mismatch.' }
  }
  if (replica.instanceId !== request.instanceId) {
    return {
      ok: false,
      code: 'RESPONSE_MISMATCH',
      field: 'response.replica.instanceId',
      detail: 'Action instanceId mismatch.',
    }
  }
  if (replica.active !== false) {
    return {
      ok: false,
      code: 'RESPONSE_INVALID',
      field: 'response.replica.active',
      detail: 'Exited replica must report active false.',
    }
  }
  const exitShape = checkObjectShape(body.exit, 'response.exit', ['exited'], ['exitCode', 'signal', 'exitedAt'])
  if (!exitShape.ok) return { ...exitShape, detail: 'Action exit payload is invalid.' }
  const exit = body.exit
  if (exit.exited !== true) {
    return { ok: false, code: 'RESPONSE_INVALID', field: 'response.exit.exited', detail: 'exit.exited must be true.' }
  }
  if (exit.exitCode !== undefined && (!Number.isSafeInteger(exit.exitCode) || exit.exitCode < 0)) {
    return { ok: false, code: 'RESPONSE_INVALID', field: 'response.exit.exitCode', detail: 'exit.exitCode is invalid.' }
  }
  if (exit.signal !== undefined && (typeof exit.signal !== 'string' || !SIGNAL_PATTERN.test(exit.signal))) {
    return { ok: false, code: 'RESPONSE_INVALID', field: 'response.exit.signal', detail: 'exit.signal is invalid.' }
  }
  if (!isUtcIso(exit.exitedAt)) {
    return {
      ok: false,
      code: 'RESPONSE_INVALID',
      field: 'response.exit.exitedAt',
      detail: 'exit.exitedAt must be a UTC ISO timestamp.',
    }
  }
  if (!isUtcIso(replica.exitedAt) || exit.exitedAt !== replica.exitedAt) {
    return {
      ok: false,
      code: 'EXITED_AT_MISMATCH',
      field: 'response.replica.exitedAt',
      detail: 'exit.exitedAt and replica.exitedAt must match verbatim.',
    }
  }
  if (!isPlainObject(body.causalProof)) {
    return {
      ok: false,
      code: 'CAUSAL_PROOF_INVALID',
      field: 'response.causalProof',
      detail: 'Missing or invalid causalProof object.',
    }
  }
  if (body.causalProof.exitedAt !== exit.exitedAt) {
    return {
      ok: false,
      code: 'EXITED_AT_MISMATCH',
      field: 'response.causalProof.exitedAt',
      detail: 'causalProof.exitedAt must equal exit.exitedAt and replica.exitedAt verbatim.',
    }
  }
  if (!validTargetExitProof(body.causalProof, request, exit.exitedAt)) {
    return {
      ok: false,
      code: 'CAUSAL_PROOF_INVALID',
      field: 'response.causalProof',
      detail: 'causalProof failed schema, correlation, or strict sequence verification.',
    }
  }
  if (containsSecret(body.causalProof.controllerEpoch, config.token)) {
    return {
      ok: false,
      code: 'SECRET_ECHOED_BY_CONTROLLER',
      field: 'response.causalProof.controllerEpoch',
      detail: 'Controller echoed the configured token in controllerEpoch.',
    }
  }
  const exitedAtMs = Date.parse(exit.exitedAt)
  const requestedAtMs = Date.parse(timing.requestedAt)
  const receivedAtMs = Date.parse(timing.receivedAt)
  const observedSkewMs = exitedAtMs - requestedAtMs
  if (
    exitedAtMs < bounds.windowStartMs ||
    observedSkewMs < -TARGET_LIFECYCLE_WINDOW_SKEW_MS ||
    exitedAtMs > receivedAtMs + TARGET_LIFECYCLE_WINDOW_SKEW_MS
  ) {
    return {
      ok: false,
      code: 'CLOCK_SKEW_OUT_OF_RANGE',
      field: 'response.exit.exitedAt',
      observedSkewMs,
      detail: 'Raw exitedAt fell outside the allowed clock skew window.',
    }
  }
  return { ok: true, observedSkewMs, causalProof: body.causalProof }
}

async function runInventoryCheck(config, state) {
  const response = await requestJson(config, { method: 'GET', pathSuffix: TARGET_LIFECYCLE_PATHS.replicas })
  const receivedAt = new Date().toISOString()
  if (!response.ok) {
    return makeResult('inventory_v1', 'failed', response.errorCode, {
      field: 'controller',
      httpStatus: response.httpStatus,
      detail: 'Replica inventory request failed.',
    })
  }
  if (response.httpStatus !== 200) {
    return makeResult('inventory_v1', 'failed', 'HTTP_STATUS_UNEXPECTED', {
      field: 'httpStatus',
      httpStatus: response.httpStatus,
      detail: 'Expected HTTP 200 from replica inventory endpoint.',
    })
  }
  const body = parseJsonBody(response.text)
  const shape = checkObjectShape(
    body,
    'response',
    ['schemaVersion', 'runId', 'deploymentSha', 'replicas'],
    ['generatedAt'],
  )
  if (!shape.ok) {
    return makeResult('inventory_v1', 'failed', shape.code, {
      field: shape.field,
      httpStatus: 200,
      detail: 'Replica inventory envelope is invalid.',
    })
  }
  if (body.schemaVersion !== TARGET_LIFECYCLE_VERSION) {
    return makeResult('inventory_v1', 'failed', 'RESPONSE_INVALID', {
      field: 'response.schemaVersion',
      httpStatus: 200,
      detail: 'Expected schemaVersion 1 on replica inventory endpoint.',
    })
  }
  if (body.runId !== config.runId) {
    return makeResult('inventory_v1', 'failed', 'RUN_MISMATCH', {
      field: 'response.runId',
      httpStatus: 200,
      detail: 'Inventory runId does not match configured runId.',
    })
  }
  if (body.deploymentSha !== config.deploymentSha) {
    return makeResult('inventory_v1', 'failed', 'SHA_MISMATCH', {
      field: 'response.deploymentSha',
      httpStatus: 200,
      detail: 'Inventory deploymentSha does not match configured deploymentSha.',
    })
  }
  const bounds = timeWindow(config, receivedAt)
  if (body.generatedAt !== undefined) {
    if (!isUtcIso(body.generatedAt)) {
      return makeResult('inventory_v1', 'failed', 'RESPONSE_INVALID', {
        field: 'response.generatedAt',
        httpStatus: 200,
        detail: 'Inventory generatedAt must be a UTC ISO timestamp.',
      })
    }
    const generatedMs = Date.parse(body.generatedAt)
    if (generatedMs < bounds.windowStartMs || generatedMs > bounds.windowEndMs) {
      return makeResult('inventory_v1', 'failed', 'CLOCK_SKEW_OUT_OF_RANGE', {
        field: 'response.generatedAt',
        httpStatus: 200,
        detail: 'Inventory generatedAt fell outside the allowed time window.',
      })
    }
  }
  if (!Array.isArray(body.replicas)) {
    return makeResult('inventory_v1', 'failed', 'RESPONSE_INVALID', {
      field: 'response.replicas',
      httpStatus: 200,
      detail: 'Inventory replicas must be an array.',
    })
  }
  const replicasById = new Map()
  const instanceIds = new Set()
  for (let index = 0; index < body.replicas.length; index += 1) {
    const entry = validateReplicaEntry(body.replicas[index], config, `response.replicas[${index}]`, bounds)
    if (!entry.ok) {
      return makeResult('inventory_v1', 'failed', entry.code, {
        field: entry.field,
        httpStatus: 200,
        detail: 'Inventory contained an invalid replica entry.',
      })
    }
    if (replicasById.has(entry.view.replicaId)) {
      return makeResult('inventory_v1', 'failed', 'DUPLICATE_REPLICA_ID', {
        field: `response.replicas[${index}].replicaId`,
        httpStatus: 200,
        detail: 'Inventory contained a duplicate replicaId.',
      })
    }
    if (instanceIds.has(entry.view.instanceId)) {
      return makeResult('inventory_v1', 'failed', 'DUPLICATE_INSTANCE_ID', {
        field: `response.replicas[${index}].instanceId`,
        httpStatus: 200,
        detail: 'Inventory contained a duplicate instanceId.',
      })
    }
    replicasById.set(entry.view.replicaId, entry.view)
    instanceIds.add(entry.view.instanceId)
  }
  const targetExpectations = [
    ['drainTarget', config.drainTarget, ['gateway'], true],
    ['stopTarget', config.stopTarget, WORKER_ROLES, true],
    ['staleStopTarget', config.staleStopTarget, WORKER_ROLES, false],
  ]
  for (const [name, target, roles, requireActive] of targetExpectations) {
    if (!target) continue
    const found = replicasById.get(target.replicaId)
    if (!found) {
      return makeResult('inventory_v1', 'failed', 'TARGET_NOT_FOUND', {
        field: `${name}.replicaId`,
        httpStatus: 200,
        detail: `Configured ${name} was absent from inventory.`,
      })
    }
    if (found.instanceId !== target.instanceId) {
      return makeResult('inventory_v1', 'failed', 'TARGET_INSTANCE_MISMATCH', {
        field: `${name}.instanceId`,
        httpStatus: 200,
        detail: `Configured ${name} instanceId did not match inventory.`,
      })
    }
    if (!roles.includes(found.role)) {
      return makeResult('inventory_v1', 'failed', 'TARGET_ROLE_INVALID', {
        field: `${name}.role`,
        httpStatus: 200,
        detail: `Configured ${name} role is incompatible with this probe check.`,
      })
    }
    if (requireActive && found.active !== true) {
      return makeResult('inventory_v1', 'failed', 'TARGET_NOT_ACTIVE', {
        field: `${name}.active`,
        httpStatus: 200,
        detail: `Configured live ${name} must be active in inventory.`,
      })
    }
  }
  state.inventoryOk = true
  state.replicasById = replicasById
  return makeResult('inventory_v1', 'passed', 'OK', {
    httpStatus: 200,
    detail: 'Inventory envelope and configured targets validated.',
  })
}

async function runV2ExitCheck(id, config, state, slot, buildRequest) {
  const target = config[slot]
  if (!target) {
    return makeResult(id, 'skipped', 'SKIPPED_NOT_CONFIGURED', { detail: `${slot} is not configured.` })
  }
  if (!state.inventoryOk) {
    return makeResult(id, 'skipped', 'SKIPPED_INVENTORY_FAILED', {
      detail: 'Skipped mutating action because inventory_v1 did not pass.',
    })
  }
  const request = buildRequest(state.replicasById.get(target.replicaId))
  const requestedAt = new Date().toISOString()
  const response = await requestJson(config, {
    method: 'POST',
    pathSuffix: TARGET_LIFECYCLE_PATHS.actions,
    body: request,
  })
  const receivedAt = new Date().toISOString()
  if (!response.ok) {
    return makeResult(id, 'failed', response.errorCode, {
      field: 'controller',
      httpStatus: response.httpStatus,
      detail: 'Exit action request failed.',
    })
  }
  if (response.httpStatus !== 200) {
    return makeResult(id, 'failed', 'HTTP_STATUS_UNEXPECTED', {
      field: 'httpStatus',
      httpStatus: response.httpStatus,
      detail: 'Expected HTTP 200 for live v2 exit action.',
    })
  }
  const body = parseJsonBody(response.text)
  const validation = validateV2ActionBody(body, request, config, { requestedAt, receivedAt })
  if (!validation.ok) {
    return makeResult(id, 'failed', validation.code, {
      field: validation.field,
      httpStatus: 200,
      observedSkewMs: validation.observedSkewMs,
      detail: validation.detail,
    })
  }
  const epoch = validation.causalProof.controllerEpoch
  if (state.controllerEpoch === null) {
    state.controllerEpoch = epoch
  } else if (state.controllerEpoch !== epoch) {
    return makeResult(id, 'failed', 'CONTROLLER_EPOCH_MISMATCH', {
      field: 'response.causalProof.controllerEpoch',
      httpStatus: 200,
      observedSkewMs: validation.observedSkewMs,
      detail: 'controllerEpoch changed between v2 exit actions.',
    })
  }
  state.proofs[slot] = { request, causalProof: validation.causalProof }
  return makeResult(id, 'passed', 'OK', {
    httpStatus: 200,
    observedSkewMs: validation.observedSkewMs,
    detail: 'Verified v2 causal proof, raw exitedAt, and clock skew window.',
  })
}

async function runReplayIdempotentCheck(id, config, state, slot) {
  const saved = state.proofs[slot]
  if (!saved) {
    return makeResult(id, 'skipped', 'SKIPPED_PREREQUISITE_FAILED', {
      detail: `Skipped because ${slot} causal proof check did not pass.`,
    })
  }
  const response = await requestJson(config, {
    method: 'POST',
    pathSuffix: TARGET_LIFECYCLE_PATHS.actions,
    body: saved.request,
  })
  if (!response.ok) {
    return makeResult(id, 'failed', response.errorCode, {
      field: 'controller',
      httpStatus: response.httpStatus,
      detail: 'Idempotent replay request failed.',
    })
  }
  if (response.httpStatus !== 200) {
    return makeResult(id, 'failed', 'HTTP_STATUS_UNEXPECTED', {
      field: 'httpStatus',
      httpStatus: response.httpStatus,
      detail: 'Expected HTTP 200 on idempotent replay.',
    })
  }
  const body = parseJsonBody(response.text)
  if (!isPlainObject(body)) {
    return makeResult(id, 'failed', 'RESPONSE_INVALID', {
      field: 'response',
      httpStatus: 200,
      detail: 'Replay response is not a JSON object.',
    })
  }
  if (body.schemaVersion === 1) {
    return makeResult(id, 'failed', 'CONTROLLER_V2_REQUIRED', {
      field: 'response.schemaVersion',
      httpStatus: 200,
      detail: 'Replay returned schemaVersion 1 instead of 2.',
    })
  }
  if (body.schemaVersion !== 2) {
    return makeResult(id, 'failed', 'RESPONSE_INVALID', {
      field: 'response.schemaVersion',
      httpStatus: 200,
      detail: 'Expected schemaVersion 2 on idempotent replay.',
    })
  }
  if (canonicalJson(body.causalProof) !== canonicalJson(saved.causalProof)) {
    return makeResult(id, 'failed', 'REPLAY_PROOF_MUTATED', {
      field: 'response.causalProof',
      httpStatus: 200,
      detail: 'Replay altered causalProof relative to the original response.',
    })
  }
  if (
    body.exit?.exitedAt !== saved.causalProof.exitedAt ||
    body.replica?.exitedAt !== saved.causalProof.exitedAt ||
    body.runId !== saved.request.runId ||
    body.deploymentSha !== saved.request.deploymentSha ||
    body.actionId !== saved.request.actionId ||
    body.operation !== saved.request.operation
  ) {
    return makeResult(id, 'failed', 'REPLAY_ENVELOPE_MISMATCH', {
      field: 'response',
      httpStatus: 200,
      detail: 'Replay envelope fields did not match the original response.',
    })
  }
  return makeResult(id, 'passed', 'OK', {
    httpStatus: 200,
    detail: 'Idempotent replay returned canonical original causalProof.',
  })
}

async function runReplayConflictCheck(id, config, state, slot, mutateRequest) {
  const saved = state.proofs[slot]
  if (!saved) {
    return makeResult(id, 'skipped', 'SKIPPED_PREREQUISITE_FAILED', {
      detail: `Skipped because ${slot} causal proof check did not pass.`,
    })
  }
  const response = await requestJson(config, {
    method: 'POST',
    pathSuffix: TARGET_LIFECYCLE_PATHS.actions,
    body: mutateRequest(saved.request),
  })
  if (!response.ok) {
    return makeResult(id, 'failed', response.errorCode, {
      field: 'controller',
      httpStatus: response.httpStatus,
      detail: 'Conflict replay request failed.',
    })
  }
  if (response.httpStatus === 200) {
    return makeResult(id, 'failed', 'CONFLICT_ACCEPTED', {
      field: 'httpStatus',
      httpStatus: 200,
      detail: 'Conflicting replay returned HTTP 200 instead of HTTP 409.',
    })
  }
  if (response.httpStatus !== 409) {
    return makeResult(id, 'failed', 'HTTP_STATUS_UNEXPECTED', {
      field: 'httpStatus',
      httpStatus: response.httpStatus,
      detail: 'Expected HTTP 409 on conflicting replay.',
    })
  }
  return makeResult(id, 'passed', 'OK', {
    httpStatus: 409,
    detail: 'Conflicting replay was rejected with HTTP 409.',
  })
}

async function runStaleExitCheck(config, state) {
  const target = config.staleStopTarget
  if (!target) {
    return makeResult('v2_stale_exit_rejected', 'skipped', 'SKIPPED_NOT_CONFIGURED', {
      detail: 'staleStopTarget is not configured.',
    })
  }
  if (!state.inventoryOk) {
    return makeResult('v2_stale_exit_rejected', 'skipped', 'SKIPPED_INVENTORY_FAILED', {
      detail: 'Skipped mutating action because inventory_v1 did not pass.',
    })
  }
  const role = state.replicasById.get(target.replicaId)?.role ?? 'room-worker'
  const response = await requestJson(config, {
    method: 'POST',
    pathSuffix: TARGET_LIFECYCLE_PATHS.actions,
    body: buildStopRequest(config, target, role),
  })
  if (!response.ok) {
    return makeResult('v2_stale_exit_rejected', 'failed', response.errorCode, {
      field: 'controller',
      httpStatus: response.httpStatus,
      detail: 'Stale stop request failed.',
    })
  }
  if (response.httpStatus === 200) {
    return makeResult('v2_stale_exit_rejected', 'failed', 'STALE_EXIT_ACCEPTED', {
      field: 'httpStatus',
      httpStatus: 200,
      detail: 'Controller accepted a stopWorker request for a stale replica with HTTP 200.',
    })
  }
  if (response.httpStatus !== 409) {
    return makeResult('v2_stale_exit_rejected', 'failed', 'HTTP_STATUS_UNEXPECTED', {
      field: 'httpStatus',
      httpStatus: response.httpStatus,
      detail: 'Expected HTTP 409 when rejecting a stale replica exit.',
    })
  }
  return makeResult('v2_stale_exit_rejected', 'passed', 'OK', {
    httpStatus: 409,
    detail: 'Stale replica stop was rejected with HTTP 409.',
  })
}

const CHECK_PLAN = [
  (config, state) => runInventoryCheck(config, state),
  (config, state) =>
    runV2ExitCheck('v2_drain_causal_proof', config, state, 'drainTarget', () =>
      buildDrainRequest(config, config.drainTarget),
    ),
  (config, state) => runReplayIdempotentCheck('v2_drain_replay_idempotent', config, state, 'drainTarget'),
  (config, state) =>
    runReplayConflictCheck('v2_drain_replay_conflict', config, state, 'drainTarget', (req) => ({
      ...req,
      reason:
        req.reason === 'conformance-drain-conflict'
          ? 'conformance-drain-conflict-alt'
          : 'conformance-drain-conflict',
    })),
  (config, state) =>
    runV2ExitCheck('v2_stop_causal_proof', config, state, 'stopTarget', (replica) =>
      buildStopRequest(config, config.stopTarget, replica.role),
    ),
  (config, state) => runReplayIdempotentCheck('v2_stop_replay_idempotent', config, state, 'stopTarget'),
  (config, state) =>
    runReplayConflictCheck('v2_stop_replay_conflict', config, state, 'stopTarget', (req) => ({
      ...req,
      killSignal: req.killSignal === 'SIGKILL' ? 'SIGTERM' : 'SIGKILL',
    })),
  (config, state) => runStaleExitCheck(config, state),
]

export async function runTargetControllerConformance(options) {
  const config = validateConfig(options)
  const state = {
    inventoryOk: false,
    replicasById: new Map(),
    controllerEpoch: null,
    proofs: { drainTarget: null, stopTarget: null },
  }
  const checks = []
  for (const step of CHECK_PLAN) {
    checks.push(await step(config, state))
  }
  const passed = checks.filter((entry) => entry.status === 'passed').length
  const failed = checks.filter((entry) => entry.status === 'failed').length
  const skipped = checks.filter((entry) => entry.status === 'skipped').length
  const passedLiveV2Action = checks.some(
    (entry) =>
      (entry.id === 'v2_drain_causal_proof' || entry.id === 'v2_stop_causal_proof') &&
      entry.status === 'passed',
  )
  const overall =
    failed === 0 && passedLiveV2Action && (!config.requireAll || skipped === 0) ? 'passed' : 'failed'
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    scope: REPORT_SCOPE,
    testedAt: new Date().toISOString(),
    endpointOrigin: config.endpointOrigin,
    runId: config.runId,
    deploymentSha: config.deploymentSha,
    controllerEpoch: state.controllerEpoch,
    summary: { passed, failed, skipped, overall },
    checks,
    notice: LOOPBACK_NOTICE,
  }
}

async function writeFileAtomically(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  await writeFile(tempPath, content, 'utf8')
  try {
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function printConfigError(code, field = null) {
  process.stderr.write(JSON.stringify({ valid: false, code, field }) + '\n')
  return 2
}

async function readSecretFile(filePath, code, field) {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    failConfig(code, field)
  }
}

async function runCli(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        config: { type: 'string' },
        'ca-file': { type: 'string' },
        'token-file': { type: 'string' },
        output: { type: 'string' },
        'require-all': { type: 'boolean', default: false },
      },
    }))
  } catch {
    return printConfigError('INVALID_ARGUMENTS')
  }
  if (!values.config) return printConfigError('CONFIG_PATH_REQUIRED', 'config')
  let rawConfig
  try {
    const configText = await readSecretFile(values.config, 'CONFIG_READ_FAILED', 'config')
    try {
      rawConfig = JSON.parse(configText)
    } catch {
      failConfig('CONFIG_INVALID_JSON', 'config')
    }
    if (!isPlainObject(rawConfig)) failConfig('CONFIG_INVALID', 'config')
    if (Object.hasOwn(rawConfig, 'token')) failConfig('CONFIG_TOKEN_DISALLOWED', 'token')
    if (Object.hasOwn(rawConfig, 'caPem')) failConfig('CONFIG_CA_PEM_DISALLOWED', 'caPem')
    checkAllowedKeys(rawConfig, CLI_CONFIG_KEYS, '')
    const rawToken = values['token-file']
      ? (await readSecretFile(values['token-file'], 'TOKEN_FILE_READ_FAILED', 'tokenFile')).replace(/\r?\n$/, '')
      : process.env.AIKP_CONTROLLER_TOKEN
    if (typeof rawToken !== 'string' || !rawToken.length) failConfig('SECRET_MISSING', 'token')
    let caPem
    const configCaFile = rawConfig.caFile
    if (configCaFile !== undefined && (typeof configCaFile !== 'string' || !configCaFile.length)) {
      failConfig('CONFIG_INVALID', 'caFile')
    }
    const caPath =
      values['ca-file'] ??
      (configCaFile === undefined
        ? undefined
        : path.isAbsolute(configCaFile)
          ? configCaFile
          : path.resolve(path.dirname(values.config), configCaFile))
    if (caPath !== undefined) {
      caPem = await readSecretFile(caPath, 'CA_FILE_READ_FAILED', 'caFile')
    }
    const { caFile: _ignoredCaFile, ...restConfig } = rawConfig
    const report = await runTargetControllerConformance({
      ...restConfig,
      token: rawToken,
      ...(caPem === undefined ? {} : { caPem }),
      requireAll: Boolean(rawConfig.requireAll || values['require-all']),
    })
    const serialized = JSON.stringify(report, null, 2) + '\n'
    if (serialized.includes(rawToken)) {
      return printConfigError('SECRET_LEAK_DETECTED')
    }
    if (values.output) {
      await writeFileAtomically(values.output, serialized)
    }
    process.stdout.write(serialized)
    return report.summary.overall === 'passed' ? 0 : 1
  } catch (error) {
    if (error instanceof ConformanceConfigError) {
      return printConfigError(error.code, error.field)
    }
    return printConfigError('INTERNAL_ERROR')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runCli(process.argv.slice(2))
}
