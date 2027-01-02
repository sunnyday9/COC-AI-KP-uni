import { LIFECYCLE_CLOCK_SKEW_MS, validateOperationRecord } from './lifecycle.mjs'
import {
  isSafeCauseCode, isSafeCleanupState, isSafeDiagnosticCode, isSafeErrorName, isSafeStage,
  safeCauseCodeFromError, safeCleanupState, safeErrorName, safeStage,
} from './safe-diagnostics.mjs'
import {
  TIMELINE_INITIATORS, TIMELINE_INTENTS, TIMELINE_PHASES, TIMELINE_ROLES, TIMELINE_SCHEMA_VERSION, isUtcIso,
  validateTimeline, validateTimelineRecord,
} from './timeline.mjs'

export const DIAGNOSTICS_SCHEMA_VERSION = 1
export const LEGACY_REPORT_PROJECTION_VERSION = 1
export const LEGACY_REPORT_PROJECTION_KIND = 'legacy-report-redacted-projection'
export const CLIENT_CLOSED_CLASSIFICATIONS = Object.freeze([
  'planned_reconnect', 'gateway_drain', 'worker_stop', 'teardown', 'timeout', 'unexpected', 'unclassified',
])
export const SETUP_FAILURE_FIELDS = Object.freeze([
  'stage', 'code', 'name', 'phase', 'initiator', 'intent', 'at', 'timelineId', 'causeCode', 'cleanup',
])

const PHASES = new Set(TIMELINE_PHASES)
const INITIATORS = new Set(TIMELINE_INITIATORS)
const INTENTS = new Set(TIMELINE_INTENTS)
const ROLES = new Set(TIMELINE_ROLES)
const WORKER_ROLES = new Set(['room-worker', 'preparation-worker'])
const CLASSIFICATIONS = new Set(CLIENT_CLOSED_CLASSIFICATIONS)
const CLASSIFIED_NAMES = Object.freeze(CLIENT_CLOSED_CLASSIFICATIONS.filter((name) => name !== 'unclassified'))
const CAUSAL_INTENT_CLASSIFICATION = Object.freeze({
  planned_reconnect: 'planned_reconnect',
  gateway_drain: 'gateway_drain',
  worker_stop: 'worker_stop',
  worker_fault: 'worker_stop',
  teardown: 'teardown',
  cancelled: 'teardown',
  timeout: 'timeout',
  unexpected: 'unexpected',
})
const INSTANCE_OPERATION_EVENTS = new Set([
  'gateway_drain_requested', 'gateway_drain_completed', 'worker_stop_requested', 'worker_stop_completed',
])
const CORRELATION_FIELDS = Object.freeze([
  'connectionId', 'requestId', 'actionId', 'replicaId', 'instanceId', 'revision', 'clientId', 'roomId',
])
const MATCHED_BY_VALUES = new Set(['timeline_id', 'connection_id', 'action_id', 'request_id', 'instance_id'])
const UNCLASSIFIED_REASONS = new Set([
  'invalid_row', 'row_binding_mismatch', 'timeline_id_not_found', 'correlation_mismatch', 'non_causal_event',
  'not_client_closed', 'initiator_mismatch', 'timeout_code_missing', 'lifecycle_action_missing',
  'action_mismatch', 'lifecycle_record_missing', 'lifecycle_record_ambiguous', 'lifecycle_not_successful',
  'lifecycle_role_mismatch', 'replica_mismatch', 'instance_mismatch', 'revision_mismatch',
  'lifecycle_correlation_mismatch', 'gateway_identity_missing', 'worker_identity_missing',
  'action_not_found', 'request_not_found',
  'instance_not_found', 'connection_not_found', 'ambiguous', 'missing_correlation',
  'causal_time_order_mismatch',
])
const CANCELLED_CODES = new Set([
  'ABORT_ERR', 'LIFECYCLE_ABORTED', 'ABORTED', 'ERR_CANCELED', 'ERR_ABORTED', 'TARGET_LIFECYCLE_ABORTED',
  'UND_ERR_ABORTED', 'AbortError',
])
const TIMEOUT_CODES = new Set([
  'TimeoutError', 'join_timeout', 'worker_recovery_timeout', 'replace_timeout', 'gateway_drain_timeout',
  'fault_barrier_timeout', 'burst_terminal_timeout', 'import_terminal_timeout', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'HTTP_TIMEOUT', 'AUTH_TIMEOUT', 'IDLE_TIMEOUT', 'WEBSOCKET_OPEN_TIMEOUT', 'ROOM_STATE_TIMEOUT',
  'TELEMETRY_SAMPLE_TIMEOUT', 'PREFLIGHT_TIMEOUT', 'TARGET_LIFECYCLE_TIMEOUT', 'LIFECYCLE_TIMEOUT',
  'LIFECYCLE_STOP_TIMEOUT', 'LIFECYCLE_STOP_GRACE_TIMEOUT', 'LIFECYCLE_CLEANUP_TIMEOUT',
  'RELAY_CONNECT_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'RequestTimeout',
])
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const HEX_SHA256_PATTERN = /^[0-9a-fA-F]{64}$/
const TIMELINE_ID_PATTERN = /^tl-[1-9]\d*$/
const SETUP_SUMMARY_FIELDS = new Set([
  'present', 'complete', 'status', 'missingFields', 'invalidFields', 'referenceVerified', 'sanitized',
])
const SETUP_SUMMARY_FIELD_NAMES = new Set([...SETUP_FAILURE_FIELDS, 'object', 'unexpected_fields'])
const CLASSIFIED_ROW_FIELDS = new Set([
  'classification', 'initiator', 'phase', 'intent', 'matchedBy', 'matchedTimelineId',
  'clientId', 'connectionId', 'actionId', 'replicaId', 'instanceId',
])
const UNCLASSIFIED_ROW_FIELDS = new Set([
  'classification', 'initiator', 'phase', 'intent', 'matchedBy', 'matchedTimelineId', 'reason',
  'clientId', 'connectionId',
])
const CLIENT_CLOSED_SUMMARY_FIELDS = new Set([
  'total', 'classified', 'classifiedCounts', 'unclassified', 'unclassifiedRows', 'rows',
])
const TIMELINE_SUMMARY_FIELDS = new Set([
  'events', 'bindingVerified', 'status', 'timelineIds', 'clientClosedIds', 'setupFailures',
])

export class DiagnosticsError extends Error {
  constructor(code, { field = null, causeCode = null } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'DiagnosticsError'
    this.code = code
    this.field = field || null
    this.causeCode = causeCode !== null && isSafeCauseCode(causeCode) ? causeCode : null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null) {
  throw new DiagnosticsError(code, { field })
}

function safeString(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : null
}

function safeCauseCode(error) {
  return safeCauseCodeFromError(error)
}

export function classifyErrorKind(error, { signalAborted = false } = {}) {
  const name = isSafeErrorName(error?.name) ? error.name : null
  const code = isSafeDiagnosticCode(error?.code) ? error.code : null
  if (signalAborted || name === 'AbortError' || CANCELLED_CODES.has(code)) return 'cancelled'
  if (name === 'TimeoutError' || TIMEOUT_CODES.has(code)) return 'timeout'
  return 'error'
}

function isTimeoutCode(code) {
  return isSafeDiagnosticCode(code) && TIMEOUT_CODES.has(code)
}

export function sanitizeSetupFailure(error, context = {}) {
  if (!isPlainObject(context)) fail('DIAGNOSTICS_INVALID_CONTEXT')
  const kind = classifyErrorKind(error, { signalAborted: context.signalAborted === true })
  const stage = safeStage(context.stage)
  const code = isSafeDiagnosticCode(error?.code) ? error.code
    : isSafeDiagnosticCode(error?.name) ? error.name : 'ERROR'
  const name = safeErrorName(error?.name)
  const phase = PHASES.has(context.phase) ? context.phase : 'setup'
  const initiator = INITIATORS.has(context.initiator) ? context.initiator
    : kind === 'timeout' ? 'timeout' : 'harness'
  const intent = INTENTS.has(context.intent) ? context.intent
    : kind === 'timeout' ? 'timeout' : kind === 'cancelled' ? 'cancelled' : 'setup'
  const at = isUtcIso(context.at) ? context.at : new Date().toISOString()
  const timelineId = safeString(context.timelineId, TIMELINE_ID_PATTERN)
  const cleanup = safeCleanupState(context.cleanup)
  return {
    stage,
    code,
    name,
    phase,
    initiator,
    intent,
    at,
    timelineId,
    causeCode: safeCauseCode(error),
    cleanup,
  }
}

function timelineRecordsFrom(input) {
  if (input === undefined || input === null) return []
  if (Array.isArray(input)) return input
  if (typeof input === 'object') {
    if (typeof input.list === 'function') return input.list()
    if (Array.isArray(input.events)) return input.events
  }
  fail('TIMELINE_INVALID')
}

function resolveEvidence({ timeline, lifecycleEvents, runId = null, deploymentSha = null } = {}) {
  const rawTimeline = timelineRecordsFrom(timeline)
  const timelineBinding = validateTimeline(rawTimeline, { runId, deploymentSha })
  const rawLifecycle = lifecycleEvents ?? []
  if (!Array.isArray(rawLifecycle)) fail('LIFECYCLE_EVENTS_INVALID')
  const lifecycleRecords = []
  let lifecycleBinding = null
  for (const record of rawLifecycle) {
    let checked
    try {
      checked = validateOperationRecord(record)
    } catch (error) {
      throw new DiagnosticsError('LIFECYCLE_EVENTS_INVALID', { causeCode: error?.code ?? null })
    }
    if (lifecycleBinding === null) lifecycleBinding = { runId: checked.runId, deploymentSha: checked.deploymentSha }
    else if (lifecycleBinding.runId !== checked.runId || lifecycleBinding.deploymentSha !== checked.deploymentSha) {
      fail('LIFECYCLE_BINDING_MISMATCH')
    }
    if (timelineBinding !== null &&
        (checked.runId !== timelineBinding.runId || checked.deploymentSha !== timelineBinding.deploymentSha)) {
      fail('LIFECYCLE_BINDING_MISMATCH')
    }
    lifecycleRecords.push(checked)
  }
  if (timelineBinding === null && lifecycleBinding !== null &&
      ((runId !== null && runId !== lifecycleBinding.runId) ||
       (deploymentSha !== null && deploymentSha !== lifecycleBinding.deploymentSha))) {
    fail('LIFECYCLE_BINDING_MISMATCH')
  }
  const expected = timelineBinding ?? lifecycleBinding ?? {
    runId: typeof runId === 'string' ? runId : null,
    deploymentSha: typeof deploymentSha === 'string' ? deploymentSha : null,
  }
  return {
    timelineRecords: rawTimeline,
    timelineBinding,
    timelineById: new Map(rawTimeline.map((record) => [record.timelineId, record])),
    lifecycleRecords,
    gatewayDrainVerdicts: new Map(),
    expected,
  }
}

export function validateSetupFailure(failure, { timeline = [], lifecycleEvents = undefined, runId = null, deploymentSha = null } = {}) {
  const evidence = resolveEvidence({ timeline, lifecycleEvents, runId, deploymentSha })
  return validateSetupFailureWithEvidence(failure, evidence)
}

function validateSetupFailureWithEvidence(failure, evidence) {
  if (failure === undefined || failure === null) {
    return {
      present: false, complete: true, status: 'absent', missingFields: [], invalidFields: [],
      referenceVerified: false, sanitized: null,
    }
  }
  const missingFields = []
  const invalidFields = []
  const sanitized = {}
  const addInvalid = (field) => {
    if (!invalidFields.includes(field)) invalidFields.push(field)
  }
  if (!isPlainObject(failure)) {
    return {
      present: true, complete: false, status: 'incomplete', missingFields: [...SETUP_FAILURE_FIELDS],
      invalidFields: ['object'], referenceVerified: false, sanitized: null,
    }
  }
  for (const field of SETUP_FAILURE_FIELDS) {
    if (!Object.hasOwn(failure, field)) missingFields.push(field)
  }
  for (const key of Object.keys(failure)) {
    if (!SETUP_FAILURE_FIELDS.includes(key)) {
      addInvalid('unexpected_fields')
    }
  }
  const validScratch = (field) => {
    if (missingFields.includes(field)) return
    const value = failure[field]
    const check = (valid, safeValue) => {
      if (valid) sanitized[field] = safeValue
      else addInvalid(field)
    }
    if (field === 'stage') check(isSafeStage(value), value)
    else if (field === 'code') check(isSafeDiagnosticCode(value), value)
    else if (field === 'name') check(isSafeErrorName(value), value)
    else if (field === 'phase') check(PHASES.has(value), value)
    else if (field === 'initiator') check(INITIATORS.has(value), value)
    else if (field === 'intent') check(INTENTS.has(value), value)
    else if (field === 'at') check(isUtcIso(value), value)
    else if (field === 'timelineId') check(safeString(value, TIMELINE_ID_PATTERN) !== null, value)
    else if (field === 'causeCode') check(value === null || isSafeCauseCode(value), value)
    else if (field === 'cleanup') check(isSafeCleanupState(value), value)
  }
  for (const field of SETUP_FAILURE_FIELDS) validScratch(field)
  let referenceVerified = false
  const timelineIdUsable = missingFields.length === 0 && !invalidFields.includes('timelineId') &&
    typeof failure.timelineId === 'string' && TIMELINE_ID_PATTERN.test(failure.timelineId)
  if (timelineIdUsable && invalidFields.length === 0 && evidence.timelineBinding !== null) {
    const event = evidence.timelineById.get(failure.timelineId)
    if (event && event.timelineId === failure.timelineId && event.event === 'setup_failure' &&
        event.stage === failure.stage && event.code === failure.code && event.name === failure.name &&
        event.phase === failure.phase && event.initiator === failure.initiator && event.intent === failure.intent &&
        event.at === failure.at && event.causeCode === failure.causeCode && event.cleanup === failure.cleanup) {
      referenceVerified = true
    } else {
      addInvalid('timelineId')
      delete sanitized.timelineId
    }
  } else if (timelineIdUsable) {
    addInvalid('timelineId')
    delete sanitized.timelineId
  }
  const complete = missingFields.length === 0 && invalidFields.length === 0 && referenceVerified
  return {
    present: true, complete, status: complete ? 'complete' : 'incomplete',
    missingFields, invalidFields, referenceVerified,
    sanitized: Object.keys(sanitized).length ? sanitized : null,
  }
}

function normalizeClientClosedRow(row) {
  if (!isPlainObject(row)) return { invalid: true, reason: 'invalid_row' }
  const normalized = {}
  const invalid = (reason) => ({ invalid: true, reason })
  for (const field of ['connectionId', 'requestId', 'actionId', 'replicaId', 'instanceId', 'roomId']) {
    if (row[field] === undefined) continue
    if (typeof row[field] !== 'string' || !ID_PATTERN.test(row[field])) return invalid('invalid_row')
    normalized[field] = row[field]
  }
  for (const field of ['timelineId', 'causeTimelineId']) {
    if (row[field] === undefined) continue
    if (typeof row[field] !== 'string' || !TIMELINE_ID_PATTERN.test(row[field])) return invalid('invalid_row')
    if (field === 'timelineId') normalized.timelineId = row[field]
    else if (normalized.timelineId === undefined) normalized.timelineId = row[field]
    else if (normalized.timelineId !== row[field]) return invalid('invalid_row')
  }
  if (row.clientId !== undefined) {
    if (!Number.isSafeInteger(row.clientId) || row.clientId < 1 || row.clientId > 1_000_000_000) {
      return invalid('invalid_row')
    }
    normalized.clientId = row.clientId
  }
  if (row.runId !== undefined) {
    if (typeof row.runId !== 'string' || !ID_PATTERN.test(row.runId)) return invalid('invalid_row')
    normalized.runId = row.runId
  }
  if (row.deploymentSha !== undefined) {
    if (typeof row.deploymentSha !== 'string' || !SHA_PATTERN.test(row.deploymentSha)) return invalid('invalid_row')
    normalized.deploymentSha = row.deploymentSha
  }
  if (row.revision !== undefined) {
    if (typeof row.revision !== 'string' || !SHA_PATTERN.test(row.revision)) return invalid('invalid_row')
    normalized.revision = row.revision
  }
  if (row.code !== undefined) {
    if (!isSafeDiagnosticCode(row.code)) return invalid('invalid_row')
    normalized.code = row.code
  }
  const phase = row.phase
  if (phase !== undefined) {
    if (typeof phase !== 'string' || !PHASES.has(phase)) return invalid('invalid_row')
    normalized.phase = phase
  }
  const initiator = row.initiator
  if (initiator !== undefined) {
    if (typeof initiator !== 'string' || !INITIATORS.has(initiator)) return invalid('invalid_row')
    normalized.initiator = initiator
  }
  const intent = row.intent
  if (intent !== undefined) {
    if (typeof intent !== 'string' || !INTENTS.has(intent)) return invalid('invalid_row')
    normalized.intent = intent
  }
  if (row.role !== undefined) {
    if (typeof row.role !== 'string' || !ROLES.has(row.role)) return invalid('invalid_row')
    normalized.role = row.role
  }
  return normalized
}

function unclassifiedResult(reason, row) {
  return {
    classification: 'unclassified',
    initiator: 'unknown',
    phase: 'unknown',
    intent: 'unclassified',
    matchedBy: null,
    matchedTimelineId: null,
    reason,
    ...(row?.clientId === undefined ? {} : { clientId: row.clientId }),
    ...(row?.connectionId === undefined ? {} : { connectionId: row.connectionId }),
  }
}

function eventMatchesRow(row, event) {
  for (const field of CORRELATION_FIELDS) {
    if (row[field] !== undefined && event[field] !== row[field]) return false
  }
  if (row.deploymentSha !== undefined && event.deploymentSha !== row.deploymentSha) return false
  for (const field of ['phase', 'initiator', 'intent', 'role', 'code']) {
    if (row[field] !== undefined && event[field] !== row[field]) return false
  }
  return true
}

function rowBindingMatches(row, expected) {
  if (row.runId !== undefined && expected.runId !== null && row.runId !== expected.runId) return false
  if (row.deploymentSha !== undefined && expected.deploymentSha !== null && row.deploymentSha !== expected.deploymentSha) {
    return false
  }
  if (row.revision !== undefined && expected.deploymentSha !== null && row.revision !== expected.deploymentSha) return false
  return true
}

function lifecycleRecordMatchesRow(record, row) {
  if (row.actionId !== undefined && record.actionId !== row.actionId) return false
  if (row.replicaId !== undefined && record.replicaId !== row.replicaId) return false
  if (row.instanceId !== undefined && record.previousInstanceId !== row.instanceId) return false
  if (row.revision !== undefined && record.previousRevision !== row.revision) return false
  if (row.runId !== undefined && record.runId !== row.runId) return false
  if (row.deploymentSha !== undefined && record.deploymentSha !== row.deploymentSha) return false
  if (row.role !== undefined && record.role !== row.role) return false
  return true
}

function parseEventTime(value) {
  if (typeof value !== 'string') return null
  const valueMs = Date.parse(value)
  return Number.isFinite(valueMs) ? valueMs : null
}

function hasCompetingClientClosed(evidence, selected) {
  return evidence.timelineRecords.some((candidate) => {
    if (candidate.event !== 'client_closed' || candidate.timelineId === selected.timelineId) return false
    if (selected.connectionId !== undefined && candidate.connectionId === selected.connectionId) return true
    return selected.clientId !== undefined && candidate.clientId === selected.clientId &&
      (selected.connectionId === undefined || candidate.connectionId === undefined)
  })
}

const WORKER_FAILOVER_MAX_MS = 60_000
const TARGET_OBSERVATION_MAX_MS = 60_000

function isReconnectTerminal(candidate) {
  return candidate.event === 'reconnect_completed' || candidate.event === 'reconnect_failed'
}

function timelineMonotonicAround(records, target, targetAtMs) {
  if (!Number.isSafeInteger(target.seq)) return false
  for (const candidate of records) {
    if (!Number.isSafeInteger(candidate.seq)) continue
    const candidateAtMs = parseEventTime(candidate.at)
    if (candidateAtMs === null) return false
    if (candidate.seq < target.seq && candidateAtMs > targetAtMs) return false
    if (candidate.seq > target.seq && candidateAtMs < targetAtMs) return false
  }
  return true
}

function hasWorkerFailoverBracket(
  close, closeAtMs, requestedAtMs, exitedAtMs, actionId, actionEvents, record, evidence, localCausal = null,
  intent = 'worker_stop',
) {
  if (close.intent !== intent) return false
  if (close.clientId === undefined || close.connectionId === undefined) return false
  if (close.replicaId === undefined || close.instanceId === undefined || close.revision === undefined) return false
  const records = evidence.timelineRecords
  const starts = records.filter((candidate) =>
    candidate.event === 'reconnect_started' && candidate.intent === intent &&
    candidate.actionId === actionId && candidate.clientId === close.clientId &&
    candidate.connectionId === close.connectionId && typeof candidate.requestId === 'string')
  if (starts.length !== 1) return false
  const start = starts[0]
  if (start.initiator !== 'harness') return false
  if (close.requestId !== undefined && close.requestId !== start.requestId) return false
  if (start.replicaId !== close.replicaId || start.instanceId !== close.instanceId || start.revision !== close.revision) {
    return false
  }
  if (records.filter((candidate) => candidate.event === 'reconnect_started' && candidate.connectionId === close.connectionId).length !== 1) {
    return false
  }
  if (records.filter((candidate) => candidate.event === 'reconnect_started' && candidate.actionId === actionId && candidate.clientId === close.clientId).length !== 1) {
    return false
  }
  if (records.filter((candidate) => candidate.event === 'reconnect_started' && candidate.requestId === start.requestId).length !== 1) {
    return false
  }
  const ends = records.filter((candidate) =>
    isReconnectTerminal(candidate) && candidate.intent === intent &&
    candidate.actionId === actionId && candidate.clientId === close.clientId &&
    candidate.requestId === start.requestId)
  if (ends.length !== 1) return false
  const end = ends[0]
  if (end.initiator !== 'harness') return false
  if (end.revision !== undefined && end.revision !== close.revision) return false
  if (end.event === 'reconnect_completed' && (end.connectionId === undefined || end.connectionId === close.connectionId)) {
    return false
  }
  if (records.filter((candidate) => isReconnectTerminal(candidate) && candidate.requestId === start.requestId).length !== 1) {
    return false
  }
  if (records.filter((candidate) => isReconnectTerminal(candidate) && candidate.actionId === actionId && candidate.clientId === close.clientId).length !== 1) {
    return false
  }
  if (start.roomId !== undefined || close.roomId !== undefined || end.roomId !== undefined) {
    if (start.roomId !== close.roomId || end.roomId !== close.roomId) return false
  }
  if (!Number.isSafeInteger(start.seq) || !Number.isSafeInteger(close.seq) || !Number.isSafeInteger(end.seq) ||
      !(start.seq < close.seq && close.seq < end.seq)) {
    return false
  }
  if (Number.isFinite(start.sinceStartMs) && Number.isFinite(close.sinceStartMs) && Number.isFinite(end.sinceStartMs) &&
      !(start.sinceStartMs <= close.sinceStartMs && close.sinceStartMs <= end.sinceStartMs)) {
    return false
  }
  const startedAtMs = parseEventTime(start.at)
  const endedAtMs = parseEventTime(end.at)
  if (startedAtMs === null || endedAtMs === null) return false
  if (localCausal !== null) {
    if (start.seq <= localCausal.completed.seq || startedAtMs < localCausal.completedAtMs ||
        startedAtMs > closeAtMs || endedAtMs < closeAtMs) {
      return false
    }
    if (Number.isFinite(localCausal.completed.sinceStartMs) && Number.isFinite(start.sinceStartMs) &&
        localCausal.completed.sinceStartMs > start.sinceStartMs) {
      return false
    }
    if (endedAtMs > localCausal.completedAtMs + WORKER_FAILOVER_MAX_MS) return false
    if (end.event === 'reconnect_completed' &&
        (end.replicaId === undefined || end.instanceId === undefined ||
         end.revision !== close.revision ||
         end.replicaId === record.replicaId ||
         end.instanceId === record.previousInstanceId)) {
      return false
    }
  } else {
    if (startedAtMs < requestedAtMs || startedAtMs > closeAtMs || endedAtMs < closeAtMs) return false
    if (endedAtMs > exitedAtMs + WORKER_FAILOVER_MAX_MS) return false
    let sawRequested = false
    for (const actionEvent of actionEvents) {
      if (actionEvent.event !== 'worker_stop_requested') continue
      if (actionEvent.initiator !== 'harness' || actionEvent.intent !== 'worker_stop') return false
      if (actionEvent.replicaId !== record.replicaId ||
          actionEvent.instanceId !== record.previousInstanceId ||
          actionEvent.role !== record.role) {
        return false
      }
      if (actionEvent.revision !== undefined && actionEvent.revision !== record.previousRevision) return false
      sawRequested = true
      const reqTimeMs = parseEventTime(actionEvent.at)
      if (reqTimeMs === null || startedAtMs < reqTimeMs) return false
      if (Number.isSafeInteger(actionEvent.seq) && start.seq <= actionEvent.seq) return false
    }
    if (!sawRequested) return false
  }
  if (!timelineMonotonicAround(records, start, startedAtMs) ||
      !timelineMonotonicAround(records, close, closeAtMs) ||
      !timelineMonotonicAround(records, end, endedAtMs)) {
    return false
  }
  return true
}

function matchesLifecycleActionEvent(candidate, record, intent) {
  return candidate.initiator === 'harness' && candidate.intent === intent &&
    candidate.replicaId === record.replicaId &&
    candidate.instanceId === record.previousInstanceId &&
    candidate.role === record.role &&
    candidate.revision === record.previousRevision &&
    Number.isSafeInteger(candidate.seq) &&
    isUtcIso(candidate.at)
}

function hasGatewayDrainPostExitBracket(
  close, closeAtMs, requestedAtMs, exitedAtMs, observedCompletedAtMs, actionId, actionEvents, record, evidence,
) {
  if (!isUtcIso(close.at) || close.initiator !== 'harness' || close.intent !== 'gateway_drain' ||
      close.replicaId !== record.replicaId || close.instanceId !== record.previousInstanceId ||
      close.revision !== record.previousRevision || (close.role !== undefined && close.role !== 'gateway')) {
    return false
  }
  const requestedEvents = actionEvents.filter((candidate) => candidate.event === 'gateway_drain_requested')
  const completedEvents = actionEvents.filter((candidate) => candidate.event === 'gateway_drain_completed')
  if (requestedEvents.length !== 1 || completedEvents.length !== 1) return false
  const requested = requestedEvents[0]
  const completed = completedEvents[0]
  if (!matchesLifecycleActionEvent(requested, record, 'gateway_drain') ||
      !matchesLifecycleActionEvent(completed, record, 'gateway_drain')) {
    return false
  }
  const reqTimeMs = parseEventTime(requested.at)
  const completedAtMs = parseEventTime(completed.at)
  const completionUpperBoundMs = observedCompletedAtMs ?? exitedAtMs
  if (reqTimeMs === null || completedAtMs === null ||
      reqTimeMs < requestedAtMs || requested.seq >= completed.seq ||
      reqTimeMs > completedAtMs || completedAtMs > completionUpperBoundMs) {
    return false
  }
  if (Number.isFinite(requested.sinceStartMs) && Number.isFinite(completed.sinceStartMs) &&
      requested.sinceStartMs > completed.sinceStartMs) {
    return false
  }
  if (!timelineMonotonicAround(evidence.timelineRecords, requested, reqTimeMs) ||
      !timelineMonotonicAround(evidence.timelineRecords, completed, completedAtMs)) {
    return false
  }
  return hasWorkerFailoverBracket(
    close, closeAtMs, requestedAtMs, exitedAtMs, actionId, actionEvents, record, evidence,
    { completed, completedAtMs }, 'gateway_drain',
  )
}

function verifyWorkerStopCausalProof(event, record, actionId, evidence) {
  // Attribute strictly on the generator-local causal sequence and never
  // compare remote exitedAt against local event timestamps.
  if (!isUtcIso(event.at) || parseEventTime(event.at) === null) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  const closeEvents = evidence.timelineRecords.filter((candidate) =>
    candidate.event === 'client_closed' && candidate.actionId === actionId)
  if (event.event === 'client_closed' && !closeEvents.includes(event)) closeEvents.push(event)
  if (closeEvents.length === 0) return { ok: false, reason: 'causal_time_order_mismatch' }
  const connections = new Set()
  const closeTimes = []
  for (const close of closeEvents) {
    if (close.connectionId !== undefined) {
      if (connections.has(close.connectionId)) return { ok: false, reason: 'ambiguous' }
      connections.add(close.connectionId)
    }
    if (hasCompetingClientClosed(evidence, close)) return { ok: false, reason: 'ambiguous' }
    const closeAtMs = parseEventTime(close.at)
    if (!isUtcIso(close.at) || closeAtMs === null ||
        close.initiator !== 'harness' || close.intent !== 'worker_stop' ||
        close.replicaId === record.replicaId || close.instanceId === record.previousInstanceId ||
        (close.role !== undefined && close.role !== 'gateway')) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
    closeTimes.push(closeAtMs)
  }
  const actionEvents = evidence.timelineRecords.filter((candidate) =>
    candidate.actionId === actionId &&
    (candidate.event === 'worker_stop_requested' || candidate.event === 'worker_stop_completed'))
  const requestedEvents = actionEvents.filter((candidate) => candidate.event === 'worker_stop_requested')
  const completedEvents = actionEvents.filter((candidate) => candidate.event === 'worker_stop_completed')
  if (requestedEvents.length !== 1 || completedEvents.length !== 1) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  const requested = requestedEvents[0]
  const completed = completedEvents[0]
  if (!matchesLifecycleActionEvent(requested, record, 'worker_stop') ||
      !matchesLifecycleActionEvent(completed, record, 'worker_stop')) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  const requestedAtMs = parseEventTime(requested.at)
  const completedAtMs = parseEventTime(completed.at)
  if (requestedAtMs === null || completedAtMs === null ||
      requested.seq >= completed.seq || requestedAtMs > completedAtMs) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  if (Number.isFinite(requested.sinceStartMs) && Number.isFinite(completed.sinceStartMs) &&
      requested.sinceStartMs > completed.sinceStartMs) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  if (!timelineMonotonicAround(evidence.timelineRecords, requested, requestedAtMs) ||
      !timelineMonotonicAround(evidence.timelineRecords, completed, completedAtMs)) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  if (record.evidence.observedCompletedAt !== undefined) {
    const observedCompletedAtMs = parseEventTime(record.evidence.observedCompletedAt)
    if (!isUtcIso(record.evidence.observedCompletedAt) || observedCompletedAtMs === null ||
        completedAtMs > observedCompletedAtMs) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
  }
  const localCausal = { completed, completedAtMs }
  for (let i = 0; i < closeEvents.length; i++) {
    if (!hasWorkerFailoverBracket(closeEvents[i], closeTimes[i], requestedAtMs, null, actionId, actionEvents, record, evidence, localCausal)) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
  }
  return { ok: true }
}

function evaluateGatewayDrainCausalProof(record, evidence) {
  const { timelineRecords } = evidence
  const { actionId } = record
  const actionEvents = timelineRecords.filter((candidate) => candidate.actionId === actionId)
  const requests = actionEvents.filter((candidate) => candidate.event === 'gateway_drain_requested')
  const completions = actionEvents.filter((candidate) => candidate.event === 'gateway_drain_completed')
  const closes = actionEvents.filter((candidate) => candidate.event === 'client_closed')
  const actionIssues = []
  if (requests.length === 0) pushReason(actionIssues, 'missing_drain_request')
  else if (requests.length > 1) pushReason(actionIssues, 'duplicate_drain_request')
  if (completions.length === 0) pushReason(actionIssues, 'missing_drain_completed')
  else if (completions.length > 1) pushReason(actionIssues, 'duplicate_drain_completed')
  if (closes.length === 0) pushReason(actionIssues, 'missing_client_closed')

  const requested = requests.length === 1 ? requests[0] : null
  const completed = completions.length === 1 ? completions[0] : null
  const { causalProof, observedCompletedAt } = record.evidence
  if (requested && completed) {
    if (!matchesLifecycleActionEvent(requested, record, 'gateway_drain') ||
        !matchesLifecycleActionEvent(completed, record, 'gateway_drain')) {
      pushReason(actionIssues, 'request_completed_mismatch')
    }
    if (requested.seq >= completed.seq) pushReason(actionIssues, 'seq_order_mismatch')
    const requestedAtMs = Date.parse(requested.at)
    const completedAtMs = Date.parse(completed.at)
    if (requestedAtMs < Date.parse(record.requestedAt)) pushReason(actionIssues, 'request_before_record')
    if (!timelineMonotonicAround(timelineRecords, requested, requestedAtMs) ||
        !timelineMonotonicAround(timelineRecords, completed, completedAtMs)) {
      pushReason(actionIssues, 'monotonicity_mismatch')
    }
    if (observedCompletedAt !== undefined &&
        (!isUtcIso(observedCompletedAt) || completedAtMs > Date.parse(observedCompletedAt))) {
      pushReason(actionIssues, 'observed_completed_mismatch')
    }
  }

  const connections = []
  for (const close of closes) {
    const issues = []
    if (hasCompetingClientClosed(evidence, close)) pushReason(issues, 'competing_close')
    if (close.connectionId === undefined) pushReason(issues, 'missing_connection_id')
    if (close.clientId === undefined) pushReason(issues, 'missing_client_id')
    if (close.initiator !== 'harness' || close.intent !== 'gateway_drain' ||
        close.replicaId !== record.replicaId || close.instanceId !== record.previousInstanceId ||
        close.revision !== record.previousRevision || (close.role !== undefined && close.role !== 'gateway')) {
      pushReason(issues, 'identity_mismatch')
    }
    if (close.closeCode === undefined || close.closeCode === null) {
      pushReason(issues, 'missing_close_code')
    } else if (close.closeCode !== 1001) {
      pushReason(issues, 'bad_close_code')
    }
    const closeReasonMatched = close.closeReason === 'gateway_drain'
    if (!closeReasonMatched) pushReason(issues, 'bad_close_reason')

    const notices = close.connectionId === undefined
      ? []
      : timelineRecords.filter((candidate) =>
        candidate.event === 'gateway_drain_notice' && candidate.connectionId === close.connectionId)
    if (notices.length === 0) {
      pushReason(issues, 'missing_drain_notice')
    } else if (notices.length > 1) {
      pushReason(issues, 'duplicate_drain_notice')
    } else {
      const [notice] = notices
      // The timeline and proof have the same run and revision binding. Use the
      // generator's observation order because the exit timestamp is remote.
      if (notice.actionId !== actionId || notice.replicaId !== close.replicaId ||
          notice.instanceId !== close.instanceId || notice.revision !== close.revision ||
          notice.controllerEpoch !== causalProof.controllerEpoch ||
          notice.clientId !== close.clientId || notice.roomId !== close.roomId) {
        pushReason(issues, 'notice_identity_mismatch')
      }
      if ((requested && requested.seq >= notice.seq) || notice.seq >= close.seq) {
        pushReason(issues, 'seq_order_mismatch')
      }
      if (!timelineMonotonicAround(timelineRecords, notice, Date.parse(notice.at)) ||
          !timelineMonotonicAround(timelineRecords, close, Date.parse(close.at))) {
        pushReason(issues, 'monotonicity_mismatch')
      }
    }

    connections.push({
      connectionId: safeString(close.connectionId, ID_PATTERN),
      clientId: Number.isSafeInteger(close.clientId) && close.clientId >= 1 && close.clientId <= 1_000_000_000
        ? close.clientId
        : null,
      timelineId: safeString(close.timelineId, TIMELINE_ID_PATTERN),
      ok: issues.length === 0,
      noticeCount: notices.length,
      closeCode: Number.isSafeInteger(close.closeCode) && close.closeCode >= 1000 && close.closeCode <= 4999
        ? close.closeCode
        : null,
      closeReasonMatched,
      issues,
    })
  }

  const failingConnections = connections.filter((entry) => !entry.ok)
  let reason = null
  if (actionIssues.length > 0) {
    reason = 'causal_time_order_mismatch'
  } else if (failingConnections.length > 0) {
    reason = failingConnections[0].issues[0] === 'competing_close' ? 'ambiguous' : 'causal_time_order_mismatch'
  }
  return {
    actionId: safeString(actionId, ID_PATTERN),
    ok: reason === null,
    reason,
    actionIssues,
    connections,
    failingConnections,
  }
}

function verifyGatewayDrainCausalProof(record, evidence) {
  const evaluated = evaluateGatewayDrainCausalProof(record, evidence)
  return evaluated.ok ? { ok: true } : { ok: false, reason: evaluated.reason }
}

export function inspectGatewayDrainProofs({
  timeline = [], lifecycleEvents = [], runId = null, deploymentSha = null,
} = {}) {
  const evidence = resolveEvidence({ timeline, lifecycleEvents, runId, deploymentSha })
  return evidence.lifecycleRecords
    .filter((record) =>
      record.operation === 'drainGateway' && record.outcome === 'exited' &&
      record.evidence?.causalProof !== undefined)
    .map((record) => evaluateGatewayDrainCausalProof(record, evidence))
}

function verifyCausalTimeOrder(event, record, actionId, evidence, classification) {
  if (record.evidence?.causalProof !== undefined) {
    if (classification === 'worker_stop') return verifyWorkerStopCausalProof(event, record, actionId, evidence)
    // Several client rows can refer to the same drain action.
    const { gatewayDrainVerdicts } = evidence
    if (!gatewayDrainVerdicts.has(actionId)) {
      gatewayDrainVerdicts.set(actionId, verifyGatewayDrainCausalProof(record, evidence))
    }
    return gatewayDrainVerdicts.get(actionId)
  }
  const requestedAtMs = parseEventTime(record.requestedAt)
  const exitedAtMs = parseEventTime(record.exitedAt)
  const actionAtMs = parseEventTime(event.at)
  if (requestedAtMs === null || exitedAtMs === null || actionAtMs === null || exitedAtMs < requestedAtMs) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  let closeEvents
  if (event.event === 'client_closed') {
    closeEvents = evidence.timelineRecords.filter((candidate) =>
      candidate.event === 'client_closed' && candidate.actionId === actionId)
    if (!closeEvents.includes(event)) closeEvents.push(event)
  } else {
    closeEvents = evidence.timelineRecords.filter((candidate) =>
      candidate.event === 'client_closed' && candidate.actionId === actionId)
  }
  if (closeEvents.length === 0) return { ok: false, reason: 'causal_time_order_mismatch' }
  const closeTimes = closeEvents.map((candidate) => parseEventTime(candidate.at))
  if (closeTimes.some((time) => time === null)) return { ok: false, reason: 'causal_time_order_mismatch' }
  const connections = new Set()
  for (const close of closeEvents) {
    if (close.connectionId !== undefined) {
      if (connections.has(close.connectionId)) return { ok: false, reason: 'ambiguous' }
      connections.add(close.connectionId)
    }
    if (hasCompetingClientClosed(evidence, close)) return { ok: false, reason: 'ambiguous' }
  }
  const actionPrefix = classification === 'gateway_drain' ? 'gateway_drain' : 'worker_stop'
  const actionEvents = evidence.timelineRecords.filter((candidate) =>
    candidate.actionId === actionId &&
    (candidate.event === `${actionPrefix}_requested` || candidate.event === `${actionPrefix}_completed`))
  let observedCompletedAtMs = null
  if (record.evidence?.targetController === true && record.evidence.observedCompletedAt !== undefined) {
    if (!isUtcIso(record.evidence.observedCompletedAt)) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
    observedCompletedAtMs = parseEventTime(record.evidence.observedCompletedAt)
    if (observedCompletedAtMs === null || observedCompletedAtMs < exitedAtMs - LIFECYCLE_CLOCK_SKEW_MS ||
        observedCompletedAtMs > exitedAtMs + TARGET_OBSERVATION_MAX_MS) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
  }
  const earliestCloseMs = Math.min(...closeTimes)
  let latestInWindowCloseMs = null
  for (let i = 0; i < closeEvents.length; i++) {
    const closeAtMs = closeTimes[i]
    const isPostExit = closeAtMs > exitedAtMs || (observedCompletedAtMs !== null && closeAtMs >= observedCompletedAtMs)
    const postExitBracketed = isPostExit && (
      (classification === 'worker_stop' &&
        hasWorkerFailoverBracket(closeEvents[i], closeAtMs, requestedAtMs, exitedAtMs, actionId, actionEvents, record, evidence)) ||
      (classification === 'gateway_drain' &&
        hasGatewayDrainPostExitBracket(closeEvents[i], closeAtMs, requestedAtMs, exitedAtMs, observedCompletedAtMs, actionId, actionEvents, record, evidence))
    )
    const requiresPostExitBracket = classification === 'gateway_drain'
      ? isPostExit
      : closeAtMs > exitedAtMs
    if (closeAtMs < requestedAtMs || (requiresPostExitBracket && !postExitBracketed)) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
    if (!postExitBracketed) {
      latestInWindowCloseMs = latestInWindowCloseMs === null ? closeAtMs : Math.max(latestInWindowCloseMs, closeAtMs)
    }
  }
  let latestRequestMs = null
  let earliestCompletionMs = null
  const completionUpperBoundMs = observedCompletedAtMs ?? exitedAtMs
  for (const actionEvent of actionEvents) {
    const actionTimeMs = parseEventTime(actionEvent.at)
    if (actionTimeMs === null || actionTimeMs < requestedAtMs) {
      return { ok: false, reason: 'causal_time_order_mismatch' }
    }
    if (actionEvent.event === `${actionPrefix}_requested`) {
      if (actionTimeMs > exitedAtMs || actionTimeMs > earliestCloseMs) {
        return { ok: false, reason: 'causal_time_order_mismatch' }
      }
      latestRequestMs = latestRequestMs === null ? actionTimeMs : Math.max(latestRequestMs, actionTimeMs)
    } else {
      if (actionTimeMs > completionUpperBoundMs) {
        return { ok: false, reason: 'causal_time_order_mismatch' }
      }
      if (latestInWindowCloseMs !== null && actionTimeMs < latestInWindowCloseMs) {
        return { ok: false, reason: 'causal_time_order_mismatch' }
      }
      earliestCompletionMs = earliestCompletionMs === null ? actionTimeMs : Math.min(earliestCompletionMs, actionTimeMs)
    }
  }
  if (latestRequestMs !== null && earliestCompletionMs !== null && latestRequestMs > earliestCompletionMs) {
    return { ok: false, reason: 'causal_time_order_mismatch' }
  }
  return { ok: true }
}

function verifyCausalEvent(row, event, evidence) {
  const classification = CAUSAL_INTENT_CLASSIFICATION[event.intent]
  if (!classification) return { ok: false, reason: 'non_causal_event' }
  if (classification === 'gateway_drain') {
    if (!['client_closed', 'gateway_drain_requested', 'gateway_drain_completed'].includes(event.event)) {
      return { ok: false, reason: 'non_causal_event' }
    }
  } else if (classification === 'worker_stop') {
    if (!['client_closed', 'worker_stop_requested', 'worker_stop_completed'].includes(event.event)) {
      return { ok: false, reason: 'non_causal_event' }
    }
  } else if (event.event !== 'client_closed') {
    return { ok: false, reason: 'non_causal_event' }
  }
  const eventInitiator = event.initiator
  if (classification === 'planned_reconnect') {
    if (eventInitiator !== 'harness') return { ok: false, reason: 'initiator_mismatch' }
  } else if (classification === 'teardown') {
    if (!['harness', 'teardown'].includes(eventInitiator)) return { ok: false, reason: 'initiator_mismatch' }
  } else if (classification === 'timeout') {
    if (!['timeout', 'harness'].includes(eventInitiator)) return { ok: false, reason: 'initiator_mismatch' }
    if (!isTimeoutCode(event.code) && !isTimeoutCode(row.code)) return { ok: false, reason: 'timeout_code_missing' }
  } else if (classification === 'unexpected') {
    if (!['gateway', 'room-worker', 'client', 'network', 'unknown', 'harness'].includes(eventInitiator)) {
      return { ok: false, reason: 'initiator_mismatch' }
    }
  } else if (classification === 'gateway_drain' || classification === 'worker_stop') {
    if (!['harness', 'controller'].includes(eventInitiator)) return { ok: false, reason: 'initiator_mismatch' }
    const actionId = event.actionId ?? row.actionId
    if (!actionId) return { ok: false, reason: 'lifecycle_action_missing' }
    if (row.actionId !== undefined && row.actionId !== actionId) return { ok: false, reason: 'action_mismatch' }
    const relevant = evidence.lifecycleRecords.filter((record) =>
      record.actionId === actionId && record.operation === (classification === 'gateway_drain' ? 'drainGateway' : 'stopWorker'))
    if (relevant.length === 0) return { ok: false, reason: 'lifecycle_record_missing' }
    if (relevant.length > 1) return { ok: false, reason: 'lifecycle_record_ambiguous' }
    const record = relevant[0]
    const expectedOutcome = classification === 'gateway_drain' ? 'exited' : 'stopped'
    if (record.outcome !== expectedOutcome) return { ok: false, reason: 'lifecycle_not_successful' }
    if (classification === 'gateway_drain') {
      if (record.role !== 'gateway') return { ok: false, reason: 'lifecycle_role_mismatch' }
      if (event.role !== undefined && event.role !== 'gateway') return { ok: false, reason: 'lifecycle_role_mismatch' }
      if (event.replicaId === undefined || event.instanceId === undefined || event.revision === undefined) {
        return { ok: false, reason: 'gateway_identity_missing' }
      }
      if (event.replicaId !== record.replicaId || (row.replicaId !== undefined && row.replicaId !== record.replicaId)) {
        return { ok: false, reason: 'replica_mismatch' }
      }
      if (event.instanceId !== record.previousInstanceId ||
          (row.instanceId !== undefined && row.instanceId !== record.previousInstanceId)) {
        return { ok: false, reason: 'instance_mismatch' }
      }
      if (event.revision !== record.previousRevision ||
          (row.revision !== undefined && row.revision !== record.previousRevision)) {
        return { ok: false, reason: 'revision_mismatch' }
      }
      if (!lifecycleRecordMatchesRow(record, row)) return { ok: false, reason: 'lifecycle_correlation_mismatch' }
    } else {
      if (record.operation !== 'stopWorker' || record.outcome !== 'stopped') {
        return { ok: false, reason: 'lifecycle_not_successful' }
      }
      if (!['room-worker', 'preparation-worker'].includes(record.role)) return { ok: false, reason: 'lifecycle_role_mismatch' }
      if (row.actionId !== undefined && row.actionId !== record.actionId) {
        return { ok: false, reason: 'lifecycle_correlation_mismatch' }
      }
      if (event.role !== undefined || event.event !== 'client_closed') {
        if (event.role !== undefined && (!WORKER_ROLES.has(event.role) || event.role !== record.role)) {
          return { ok: false, reason: 'lifecycle_role_mismatch' }
        }
        if (event.role === undefined || event.replicaId === undefined ||
            event.instanceId === undefined || event.revision === undefined) {
          return { ok: false, reason: 'worker_identity_missing' }
        }
        if (event.replicaId !== record.replicaId ||
            (row.replicaId !== undefined && row.replicaId !== record.replicaId)) {
          return { ok: false, reason: 'replica_mismatch' }
        }
        if (event.instanceId !== record.previousInstanceId ||
            (row.instanceId !== undefined && row.instanceId !== record.previousInstanceId)) {
          return { ok: false, reason: 'instance_mismatch' }
        }
        if (event.revision !== record.previousRevision ||
            (row.revision !== undefined && row.revision !== record.previousRevision)) {
          return { ok: false, reason: 'revision_mismatch' }
        }
      } else if (row.role !== undefined) {
        return { ok: false, reason: 'lifecycle_role_mismatch' }
      }
    }
    const timeOrder = verifyCausalTimeOrder(event, record, actionId, evidence, classification)
    if (!timeOrder.ok) return timeOrder
  }
  return { ok: true, classification }
}

function classifiedResult(row, event, matchedBy, classification) {
  return {
    classification,
    initiator: event.initiator,
    phase: event.phase,
    intent: event.intent,
    matchedBy,
    matchedTimelineId: event.timelineId,
    ...(event.clientId === undefined ? {} : { clientId: event.clientId }),
    ...(event.connectionId === undefined ? {} : { connectionId: event.connectionId }),
    ...(event.actionId === undefined ? {} : { actionId: event.actionId }),
    ...(event.replicaId === undefined ? {} : { replicaId: event.replicaId }),
    ...(event.instanceId === undefined ? {} : { instanceId: event.instanceId }),
  }
}

function isCausalEvent(event) {
  return Object.hasOwn(CAUSAL_INTENT_CLASSIFICATION, event.intent)
}

function setupFailureProjection(event) {
  return Object.fromEntries(SETUP_FAILURE_FIELDS.map((field) => [field, event[field]]))
}

function selectByAction(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    event.event === 'client_closed' && event.actionId === row.actionId)
  if (events.length === 0) return { ok: false, reason: 'action_not_found' }
  if (events.length > 1) return { ok: false, reason: 'ambiguous' }
  const selected = events[0]
  if (!eventMatchesRow(row, selected)) return { ok: false, reason: 'action_not_found' }
  if (hasCompetingClientClosed(evidence, selected)) return { ok: false, reason: 'ambiguous' }
  if (!isCausalEvent(selected)) return { ok: false, reason: 'non_causal_event' }
  const verification = verifyCausalEvent(row, selected, evidence)
  if (!verification.ok) return verification
  return { ok: true, event: selected, classification: verification.classification }
}

function selectByRequest(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    event.event === 'client_closed' && event.requestId === row.requestId)
  if (events.length === 0) return { ok: false, reason: 'request_not_found' }
  if (events.length > 1) return { ok: false, reason: 'ambiguous' }
  const selected = events[0]
  if (!eventMatchesRow(row, selected)) return { ok: false, reason: 'request_not_found' }
  if (hasCompetingClientClosed(evidence, selected)) return { ok: false, reason: 'ambiguous' }
  if (!isCausalEvent(selected)) return { ok: false, reason: 'non_causal_event' }
  const verification = verifyCausalEvent(row, selected, evidence)
  if (!verification.ok) return verification
  return { ok: true, event: selected, classification: verification.classification }
}

function selectByInstance(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    INSTANCE_OPERATION_EVENTS.has(event.event) && isCausalEvent(event) && eventMatchesRow(row, event) &&
    event.replicaId === row.replicaId && event.instanceId === row.instanceId)
  if (events.length > 1) return { ok: false, reason: 'ambiguous' }
  if (events.length === 0) {
    const closes = evidence.timelineRecords.filter((event) =>
      event.event === 'client_closed' && event.replicaId === row.replicaId && event.instanceId === row.instanceId)
    if (closes.length === 0) return { ok: false, reason: 'instance_not_found' }
    if (closes.length > 1) return { ok: false, reason: 'ambiguous' }
    const close = closes[0]
    if (!eventMatchesRow(row, close)) return { ok: false, reason: 'instance_not_found' }
    if (hasCompetingClientClosed(evidence, close)) return { ok: false, reason: 'ambiguous' }
    if (!isCausalEvent(close)) return { ok: false, reason: 'non_causal_event' }
    const verification = verifyCausalEvent(row, close, evidence)
    if (!verification.ok) return verification
    return { ok: true, event: close, classification: verification.classification }
  }
  const selected = events[0]
  const verification = verifyCausalEvent(row, selected, evidence)
  if (!verification.ok) return verification
  return { ok: true, event: selected, classification: verification.classification }
}

function classifyRow(row, evidence) {
  const normalized = normalizeClientClosedRow(row)
  if (normalized.invalid) return unclassifiedResult(normalized.reason, null)
  if (!rowBindingMatches(normalized, evidence.expected)) return unclassifiedResult('row_binding_mismatch', normalized)
  if (normalized.timelineId !== undefined) {
    const event = evidence.timelineById.get(normalized.timelineId)
    if (!event) return unclassifiedResult('timeline_id_not_found', normalized)
    if (!eventMatchesRow(normalized, event)) return unclassifiedResult('correlation_mismatch', normalized)
    if (event.event !== 'client_closed') return unclassifiedResult('not_client_closed', normalized)
    if (hasCompetingClientClosed(evidence, event)) return unclassifiedResult('ambiguous', normalized)
    if (!isCausalEvent(event)) return unclassifiedResult('non_causal_event', normalized)
    const verification = verifyCausalEvent(normalized, event, evidence)
    if (!verification.ok) return unclassifiedResult(verification.reason, normalized)
    return classifiedResult(normalized, event, 'timeline_id', verification.classification)
  }
  if (normalized.connectionId !== undefined) {
    const events = evidence.timelineRecords.filter((event) =>
      event.event === 'client_closed' && event.connectionId === normalized.connectionId)
    if (events.length === 0) return unclassifiedResult('connection_not_found', normalized)
    if (events.length > 1) return unclassifiedResult('ambiguous', normalized)
    const event = events[0]
    if (!eventMatchesRow(normalized, event)) return unclassifiedResult('connection_not_found', normalized)
    if (hasCompetingClientClosed(evidence, event)) return unclassifiedResult('ambiguous', normalized)
    if (!isCausalEvent(event)) return unclassifiedResult('non_causal_event', normalized)
    const verification = verifyCausalEvent(normalized, event, evidence)
    if (!verification.ok) return unclassifiedResult(verification.reason, normalized)
    return classifiedResult(normalized, event, 'connection_id', verification.classification)
  }
  if (normalized.actionId !== undefined) {
    const selected = selectByAction(normalized, evidence)
    if (!selected.ok) return unclassifiedResult(selected.reason, normalized)
    return classifiedResult(normalized, selected.event, 'action_id', selected.classification)
  }
  if (normalized.requestId !== undefined) {
    const selected = selectByRequest(normalized, evidence)
    if (!selected.ok) return unclassifiedResult(selected.reason, normalized)
    return classifiedResult(normalized, selected.event, 'request_id', selected.classification)
  }
  if (normalized.replicaId !== undefined && normalized.instanceId !== undefined) {
    const selected = selectByInstance(normalized, evidence)
    if (!selected.ok) return unclassifiedResult(selected.reason, normalized)
    return classifiedResult(normalized, selected.event, 'instance_id', selected.classification)
  }
  return unclassifiedResult('missing_correlation', normalized)
}

export function classifyClientClosed(row, options = {}) {
  if (!isPlainObject(options)) fail('DIAGNOSTICS_INVALID_OPTIONS')
  const evidence = resolveEvidence(options)
  return classifyRow(row, evidence)
}

export function summarizeAttribution({
  clientClosed = [], setupFailure = null, timeline = [], lifecycleEvents = [],
  runId = null, deploymentSha = null,
} = {}) {
  if (!Array.isArray(clientClosed)) fail('CLIENT_CLOSED_INVALID')
  const evidence = resolveEvidence({ timeline, lifecycleEvents, runId, deploymentSha })
  const results = clientClosed.map((row) => classifyRow(row, evidence))
  const classified = Object.fromEntries([...CLASSIFICATIONS].filter((name) => name !== 'unclassified').map((name) => [name, 0]))
  for (const result of results) {
    if (result.classification === 'unclassified') continue
    classified[result.classification]++
  }
  const unclassified = results.filter((result) => result.classification === 'unclassified').length
  const setup = validateSetupFailureWithEvidence(setupFailure, evidence)
  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    runId: evidence.expected.runId,
    deploymentSha: evidence.expected.deploymentSha,
    timeline: {
      events: evidence.timelineRecords.length,
      bindingVerified: evidence.timelineBinding !== null,
      status: evidence.timelineRecords.length ? 'present' : 'missing',
      timelineIds: evidence.timelineRecords.map((record) => record.timelineId),
      clientClosedIds: evidence.timelineRecords
        .filter((record) => record.event === 'client_closed')
        .map((record) => record.timelineId),
      setupFailures: evidence.timelineRecords
        .filter((record) => record.event === 'setup_failure')
        .map(setupFailureProjection),
    },
    lifecycle: { records: evidence.lifecycleRecords.length },
    clientClosed: {
      total: results.length,
      classified: results.length - unclassified,
      classifiedCounts: classified,
      unclassified,
      unclassifiedRows: results.filter((result) => result.classification === 'unclassified').length,
      rows: results,
    },
    setupFailure: setup,
  }
}

function pushReason(reasons, reason) {
  if (!reasons.includes(reason)) reasons.push(reason)
}

function validSummaryId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

function validSummarySha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value) && !/^0{40}$/.test(value)
}

function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.has(key))
}

function optionalIdFieldValid(row, field) {
  return !Object.hasOwn(row, field) || (typeof row[field] === 'string' && ID_PATTERN.test(row[field]))
}

function optionalClientIdFieldValid(row) {
  return !Object.hasOwn(row, 'clientId') ||
    (Number.isSafeInteger(row.clientId) && row.clientId >= 1 && row.clientId <= 1_000_000_000)
}

function attributionBindingProblem(summary, options) {
  if (!validSummaryId(summary.runId) || !validSummarySha(summary.deploymentSha)) {
    return 'attribution_binding_missing'
  }
  const config = isPlainObject(options) ? options : {}
  const expectedRunId = config.expectedRunId ?? null
  const expectedDeploymentSha = config.expectedDeploymentSha ?? null
  const requireBinding = config.requireBinding === true
  if (!requireBinding && expectedRunId === null && expectedDeploymentSha === null) return null
  if (!validSummaryId(expectedRunId) || !validSummarySha(expectedDeploymentSha)) {
    return 'attribution_binding_missing'
  }
  if (summary.runId !== expectedRunId || summary.deploymentSha !== expectedDeploymentSha) {
    return 'attribution_binding_mismatch'
  }
  return null
}

function validateAttributionTimeline(timeline) {
  if (!isPlainObject(timeline)) {
    return {
      kind: 'missing', valid: false, events: null, ids: [], clientClosedIds: [], setupFailures: [],
      bindingVerified: null,
    }
  }
  let valid = hasOnlyKeys(timeline, TIMELINE_SUMMARY_FIELDS)
  const eventsValid = Number.isSafeInteger(timeline.events) && timeline.events >= 0
  if (!eventsValid || typeof timeline.bindingVerified !== 'boolean') valid = false
  let ids = []
  if (!Array.isArray(timeline.timelineIds)) {
    valid = false
  } else if (eventsValid && timeline.timelineIds.length === timeline.events) {
    ids = timeline.timelineIds
    for (let index = 0; index < ids.length; index++) {
      if (ids[index] !== `tl-${index + 1}`) {
        valid = false
        break
      }
    }
  } else {
    valid = false
  }
  const expectedStatus = eventsValid ? (timeline.events > 0 ? 'present' : 'missing') : null
  if (timeline.status !== expectedStatus) valid = false
  if (valid && eventsValid && timeline.events === 0 && timeline.bindingVerified !== false) valid = false
  const idList = ids.filter((id) => typeof id === 'string')
  const idSet = new Set(idList)
  let clientClosedIds = []
  if (!Array.isArray(timeline.clientClosedIds)) {
    valid = false
  } else {
    clientClosedIds = timeline.clientClosedIds
    const seen = new Set()
    for (const id of clientClosedIds) {
      if (typeof id !== 'string' || !TIMELINE_ID_PATTERN.test(id) || !idSet.has(id) || seen.has(id)) {
        valid = false
        break
      }
      seen.add(id)
    }
  }
  let setupFailures = []
  if (!Array.isArray(timeline.setupFailures)) {
    valid = false
  } else {
    setupFailures = timeline.setupFailures
    const seen = new Set()
    for (const tuple of setupFailures) {
      if (!isPlainObject(tuple) || Object.keys(tuple).length !== SETUP_FAILURE_FIELDS.length) {
        valid = false
        break
      }
      let tupleValid = true
      for (const field of SETUP_FAILURE_FIELDS) {
        if (!Object.hasOwn(tuple, field) ||
            !validSanitizedSetupValue(field, tuple[field], idSet, true)) {
          tupleValid = false
          break
        }
      }
      if (!tupleValid || seen.has(tuple.timelineId) || clientClosedIds.includes(tuple.timelineId)) {
        valid = false
        break
      }
      seen.add(tuple.timelineId)
    }
  }
  return {
    kind: valid ? 'valid' : 'invalid', valid,
    events: eventsValid ? timeline.events : null,
    ids: idList,
    clientClosedIds: valid ? clientClosedIds : [],
    setupFailures: valid ? setupFailures : [],
    bindingVerified: typeof timeline.bindingVerified === 'boolean' ? timeline.bindingVerified : null,
  }
}

function validateClientClosedSummary(closed, timeline) {
  if (!isPlainObject(closed) || !Array.isArray(closed.rows)) {
    return { kind: 'missing', valid: false, total: null, classified: null, unclassified: null }
  }
  const rows = closed.rows
  const timelineSet = new Set(timeline.ids)
  const closeSet = new Set(timeline.clientClosedIds)
  const setupFailureIds = new Set(timeline.setupFailures.map((tuple) => tuple.timelineId))
  const counts = Object.fromEntries(CLASSIFIED_NAMES.map((name) => [name, 0]))
  let valid = hasOnlyKeys(closed, CLIENT_CLOSED_SUMMARY_FIELDS)
  let unclassified = 0
  const matchedTimelineIds = []
  const matchedCloseIds = []
  let unresolvedInstanceMatches = 0
  for (const row of rows) {
    if (!isPlainObject(row) || !CLASSIFICATIONS.has(row.classification)) {
      valid = false
      continue
    }
    const classification = row.classification
    if (classification === 'unclassified') {
      if (!hasOnlyKeys(row, UNCLASSIFIED_ROW_FIELDS) ||
          row.initiator !== 'unknown' || row.phase !== 'unknown' || row.intent !== 'unclassified' ||
          row.matchedBy !== null || row.matchedTimelineId !== null ||
          typeof row.reason !== 'string' || !UNCLASSIFIED_REASONS.has(row.reason) ||
          !optionalClientIdFieldValid(row) || !optionalIdFieldValid(row, 'connectionId')) {
        valid = false
      }
      unclassified++
      continue
    }
    if (!hasOnlyKeys(row, CLASSIFIED_ROW_FIELDS) ||
        !INITIATORS.has(row.initiator) || !PHASES.has(row.phase) || !INTENTS.has(row.intent) ||
        CAUSAL_INTENT_CLASSIFICATION[row.intent] !== classification ||
        !MATCHED_BY_VALUES.has(row.matchedBy) ||
        typeof row.matchedTimelineId !== 'string' || !TIMELINE_ID_PATTERN.test(row.matchedTimelineId) ||
        !timelineSet.has(row.matchedTimelineId) ||
        setupFailureIds.has(row.matchedTimelineId) ||
        (timeline.kind === 'valid' && !closeSet.has(row.matchedTimelineId) && row.matchedBy !== 'instance_id') ||
        !optionalClientIdFieldValid(row) ||
        !['connectionId', 'actionId', 'replicaId', 'instanceId'].every((field) => optionalIdFieldValid(row, field))) {
      valid = false
    }
    if (typeof row.matchedTimelineId === 'string') {
      matchedTimelineIds.push(row.matchedTimelineId)
      if (closeSet.has(row.matchedTimelineId)) matchedCloseIds.push(row.matchedTimelineId)
      else if (timeline.kind === 'valid' && row.matchedBy === 'instance_id') unresolvedInstanceMatches++
    }
    counts[classification]++
  }
  if (new Set(matchedTimelineIds).size !== matchedTimelineIds.length) valid = false
  if (!Number.isSafeInteger(closed.total) || closed.total !== rows.length) valid = false
  if (!Number.isSafeInteger(closed.unclassified) || closed.unclassified !== unclassified) valid = false
  if (!Number.isSafeInteger(closed.unclassifiedRows) || closed.unclassifiedRows !== unclassified) valid = false
  if (!Number.isSafeInteger(closed.classified) || closed.classified !== rows.length - unclassified) valid = false
  if (!isPlainObject(closed.classifiedCounts)) {
    valid = false
  } else {
    if (Object.keys(closed.classifiedCounts).length !== CLASSIFIED_NAMES.length) valid = false
    for (const name of CLASSIFIED_NAMES) {
      if (!Object.hasOwn(closed.classifiedCounts, name) || closed.classifiedCounts[name] !== counts[name]) valid = false
    }
  }
  return {
    kind: valid ? 'valid' : 'invalid', valid,
    total: rows.length, classified: rows.length - unclassified, unclassified, counts,
    matchedTimelineIds, matchedCloseIds, unresolvedInstanceMatches,
  }
}

function validSetupFieldList(value, allowed) {
  if (!Array.isArray(value)) return null
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string' || !allowed.has(entry) || seen.has(entry)) return null
    seen.add(entry)
  }
  return seen
}

function validSanitizedSetupValue(field, value, timelineIds, requireTimelineReference) {
  if (field === 'stage') return isSafeStage(value)
  if (field === 'code') return isSafeDiagnosticCode(value)
  if (field === 'name') return isSafeErrorName(value)
  if (field === 'phase') return PHASES.has(value)
  if (field === 'initiator') return INITIATORS.has(value)
  if (field === 'intent') return INTENTS.has(value)
  if (field === 'at') return isUtcIso(value)
  if (field === 'timelineId') {
    return typeof value === 'string' && TIMELINE_ID_PATTERN.test(value) &&
      (!requireTimelineReference || timelineIds.has(value))
  }
  if (field === 'causeCode') return value === null || isSafeCauseCode(value)
  if (field === 'cleanup') return isSafeCleanupState(value)
  return false
}

function validateSetupFailureSummary(setup, timeline) {
  if (!isPlainObject(setup)) return { kind: 'missing' }
  if (!hasOnlyKeys(setup, SETUP_SUMMARY_FIELDS)) return { kind: 'invalid' }
  if (typeof setup.present !== 'boolean' || typeof setup.complete !== 'boolean' ||
      typeof setup.referenceVerified !== 'boolean' || !['absent', 'incomplete', 'complete'].includes(setup.status)) {
    return { kind: 'invalid' }
  }
  const missing = validSetupFieldList(setup.missingFields, new Set(SETUP_FAILURE_FIELDS))
  const invalid = validSetupFieldList(setup.invalidFields, SETUP_SUMMARY_FIELD_NAMES)
  if (!missing || !invalid) return { kind: 'invalid' }
  for (const field of missing) {
    if (invalid.has(field)) return { kind: 'invalid' }
  }
  const timelineSet = new Set(timeline.ids)
  if (!setup.present) {
    if (setup.complete !== true || setup.status !== 'absent' || setup.referenceVerified !== false ||
        missing.size !== 0 || invalid.size !== 0 || setup.sanitized !== null) {
      return { kind: 'invalid' }
    }
    return { kind: 'absent' }
  }
  if (setup.complete) {
    if (setup.status !== 'complete' || setup.referenceVerified !== true ||
        missing.size !== 0 || invalid.size !== 0 || !isPlainObject(setup.sanitized) ||
        Object.keys(setup.sanitized).length !== SETUP_FAILURE_FIELDS.length) {
      return { kind: 'invalid' }
    }
    for (const field of SETUP_FAILURE_FIELDS) {
      if (!Object.hasOwn(setup.sanitized, field) ||
          !validSanitizedSetupValue(field, setup.sanitized[field], timelineSet, true)) {
        return { kind: 'invalid' }
      }
    }
    if (timeline.kind === 'valid' &&
        !timeline.setupFailures.some((tuple) => SETUP_FAILURE_FIELDS.every((field) =>
          tuple[field] === setup.sanitized[field]))) {
      return { kind: 'invalid' }
    }
    return { kind: 'complete', timelineId: setup.sanitized.timelineId }
  }
  if (setup.status !== 'incomplete' || setup.referenceVerified !== false ||
      (missing.size === 0 && invalid.size === 0)) {
    return { kind: 'invalid' }
  }
  const expectedFields = SETUP_FAILURE_FIELDS.filter((field) => !missing.has(field) && !invalid.has(field))
  if (expectedFields.length === 0) {
    if (setup.sanitized !== null) return { kind: 'invalid' }
  } else {
    if (!isPlainObject(setup.sanitized) || Object.keys(setup.sanitized).length !== expectedFields.length) {
      return { kind: 'invalid' }
    }
    for (const field of expectedFields) {
      if (!Object.hasOwn(setup.sanitized, field) ||
          !validSanitizedSetupValue(field, setup.sanitized[field], timelineSet, false)) {
        return { kind: 'invalid' }
      }
    }
    if (Object.keys(setup.sanitized).some((field) => !expectedFields.includes(field))) return { kind: 'invalid' }
  }
  return { kind: 'incomplete', fields: [...setup.missingFields, ...setup.invalidFields] }
}

export function attributionGate(summary, options = {}) {
  if (!isPlainObject(summary) || summary.schemaVersion !== DIAGNOSTICS_SCHEMA_VERSION) {
    return { status: 'unmeasured', reasons: ['diagnostics_missing'], observed: null }
  }
  const bindingProblem = attributionBindingProblem(summary, options)
  if (bindingProblem !== null) {
    return { status: 'unmeasured', reasons: [bindingProblem], observed: null }
  }
  const reasons = []
  const misses = []
  let structuralInvalid = false
  const lifecycleValid = isPlainObject(summary.lifecycle) &&
    Number.isSafeInteger(summary.lifecycle.records) && summary.lifecycle.records >= 0
  if (!lifecycleValid) {
    pushReason(reasons, 'lifecycle_summary_mismatch')
    structuralInvalid = true
  }
  const timeline = validateAttributionTimeline(summary.timeline)
  if (timeline.kind === 'missing') {
    pushReason(reasons, 'timeline_missing')
  } else if (!timeline.valid) {
    pushReason(reasons, 'timeline_summary_mismatch')
    structuralInvalid = true
  } else if (timeline.events === 0) {
    pushReason(reasons, 'timeline_missing')
  } else if (timeline.bindingVerified !== true) {
    pushReason(reasons, 'timeline_binding_unverified')
  }
  const closed = validateClientClosedSummary(summary.clientClosed, timeline)
  if (closed.kind === 'missing') {
    pushReason(reasons, 'client_closed_evidence_missing')
    structuralInvalid = true
  } else if (!closed.valid) {
    pushReason(reasons, 'client_closed_summary_mismatch')
    structuralInvalid = true
  } else {
    if (timeline.kind === 'valid' && timeline.clientClosedIds.length > 0) {
      const coveredCloseCount = new Set(closed.matchedCloseIds).size + closed.unresolvedInstanceMatches
      if (closed.total < timeline.clientClosedIds.length ||
          (closed.unclassified === 0 && coveredCloseCount !== timeline.clientClosedIds.length)) {
        pushReason(reasons, 'client_closed_projection_missing')
        structuralInvalid = true
      }
    }
    if (closed.unclassified > 0) misses.push(`client_closed_unclassified:${closed.unclassified}`)
    const lifecycleActionIds = new Set()
    const lifecycleClassifications = new Map()
    for (const row of summary.clientClosed.rows) {
      if (row.classification !== 'gateway_drain' && row.classification !== 'worker_stop') continue
      if (typeof row.actionId !== 'string' || !ID_PATTERN.test(row.actionId)) {
        pushReason(reasons, 'lifecycle_summary_mismatch')
        structuralInvalid = true
        continue
      }
      if (lifecycleClassifications.has(row.actionId) &&
          lifecycleClassifications.get(row.actionId) !== row.classification) {
        pushReason(reasons, 'lifecycle_summary_mismatch')
        structuralInvalid = true
      }
      lifecycleClassifications.set(row.actionId, row.classification)
      lifecycleActionIds.add(row.actionId)
    }
    if (lifecycleValid && lifecycleActionIds.size > summary.lifecycle.records) {
      pushReason(reasons, 'lifecycle_summary_mismatch')
      structuralInvalid = true
    }
  }
  const setup = validateSetupFailureSummary(summary.setupFailure, timeline)
  if (setup.kind === 'missing') {
    pushReason(reasons, 'setup_failure_evidence_missing')
    structuralInvalid = true
  } else if (setup.kind === 'invalid') {
    pushReason(reasons, 'setup_failure_summary_mismatch')
    structuralInvalid = true
  } else {
    const timelineHasSetupFailure = timeline.kind === 'valid' && timeline.setupFailures.length > 0
    if (timeline.kind === 'valid' && timeline.setupFailures.length > 1) {
      pushReason(reasons, 'setup_failure_projection_missing')
      structuralInvalid = true
    }
    if (setup.kind === 'incomplete') {
      const suffix = setup.fields.length ? ':' + setup.fields.join(',') : ''
      pushReason(reasons, 'setup_failure_incomplete' + suffix)
    }
    if (timelineHasSetupFailure && setup.kind !== 'complete') {
      pushReason(reasons, 'setup_failure_projection_missing')
      structuralInvalid = true
    }
    if (setup.kind === 'complete' && timeline.kind === 'valid' &&
        timeline.clientClosedIds.includes(setup.timelineId)) {
      pushReason(reasons, 'setup_failure_summary_mismatch')
      structuralInvalid = true
    }
  }
  const setupObserved = setup.kind === 'absent' || setup.kind === 'incomplete' || setup.kind === 'complete'
  const observed = {
    timelineEvents: timeline.valid ? timeline.events : null,
    clientClosedTotal: closed.valid ? closed.total : null,
    clientClosedClassified: closed.valid ? closed.classified : null,
    clientClosedUnclassified: closed.valid ? closed.unclassified : null,
    setupFailurePresent: setupObserved ? summary.setupFailure.present : null,
    setupFailureComplete: setupObserved ? summary.setupFailure.complete : null,
  }
  if (structuralInvalid) return { status: 'unmeasured', reasons, observed }
  if (misses.length > 0) return { status: 'missed', ...(reasons.length ? { reasons } : {}), misses, observed }
  if (reasons.length > 0) return { status: 'unmeasured', reasons, observed }
  return { status: 'passed', observed }
}

export function replayLegacyReport(projection) {
  if (!isPlainObject(projection)) fail('LEGACY_PROJECTION_INVALID')
  if (projection.schemaVersion !== LEGACY_REPORT_PROJECTION_VERSION ||
      projection.kind !== LEGACY_REPORT_PROJECTION_KIND) fail('LEGACY_PROJECTION_INVALID')
  const source = projection.source
  if (!isPlainObject(source)) fail('LEGACY_PROJECTION_INVALID', 'source')
  if (typeof source.revision !== 'string' || !SHA_PATTERN.test(source.revision) || /^0{40}$/.test(source.revision)) {
    fail('LEGACY_PROJECTION_INVALID', 'source.revision')
  }
  if (typeof source.reportSha256 !== 'string' || !HEX_SHA256_PATTERN.test(source.reportSha256)) {
    fail('LEGACY_PROJECTION_INVALID', 'source.reportSha256')
  }
  for (const hashField of ['clientClosedSha256', 'faultWindowsSha256']) {
    if (source[hashField] !== undefined && source[hashField] !== null &&
        (typeof source[hashField] !== 'string' || !HEX_SHA256_PATTERN.test(source[hashField]))) {
      fail('LEGACY_PROJECTION_INVALID', `source.${hashField}`)
    }
  }
  if (!isPlainObject(projection.observed)) fail('LEGACY_PROJECTION_INVALID', 'observed')
  const rows = projection.clientClosed?.rows ?? []
  if (!Array.isArray(rows)) fail('LEGACY_PROJECTION_INVALID', 'clientClosed.rows')
  const runId = 'legacy-' + source.revision.slice(0, 12)
  const attribution = summarizeAttribution({
    timeline: [],
    lifecycleEvents: [],
    clientClosed: rows,
    setupFailure: projection.setupFailure ?? null,
    runId,
    deploymentSha: source.revision,
  })
  const gate = attributionGate(attribution)
  const declared = projection.clientClosed
  const checks = {
    clientClosedTotal: declared === undefined ? null : declared.total === attribution.clientClosed.total,
    clientClosedUnclassified: declared === undefined ? null : declared.unclassifiedCount === attribution.clientClosed.unclassified,
    declaredCounts: declared !== undefined && declared.counts !== undefined
      ? Object.entries(declared.counts).every(([key, count]) => {
        if (key === 'unclassified') return count === attribution.clientClosed.unclassified
        return count === (attribution.clientClosed.classifiedCounts[key] ?? -1)
      })
      : null,
    reportHasTimeline: projection.observed.hasTimeline ?? null,
    reportHasDiagnostics: projection.observed.hasDiagnostics ?? null,
    reportHasSetupFailure: projection.observed.hasSetupFailure ?? null,
    reportHasClientClosed: projection.observed.hasClientClosed ?? null,
  }
  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    source: {
      label: source.label ?? null,
      revision: source.revision,
      reportSha256: source.reportSha256,
      clientClosedSha256: source.clientClosedSha256 ?? null,
      faultWindowsSha256: source.faultWindowsSha256 ?? null,
    },
    observed: projection.observed,
    attribution,
    gate,
    checks,
  }
}

export function collectDiagnosticsReport({
  timeline, lifecycleEvents = [], clientClosed = [], setupFailure = null, runId = null, deploymentSha = null,
} = {}) {
  const summary = summarizeAttribution({ timeline, lifecycleEvents, clientClosed, setupFailure, runId, deploymentSha })
  const attribution = attributionGate(summary)
  let timelineReport
  if (timeline && typeof timeline.toJSON === 'function') {
    timelineReport = timeline.toJSON()
  } else {
    timelineReport = {
      schemaVersion: TIMELINE_SCHEMA_VERSION,
      runId: summary.runId,
      deploymentSha: summary.deploymentSha,
      events: timelineRecordsFrom(timeline),
    }
  }
  return { timeline: timelineReport, diagnostics: summary, attribution }
}

export function validateDiagnosticTimelineRecord(record, options = {}) {
  return validateTimelineRecord(record, options)
}
