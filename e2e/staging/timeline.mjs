import {
  isSafeCauseCode, isSafeCleanupState, isSafeDiagnosticCode, isSafeErrorName, isSafeStage,
} from './safe-diagnostics.mjs'

export const TIMELINE_SCHEMA_VERSION = 1
export const TIMELINE_PHASES = Object.freeze([
  'setup', 'startup', 'fixture_data', 'socket_setup', 'warmup', 'paced', 'recovery', 'reconcile', 'teardown',
])
export const TIMELINE_EVENTS = Object.freeze([
  'run_started', 'phase_changed', 'replica_start_requested', 'replica_ready', 'replica_start_failed',
  'fixture_seeded', 'client_joined', 'join_failed', 'socket_opened', 'socket_error', 'client_closed',
  'reconnect_started', 'reconnect_completed', 'reconnect_failed', 'fault_armed', 'fault_barrier_reached',
  'action_acknowledged', 'action_completed', 'action_replayed', 'gateway_drain_requested',
  'gateway_drain_notice', 'gateway_drain_completed', 'worker_stop_requested', 'worker_stop_completed',
  'replacement_ready',
  'timeout', 'setup_failure', 'teardown_started', 'cleanup_started', 'cleanup_completed', 'provider_mock_event',
])
export const TIMELINE_INITIATORS = Object.freeze([
  'harness', 'controller', 'gateway', 'room-worker', 'preparation-worker', 'client', 'network', 'timeout',
  'teardown', 'synthetic-keeper', 'unknown',
])
export const TIMELINE_INTENTS = Object.freeze([
  'setup', 'traffic', 'planned_reconnect', 'gateway_drain', 'worker_stop', 'worker_fault', 'teardown',
  'timeout', 'cancelled', 'unexpected', 'cleanup', 'synthetic_provider',
])
export const TIMELINE_ROLES = Object.freeze(['gateway', 'room-worker', 'preparation-worker'])

const PHASES = new Set(TIMELINE_PHASES)
const EVENTS = new Set(TIMELINE_EVENTS)
const INITIATORS = new Set(TIMELINE_INITIATORS)
const INTENTS = new Set(TIMELINE_INTENTS)
const ROLES = new Set(TIMELINE_ROLES)
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const TIMELINE_ID_PATTERN = /^tl-[1-9]\d*$/
const GATEWAY_DRAIN_CLOSE_REASON = 'gateway_drain'
export const DEFAULT_DRAIN_CLOSE_WAIT_MS = 2_000
const ROOM_DRAIN_FRAME_KEYS = Object.freeze([
  'type', 'runId', 'deploymentSha', 'actionId', 'replicaId', 'instanceId', 'controllerEpoch',
])
const GATEWAY_DRAIN_NOTICE_REQUIRED_FIELDS = Object.freeze([
  'actionId', 'replicaId', 'instanceId', 'revision', 'clientId', 'connectionId', 'controllerEpoch',
])
const OPTIONAL_FIELDS = Object.freeze([
  'replicaId', 'instanceId', 'revision', 'actionId', 'requestId', 'connectionId', 'clientId', 'roomId',
  'code', 'role', 'durationMs', 'causeTimelineId', 'stage', 'name', 'causeCode', 'cleanup',
  'controllerEpoch', 'closeCode', 'closeReason',
])
const RESERVED_INPUT_FIELDS = new Set([
  'seq', 'timelineId', 'at', 'sinceStartMs', 'runId', 'deploymentSha',
])
const RECORD_FIELDS = new Set([
  'seq', 'timelineId', 'at', 'sinceStartMs', 'runId', 'deploymentSha', 'phase', 'event', 'initiator', 'intent',
  ...OPTIONAL_FIELDS,
])

export class TimelineError extends Error {
  constructor(code, { field = null } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'TimelineError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null) {
  throw new TimelineError(code, { field })
}

export function isUtcIso(value) {
  return typeof value === 'string' && UTC_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function parseRoomDrainFrame(frame, { runId = null, deploymentSha = null } = {}) {
  try {
    if (typeof frame !== 'object' || frame === null) return null
    const proto = Object.getPrototypeOf(frame)
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Reflect.ownKeys(frame)
    if (keys.length !== ROOM_DRAIN_FRAME_KEYS.length) return null
    if (!ROOM_DRAIN_FRAME_KEYS.every((key) => keys.includes(key))) return null
    const values = {}
    for (const key of ROOM_DRAIN_FRAME_KEYS) {
      const desc = Object.getOwnPropertyDescriptor(frame, key)
      if (!desc || !desc.enumerable || !('value' in desc) || typeof desc.value !== 'string') return null
      values[key] = desc.value
    }
    if (values.type !== 'room:drain') return null
    if (!ID_PATTERN.test(values.runId)) return null
    if (!SHA_PATTERN.test(values.deploymentSha) || /^0{40}$/.test(values.deploymentSha)) return null
    for (const field of ['actionId', 'replicaId', 'instanceId', 'controllerEpoch']) {
      if (!ID_PATTERN.test(values[field])) return null
    }
    if (runId !== null && values.runId !== runId) return null
    if (deploymentSha !== null && values.deploymentSha !== deploymentSha) return null
    return Object.freeze({
      runId: values.runId,
      deploymentSha: values.deploymentSha,
      actionId: values.actionId,
      replicaId: values.replicaId,
      instanceId: values.instanceId,
      controllerEpoch: values.controllerEpoch,
    })
  } catch {
    return null
  }
}

export function recordGatewayDrainNotice(timeline, { phase, frame, connection }) {
  if (!timeline || !connection || connection.closedRecorded) return null
  const notice = parseRoomDrainFrame(frame, { runId: timeline.runId, deploymentSha: timeline.deploymentSha })
  if (!notice) return null
  return timeline.append({
    phase,
    event: 'gateway_drain_notice',
    initiator: 'gateway',
    intent: 'gateway_drain',
    actionId: notice.actionId,
    replicaId: notice.replicaId,
    instanceId: notice.instanceId,
    revision: notice.deploymentSha,
    controllerEpoch: notice.controllerEpoch,
    connectionId: connection.id,
    clientId: connection.clientId,
    ...(connection.roomId !== undefined ? { roomId: connection.roomId } : {}),
    role: 'gateway',
  })
}

export function normalizeObservedWsClose(code, reason) {
  const normalized = {}
  if (Number.isSafeInteger(code) && code >= 1000 && code <= 4999) {
    normalized.closeCode = code
  }
  let decoded = null
  if (Buffer.isBuffer(reason)) decoded = reason.toString('utf8')
  else if (reason instanceof Uint8Array) decoded = Buffer.from(reason).toString('utf8')
  else if (typeof reason === 'string') decoded = reason
  if (decoded === GATEWAY_DRAIN_CLOSE_REASON) {
    normalized.closeReason = GATEWAY_DRAIN_CLOSE_REASON
  }
  return normalized
}

function matchesPendingDrainNotice(notice, connection, { intent, actionId } = {}) {
  return Boolean(
    notice &&
    connection &&
    !connection.closedRecorded &&
    intent === 'gateway_drain' &&
    typeof actionId === 'string' &&
    actionId.length > 0 &&
    notice.actionId === actionId &&
    notice.replicaId === connection.replicaId &&
    notice.instanceId === connection.instanceId &&
    notice.revision === connection.revision &&
    notice.clientId === connection.clientId &&
    notice.roomId === connection.roomId
  )
}

export async function closeSocketForReconnect(
  socket,
  {
    notice = null,
    connection = null,
    intent = null,
    actionId = null,
    timeoutMs = DEFAULT_DRAIN_CLOSE_WAIT_MS,
    signal = null,
    finishManual = null,
  } = {},
) {
  if (!socket) return false
  if (connection?.closedRecorded) return true
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
  if (
    waitMs > 0 &&
    !signal?.aborted &&
    socket.readyState !== 3 &&
    matchesPendingDrainNotice(notice, connection, { intent, actionId })
  ) {
    const closedByPeer = await new Promise((resolve) => {
      let settled = false
      const settle = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onClose = () => settle(Boolean(connection.closedRecorded))
      const onAbort = () => settle(Boolean(connection.closedRecorded))
      const timer = setTimeout(() => settle(Boolean(connection.closedRecorded)), waitMs)
      timer.unref?.()
      socket.once('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (closedByPeer) return true
  }
  socket.terminate()
  finishManual?.()
  return false
}

function checkId(value, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail('TIMELINE_INVALID_FIELD', field)
  return value
}

function checkOptionalId(record, field) {
  if (record[field] !== undefined) checkId(record[field], field)
}

function checkRecord(record, { expectedSeq = null, runId = null, deploymentSha = null } = {}) {
  if (!isPlainObject(record)) fail('TIMELINE_RECORD_INVALID')
  for (const key of Object.keys(record)) {
    if (!RECORD_FIELDS.has(key)) fail('TIMELINE_UNKNOWN_FIELD')
  }
  for (const key of ['seq', 'timelineId', 'at', 'sinceStartMs', 'runId', 'deploymentSha', 'phase', 'event', 'initiator', 'intent']) {
    if (!Object.hasOwn(record, key)) fail('TIMELINE_MISSING_FIELD', key)
  }
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) fail('TIMELINE_INVALID_FIELD', 'seq')
  if (expectedSeq !== null && record.seq !== expectedSeq) fail('TIMELINE_SEQUENCE_INVALID', 'seq')
  if (record.timelineId !== `tl-${record.seq}` || !TIMELINE_ID_PATTERN.test(record.timelineId)) {
    fail('TIMELINE_INVALID_FIELD', 'timelineId')
  }
  if (!isUtcIso(record.at)) fail('TIMELINE_INVALID_FIELD', 'at')
  if (!Number.isFinite(record.sinceStartMs) || record.sinceStartMs < 0) fail('TIMELINE_INVALID_FIELD', 'sinceStartMs')
  checkId(record.runId, 'runId')
  if (typeof record.deploymentSha !== 'string' || !SHA_PATTERN.test(record.deploymentSha) || /^0{40}$/.test(record.deploymentSha)) {
    fail('TIMELINE_INVALID_FIELD', 'deploymentSha')
  }
  if (runId !== null && record.runId !== runId) fail('TIMELINE_BINDING_MISMATCH', 'runId')
  if (deploymentSha !== null && record.deploymentSha !== deploymentSha) fail('TIMELINE_BINDING_MISMATCH', 'deploymentSha')
  if (!PHASES.has(record.phase)) fail('TIMELINE_INVALID_FIELD', 'phase')
  if (!EVENTS.has(record.event)) fail('TIMELINE_INVALID_FIELD', 'event')
  if (!INITIATORS.has(record.initiator)) fail('TIMELINE_INVALID_FIELD', 'initiator')
  if (!INTENTS.has(record.intent)) fail('TIMELINE_INVALID_FIELD', 'intent')
  if (record.controllerEpoch !== undefined && record.event !== 'gateway_drain_notice') {
    fail('TIMELINE_INVALID_FIELD', 'controllerEpoch')
  }
  if (record.event !== 'client_closed') {
    if (record.closeCode !== undefined) fail('TIMELINE_INVALID_FIELD', 'closeCode')
    if (record.closeReason !== undefined) fail('TIMELINE_INVALID_FIELD', 'closeReason')
  }
  if (record.event === 'gateway_drain_notice') {
    if (record.initiator !== 'gateway') fail('TIMELINE_INVALID_FIELD', 'initiator')
    if (record.intent !== 'gateway_drain') fail('TIMELINE_INVALID_FIELD', 'intent')
    if (record.role !== undefined && record.role !== 'gateway') fail('TIMELINE_INVALID_FIELD', 'role')
    for (const field of GATEWAY_DRAIN_NOTICE_REQUIRED_FIELDS) {
      if (!Object.hasOwn(record, field) || record[field] === undefined) fail('TIMELINE_MISSING_FIELD', field)
    }
  }
  for (const field of [
    'replicaId', 'instanceId', 'actionId', 'requestId', 'connectionId', 'roomId', 'controllerEpoch',
  ]) {
    checkOptionalId(record, field)
  }
  if (record.revision !== undefined) {
    if (typeof record.revision !== 'string' || !SHA_PATTERN.test(record.revision)) fail('TIMELINE_INVALID_FIELD', 'revision')
    if (record.revision !== record.deploymentSha) fail('TIMELINE_REVISION_MISMATCH', 'revision')
  }
  if (record.clientId !== undefined &&
      (!Number.isSafeInteger(record.clientId) || record.clientId < 1 || record.clientId > 1_000_000_000)) {
    fail('TIMELINE_INVALID_FIELD', 'clientId')
  }
  if (record.code !== undefined && !isSafeDiagnosticCode(record.code)) {
    fail('TIMELINE_INVALID_FIELD', 'code')
  }
  if (record.closeCode !== undefined &&
      (!Number.isSafeInteger(record.closeCode) || record.closeCode < 1000 || record.closeCode > 4999)) {
    fail('TIMELINE_INVALID_FIELD', 'closeCode')
  }
  if (record.closeReason !== undefined && record.closeReason !== GATEWAY_DRAIN_CLOSE_REASON) {
    fail('TIMELINE_INVALID_FIELD', 'closeReason')
  }
  if (record.stage !== undefined && !isSafeStage(record.stage)) {
    fail('TIMELINE_INVALID_FIELD', 'stage')
  }
  if (record.name !== undefined && !isSafeErrorName(record.name)) {
    fail('TIMELINE_INVALID_FIELD', 'name')
  }
  if (record.causeCode !== undefined && record.causeCode !== null && !isSafeCauseCode(record.causeCode)) {
    fail('TIMELINE_INVALID_FIELD', 'causeCode')
  }
  if (record.cleanup !== undefined && !isSafeCleanupState(record.cleanup)) {
    fail('TIMELINE_INVALID_FIELD', 'cleanup')
  }
  if (record.role !== undefined && !ROLES.has(record.role)) fail('TIMELINE_INVALID_FIELD', 'role')
  if (record.durationMs !== undefined &&
      (!Number.isFinite(record.durationMs) || record.durationMs < 0 || record.durationMs > 86_400_000)) {
    fail('TIMELINE_INVALID_FIELD', 'durationMs')
  }
  if (record.causeTimelineId !== undefined &&
      (typeof record.causeTimelineId !== 'string' || !TIMELINE_ID_PATTERN.test(record.causeTimelineId))) {
    fail('TIMELINE_INVALID_FIELD', 'causeTimelineId')
  }
  return Object.freeze({ ...record })
}

export function validateTimelineRecord(record, options = {}) {
  if (!isPlainObject(options)) fail('TIMELINE_OPTIONS_INVALID')
  return checkRecord(record, {
    runId: options.runId ?? null,
    deploymentSha: options.deploymentSha ?? null,
  })
}

export function validateTimeline(records, { runId = null, deploymentSha = null } = {}) {
  if (!Array.isArray(records)) fail('TIMELINE_RECORD_INVALID')
  const seen = new Map()
  let binding = null
  let previousSinceStartMs = -1
  const validated = []
  for (const [index, record] of records.entries()) {
    const checked = checkRecord(record, { expectedSeq: index + 1, runId, deploymentSha })
    if (binding === null) binding = { runId: checked.runId, deploymentSha: checked.deploymentSha }
    else if (binding.runId !== checked.runId || binding.deploymentSha !== checked.deploymentSha) {
      fail('TIMELINE_BINDING_MISMATCH')
    }
    if (checked.sinceStartMs < previousSinceStartMs) fail('TIMELINE_CLOCK_REGRESSION', 'sinceStartMs')
    previousSinceStartMs = checked.sinceStartMs
    if (checked.causeTimelineId !== undefined) {
      const cause = seen.get(checked.causeTimelineId)
      if (!cause || cause.seq >= checked.seq) fail('TIMELINE_CAUSE_UNKNOWN', 'causeTimelineId')
    }
    seen.set(checked.timelineId, checked)
    validated.push(checked)
  }
  return binding
}

export function createTimeline({ runId, deploymentSha, startedAt, clock } = {}) {
  if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) fail('TIMELINE_INVALID_FIELD', 'runId')
  if (typeof deploymentSha !== 'string' || !SHA_PATTERN.test(deploymentSha) || /^0{40}$/.test(deploymentSha)) {
    fail('TIMELINE_INVALID_FIELD', 'deploymentSha')
  }
  if (startedAt !== undefined && !isUtcIso(startedAt)) fail('TIMELINE_INVALID_FIELD', 'startedAt')
  const source = clock ?? {}
  const isoNow = source.isoNow ?? (() => new Date().toISOString())
  const monotonicNow = source.now ?? (() => performance.now())
  if (typeof isoNow !== 'function' || typeof monotonicNow !== 'function') fail('TIMELINE_CLOCK_INVALID')
  const originMs = monotonicNow()
  if (!Number.isFinite(originMs)) fail('TIMELINE_CLOCK_INVALID')
  const records = []
  const byId = new Map()
  let previousSinceStartMs = -1

  function append(input) {
    if (!isPlainObject(input)) fail('TIMELINE_RECORD_INVALID')
    for (const key of Object.keys(input)) {
      if (RESERVED_INPUT_FIELDS.has(key)) fail('TIMELINE_RESERVED_FIELD')
      if (key !== 'phase' && key !== 'event' && key !== 'initiator' && key !== 'intent' && !OPTIONAL_FIELDS.includes(key)) {
        fail('TIMELINE_UNKNOWN_FIELD')
      }
    }
    const seq = records.length + 1
    const now = monotonicNow()
    if (!Number.isFinite(now)) fail('TIMELINE_CLOCK_INVALID')
    const sinceStartMs = Math.max(0, Math.round(now - originMs))
    if (sinceStartMs < previousSinceStartMs) fail('TIMELINE_CLOCK_REGRESSION', 'sinceStartMs')
    const at = isoNow()
    const candidate = {
      seq,
      timelineId: `tl-${seq}`,
      at,
      sinceStartMs,
      runId,
      deploymentSha,
      phase: input.phase,
      event: input.event,
      initiator: input.initiator,
      intent: input.intent,
      ...Object.fromEntries(OPTIONAL_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]])),
    }
    if (candidate.causeTimelineId !== undefined && !byId.has(candidate.causeTimelineId)) {
      fail('TIMELINE_CAUSE_UNKNOWN', 'causeTimelineId')
    }
    const checked = checkRecord(candidate, { expectedSeq: seq, runId, deploymentSha })
    records.push(checked)
    byId.set(checked.timelineId, checked)
    previousSinceStartMs = sinceStartMs
    return structuredClone(checked)
  }

  function list() {
    return records.map((record) => structuredClone(record))
  }

  function get(timelineId) {
    if (typeof timelineId !== 'string' || !TIMELINE_ID_PATTERN.test(timelineId)) return null
    const record = byId.get(timelineId)
    return record ? structuredClone(record) : null
  }

  function toJSON() {
    return {
      schemaVersion: TIMELINE_SCHEMA_VERSION,
      runId,
      deploymentSha,
      ...(startedAt === undefined ? {} : { startedAt }),
      events: list(),
    }
  }

  return {
    append,
    get,
    list,
    toJSON,
    get size() { return records.length },
    runId,
    deploymentSha,
  }
}
