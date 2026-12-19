import { validateOperationRecord } from './lifecycle.mjs'
import {
  TIMELINE_INITIATORS, TIMELINE_INTENTS, TIMELINE_PHASES, TIMELINE_SCHEMA_VERSION, isUtcIso,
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
const CLASSIFICATIONS = new Set(CLIENT_CLOSED_CLASSIFICATIONS)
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
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const HEX_SHA256_PATTERN = /^[0-9a-fA-F]{64}$/
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,40}$/
const STAGE_PATTERN = /^[A-Za-z0-9_]{1,40}$/
const CLEANUP_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
const TIMELINE_ID_PATTERN = /^tl-[1-9]\d*$/

export class DiagnosticsError extends Error {
  constructor(code, { field = null, causeCode = null } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'DiagnosticsError'
    this.code = code
    this.field = field || null
    this.causeCode = causeCode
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
  const candidates = [error?.cause?.code, error?.cause?.name, error?.causeCode]
  for (const candidate of candidates) {
    const safe = safeString(candidate, CODE_PATTERN)
    if (safe) return safe
  }
  return null
}

export function classifyErrorKind(error, { signalAborted = false } = {}) {
  const name = typeof error?.name === 'string' ? error.name : ''
  const code = typeof error?.code === 'string' ? error.code : ''
  if (signalAborted || name === 'AbortError' || code === 'ABORT_ERR' || code === 'LIFECYCLE_ABORTED' ||
      code === 'ABORTED' || code === 'ERR_CANCELED') {
    return 'cancelled'
  }
  if (name === 'TimeoutError' || /timeout/i.test(code) || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
    return 'timeout'
  }
  return 'error'
}

function isTimeoutCode(code) {
  const safe = safeString(code, CODE_PATTERN)
  return safe !== null && (/timeout/i.test(safe) || safe === 'ETIMEDOUT' || safe === 'ESOCKETTIMEDOUT')
}

export function sanitizeSetupFailure(error, context = {}) {
  if (!isPlainObject(context)) fail('DIAGNOSTICS_INVALID_CONTEXT')
  const kind = classifyErrorKind(error, { signalAborted: context.signalAborted === true })
  const stage = safeString(context.stage, STAGE_PATTERN) ?? 'unknown'
  const code = safeString(error?.code, CODE_PATTERN) ?? safeString(error?.name, CODE_PATTERN) ?? 'ERROR'
  const name = safeString(error?.name, NAME_PATTERN) ?? 'Error'
  const phase = PHASES.has(context.phase) ? context.phase : 'setup'
  const initiator = INITIATORS.has(context.initiator) ? context.initiator
    : kind === 'timeout' ? 'timeout' : 'harness'
  const intent = INTENTS.has(context.intent) ? context.intent
    : kind === 'timeout' ? 'timeout' : kind === 'cancelled' ? 'cancelled' : 'setup'
  const at = isUtcIso(context.at) ? context.at : new Date().toISOString()
  const timelineId = safeString(context.timelineId, TIMELINE_ID_PATTERN)
  const cleanup = safeString(context.cleanup, CLEANUP_PATTERN) ?? 'unknown'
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
      if (!invalidFields.includes('unexpected_fields')) invalidFields.push('unexpected_fields')
      break
    }
  }
  const validScratch = (field) => {
    if (missingFields.includes(field)) return
    const value = failure[field]
    const check = (valid, safeValue) => {
      if (valid) sanitized[field] = safeValue
      else invalidFields.push(field)
    }
    if (field === 'stage') check(safeString(value, STAGE_PATTERN) !== null, safeString(value, STAGE_PATTERN))
    else if (field === 'code') check(safeString(value, CODE_PATTERN) !== null, safeString(value, CODE_PATTERN))
    else if (field === 'name') check(safeString(value, NAME_PATTERN) !== null, safeString(value, NAME_PATTERN))
    else if (field === 'phase') check(PHASES.has(value), value)
    else if (field === 'initiator') check(INITIATORS.has(value), value)
    else if (field === 'intent') check(INTENTS.has(value), value)
    else if (field === 'at') check(isUtcIso(value), value)
    else if (field === 'timelineId') check(safeString(value, TIMELINE_ID_PATTERN) !== null, value)
    else if (field === 'causeCode') check(value === null || safeString(value, CODE_PATTERN) !== null, value)
    else if (field === 'cleanup') check(safeString(value, CLEANUP_PATTERN) !== null, value)
  }
  for (const field of SETUP_FAILURE_FIELDS) validScratch(field)
  let referenceVerified = false
  if (missingFields.length === 0 && !invalidFields.includes('timelineId') &&
      typeof failure.timelineId === 'string' && TIMELINE_ID_PATTERN.test(failure.timelineId) &&
      evidence.timelineBinding !== null) {
    const event = evidence.timelineById.get(failure.timelineId)
    if (event && event.event === 'setup_failure' && event.stage === failure.stage && event.code === failure.code &&
        event.phase === failure.phase && event.initiator === failure.initiator && event.intent === failure.intent) {
      referenceVerified = true
    } else {
      invalidFields.push('timelineId')
    }
  } else if (missingFields.length === 0 && typeof failure.timelineId === 'string' &&
      TIMELINE_ID_PATTERN.test(failure.timelineId)) {
    invalidFields.push('timelineId')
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
  const code = safeString(row.code, CODE_PATTERN)
  if (code !== null) normalized.code = code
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
    if (row[field] !== undefined && event[field] !== undefined && row[field] !== event[field]) return false
  }
  for (const field of ['phase', 'initiator', 'intent']) {
    if (row[field] !== undefined && event[field] !== row[field]) return false
  }
  if (row.code !== undefined && event.code !== undefined && row.code !== event.code) return false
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
  if (record.runId !== undefined && row.runId !== undefined && record.runId !== row.runId) return false
  return true
}

function verifyCausalEvent(row, event, evidence) {
  const classification = CAUSAL_INTENT_CLASSIFICATION[event.intent]
  if (!classification) return { ok: false, reason: 'non_causal_event' }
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
      if (event.replicaId !== undefined && record.replicaId !== event.replicaId) return { ok: false, reason: 'replica_mismatch' }
      if (event.instanceId !== undefined && record.previousInstanceId !== event.instanceId) {
        return { ok: false, reason: 'instance_mismatch' }
      }
      if (row.replicaId !== undefined && record.replicaId !== row.replicaId) return { ok: false, reason: 'replica_mismatch' }
      if (row.instanceId !== undefined && record.previousInstanceId !== row.instanceId) {
        return { ok: false, reason: 'instance_mismatch' }
      }
      if (!lifecycleRecordMatchesRow(record, row)) return { ok: false, reason: 'lifecycle_correlation_mismatch' }
    } else {
      if (!['room-worker', 'preparation-worker'].includes(record.role)) return { ok: false, reason: 'lifecycle_role_mismatch' }
      if (row.actionId !== undefined && row.actionId !== record.actionId) {
        return { ok: false, reason: 'lifecycle_correlation_mismatch' }
      }
    }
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

function selectByAction(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    event.actionId === row.actionId && isCausalEvent(event) && eventMatchesRow(row, event))
  if (events.length === 0) return { ok: false, reason: 'action_not_found' }
  const signatures = new Set(events.map((event) =>
    `${CAUSAL_INTENT_CLASSIFICATION[event.intent]}|${event.initiator}|${event.phase}|${event.intent}`))
  if (signatures.size !== 1) return { ok: false, reason: 'ambiguous' }
  const sorted = [...events].sort((left, right) => left.seq - right.seq)
  const selected = sorted[0]
  const verification = verifyCausalEvent(row, selected, evidence)
  if (!verification.ok) return verification
  return { ok: true, event: selected, classification: verification.classification }
}

function selectByRequest(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    event.requestId === row.requestId && isCausalEvent(event) && eventMatchesRow(row, event))
  if (events.length === 0) return { ok: false, reason: 'request_not_found' }
  const signatures = new Set(events.map((event) =>
    `${CAUSAL_INTENT_CLASSIFICATION[event.intent]}|${event.initiator}|${event.phase}|${event.intent}`))
  if (signatures.size !== 1) return { ok: false, reason: 'ambiguous' }
  const selected = [...events].sort((left, right) => left.seq - right.seq)[0]
  const verification = verifyCausalEvent(row, selected, evidence)
  if (!verification.ok) return verification
  return { ok: true, event: selected, classification: verification.classification }
}

function selectByInstance(row, evidence) {
  const events = evidence.timelineRecords.filter((event) =>
    INSTANCE_OPERATION_EVENTS.has(event.event) && isCausalEvent(event) && eventMatchesRow(row, event) &&
    event.replicaId === row.replicaId && event.instanceId === row.instanceId)
  if (events.length === 0) return { ok: false, reason: 'instance_not_found' }
  const signatures = new Set(events.map((event) =>
    `${CAUSAL_INTENT_CLASSIFICATION[event.intent]}|${event.initiator}|${event.phase}|${event.intent}`))
  if (signatures.size !== 1) return { ok: false, reason: 'ambiguous' }
  const selected = [...events].sort((left, right) => left.seq - right.seq)[0]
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
    if (!isCausalEvent(event)) return unclassifiedResult('non_causal_event', normalized)
    const verification = verifyCausalEvent(normalized, event, evidence)
    if (!verification.ok) return unclassifiedResult(verification.reason, normalized)
    return classifiedResult(normalized, event, 'timeline_id', verification.classification)
  }
  if (normalized.connectionId !== undefined) {
    const events = evidence.timelineRecords.filter((event) =>
      event.event === 'client_closed' && event.connectionId === normalized.connectionId && eventMatchesRow(normalized, event))
    if (events.length === 0) return unclassifiedResult('connection_not_found', normalized)
    if (events.length > 1) return unclassifiedResult('ambiguous', normalized)
    const event = events[0]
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

export function attributionGate(summary) {
  if (!isPlainObject(summary) || summary.schemaVersion !== DIAGNOSTICS_SCHEMA_VERSION) {
    return { status: 'unmeasured', reasons: ['diagnostics_missing'], observed: null }
  }
  const reasons = []
  const misses = []
  const timeline = summary.timeline
  if (!isPlainObject(timeline) || !Number.isSafeInteger(timeline.events) || timeline.events < 1) {
    reasons.push('timeline_missing')
  } else if (timeline.bindingVerified !== true) {
    reasons.push('timeline_binding_unverified')
  }
  const closed = summary.clientClosed
  let unclassified = 0
  if (!isPlainObject(closed) || !Array.isArray(closed.rows) || !Number.isSafeInteger(closed.total)) {
    reasons.push('client_closed_evidence_missing')
  } else {
    const incomplete = closed.rows.filter((row) =>
      !isPlainObject(row) || !CLASSIFICATIONS.has(row.classification) ||
      (row.classification !== 'unclassified' &&
        (typeof row.initiator !== 'string' || typeof row.phase !== 'string' || typeof row.intent !== 'string' ||
         typeof row.matchedBy !== 'string' || typeof row.matchedTimelineId !== 'string')))
    unclassified = closed.rows.filter((row) => row?.classification === 'unclassified').length
    if (unclassified > 0) misses.push(`client_closed_unclassified:${unclassified}`)
    if (incomplete.length > 0) misses.push(`client_closed_attribution_incomplete:${incomplete.length}`)
    if (closed.total !== closed.rows.length || closed.unclassified !== unclassified) {
      reasons.push('client_closed_summary_mismatch')
    }
  }
  const setup = summary.setupFailure
  if (!isPlainObject(setup) || typeof setup.present !== 'boolean') {
    reasons.push('setup_failure_evidence_missing')
  } else if (setup.present && setup.complete !== true) {
    const fields = [...(Array.isArray(setup.missingFields) ? setup.missingFields : []),
      ...(Array.isArray(setup.invalidFields) ? setup.invalidFields : [])]
      .filter((field) => typeof field === 'string' && NAME_PATTERN.test(field))
    reasons.push(fields.length ? `setup_failure_incomplete:${fields.join(',')}` : 'setup_failure_incomplete')
  }
  const observed = {
    timelineEvents: Number.isSafeInteger(timeline?.events) ? timeline.events : null,
    clientClosedTotal: Number.isSafeInteger(closed?.total) ? closed.total : null,
    clientClosedClassified: Number.isSafeInteger(closed?.classified) ? closed.classified : null,
    clientClosedUnclassified: unclassified,
    setupFailurePresent: typeof setup?.present === 'boolean' ? setup.present : null,
    setupFailureComplete: typeof setup?.complete === 'boolean' ? setup.complete : null,
  }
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
