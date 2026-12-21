// Deployment-neutral LifecycleController contract plus the local child-process adapter.
// Target runners must inject an explicit staging lifecycle backend; this module owns
// only the loopback processes started by the local synthetic harness.
import { spawn as spawnDefault } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as sleepDefault } from 'node:timers/promises'
import { hasTargetExitProof } from './target-causal-proof.mjs'

export const LIFECYCLE_RECORD_VERSION = 1
export const LIFECYCLE_CLOCK_SKEW_MS = 5000
export const LIFECYCLE_ROLES = Object.freeze({
  gateway: 'gateway',
  roomWorker: 'room-worker',
  preparationWorker: 'preparation-worker',
})
export const LOCAL_LIFECYCLE_TIMEOUTS = Object.freeze({
  resolveMs: 5000,
  readyMs: 30000,
  drainMs: 8000,
  stopGraceMs: 5000,
  stopKillMs: 5000,
  cleanupMs: 5000,
  pollMs: 75,
  probeMs: 1000,
})

const ROLE_VALUES = new Set(Object.values(LIFECYCLE_ROLES))
const WORKER_ROLES = new Set([LIFECYCLE_ROLES.roomWorker, LIFECYCLE_ROLES.preparationWorker])
const OPERATIONS = new Set(['startReplica', 'drainGateway', 'replaceGateway', 'stopWorker', 'replaceWorker'])
const OUTCOMES = new Set(['ready', 'exited', 'replaced', 'stopped', 'failed', 'timeout', 'aborted'])
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SIGNAL_PATTERN = /^[A-Z0-9]{1,16}$/

export class LifecycleError extends Error {
  constructor(code, { field = null, causeCode = null, record = null, evidence = undefined, cause = undefined } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'LifecycleError'
    this.code = code
    this.field = field
    this.causeCode = causeCode
    this.record = record
    this.evidence = evidence
    if (cause !== undefined) this.cause = cause
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function isUtcIso(value) {
  return typeof value === 'string' && UTC_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function safeErrorCode(error) {
  if (typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(error.code)) return error.code
  if (typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)) return error.name
  return 'ERROR'
}

function assertId(value, code, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new LifecycleError(code, { field })
  }
  return value
}

function assertSha(value, code, field) {
  if (typeof value !== 'string' || !SHA_PATTERN.test(value) || /^0{40}$/.test(value)) {
    throw new LifecycleError(code, { field })
  }
  return value
}

export function validateRunContext(input) {
  if (!isPlainObject(input)) throw new LifecycleError('LIFECYCLE_INVALID_RUN_CONTEXT')
  assertId(input.runId, 'LIFECYCLE_INVALID_RUN_CONTEXT', 'runId')
  assertSha(input.deploymentSha, 'LIFECYCLE_INVALID_RUN_CONTEXT', 'deploymentSha')
  if (input.startedAt !== undefined && !isUtcIso(input.startedAt)) {
    throw new LifecycleError('LIFECYCLE_INVALID_RUN_CONTEXT', { field: 'startedAt' })
  }
  if (input.manifestHash !== undefined &&
      (typeof input.manifestHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(input.manifestHash))) {
    throw new LifecycleError('LIFECYCLE_INVALID_RUN_CONTEXT', { field: 'manifestHash' })
  }
  return Object.freeze({
    runId: input.runId,
    deploymentSha: input.deploymentSha,
    ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
    ...(input.manifestHash === undefined ? {} : { manifestHash: input.manifestHash }),
  })
}

function sanitizeEvidence(value, depth = 0, seen = new Set()) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
    return value
  }
  if (typeof value === 'string') {
    if (value.length > 2048) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
    return value
  }
  if (depth >= 6) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
    seen.add(value)
    const result = value.map((entry) => {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'bigint') {
        throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
      }
      return sanitizeEvidence(entry, depth + 1, seen)
    })
    seen.delete(value)
    return result
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
    seen.add(value)
    const result = {}
    for (const [key, entry] of Object.entries(value)) {
      if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
      if (entry === undefined) continue
      result[key] = sanitizeEvidence(entry, depth + 1, seen)
    }
    seen.delete(value)
    return result
  }
  throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
}

function requireRecord(condition, field) {
  if (!condition) throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field })
}

export function validateOperationRecord(record) {
  if (!isPlainObject(record)) throw new LifecycleError('LIFECYCLE_RECORD_INVALID')
  requireRecord(record.schemaVersion === LIFECYCLE_RECORD_VERSION, 'schemaVersion')
  requireRecord(typeof record.actionId === 'string' && ID_PATTERN.test(record.actionId), 'actionId')
  requireRecord(typeof record.runId === 'string' && ID_PATTERN.test(record.runId), 'runId')
  requireRecord(typeof record.deploymentSha === 'string' && SHA_PATTERN.test(record.deploymentSha) &&
    !/^0{40}$/.test(record.deploymentSha), 'deploymentSha')
  requireRecord(OPERATIONS.has(record.operation), 'operation')
  requireRecord(ROLE_VALUES.has(record.role), 'role')
  requireRecord(typeof record.replicaId === 'string' && ID_PATTERN.test(record.replicaId), 'replicaId')
  requireRecord(record.previousInstanceId === null ||
    (typeof record.previousInstanceId === 'string' && ID_PATTERN.test(record.previousInstanceId)), 'previousInstanceId')
  requireRecord(record.nextInstanceId === undefined ||
    (typeof record.nextInstanceId === 'string' && ID_PATTERN.test(record.nextInstanceId)), 'nextInstanceId')
  requireRecord(record.previousRevision === null ||
    (typeof record.previousRevision === 'string' && SHA_PATTERN.test(record.previousRevision)), 'previousRevision')
  requireRecord(record.nextRevision === undefined ||
    (typeof record.nextRevision === 'string' && SHA_PATTERN.test(record.nextRevision)), 'nextRevision')
  requireRecord(isUtcIso(record.requestedAt), 'requestedAt')
  requireRecord(record.exitedAt === undefined || isUtcIso(record.exitedAt), 'exitedAt')
  requireRecord(record.readyAt === undefined || isUtcIso(record.readyAt), 'readyAt')
  const requestedAtMs = Date.parse(record.requestedAt)
  const hasCausalProof = hasTargetExitProof(record)
  if (record.evidence?.causalProof !== undefined) requireRecord(hasCausalProof, 'evidence.causalProof')
  if (record.exitedAt !== undefined && Date.parse(record.exitedAt) < requestedAtMs) {
    requireRecord(hasCausalProof && Date.parse(record.exitedAt) >= requestedAtMs - LIFECYCLE_CLOCK_SKEW_MS, 'exitedAt')
  }
  if (record.readyAt !== undefined && Date.parse(record.readyAt) < requestedAtMs) {
    requireRecord(false, 'readyAt')
  }
  requireRecord(record.exitCode === undefined ||
    (Number.isSafeInteger(record.exitCode) && record.exitCode >= 0), 'exitCode')
  requireRecord(record.signal === undefined ||
    (typeof record.signal === 'string' && SIGNAL_PATTERN.test(record.signal)), 'signal')
  requireRecord(OUTCOMES.has(record.outcome), 'outcome')
  sanitizeEvidence(record.evidence)
  if (record.outcome === 'ready') {
    requireRecord(record.operation === 'startReplica', 'outcome')
    requireRecord(record.previousInstanceId === null && record.previousRevision === null, 'previousInstanceId')
    requireRecord(typeof record.nextInstanceId === 'string' && record.nextInstanceId !== record.previousInstanceId, 'nextInstanceId')
    requireRecord(record.nextRevision === record.deploymentSha, 'nextRevision')
    requireRecord(record.readyAt !== undefined, 'readyAt')
  }
  if (record.outcome === 'exited') {
    requireRecord(record.operation === 'drainGateway' && record.role === LIFECYCLE_ROLES.gateway, 'operation')
    requireRecord(typeof record.previousInstanceId === 'string', 'previousInstanceId')
    requireRecord(record.previousRevision === record.deploymentSha, 'previousRevision')
    requireRecord(record.exitedAt !== undefined, 'exitedAt')
  }
  if (record.outcome === 'stopped') {
    requireRecord(record.operation === 'stopWorker' && WORKER_ROLES.has(record.role), 'operation')
    requireRecord(typeof record.previousInstanceId === 'string', 'previousInstanceId')
    requireRecord(record.previousRevision === record.deploymentSha, 'previousRevision')
    requireRecord(record.exitedAt !== undefined, 'exitedAt')
  }
  if (record.outcome === 'replaced') {
    const expected = record.operation === 'replaceGateway' ? record.role === LIFECYCLE_ROLES.gateway
      : record.operation === 'replaceWorker' ? WORKER_ROLES.has(record.role) : false
    requireRecord(expected, 'operation')
    requireRecord(typeof record.previousInstanceId === 'string' && typeof record.nextInstanceId === 'string', 'nextInstanceId')
    requireRecord(record.nextInstanceId !== record.previousInstanceId, 'nextInstanceId')
    requireRecord(record.previousRevision === record.deploymentSha && record.nextRevision === record.deploymentSha, 'nextRevision')
    requireRecord(record.readyAt !== undefined, 'readyAt')
  }
  return record
}

export function createOperationRecord(input) {
  if (!isPlainObject(input)) throw new LifecycleError('LIFECYCLE_RECORD_INVALID')
  const record = {
    schemaVersion: LIFECYCLE_RECORD_VERSION,
    actionId: input.actionId,
    runId: input.runId,
    deploymentSha: input.deploymentSha,
    operation: input.operation,
    role: input.role,
    replicaId: input.replicaId,
    previousInstanceId: input.previousInstanceId ?? null,
    ...(input.nextInstanceId === undefined ? {} : { nextInstanceId: input.nextInstanceId }),
    previousRevision: input.previousRevision ?? null,
    ...(input.nextRevision === undefined ? {} : { nextRevision: input.nextRevision }),
    requestedAt: input.requestedAt,
    ...(input.exitedAt === undefined ? {} : { exitedAt: input.exitedAt }),
    ...(input.readyAt === undefined ? {} : { readyAt: input.readyAt }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    outcome: input.outcome,
    evidence: input.evidence === undefined ? {} : sanitizeEvidence(input.evidence),
  }
  return validateOperationRecord(record)
}

export function validateReplicaView(view, runContext) {
  const context = validateRunContext(runContext)
  if (!isPlainObject(view)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replica' })
  if (typeof view.runId !== 'string' || view.runId !== context.runId) {
    throw new LifecycleError('LIFECYCLE_RUN_ID_MISMATCH', { field: 'runId' })
  }
  if (typeof view.deploymentSha !== 'string' || view.deploymentSha !== context.deploymentSha) {
    throw new LifecycleError('LIFECYCLE_SHA_MISMATCH', { field: 'deploymentSha' })
  }
  if (typeof view.replicaId !== 'string' || !ID_PATTERN.test(view.replicaId)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replicaId' })
  }
  if (typeof view.instanceId !== 'string' || !ID_PATTERN.test(view.instanceId)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'instanceId' })
  }
  if (!ROLE_VALUES.has(view.role)) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
  if (typeof view.revision !== 'string' || !SHA_PATTERN.test(view.revision)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'revision' })
  }
  if (view.revision !== context.deploymentSha) {
    throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
  }
  if (typeof view.ready !== 'boolean') throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'ready' })
  if (typeof view.active !== 'boolean') throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'active' })
  for (const field of ['startedAt', 'readyAt', 'exitedAt']) {
    if (view[field] !== undefined && !isUtcIso(view[field])) {
      throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field })
    }
  }
  if (view.startedAt !== undefined && view.readyAt !== undefined &&
      Date.parse(view.readyAt) < Date.parse(view.startedAt)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'readyAt' })
  }
  if (view.startedAt !== undefined && view.exitedAt !== undefined &&
      Date.parse(view.exitedAt) < Date.parse(view.startedAt)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitedAt' })
  }
  if (view.readyAt !== undefined && view.exitedAt !== undefined &&
      Date.parse(view.exitedAt) < Date.parse(view.readyAt)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitedAt' })
  }
  for (const field of ['origin', 'host']) {
    if (view[field] !== undefined && (typeof view[field] !== 'string' || !view[field] || view[field].length > 2048)) {
      throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field })
    }
  }
  if (view.exitCode !== undefined && (!Number.isSafeInteger(view.exitCode) || view.exitCode < 0)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitCode' })
  }
  if (view.signal !== undefined && (typeof view.signal !== 'string' || !SIGNAL_PATTERN.test(view.signal))) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'signal' })
  }
  if (view.pid !== undefined && (!Number.isSafeInteger(view.pid) || view.pid < 1)) {
    throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'pid' })
  }
  return {
    runId: view.runId,
    deploymentSha: view.deploymentSha,
    replicaId: view.replicaId,
    instanceId: view.instanceId,
    role: view.role,
    revision: view.revision,
    ready: view.ready,
    active: view.active,
    ...(view.origin === undefined ? {} : { origin: view.origin }),
    ...(view.host === undefined ? {} : { host: view.host }),
    ...(view.startedAt === undefined ? {} : { startedAt: view.startedAt }),
    ...(view.readyAt === undefined ? {} : { readyAt: view.readyAt }),
    ...(view.exitedAt === undefined ? {} : { exitedAt: view.exitedAt }),
    ...(view.exitCode === undefined ? {} : { exitCode: view.exitCode }),
    ...(view.signal === undefined ? {} : { signal: view.signal }),
    ...(view.pid === undefined ? {} : { pid: view.pid }),
  }
}

function validateReplicaQuery(query) {
  if (!isPlainObject(query)) throw new LifecycleError('LIFECYCLE_INVALID_QUERY')
  const keys = Object.keys(query)
  if (keys.length !== 1 || !['replicaId', 'origin'].includes(keys[0])) {
    throw new LifecycleError('LIFECYCLE_INVALID_QUERY')
  }
  const field = keys[0]
  const value = query[field]
  if (field === 'replicaId') {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new LifecycleError('LIFECYCLE_INVALID_QUERY', { field })
    return { replicaId: value }
  }
  if (typeof value !== 'string' || value.length > 2048) throw new LifecycleError('LIFECYCLE_INVALID_QUERY', { field })
  let parsed
  try { parsed = new URL(value) } catch { throw new LifecycleError('LIFECYCLE_INVALID_QUERY', { field }) }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.origin !== value) {
    throw new LifecycleError('LIFECYCLE_INVALID_QUERY', { field })
  }
  return { origin: value }
}

function normalizeTimeouts(input = {}) {
  if (!isPlainObject(input)) throw new LifecycleError('LIFECYCLE_INVALID_TIMEOUT')
  const merged = { ...LOCAL_LIFECYCLE_TIMEOUTS, ...input }
  const result = {}
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000) {
      throw new LifecycleError('LIFECYCLE_INVALID_TIMEOUT', { field: key })
    }
    result[key] = value
  }
  return Object.freeze(result)
}

const DEFAULT_CLOCK = Object.freeze({
  now: () => performance.now(),
  isoNow: () => new Date().toISOString(),
})

function normalizeClock(input) {
  const source = input ?? DEFAULT_CLOCK
  if (typeof source.now !== 'function' || typeof source.isoNow !== 'function') {
    throw new LifecycleError('LIFECYCLE_INVALID_CLOCK')
  }
  return {
    now: () => {
      const value = source.now()
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new LifecycleError('LIFECYCLE_INVALID_CLOCK', { field: 'now' })
      return value
    },
    isoNow: () => {
      const value = source.isoNow()
      if (!isUtcIso(value)) throw new LifecycleError('LIFECYCLE_INVALID_CLOCK', { field: 'isoNow' })
      return value
    },
  }
}

function normalizeSleep(input) {
  const source = input ?? ((ms, options) => sleepDefault(ms, undefined, options))
  if (typeof source !== 'function') throw new LifecycleError('LIFECYCLE_INVALID_TIMEOUT')
  return (ms, options) => source(ms, options)
}

const CALLBACK_FAILED_ERROR = Symbol('lifecycle.callbackFailed')

function createCallbackFailedError(cause) {
  const error = new LifecycleError('LIFECYCLE_BACKEND_FAILED', {
    causeCode: safeErrorCode(cause),
    cause,
  })
  error[CALLBACK_FAILED_ERROR] = true
  return error
}

async function runBoundedOperation(operation, { timeoutMs, signal, sleep, timeoutCode = 'LIFECYCLE_TIMEOUT' }) {
  if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
  const controller = new AbortController()
  let settled = false
  let abortReject
  let abortTimer
  const abortPromise = new Promise((_, reject) => { abortReject = reject })
  const onAbort = () => {
    controller.abort()
    if (settled || abortTimer) return
    abortTimer = setTimeout(() => {
      if (!settled) {
        settled = true
        abortReject(new LifecycleError('LIFECYCLE_ABORTED'))
      }
    }, 0)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  let timeoutReject
  const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject })
  const timer = (async () => {
    try {
      await sleep(timeoutMs, { signal: controller.signal })
    } catch {
      return
    }
    if (settled) return
    settled = true
    controller.abort()
    timeoutReject(new LifecycleError(timeoutCode))
  })()
  try {
    const work = Promise.resolve().then(() => {
      if (signal?.aborted || controller.signal.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
      return operation(controller.signal)
    })
    const result = await Promise.race([work, timeoutPromise, abortPromise])
    settled = true
    return result
  } catch (error) {
    settled = true
    if (error?.[CALLBACK_FAILED_ERROR]) throw error
    if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
    if (error instanceof LifecycleError) throw error
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new LifecycleError(timeoutCode)
    throw error
  } finally {
    settled = true
    clearTimeout(abortTimer)
    controller.abort()
    signal?.removeEventListener('abort', onAbort)
    void timer
  }
}

function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableKey).join(',') + ']'
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableKey(value[key])).join(',') + '}'
}

function executeIdempotent(actionStore, actionId, key, run) {
  const existing = actionStore.get(actionId)
  if (existing) {
    if (existing.key !== key) {
      return Promise.reject(new LifecycleError('LIFECYCLE_ACTION_CONFLICT', { field: 'actionId' }))
    }
    return existing.promise
  }
  const promise = Promise.resolve().then(run)
  actionStore.set(actionId, { key, promise })
  void promise.catch(() => {})
  return promise
}

function outcomeForError(error) {
  if (error?.code === 'LIFECYCLE_ABORTED') return 'aborted'
  if (error?.code === 'LIFECYCLE_TIMEOUT' || error?.causeCode === 'LIFECYCLE_TIMEOUT' ||
      /_timeout$/i.test(error?.code ?? '')) {
    return 'timeout'
  }
  return 'failed'
}

function evidenceFromResult(result) {
  if (!isPlainObject(result) || result.evidence === undefined) return {}
  const sanitized = sanitizeEvidence(result.evidence)
  if (!isPlainObject(sanitized)) throw new LifecycleError('LIFECYCLE_EVIDENCE_INVALID')
  return sanitized
}

function failureOperationRecord(context, error, fields) {
  let extra = {}
  if (error.evidence !== undefined) {
    try {
      const sanitized = sanitizeEvidence(error.evidence)
      if (isPlainObject(sanitized)) extra = sanitized
    } catch {
      extra = { evidenceInvalid: true }
    }
  }
  return createOperationRecord({
    actionId: fields.actionId,
    runId: context.runId,
    deploymentSha: context.deploymentSha,
    operation: fields.operation,
    role: fields.role,
    replicaId: fields.replicaId,
    previousInstanceId: fields.previousInstanceId ?? null,
    ...(fields.nextInstanceId === undefined ? {} : { nextInstanceId: fields.nextInstanceId }),
    previousRevision: fields.previousRevision ?? null,
    ...(fields.nextRevision === undefined ? {} : { nextRevision: fields.nextRevision }),
    requestedAt: fields.requestedAt,
    outcome: outcomeForError(error),
    evidence: {
      errorCode: error.code,
      ...(error.causeCode ? { causeCode: error.causeCode } : {}),
      ...extra,
    },
  })
}

function failWithRecord(error, context, recordStore, fields) {
  const mapped = error instanceof LifecycleError
    ? error
    : new LifecycleError('LIFECYCLE_BACKEND_FAILED', { causeCode: safeErrorCode(error), cause: error })
  if (!mapped.record) {
    mapped.record = failureOperationRecord(context, mapped, fields)
    recordStore.push(mapped.record)
  }
  return mapped
}

/**
 * LifecycleController:
 *   initialize() -> Promise<ReplicaView[]>
 *   resolveReplica({ replicaId } | { origin }) -> Promise<ReplicaView>
 *   drainGateway({ replicaId, actionId, reason, signal, timeoutMs }) -> Promise<OperationRecord>
 *   replaceGateway({ replicaId, previousInstanceId, actionId, signal, timeoutMs }) -> Promise<OperationRecord>
 *   stopWorker({ replicaId, instanceId, expectedRevision, actionId, killSignal, signal, timeoutMs }) -> Promise<OperationRecord>
 *   replaceWorker({ replicaId, previousInstanceId, actionId, signal, timeoutMs }) -> Promise<OperationRecord>
 *   close() -> Promise<void>
 * This factory binds those operations to an explicitly injected staging lifecycle backend
 * instead of assuming a deployment platform. It owns validation, actionId idempotency,
 * bounded waits, failure records, and UTC OperationRecord evidence.
 */
export function createBackedLifecycleController({
  backend, runContext, timeouts, clock, sleep, actionStore, recordStore, onOperationEvent,
} = {}) {
  if (!isPlainObject(backend)) throw new LifecycleError('LIFECYCLE_BACKEND_INVALID')
  for (const method of ['listReplicas', 'resolveReplica', 'drainReplica', 'startReplica', 'stopReplica']) {
    if (typeof backend[method] !== 'function') throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: method })
  }
  if (backend.close !== undefined && typeof backend.close !== 'function') {
    throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: 'close' })
  }
  if (onOperationEvent !== undefined && typeof onOperationEvent !== 'function') {
    throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: 'onOperationEvent' })
  }
  const context = validateRunContext(runContext)
  const limits = normalizeTimeouts(timeouts)
  const { isoNow } = normalizeClock(clock)
  const sleepFn = normalizeSleep(sleep)
  const actions = actionStore ?? new Map()
  const records = recordStore ?? []
  const operationTimeouts = Object.freeze({
    resolve: limits.resolveMs,
    drain: limits.drainMs + 1000,
    stop: limits.stopGraceMs + limits.stopKillMs + 2000,
    replace: limits.readyMs + 2000,
    close: limits.cleanupMs + 1000,
  })
  let closed = false

  function assertOpen() {
    if (closed) throw new LifecycleError('LIFECYCLE_CLOSED')
  }

  async function callBackend(operation, options) {
    try {
      return await runBoundedOperation(operation, { ...options, sleep: sleepFn })
    } catch (error) {
      if (error instanceof LifecycleError) throw error
      throw new LifecycleError('LIFECYCLE_BACKEND_FAILED', { causeCode: safeErrorCode(error), cause: error })
    }
  }

  async function resolveReplica(query, { signal, timeoutMs } = {}) {
    assertOpen()
    const normalized = validateReplicaQuery(query)
    const raw = await callBackend((callSignal) =>
      backend.resolveReplica({ context, query: normalized, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.resolve }),
    { signal, timeoutMs: timeoutMs ?? operationTimeouts.resolve })
    return validateReplicaView(raw, context)
  }

  async function resolveReplicaById(replicaId, { signal } = {}) {
    const view = await resolveReplica({ replicaId }, { signal })
    if (view.replicaId !== replicaId) throw new LifecycleError('LIFECYCLE_REPLICA_MISMATCH', { field: 'replicaId' })
    return view
  }

  function validateExitResult(result) {
    if (!isPlainObject(result) || result.exited !== true) {
      throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exited' })
    }
  }

  function resolveExitTime(result) {
    const exitedAt = result.exitedAt ?? isoNow()
    if (!isUtcIso(exitedAt)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitedAt' })
    return exitedAt
  }

  function validatePreviousReplacement(view, { replicaId, previousInstanceId }) {
    if (view.replicaId !== replicaId) throw new LifecycleError('LIFECYCLE_REPLICA_MISMATCH', { field: 'replicaId' })
    if (view.instanceId !== previousInstanceId) throw new LifecycleError('LIFECYCLE_STALE_INSTANCE', { field: 'previousInstanceId' })
    if (view.active !== false) throw new LifecycleError('LIFECYCLE_PREVIOUS_INSTANCE_LIVE', { field: 'active' })
  }

  function validateNextReplacement(view, { replicaId, role, previousInstanceId }) {
    if (view.replicaId !== replicaId) throw new LifecycleError('LIFECYCLE_REPLICA_MISMATCH', { field: 'replicaId' })
    if (view.role !== role) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
    if (view.instanceId === previousInstanceId) throw new LifecycleError('LIFECYCLE_SAME_INSTANCE', { field: 'instanceId' })
    if (!view.active) throw new LifecycleError('LIFECYCLE_INSTANCE_NOT_LIVE', { field: 'active' })
    if (!view.ready) throw new LifecycleError('LIFECYCLE_NOT_READY', { field: 'ready' })
  }

  function replacementReadyAt(view, result) {
    const readyAt = view.readyAt ?? result.readyAt ?? isoNow()
    if (!isUtcIso(readyAt)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'readyAt' })
    return readyAt
  }

  function assertObservedTiming(value, { requestedAt, completedAt, field, hasCausalProof = false }) {
    const ms = Date.parse(value)
    if (ms < Date.parse(requestedAt) &&
        (!hasCausalProof || ms < Date.parse(requestedAt) - LIFECYCLE_CLOCK_SKEW_MS)) {
      throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field })
    }
    if (ms > Date.parse(completedAt) + LIFECYCLE_CLOCK_SKEW_MS) {
      throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field })
    }
  }

  async function drainGateway({ replicaId, expectedInstanceId, actionId, reason, signal, timeoutMs } = {}) {
    assertOpen()
    assertId(replicaId, 'LIFECYCLE_INVALID_REPLICA_ID', 'replicaId')
    assertId(actionId, 'LIFECYCLE_INVALID_ACTION_ID', 'actionId')
    if (reason !== undefined && (typeof reason !== 'string' || !reason || reason.length > 256)) {
      throw new LifecycleError('LIFECYCLE_INVALID_REASON', { field: 'reason' })
    }
    if (expectedInstanceId !== undefined) assertId(expectedInstanceId, 'LIFECYCLE_INVALID_INSTANCE_ID', 'instanceId')
    const key = stableKey(['drainGateway', replicaId, expectedInstanceId ?? null, reason ?? null])
    return executeIdempotent(actions, actionId, key, async () => {
      const requestedAt = isoNow()
      let view
      try {
        view = await resolveReplicaById(replicaId, { signal })
        if (view.role !== LIFECYCLE_ROLES.gateway) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
        if (expectedInstanceId !== undefined && view.instanceId !== expectedInstanceId) {
          throw new LifecycleError('LIFECYCLE_INSTANCE_MISMATCH', { field: 'instanceId' })
        }
        if (!view.active) throw new LifecycleError('LIFECYCLE_INSTANCE_NOT_LIVE', { field: 'active' })
        if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
        onOperationEvent?.({
          phase: 'requested', operation: 'drainGateway', actionId, role: view.role,
          replicaId, instanceId: view.instanceId, revision: view.revision,
        })
        const result = await callBackend((callSignal) => backend.drainReplica({
          context, replica: view, actionId, reason, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.drain,
        }), { signal, timeoutMs: timeoutMs ?? operationTimeouts.drain })
        validateExitResult(result)
        const exitedAt = resolveExitTime(result)
        const backendEvidence = evidenceFromResult(result)
        const proofEvidence = { ...backendEvidence }
        delete proofEvidence.reason
        if (reason !== undefined) proofEvidence.reason = reason
        const proofRecord = {
          runId: context.runId, deploymentSha: context.deploymentSha, actionId, operation: 'drainGateway',
          role: view.role, replicaId, previousInstanceId: view.instanceId, exitedAt,
          evidence: proofEvidence,
        }
        const hasCausalProof = hasTargetExitProof(proofRecord)
        if (backendEvidence.causalProof !== undefined && !hasCausalProof) {
          throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'evidence.causalProof' })
        }
        if (hasCausalProof) {
          delete backendEvidence.reason
          if (reason !== undefined) backendEvidence.reason = reason
        }
        assertObservedTiming(exitedAt, { requestedAt, completedAt: isoNow(), field: 'exitedAt', hasCausalProof })
        if (backendEvidence.targetController === true) {
          delete backendEvidence.observedCompletedAt
          onOperationEvent?.({
            phase: 'completed', operation: 'drainGateway', actionId, role: view.role,
            replicaId, instanceId: view.instanceId, revision: view.revision,
          })
          backendEvidence.observedCompletedAt = isoNow()
        }
        const record = createOperationRecord({
          actionId, runId: context.runId, deploymentSha: context.deploymentSha,
          operation: 'drainGateway', role: view.role, replicaId,
          previousInstanceId: view.instanceId, previousRevision: view.revision,
          requestedAt, exitedAt,
          ...(Number.isSafeInteger(result.exitCode) ? { exitCode: result.exitCode } : {}),
          ...(typeof result.signal === 'string' ? { signal: result.signal } : {}),
          outcome: 'exited',
          evidence: { exitedObserved: true, ...(reason ? { reason } : {}), ...backendEvidence },
        })
        records.push(record)
        return record
      } catch (error) {
        throw failWithRecord(error, context, records, {
          actionId, operation: 'drainGateway', role: view?.role ?? LIFECYCLE_ROLES.gateway, replicaId,
          previousInstanceId: view?.instanceId ?? null, previousRevision: view?.revision ?? null, requestedAt,
        })
      }
    })
  }

  async function replaceGateway({ replicaId, previousInstanceId, actionId, signal, timeoutMs } = {}) {
    assertOpen()
    assertId(replicaId, 'LIFECYCLE_INVALID_REPLICA_ID', 'replicaId')
    assertId(previousInstanceId, 'LIFECYCLE_INVALID_INSTANCE_ID', 'previousInstanceId')
    assertId(actionId, 'LIFECYCLE_INVALID_ACTION_ID', 'actionId')
    const key = stableKey(['replaceGateway', replicaId, previousInstanceId])
    return executeIdempotent(actions, actionId, key, async () => {
      const requestedAt = isoNow()
      let current
      let nextView
      try {
        current = await resolveReplicaById(replicaId, { signal })
        if (current.role !== LIFECYCLE_ROLES.gateway) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
        validatePreviousReplacement(current, { replicaId, previousInstanceId })
        const result = await callBackend((callSignal) => backend.startReplica({
          context, replicaId, role: LIFECYCLE_ROLES.gateway, revision: context.deploymentSha,
          previousInstanceId, actionId, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.replace,
        }), { signal, timeoutMs: timeoutMs ?? operationTimeouts.replace })
        if (!isPlainObject(result)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replica' })
        nextView = validateReplicaView(result.replica, context)
        validateNextReplacement(nextView, { replicaId, role: LIFECYCLE_ROLES.gateway, previousInstanceId })
        const readyAt = replacementReadyAt(nextView, result)
        const completedAt = isoNow()
        assertObservedTiming(readyAt, { requestedAt, completedAt, field: 'readyAt' })
        if (nextView.startedAt !== undefined && Date.parse(readyAt) < Date.parse(nextView.startedAt)) {
          throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'readyAt' })
        }
        if (current.exitedAt !== undefined) {
          if (Date.parse(current.exitedAt) > Date.parse(readyAt)) {
            throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'readyAt' })
          }
          if (Date.parse(current.exitedAt) > Date.parse(completedAt) + LIFECYCLE_CLOCK_SKEW_MS) {
            throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitedAt' })
          }
        }
        const record = createOperationRecord({
          actionId, runId: context.runId, deploymentSha: context.deploymentSha,
          operation: 'replaceGateway', role: current.role, replicaId,
          previousInstanceId, nextInstanceId: nextView.instanceId,
          previousRevision: current.revision, nextRevision: nextView.revision,
          requestedAt, readyAt, outcome: 'replaced',
          evidence: {
            readyObserved: true,
            ...(current.exitedAt ? { previousExitedAt: current.exitedAt } : {}),
            ...(Number.isSafeInteger(current.exitCode) ? { previousExitCode: current.exitCode } : {}),
            ...(typeof current.signal === 'string' ? { previousSignal: current.signal } : {}),
            ...evidenceFromResult(result),
          },
        })
        records.push(record)
        return record
      } catch (error) {
        throw failWithRecord(error, context, records, {
          actionId, operation: 'replaceGateway', role: current?.role ?? LIFECYCLE_ROLES.gateway, replicaId,
          previousInstanceId, previousRevision: current?.revision ?? null,
          ...(nextView?.instanceId ? { nextInstanceId: nextView.instanceId } : {}),
          ...(nextView?.revision ? { nextRevision: nextView.revision } : {}),
          requestedAt,
        })
      }
    })
  }

  async function stopWorker({
    replicaId, instanceId, expectedRevision, actionId, killSignal = 'SIGTERM', signal, timeoutMs,
  } = {}) {
    assertOpen()
    assertId(replicaId, 'LIFECYCLE_INVALID_REPLICA_ID', 'replicaId')
    assertId(instanceId, 'LIFECYCLE_INVALID_INSTANCE_ID', 'instanceId')
    assertSha(expectedRevision, 'LIFECYCLE_INVALID_REVISION', 'expectedRevision')
    assertId(actionId, 'LIFECYCLE_INVALID_ACTION_ID', 'actionId')
    if (!['SIGTERM', 'SIGKILL'].includes(killSignal)) {
      throw new LifecycleError('LIFECYCLE_INVALID_SIGNAL', { field: 'killSignal' })
    }
    const key = stableKey(['stopWorker', replicaId, instanceId, expectedRevision, killSignal])
    return executeIdempotent(actions, actionId, key, async () => {
      const requestedAt = isoNow()
      let view
      try {
        if (expectedRevision !== context.deploymentSha) {
          throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'expectedRevision' })
        }
        view = await resolveReplicaById(replicaId, { signal })
        if (!WORKER_ROLES.has(view.role)) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
        if (view.revision !== expectedRevision) throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
        if (view.instanceId !== instanceId) throw new LifecycleError('LIFECYCLE_INSTANCE_MISMATCH', { field: 'instanceId' })
        if (!view.active) throw new LifecycleError('LIFECYCLE_INSTANCE_NOT_LIVE', { field: 'active' })
        if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
        onOperationEvent?.({
          phase: 'requested', operation: 'stopWorker', actionId, role: view.role,
          replicaId, instanceId: view.instanceId, revision: view.revision,
        })
        const result = await callBackend((callSignal) => backend.stopReplica({
          context, replica: view, actionId, killSignal, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.stop,
        }), { signal, timeoutMs: timeoutMs ?? operationTimeouts.stop })
        validateExitResult(result)
        const exitedAt = resolveExitTime(result)
        const backendEvidence = evidenceFromResult(result)
        const proofRecord = {
          runId: context.runId, deploymentSha: context.deploymentSha, actionId, operation: 'stopWorker',
          role: view.role, replicaId, previousInstanceId: view.instanceId, exitedAt,
          evidence: { ...backendEvidence, killSignal },
        }
        const hasCausalProof = hasTargetExitProof(proofRecord)
        if (backendEvidence.causalProof !== undefined && !hasCausalProof) {
          throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'evidence.causalProof' })
        }
        if (hasCausalProof) backendEvidence.killSignal = killSignal
        assertObservedTiming(exitedAt, { requestedAt, completedAt: isoNow(), field: 'exitedAt', hasCausalProof })
        if (backendEvidence.targetController === true) {
          delete backendEvidence.observedCompletedAt
          onOperationEvent?.({
            phase: 'completed', operation: 'stopWorker', actionId, role: view.role,
            replicaId, instanceId: view.instanceId, revision: view.revision,
          })
          backendEvidence.observedCompletedAt = isoNow()
        }
        const record = createOperationRecord({
          actionId, runId: context.runId, deploymentSha: context.deploymentSha,
          operation: 'stopWorker', role: view.role, replicaId,
          previousInstanceId: view.instanceId, previousRevision: view.revision,
          requestedAt, exitedAt,
          ...(Number.isSafeInteger(result.exitCode) ? { exitCode: result.exitCode } : {}),
          ...(typeof result.signal === 'string' ? { signal: result.signal } : {}),
          outcome: 'stopped',
          evidence: { exitedObserved: true, killSignal, ...backendEvidence },
        })
        records.push(record)
        return record
      } catch (error) {
        throw failWithRecord(error, context, records, {
          actionId, operation: 'stopWorker', role: view?.role ?? LIFECYCLE_ROLES.roomWorker, replicaId,
          previousInstanceId: instanceId,
          previousRevision: expectedRevision === context.deploymentSha ? view?.revision ?? null : null,
          requestedAt,
        })
      }
    })
  }

  async function replaceWorker({ replicaId, previousInstanceId, actionId, signal, timeoutMs } = {}) {
    assertOpen()
    assertId(replicaId, 'LIFECYCLE_INVALID_REPLICA_ID', 'replicaId')
    assertId(previousInstanceId, 'LIFECYCLE_INVALID_INSTANCE_ID', 'previousInstanceId')
    assertId(actionId, 'LIFECYCLE_INVALID_ACTION_ID', 'actionId')
    const key = stableKey(['replaceWorker', replicaId, previousInstanceId])
    return executeIdempotent(actions, actionId, key, async () => {
      const requestedAt = isoNow()
      let current
      let nextView
      try {
        current = await resolveReplicaById(replicaId, { signal })
        if (!WORKER_ROLES.has(current.role)) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
        validatePreviousReplacement(current, { replicaId, previousInstanceId })
        const result = await callBackend((callSignal) => backend.startReplica({
          context, replicaId, role: current.role, revision: context.deploymentSha,
          previousInstanceId, actionId, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.replace,
        }), { signal, timeoutMs: timeoutMs ?? operationTimeouts.replace })
        if (!isPlainObject(result)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replica' })
        nextView = validateReplicaView(result.replica, context)
        validateNextReplacement(nextView, { replicaId, role: current.role, previousInstanceId })
        const readyAt = replacementReadyAt(nextView, result)
        const completedAt = isoNow()
        assertObservedTiming(readyAt, { requestedAt, completedAt, field: 'readyAt' })
        if (nextView.startedAt !== undefined && Date.parse(readyAt) < Date.parse(nextView.startedAt)) {
          throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'readyAt' })
        }
        if (current.exitedAt !== undefined) {
          if (Date.parse(current.exitedAt) > Date.parse(readyAt)) {
            throw new LifecycleError('LIFECYCLE_RECORD_INVALID', { field: 'readyAt' })
          }
          if (Date.parse(current.exitedAt) > Date.parse(completedAt) + LIFECYCLE_CLOCK_SKEW_MS) {
            throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'exitedAt' })
          }
        }
        const record = createOperationRecord({
          actionId, runId: context.runId, deploymentSha: context.deploymentSha,
          operation: 'replaceWorker', role: current.role, replicaId,
          previousInstanceId, nextInstanceId: nextView.instanceId,
          previousRevision: current.revision, nextRevision: nextView.revision,
          requestedAt, readyAt, outcome: 'replaced',
          evidence: {
            readyObserved: true,
            ...(current.exitedAt ? { previousExitedAt: current.exitedAt } : {}),
            ...(Number.isSafeInteger(current.exitCode) ? { previousExitCode: current.exitCode } : {}),
            ...(typeof current.signal === 'string' ? { previousSignal: current.signal } : {}),
            ...evidenceFromResult(result),
          },
        })
        records.push(record)
        return record
      } catch (error) {
        throw failWithRecord(error, context, records, {
          actionId, operation: 'replaceWorker',
          role: current && ROLE_VALUES.has(current.role) ? current.role : LIFECYCLE_ROLES.roomWorker,
          replicaId, previousInstanceId, previousRevision: current?.revision ?? null,
          ...(nextView?.instanceId ? { nextInstanceId: nextView.instanceId } : {}),
          ...(nextView?.revision ? { nextRevision: nextView.revision } : {}),
          requestedAt,
        })
      }
    })
  }

  async function initialize({ signal, timeoutMs } = {}) {
    assertOpen()
    const raw = await callBackend((callSignal) =>
      backend.listReplicas({ context, signal: callSignal, timeoutMs: timeoutMs ?? operationTimeouts.resolve }),
    { signal, timeoutMs: timeoutMs ?? operationTimeouts.resolve })
    if (!Array.isArray(raw)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replicas' })
    const replicaIds = new Set()
    const instanceIds = new Set()
    return raw.map((entry) => {
      const view = validateReplicaView(entry, context)
      if (replicaIds.has(view.replicaId)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'replicaId' })
      if (instanceIds.has(view.instanceId)) throw new LifecycleError('LIFECYCLE_CONTROLLER_UNKNOWN', { field: 'instanceId' })
      replicaIds.add(view.replicaId)
      instanceIds.add(view.instanceId)
      return view
    })
  }

  async function close() {
    if (closed) return
    closed = true
    if (typeof backend.close === 'function') {
      try {
        await callBackend((callSignal) => backend.close({
          context, signal: callSignal, timeoutMs: operationTimeouts.close,
        }), { timeoutMs: operationTimeouts.close })
      } catch {
        // Teardown is best-effort; the report still records whatever ran.
      }
    }
  }

  function listRecords() {
    return records.map((record) => structuredClone(record))
  }

  return {
    initialize,
    resolveReplica,
    drainGateway,
    replaceGateway,
    stopWorker,
    replaceWorker,
    close,
    listRecords,
  }
}

const ROLE_INFO = Object.freeze({
  gateway: Object.freeze({ localRole: 'gateway', lifecycleRole: LIFECYCLE_ROLES.gateway, prefix: 'gateway' }),
  worker: Object.freeze({ localRole: 'worker', lifecycleRole: LIFECYCLE_ROLES.roomWorker, prefix: 'room-worker' }),
  'room-worker': Object.freeze({ localRole: 'worker', lifecycleRole: LIFECYCLE_ROLES.roomWorker, prefix: 'room-worker' }),
  prep: Object.freeze({ localRole: 'prep', lifecycleRole: LIFECYCLE_ROLES.preparationWorker, prefix: 'prep-worker' }),
  'preparation-worker': Object.freeze({
    localRole: 'prep', lifecycleRole: LIFECYCLE_ROLES.preparationWorker, prefix: 'prep-worker',
  }),
})

function normalizeRole(role) {
  const info = ROLE_INFO[role]
  if (!info) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
  return info
}

function indexFromReplicaId(replicaId, prefix) {
  const match = new RegExp('^' + prefix + '-(\\d+)$').exec(replicaId)
  return match ? Number(match[1]) : undefined
}

async function defaultAllocatePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function attachLocalProcess(error, record) {
  if (error instanceof LifecycleError && record) {
    Object.defineProperty(error, 'localProcess', {
      value: record, enumerable: false, configurable: true,
    })
  }
  return error
}

/**
 * Local adapter over the injected spawn/port/readiness/IPC runtime. It preserves the
 * harness spawn contract and adds the local-only startReplica/getLocalProcess helpers.
 */
export function createLocalLifecycleController({
  config = {}, runContext, localRuntime = {}, resolveReplica, timeouts, clock, sleep, onOperationEvent,
} = {}) {
  if (onOperationEvent !== undefined && typeof onOperationEvent !== 'function') {
    throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: 'onOperationEvent' })
  }
  const context = validateRunContext(runContext)
  const limits = normalizeTimeouts({ ...(localRuntime.timeouts ?? {}), ...(timeouts ?? {}) })
  const clockObj = normalizeClock(clock ?? localRuntime.clock)
  const clockNow = () => clockObj.now()
  const isoNow = () => clockObj.isoNow()
  const sleepFn = normalizeSleep(sleep ?? localRuntime.sleep)
  const prepareProcess = localRuntime.prepareProcess
  if (typeof prepareProcess !== 'function') {
    throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: 'prepareProcess' })
  }
  const spawnProcess = localRuntime.spawn ?? spawnDefault
  const allocatePort = localRuntime.allocatePort ?? defaultAllocatePort
  if (typeof spawnProcess !== 'function' || typeof allocatePort !== 'function') {
    throw new LifecycleError('LIFECYCLE_BACKEND_INVALID')
  }
  const probeGateway = localRuntime.probeGateway ?? (async ({ origin, signal }) => {
    const signals = [AbortSignal.timeout(limits.probeMs)]
    if (signal) signals.push(signal)
    try {
      const response = await fetch(origin + '/health/ready', { signal: AbortSignal.any(signals) })
      const result = { ready: response.ok, status: response.status }
      try { await response.body?.cancel() } catch { /* no body to release */ }
      return result
    } catch {
      return { ready: false, status: null }
    }
  })
  if (typeof probeGateway !== 'function') throw new LifecycleError('LIFECYCLE_BACKEND_INVALID', { field: 'probeGateway' })

  const records = []
  const actions = new Map()
  const processes = new Set()
  const replicas = new Map()
  const activeStartAborts = new Set()
  const pendingStarts = new Set()
  let instanceSequence = 0
  let startSequence = 0
  let localClosed = false
  let closePromise = null

  function makeInstanceId(replicaId, pid, startedAt) {
    instanceSequence++
    const stamp = startedAt.replace(/[^0-9]/g, '').slice(0, 17)
    return `${replicaId}:pid-${Number.isInteger(pid) ? pid : 'na'}:at-${stamp}:seq-${instanceSequence}`.slice(0, 128)
  }

  function toView(record) {
    return {
      runId: record.runId,
      deploymentSha: record.deploymentSha,
      replicaId: record.replicaId,
      instanceId: record.instanceId,
      role: record.lifecycleRole,
      revision: record.revision,
      ready: record.ready === true && record.active === true,
      active: record.active === true,
      ...(record.lifecycleRole === LIFECYCLE_ROLES.gateway ? { origin: record.base } : { host: '127.0.0.1' }),
      startedAt: record.startedAt,
      ...(record.readyAt ? { readyAt: record.readyAt } : {}),
      ...(record.exitedAt ? { exitedAt: record.exitedAt } : {}),
      ...(Number.isSafeInteger(record.exitCode) ? { exitCode: record.exitCode } : {}),
      ...(record.exitSignal ? { signal: record.exitSignal } : {}),
      ...(Number.isSafeInteger(record.child?.pid) ? { pid: record.child.pid } : {}),
    }
  }

  async function waitForRecordExit(record, { timeoutMs, signal, timeoutCode }) {
    if (!record.active) return
    if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
    const cancel = new AbortController()
    let abortReject
    let abortedBeforeExit = false
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => {
      if (!record.active) return
      abortedBeforeExit = true
      cancel.abort()
      abortReject(new LifecycleError('LIFECYCLE_ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const outcome = await Promise.race([
        record.exitPromise.then(() => 'exited'),
        sleepFn(timeoutMs, { signal: cancel.signal }).then(() => 'timeout'),
        abortPromise,
      ])
      if (outcome === 'exited' || !record.active) return
      throw new LifecycleError(timeoutCode, { causeCode: 'LIFECYCLE_TIMEOUT' })
    } catch (error) {
      if (!record.active && !abortedBeforeExit) return
      if (error instanceof LifecycleError) throw error
      if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
      throw error
    } finally {
      cancel.abort()
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async function cleanupFailedStart(record) {
    record.ready = false
    if (!record.active) return
    try { record.child.kill('SIGKILL') } catch { /* already gone */ }
    try {
      await waitForRecordExit(record, {
        timeoutMs: limits.cleanupMs, timeoutCode: 'LIFECYCLE_CLEANUP_TIMEOUT',
      })
    } catch {
      // Best effort; close() retries any still-active process during teardown.
    }
  }

  async function terminateRecord(record, { killSignal, signal }) {
    const started = clockNow()
    const evidence = { local: true, killSignal }
    let forcedKill = false
    const send = (value) => {
      try { record.child.kill(value) } catch { /* child already exited */ }
    }
    if (killSignal === 'SIGKILL') {
      send('SIGKILL')
      await waitForRecordExit(record, {
        timeoutMs: limits.stopKillMs, signal, timeoutCode: 'LIFECYCLE_STOP_TIMEOUT',
      })
    } else {
      send('SIGTERM')
      try {
        await waitForRecordExit(record, {
          timeoutMs: limits.stopGraceMs, signal, timeoutCode: 'LIFECYCLE_STOP_GRACE_TIMEOUT',
        })
      } catch (error) {
        if (error.code === 'LIFECYCLE_ABORTED' || error.code !== 'LIFECYCLE_STOP_GRACE_TIMEOUT') throw error
        forcedKill = true
        send('SIGKILL')
        await waitForRecordExit(record, {
          timeoutMs: limits.stopKillMs, signal, timeoutCode: 'LIFECYCLE_STOP_TIMEOUT',
        })
      }
    }
    return {
      exited: true,
      ...(Number.isSafeInteger(record.exitCode) ? { exitCode: record.exitCode } : {}),
      ...(record.exitSignal ? { signal: record.exitSignal } : {}),
      exitedAt: record.exitedAt,
      evidence: {
        ...evidence,
        forcedKill,
        waitedMs: Math.max(0, Math.round(clockNow() - started)),
      },
    }
  }

  async function waitReady(record, signal, overallDeadline) {
    const deadline = Math.min(clockNow() + limits.readyMs, overallDeadline)
    let attempts = 0
    let lastProbeStatus = null
    while (true) {
      if (signal?.aborted) {
        const error = new LifecycleError('LIFECYCLE_ABORTED', { evidence: { stage: 'ready', role: record.lifecycleRole } })
        throw attachLocalProcess(error, record)
      }
      if (record.startError) {
        const error = new LifecycleError(`${record.role}_startup`, {
          causeCode: 'LIFECYCLE_SPAWN_ERROR',
          evidence: { stage: 'ready', role: record.lifecycleRole, spawnError: record.startError },
        })
        throw attachLocalProcess(error, record)
      }
      if (!record.active) {
        const error = new LifecycleError(`${record.role}_startup`, {
          causeCode: 'LIFECYCLE_EXITED_EARLY',
          evidence: {
            stage: 'ready', role: record.lifecycleRole,
            ...(Number.isSafeInteger(record.exitCode) ? { exitCode: record.exitCode } : {}),
            ...(record.exitSignal ? { exitSignal: record.exitSignal } : {}),
          },
        })
        throw attachLocalProcess(error, record)
      }
      if (record.lifecycleRole === LIFECYCLE_ROLES.gateway) {
        attempts++
        let probe
        try {
          probe = await raceAbort(probeGateway({ origin: record.base, signal }), signal)
        } catch (error) {
          if (signal?.aborted) {
            const aborted = new LifecycleError('LIFECYCLE_ABORTED', { evidence: { stage: 'ready', role: record.lifecycleRole } })
            throw attachLocalProcess(aborted, record)
          }
          throw attachLocalProcess(new LifecycleError(`${record.role}_startup`, {
            causeCode: 'LIFECYCLE_PROBE_FAILED',
            evidence: { stage: 'ready', role: record.lifecycleRole, probeError: safeErrorCode(error) },
          }), record)
        }
        lastProbeStatus = probe?.status ?? (probe === true ? 200 : null)
        if (probe === true || probe?.ready === true) {
          return { attempts, lastProbeStatus, readySignal: 'http_ready' }
        }
      } else if (record.lifecycleRole === LIFECYCLE_ROLES.roomWorker) {
        if (record.workerReady && record.roomWorkerId) {
          return { attempts: null, readySignal: 'worker_identity_and_ready' }
        }
      } else if (record.preparationReady) {
        return { attempts: null, readySignal: 'preparation_ready' }
      }
      const remaining = deadline - clockNow()
      if (remaining <= 0) {
        const error = new LifecycleError(`${record.role}_startup`, {
          causeCode: 'LIFECYCLE_TIMEOUT',
          evidence: {
            stage: 'ready', role: record.lifecycleRole,
            ...(record.lifecycleRole === LIFECYCLE_ROLES.gateway ? { attempts, lastProbeStatus } : {}),
          },
        })
        throw attachLocalProcess(error, record)
      }
      try {
        await sleepFn(Math.min(limits.pollMs, remaining), { signal })
      } catch (error) {
        if (signal?.aborted) {
          const aborted = new LifecycleError('LIFECYCLE_ABORTED', { evidence: { stage: 'ready', role: record.lifecycleRole } })
          throw attachLocalProcess(aborted, record)
        }
        throw error
      }
    }
  }

  async function waitForLocalStep(promise, { signal, deadline, timeoutCode = 'LIFECYCLE_TIMEOUT' }) {
    if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
    const remaining = deadline - clockNow()
    if (remaining <= 0) throw new LifecycleError(timeoutCode, { causeCode: 'LIFECYCLE_TIMEOUT' })
    const cancel = new AbortController()
    let abortReject
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => {
      cancel.abort()
      abortReject(new LifecycleError('LIFECYCLE_ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([
        promise,
        sleepFn(remaining, { signal: cancel.signal }).then(() => {
          throw new LifecycleError(timeoutCode, { causeCode: 'LIFECYCLE_TIMEOUT' })
        }),
        abortPromise,
      ])
    } catch (error) {
      if (error instanceof LifecycleError) throw error
      if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
      throw error
    } finally {
      cancel.abort()
      signal?.removeEventListener('abort', onAbort)
    }
  }

  function raceAbort(promise, signal) {
    if (!signal) return Promise.resolve(promise)
    if (signal.aborted) return Promise.reject(new LifecycleError('LIFECYCLE_ABORTED'))
    return new Promise((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      const onAbort = () => {
        cleanup()
        reject(new LifecycleError('LIFECYCLE_ABORTED'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve(promise).then(
        (value) => { cleanup(); resolve(value) },
        (error) => { cleanup(); reject(error) },
      )
    })
  }

  async function startRecord({
    roleInfo, replicaId, index, port, signal, previousInstanceId, timeoutMs,
  }) {
    const lifecycleRole = roleInfo.lifecycleRole
    if (localClosed) throw new LifecycleError('LIFECYCLE_CLOSED')
    if (signal?.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
    const startAbort = new AbortController()
    const startSignal = startAbort.signal
    const onExternalAbort = () => startAbort.abort()
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    if (localClosed) startAbort.abort()
    activeStartAborts.add(startAbort)
    const checkOpen = () => {
      if (localClosed) throw new LifecycleError('LIFECYCLE_CLOSED')
      if (startSignal.aborted) throw new LifecycleError('LIFECYCLE_ABORTED')
    }
    try {
    const overallTimeout = timeoutMs ?? limits.readyMs + 1000
    const deadline = clockNow() + overallTimeout
    const previousRecord = replicas.get(replicaId)
    if (previousRecord?.active) throw new LifecycleError('LIFECYCLE_REPLICA_ALREADY_ACTIVE', { field: 'replicaId' })
    if (previousInstanceId !== undefined &&
        (!previousRecord || previousRecord.instanceId !== previousInstanceId)) {
      throw new LifecycleError('LIFECYCLE_STALE_INSTANCE', { field: 'previousInstanceId' })
    }
    const chosenPort = port ?? previousRecord?.port ?? await waitForLocalStep(allocatePort(), { signal: startSignal, deadline })
    checkOpen()
    if (!Number.isSafeInteger(chosenPort) || chosenPort < 1 || chosenPort > 65535) {
      throw new LifecycleError('LIFECYCLE_INVALID_PORT', { field: 'port' })
    }
    let spec
    try {
      spec = await waitForLocalStep(prepareProcess({
        role: roleInfo.localRole, lifecycleRole, index, replicaId, port: chosenPort,
        runId: context.runId, deploymentSha: context.deploymentSha, signal: startSignal,
      }), { signal: startSignal, deadline })
    } catch (error) {
      if (localClosed) throw new LifecycleError('LIFECYCLE_CLOSED', { causeCode: 'LIFECYCLE_ABORTED', cause: error })
      if (startSignal.aborted) throw new LifecycleError('LIFECYCLE_ABORTED', { cause: error })
      if (error instanceof LifecycleError) throw error
      throw new LifecycleError('LIFECYCLE_PREPARE_FAILED', { causeCode: safeErrorCode(error), cause: error })
    }
    checkOpen()
    if (!isPlainObject(spec) || !Array.isArray(spec.args) ||
        (spec.options !== undefined && !isPlainObject(spec.options)) ||
        (spec.command !== undefined && (typeof spec.command !== 'string' || !spec.command))) {
      throw new LifecycleError('LIFECYCLE_PREPARE_FAILED', { field: 'spec' })
    }
    if (spec.revision !== undefined && spec.revision !== context.deploymentSha) {
      throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
    }
    checkOpen()
    let child
    try {
      child = spawnProcess(spec.command ?? process.execPath, spec.args, spec.options ?? {})
    } catch (error) {
      throw new LifecycleError(`${roleInfo.localRole}_startup`, {
        causeCode: 'LIFECYCLE_SPAWN_FAILED', cause: error,
        evidence: { stage: 'spawn', role: lifecycleRole, spawnError: safeErrorCode(error) },
      })
    }
    if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function') {
      throw new LifecycleError(`${roleInfo.localRole}_startup`, {
        causeCode: 'LIFECYCLE_SPAWN_FAILED',
        evidence: { stage: 'spawn', role: lifecycleRole },
      })
    }
    const startedAt = isoNow()
    let resolveExit
    const exitPromise = new Promise((resolve) => { resolveExit = resolve })
    const record = {
      role: roleInfo.localRole,
      lifecycleRole,
      replicaId,
      index,
      p: chosenPort,
      port: chosenPort,
      base: 'http://127.0.0.1:' + chosenPort,
      child,
      active: true,
      ready: false,
      fault: new Map(),
      roomWorkerId: undefined,
      instanceId: lifecycleRole === LIFECYCLE_ROLES.roomWorker
        ? undefined
        : makeInstanceId(replicaId, child.pid, startedAt),
      revision: context.deploymentSha,
      runId: context.runId,
      deploymentSha: context.deploymentSha,
      startedAt,
      readyAt: undefined,
      exitedAt: undefined,
      exitCode: null,
      exitSignal: null,
      diagnostic: '',
      workerReady: false,
      preparationReady: false,
      startError: undefined,
      exitPromise,
      resolveExit,
      pendingExitEvents: new Map(),
    }
    let exitHandled = false
    const onExit = (code, exitSignal) => {
      if (exitHandled) return
      exitHandled = true
      const pendingExitEvents = [...record.pendingExitEvents.values()]
      record.pendingExitEvents.clear()
      record.active = false
      record.ready = false
      record.exitCode = Number.isInteger(code) ? code : null
      record.exitSignal = typeof exitSignal === 'string' ? exitSignal : null
      for (const entry of pendingExitEvents) {
        if (entry.cancelled || entry.signal?.aborted) continue
        try {
          onOperationEvent?.({
            phase: 'completed', operation: entry.operation, actionId: entry.actionId,
            role: entry.role, replicaId: entry.replicaId, instanceId: entry.instanceId,
            revision: entry.revision,
          })
        } catch (error) {
          entry.callbackFailed = true
          entry.callbackError = error
        }
      }
      record.exitedAt ??= isoNow()
      resolveExit()
    }
    child.once('exit', onExit)
    child.on?.('error', (error) => {
      record.startError = safeErrorCode(error)
      if (!Number.isInteger(child.pid)) {
        onExit(null, null)
      }
    })
    child.stdout?.on?.('data', (chunk) => {
      if (lifecycleRole === LIFECYCLE_ROLES.roomWorker && String(chunk).includes('Room worker ready')) {
        record.workerReady = true
      }
    })
    child.stderr?.on?.('data', (chunk) => {
      record.diagnostic = (record.diagnostic + String(chunk)).slice(-6000)
    })
    child.on('message', (message) => {
      if (lifecycleRole === LIFECYCLE_ROLES.roomWorker && message?.type === 'worker-identity') {
        if (typeof message.roomWorkerId === 'string' && ID_PATTERN.test(message.roomWorkerId)) {
          if (record.roomWorkerId === undefined) {
            record.roomWorkerId = message.roomWorkerId
            record.instanceId = message.roomWorkerId
          } else if (record.roomWorkerId !== message.roomWorkerId) {
            record.startError = 'WORKER_IDENTITY_CHANGED'
          }
        } else {
          record.startError = 'INVALID_WORKER_IDENTITY'
        }
      }
      if (lifecycleRole === LIFECYCLE_ROLES.preparationWorker && message?.type === 'preparation-ready') {
        record.preparationReady = true
      }
    })
    processes.add(record)
    if (typeof localRuntime.onProcess === 'function') {
      try {
        localRuntime.onProcess(record)
      } catch (error) {
        await cleanupFailedStart(record)
        const failure = new LifecycleError('LIFECYCLE_ON_PROCESS_FAILED', { causeCode: safeErrorCode(error), cause: error })
        throw attachLocalProcess(failure, record)
      }
    }
    let readyInfo
    try {
      readyInfo = await waitReady(record, startSignal, deadline)
    } catch (error) {
      await cleanupFailedStart(record)
      if (localClosed) {
        throw attachLocalProcess(new LifecycleError('LIFECYCLE_CLOSED', {
          causeCode: error.code ?? 'LIFECYCLE_ABORTED', cause: error,
        }), record)
      }
      if (startSignal.aborted) {
        throw attachLocalProcess(new LifecycleError('LIFECYCLE_ABORTED', {
          causeCode: error.code ?? 'LIFECYCLE_ABORTED', cause: error,
        }), record)
      }
      throw attachLocalProcess(error, record)
    }
    if (localClosed || startSignal.aborted) {
      await cleanupFailedStart(record)
      const failure = localClosed
        ? new LifecycleError('LIFECYCLE_CLOSED', { causeCode: startSignal.aborted ? 'LIFECYCLE_ABORTED' : undefined })
        : new LifecycleError('LIFECYCLE_ABORTED')
      throw attachLocalProcess(failure, record)
    }
    if (previousRecord && record.instanceId === previousRecord.instanceId) {
      await cleanupFailedStart(record)
      const failure = new LifecycleError('LIFECYCLE_SAME_INSTANCE', { field: 'instanceId' })
      throw attachLocalProcess(failure, record)
    }
    checkOpen()
    record.ready = true
    record.readyAt = isoNow()
    replicas.set(replicaId, record)
    return {
      record,
      view: toView(record),
      evidence: {
        local: true,
        role: lifecycleRole,
        index,
        port: chosenPort,
        ...(Number.isSafeInteger(child.pid) ? { pid: child.pid } : {}),
        readySignal: readyInfo.readySignal,
        ...(readyInfo.attempts === undefined ? {} : { probeAttempts: readyInfo.attempts }),
        ...(readyInfo.lastProbeStatus === undefined || readyInfo.lastProbeStatus === null
          ? {} : { lastProbeStatus: readyInfo.lastProbeStatus }),
      },
    }
    } catch (error) {
      if (localClosed && error instanceof LifecycleError && error.code === 'LIFECYCLE_ABORTED') {
        throw new LifecycleError('LIFECYCLE_CLOSED', { causeCode: 'LIFECYCLE_ABORTED', cause: error })
      }
      throw error
    } finally {
      activeStartAborts.delete(startAbort)
      signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  async function withPendingExitEvent(record, { operation, actionId }, signal, run) {
    const entry = {
      operation, actionId, role: record.lifecycleRole,
      replicaId: record.replicaId, instanceId: record.instanceId, revision: record.revision,
      signal, cancelled: false, callbackFailed: false, callbackError: undefined,
    }
    const onAbort = () => {
      entry.cancelled = true
      if (record.pendingExitEvents.get(actionId) === entry) record.pendingExitEvents.delete(actionId)
    }
    if (!signal?.aborted) {
      record.pendingExitEvents.set(actionId, entry)
      signal?.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const result = await run()
      if (entry.callbackFailed) {
        throw createCallbackFailedError(entry.callbackError)
      }
      return result
    } finally {
      entry.cancelled = true
      signal?.removeEventListener('abort', onAbort)
      if (record.pendingExitEvents.get(actionId) === entry) record.pendingExitEvents.delete(actionId)
    }
  }

  const localBackend = {
    async listReplicas() {
      return [...replicas.values()].map(toView)
    },
    async resolveReplica({ query }) {
      if (typeof resolveReplica === 'function') return await resolveReplica(query)
      if (query.replicaId !== undefined) {
        const record = replicas.get(query.replicaId)
        if (!record) throw new LifecycleError('LIFECYCLE_REPLICA_NOT_FOUND', { field: 'replicaId' })
        return toView(record)
      }
      const record = [...replicas.values()].find((entry) =>
        entry.lifecycleRole === LIFECYCLE_ROLES.gateway && entry.base === query.origin)
      if (!record) throw new LifecycleError('LIFECYCLE_REPLICA_NOT_FOUND', { field: 'origin' })
      return toView(record)
    },
    async drainReplica({ replica, actionId, signal }) {
      const record = replicas.get(replica.replicaId)
      if (!record || record.instanceId !== replica.instanceId) {
        throw new LifecycleError('LIFECYCLE_INSTANCE_MISMATCH', { field: 'instanceId' })
      }
      if (record.lifecycleRole !== replica.role) throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
      if (record.revision !== replica.revision) {
        throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
      }
      if (!record.active) throw new LifecycleError('LIFECYCLE_INSTANCE_NOT_LIVE', { field: 'active' })
      const started = clockNow()
      await withPendingExitEvent(record, { operation: 'drainGateway', actionId }, signal, async () => {
        try {
          record.child.send('drain')
        } catch (error) {
          throw new LifecycleError('LIFECYCLE_DRAIN_SEND_FAILED', { causeCode: safeErrorCode(error), cause: error })
        }
        await waitForRecordExit(record, {
          timeoutMs: limits.drainMs, signal, timeoutCode: 'gateway_drain_timeout',
        })
      })
      return {
        exited: true,
        ...(Number.isSafeInteger(record.exitCode) ? { exitCode: record.exitCode } : {}),
        ...(record.exitSignal ? { signal: record.exitSignal } : {}),
        exitedAt: record.exitedAt,
        evidence: {
          local: true,
          drainMessage: 'drain',
          waitedMs: Math.max(0, Math.round(clockNow() - started)),
        },
      }
    },
    async startReplica({ replicaId, role, revision, index, port, signal, previousInstanceId, timeoutMs }) {
      if (revision !== context.deploymentSha) {
        throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
      }
      const roleInfo = normalizeRole(role)
      const previousRecord = replicas.get(replicaId)
      const resolvedIndex = index ?? previousRecord?.index ?? indexFromReplicaId(replicaId, roleInfo.prefix)
      if (!Number.isSafeInteger(resolvedIndex) || resolvedIndex < 0 ||
          `${roleInfo.prefix}-${resolvedIndex}` !== replicaId) {
        throw new LifecycleError('LIFECYCLE_INVALID_REPLICA_ID', { field: 'replicaId' })
      }
      const pending = startRecord({
        roleInfo, replicaId, index: resolvedIndex, port, signal, previousInstanceId, timeoutMs,
      })
      pendingStarts.add(pending)
      let started
      try {
        started = await pending
      } finally {
        pendingStarts.delete(pending)
      }
      if (localClosed) {
        await cleanupFailedStart(started.record)
        if (replicas.get(replicaId) === started.record) replicas.delete(replicaId)
        throw new LifecycleError('LIFECYCLE_CLOSED')
      }
      return { replica: started.view, evidence: started.evidence, record: started.record }
    },
    async stopReplica({ replica, actionId, killSignal, signal }) {
      const record = replicas.get(replica.replicaId)
      if (!record || record.instanceId !== replica.instanceId) {
        throw new LifecycleError('LIFECYCLE_INSTANCE_MISMATCH', { field: 'instanceId' })
      }
      if (!record.active) throw new LifecycleError('LIFECYCLE_INSTANCE_NOT_LIVE', { field: 'active' })
      if (record.lifecycleRole !== replica.role) {
        throw new LifecycleError('LIFECYCLE_ROLE_MISMATCH', { field: 'role' })
      }
      if (record.revision !== replica.revision) {
        throw new LifecycleError('LIFECYCLE_REVISION_MISMATCH', { field: 'revision' })
      }
      return await withPendingExitEvent(
        record, { operation: 'stopWorker', actionId }, signal,
        () => terminateRecord(record, { killSignal, signal }),
      )
    },
    async close() {
      const active = [...processes].filter((record) => record.active)
      await Promise.all(active.map(async (record) => {
        try { record.child.kill('SIGKILL') } catch { /* already gone */ }
        try {
          await waitForRecordExit(record, {
            timeoutMs: limits.cleanupMs, timeoutCode: 'LIFECYCLE_CLEANUP_TIMEOUT',
          })
        } catch {
          // Upper layer has no stronger local kill available.
        }
      }))
    },
  }

  const core = createBackedLifecycleController({
    backend: localBackend, runContext: context, timeouts: limits, clock: clockObj, sleep: sleepFn,
    actionStore: actions, recordStore: records, onOperationEvent,
  })

  async function startReplica({ role, index, port, actionId, signal, timeoutMs } = {}) {
    if (localClosed) throw new LifecycleError('LIFECYCLE_CLOSED')
    const roleInfo = normalizeRole(role)
    if (!Number.isSafeInteger(index) || index < 0 || index > 10_000) {
      throw new LifecycleError('LIFECYCLE_INVALID_REPLICA_ID', { field: 'index' })
    }
    if (port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) {
      throw new LifecycleError('LIFECYCLE_INVALID_PORT', { field: 'port' })
    }
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) {
      throw new LifecycleError('LIFECYCLE_INVALID_TIMEOUT', { field: 'timeoutMs' })
    }
    const replicaId = `${roleInfo.prefix}-${index}`
    const resolvedActionId = actionId ?? `start-${replicaId}-${++startSequence}`
    assertId(resolvedActionId, 'LIFECYCLE_INVALID_ACTION_ID', 'actionId')
    const key = stableKey(['startReplica', roleInfo.lifecycleRole, index, port ?? null])
    const outcome = await executeIdempotent(actions, resolvedActionId, key, async () => {
      const requestedAt = isoNow()
      try {
        const started = await localBackend.startReplica({
          context, replicaId, role: roleInfo.lifecycleRole, revision: context.deploymentSha,
          index, port, signal, timeoutMs,
        })
        if (localClosed) {
          await cleanupFailedStart(started.record)
          if (replicas.get(replicaId) === started.record) replicas.delete(replicaId)
          throw new LifecycleError('LIFECYCLE_CLOSED')
        }
        const record = createOperationRecord({
          actionId: resolvedActionId, runId: context.runId, deploymentSha: context.deploymentSha,
          operation: 'startReplica', role: roleInfo.lifecycleRole, replicaId,
          previousInstanceId: null, nextInstanceId: started.replica.instanceId,
          previousRevision: null, nextRevision: started.replica.revision,
          requestedAt, readyAt: started.replica.readyAt, outcome: 'ready', evidence: started.evidence,
        })
        records.push(record)
        return { handle: replicas.get(replicaId), operation: record }
      } catch (error) {
        const process = error?.localProcess
        throw failWithRecord(error, context, records, {
          actionId: resolvedActionId, operation: 'startReplica', role: roleInfo.lifecycleRole, replicaId,
          previousInstanceId: null, previousRevision: null, requestedAt,
          ...(process?.instanceId ? { nextInstanceId: process.instanceId } : {}),
        })
      }
    })
    return outcome.handle
  }

  async function close() {
    localClosed = true
    for (const controller of activeStartAborts) controller.abort()
    if (!closePromise) {
      closePromise = (async () => {
        await core.close()
        while (pendingStarts.size > 0) {
          await Promise.allSettled([...pendingStarts])
        }
      })()
    }
    await closePromise
  }

  return {
    ...core,
    startReplica,
    getLocalProcess: (replicaId) => replicas.get(replicaId),
    getLocalProcesses: () => [...processes],
    close,
  }
}
