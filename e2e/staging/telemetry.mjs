// Normalized telemetry collection for the distributed staging runner.
// Every external record is validated at this boundary. Missing samples and
// metrics stay explicit; this module never fills evidence by default.
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand,
} = require('@aws-sdk/client-s3')

export const TELEMETRY_SCHEMA_VERSION = 1
export const TELEMETRY_PHASES = Object.freeze(['setup', 'warmup', 'paced', 'recovery'])
export const REQUIRED_REFERENCE_PHASES = Object.freeze(['warmup', 'paced', 'recovery'])
export const TELEMETRY_SOURCES = Object.freeze(['process', 'postgres', 'object-storage', 'generator'])
export const PROCESS_ROLES = Object.freeze(['gateway', 'room-worker', 'preparation-worker'])

const SHARED_ROLES = Object.freeze({
  postgres: 'postgres',
  'object-storage': 'object-storage',
  generator: 'generator',
})
const DEFAULT_SHARED_REPLICA_IDS = Object.freeze({
  postgres: 'postgres-primary',
  'object-storage': 'object-storage',
  generator: 'generator',
})
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_]{1,64}$/
const OUTCOME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

const PROCESS_FIELDS = [
  'rssBytes', 'eventLoopP99Ms', 'cpuUtilization', 'memoryLimitBytes', 'restartCount', 'oomKilled',
  'exit', 'keeper', 'queueOldestMs', 'runtime', 'containerId', 'openSockets', 'roomSubscriptions',
  'sampleSeq',
]
const POSTGRES_FIELDS = [
  'connections', 'serverConnections', 'maxConnections', 'lockWaits', 'ioWaits',
  'pendingCommands', 'pendingRooms', 'pendingImports', 'oldestRegularCommandMs', 'oldestImportMs',
  'queryLatencyMs', 'longQueryMs', 'hostCpuPercent', 'hostIoWaitPercent', 'hostStorageLatencyMs',
  'waitBreakdown',
]
const GENERATOR_FIELDS = ['rssBytes', 'eventLoopP99Ms', 'cpuUtilization', 'offeredPerSecond', 'achievedPerSecond']
const OBJECT_STORAGE_FIELDS = [
  'kind', 'probeId', 'failed', 'errorCode', 'putMs', 'headMs', 'getMs', 'deleteMs', 'bytes',
  'readbackVerified', 'cleaned', 'operation', 'latencyMs', 'operationId', 'verified',
]
const SAMPLE_COMMON_FIELDS = [
  'schemaVersion', 'runId', 'deploymentSha', 'at', 'sinceStartMs', 'phase', 'source', 'role',
  'replicaId', 'instanceId', 'revision', 'actionId',
]
const REPLACEMENT_FIELDS = [
  'schemaVersion', 'actionId', 'runId', 'deploymentSha', 'operation', 'role', 'replicaId',
  'previousInstanceId', 'nextInstanceId', 'previousRevision', 'nextRevision', 'requestedAt',
  'exitedAt', 'readyAt', 'exitCode', 'signal', 'outcome', 'failureCode', 'evidence',
]
const MAX_TELEMETRY_BYTES = 64 * 1024 * 1024
const ENVELOPE_FIELDS = [
  'schemaVersion', 'runId', 'deploymentSha', 'generatedAt', 'phases', 'samples', 'replacements',
  'generatorRates',
]

const PROCESS_REQUIRED_METRICS = ['rssBytes', 'eventLoopP99Ms', 'cpuUtilization', 'restartCount', 'oomKilled']
const POSTGRES_REQUIRED_METRICS = [
  'connections', 'serverConnections', 'maxConnections', 'lockWaits', 'ioWaits',
  'pendingCommands', 'pendingRooms', 'pendingImports', 'oldestRegularCommandMs', 'oldestImportMs',
  'queryLatencyMs',
]
export const POSTGRES_HOST_METRICS = Object.freeze(['hostCpuPercent', 'hostIoWaitPercent', 'hostStorageLatencyMs'])
const GENERATOR_REQUIRED_METRICS = ['rssBytes', 'eventLoopP99Ms', 'cpuUtilization']
const FAILURE_OUTCOMES = new Set(['failed', 'aborted', 'timeout', 'cancelled'])
const SUCCESS_OUTCOMES = new Set(['succeeded', 'completed', 'ready', 'ok'])

export class TelemetryError extends Error {
  constructor(code, field = null, detail = null) {
    const location = field ? ` at ${field}` : ''
    super(detail ? `${code}${location}: ${detail}` : `${code}${location}`)
    this.name = 'TelemetryError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null, detail = null) {
  throw new TelemetryError(code, field, detail)
}

function checkObject(value, field, required, optional = []) {
  if (!isPlainObject(value)) fail('INVALID_TYPE', field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue
    if (!allowed.has(key)) {
      const safeKey = /^[A-Za-z0-9_]{1,64}$/.test(key) ? key : '<unknown>'
      fail('UNKNOWN_FIELD', field ? `${field}.${safeKey}` : safeKey)
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      fail('MISSING_FIELD', field ? `${field}.${key}` : key)
    }
  }
  return value
}

function expectString(value, field, pattern) {
  if (typeof value !== 'string' || (pattern && !pattern.test(value))) fail('INVALID_VALUE', field)
  return value
}

function expectFinite(value, field, { min = 0, max = Infinity, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isSafeInteger(value))) {
    fail('INVALID_VALUE', field)
  }
  return value
}

function expectBoolean(value, field) {
  if (typeof value !== 'boolean') fail('INVALID_VALUE', field)
  return value
}

function parseIsoUtc(value, field) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) fail('INVALID_TIME', field)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) fail('INVALID_TIME', field)
  return { ms, iso: new Date(ms).toISOString() }
}

function optionalId(value, field) {
  if (value === undefined) return undefined
  return expectString(value, field, ID_PATTERN)
}

function optionalSha(value, field) {
  if (value === undefined) return undefined
  return expectString(value, field, SHA_PATTERN)
}



function normalizeKeeper(value, field) {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) fail('INVALID_TYPE', field)
  const active = expectFinite(value.active, `${field}.active`)
  const pending = expectFinite(value.pending, `${field}.pending`)
  const queue = {}
  if (value.queue !== undefined) {
    if (!isPlainObject(value.queue)) fail('INVALID_TYPE', `${field}.queue`)
    for (const [key, raw] of Object.entries(value.queue)) {
      if (raw === undefined) continue
      if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) fail('INVALID_VALUE', `${field}.queue`)
      queue[key] = expectFinite(raw, `${field}.queue.${key}`)
    }
  }
  return { active, pending, ...(Object.keys(queue).length ? { queue } : {}) }
}

function normalizeExit(value, field) {
  if (value === undefined) return undefined
  checkObject(value, field, [], ['code', 'signal', 'planned', 'attributed', 'actionId'])
  const result = {}
  if (value.code !== undefined) {
    if (value.code !== null) expectFinite(value.code, `${field}.code`, { integer: true })
    result.code = value.code
  }
  if (value.signal !== undefined) {
    if (value.signal !== null) expectString(value.signal, `${field}.signal`, /^[A-Z0-9+]{1,32}$/)
    result.signal = value.signal
  }
  if (value.planned !== undefined) result.planned = expectBoolean(value.planned, `${field}.planned`)
  if (value.attributed !== undefined) result.attributed = expectBoolean(value.attributed, `${field}.attributed`)
  if (value.actionId !== undefined) result.actionId = expectString(value.actionId, `${field}.actionId`, ID_PATTERN)
  return result
}

function normalizeWaitBreakdown(value, field) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('INVALID_TYPE', field)
  return value.map((row, index) => {
    const itemField = `${field}[${index}]`
    checkObject(row, itemField, ['application', 'kind', 'event', 'count'])
    const labelPattern = /^[A-Za-z0-9_.: +-]{0,128}$/
    return {
      application: expectString(row.application, `${itemField}.application`, labelPattern),
      kind: expectString(row.kind, `${itemField}.kind`, labelPattern),
      event: expectString(row.event, `${itemField}.event`, labelPattern),
      count: expectFinite(row.count, `${itemField}.count`, { integer: true }),
    }
  })
}

function normalizeProcessMetrics(input) {
  const result = {}
  if (input.rssBytes !== undefined) result.rssBytes = expectFinite(input.rssBytes, 'rssBytes')
  if (input.eventLoopP99Ms !== undefined) result.eventLoopP99Ms = expectFinite(input.eventLoopP99Ms, 'eventLoopP99Ms')
  if (input.cpuUtilization !== undefined) result.cpuUtilization = expectFinite(input.cpuUtilization, 'cpuUtilization')
  if (input.memoryLimitBytes !== undefined) {
    result.memoryLimitBytes = expectFinite(input.memoryLimitBytes, 'memoryLimitBytes', { min: 1 })
  }
  if (input.restartCount !== undefined) {
    result.restartCount = expectFinite(input.restartCount, 'restartCount', { integer: true })
  }
  if (input.oomKilled !== undefined) result.oomKilled = expectBoolean(input.oomKilled, 'oomKilled')
  if (input.queueOldestMs !== undefined) result.queueOldestMs = expectFinite(input.queueOldestMs, 'queueOldestMs')
  for (const key of ['openSockets', 'roomSubscriptions']) {
    if (input[key] === undefined) continue
    if (input.role !== 'gateway') fail('INVALID_ROLE', key)
    result[key] = expectFinite(input[key], key, { integer: true })
  }
  if (input.runtime !== undefined) {
    if (!['process', 'container'].includes(input.runtime)) fail('INVALID_VALUE', 'runtime')
    result.runtime = input.runtime
  }
  if (input.containerId !== undefined) result.containerId = expectString(input.containerId, 'containerId', ID_PATTERN)
  if (input.sampleSeq !== undefined) {
    result.sampleSeq = expectFinite(input.sampleSeq, 'sampleSeq', { integer: true })
  }
  if (input.exit !== undefined) result.exit = normalizeExit(input.exit, 'exit')
  if (input.keeper !== undefined) result.keeper = normalizeKeeper(input.keeper, 'keeper')
  return result
}

function normalizePostgresMetrics(input) {
  const result = {}
  for (const key of [
    'connections', 'serverConnections', 'lockWaits', 'ioWaits', 'pendingCommands', 'pendingRooms',
    'pendingImports', 'queryLatencyMs', 'longQueryMs',
  ]) {
    if (input[key] !== undefined) result[key] = expectFinite(input[key], key)
  }
  if (input.maxConnections !== undefined) {
    result.maxConnections = expectFinite(input.maxConnections, 'maxConnections', { min: 1 })
  }
  for (const key of ['oldestRegularCommandMs', 'oldestImportMs']) {
    if (input[key] === undefined) continue
    if (input[key] === null) result[key] = null
    else if (typeof input[key] !== 'number' || !Number.isFinite(input[key])) fail('INVALID_VALUE', key)
    else result[key] = input[key]
  }
  if (input.hostCpuPercent !== undefined) {
    result.hostCpuPercent = expectFinite(input.hostCpuPercent, 'hostCpuPercent', { max: 100 })
  }
  if (input.hostIoWaitPercent !== undefined) {
    result.hostIoWaitPercent = expectFinite(input.hostIoWaitPercent, 'hostIoWaitPercent', { max: 100 })
  }
  if (input.hostStorageLatencyMs !== undefined) {
    result.hostStorageLatencyMs = expectFinite(input.hostStorageLatencyMs, 'hostStorageLatencyMs')
  }
  if (input.waitBreakdown !== undefined) {
    result.waitBreakdown = normalizeWaitBreakdown(input.waitBreakdown, 'waitBreakdown')
  }
  return result
}

function normalizeGeneratorMetrics(input) {
  const result = {}
  for (const key of GENERATOR_FIELDS) {
    if (input[key] !== undefined) result[key] = expectFinite(input[key], key)
  }
  return result
}

function normalizeObjectStorageMetrics(input) {
  const result = {}
  if (!['probe', 'operation'].includes(input.kind)) fail('INVALID_VALUE', 'kind')
  result.kind = input.kind
  if (input.probeId !== undefined) result.probeId = expectString(input.probeId, 'probeId', ID_PATTERN)
  if (input.failed !== undefined) result.failed = expectBoolean(input.failed, 'failed')
  if (input.kind === 'operation') {
    if (!['put', 'head', 'get', 'delete'].includes(input.operation)) fail('INVALID_VALUE', 'operation')
    result.operation = input.operation
    if (input.operationId !== undefined) result.operationId = expectString(input.operationId, 'operationId', ID_PATTERN)
  }
  if (input.failed === true) {
    result.errorCode = expectString(input.errorCode, 'errorCode', ERROR_CODE_PATTERN)
    if (input.kind === 'probe') result.cleaned = expectBoolean(input.cleaned, 'cleaned')
    else if (input.cleaned !== undefined) result.cleaned = expectBoolean(input.cleaned, 'cleaned')
    for (const key of ['putMs', 'headMs', 'getMs', 'deleteMs', 'latencyMs']) {
      if (input[key] !== undefined) result[key] = expectFinite(input[key], key)
    }
    if (input.bytes !== undefined) result.bytes = expectFinite(input.bytes, 'bytes', { integer: true })
    if (input.kind === 'operation' && input.verified !== undefined) {
      result.verified = expectBoolean(input.verified, 'verified')
    }
    return result
  }
  if (input.kind === 'probe') {
    for (const key of ['putMs', 'headMs', 'getMs', 'deleteMs']) result[key] = expectFinite(input[key], key)
    result.bytes = expectFinite(input.bytes, 'bytes', { integer: true, min: 1 })
    result.readbackVerified = expectBoolean(input.readbackVerified, 'readbackVerified')
    result.cleaned = expectBoolean(input.cleaned, 'cleaned')
    return result
  }
  result.latencyMs = expectFinite(input.latencyMs, 'latencyMs')
  if (input.bytes !== undefined) result.bytes = expectFinite(input.bytes, 'bytes', { integer: true })
  if (input.verified !== undefined) result.verified = expectBoolean(input.verified, 'verified')
  if (input.cleaned !== undefined) result.cleaned = expectBoolean(input.cleaned, 'cleaned')
  return result
}

function normalizeMetrics(source, input) {
  if (source === 'process') return normalizeProcessMetrics(input)
  if (source === 'postgres') return normalizePostgresMetrics(input)
  if (source === 'object-storage') return normalizeObjectStorageMetrics(input)
  if (source === 'generator') return normalizeGeneratorMetrics(input)
  fail('INVALID_VALUE', 'source')
}

function canonicalString(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalString).join(',') + ']'
  return '{' + Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => JSON.stringify(key) + ':' + canonicalString(value[key])).join(',') + '}'
}

function expectedReplicaList(replicas, deploymentSha) {
  if (!Array.isArray(replicas) || !replicas.length) fail('EXPECTED_REPLICAS_REQUIRED', 'expectedReplicas')
  const byReplica = new Map()
  const instances = new Set()
  replicas.forEach((replica, index) => {
    const field = `expectedReplicas[${index}]`
    checkObject(replica, field, ['replicaId', 'instanceId', 'role'], ['revision', 'memoryBytes', 'cpuMillis'])
    const replicaId = expectString(replica.replicaId, `${field}.replicaId`, ID_PATTERN)
    const instanceId = expectString(replica.instanceId, `${field}.instanceId`, ID_PATTERN)
    if (!PROCESS_ROLES.includes(replica.role)) fail('INVALID_ROLE', `${field}.role`)
    const revision = replica.revision ?? deploymentSha
    if (revision !== deploymentSha) fail('REVISION_MISMATCH', `${field}.revision`)
    const memoryBytes = replica.memoryBytes === undefined ? null : expectFinite(replica.memoryBytes, `${field}.memoryBytes`, { min: 1, integer: true })
    const cpuMillis = replica.cpuMillis === undefined ? null : expectFinite(replica.cpuMillis, `${field}.cpuMillis`, { min: 1, integer: true })
    if (byReplica.has(replicaId)) fail('DUPLICATE_REPLICA_ID', `${field}.replicaId`)
    if (instances.has(instanceId)) fail('DUPLICATE_INSTANCE_ID', `${field}.instanceId`)
    instances.add(instanceId)
    byReplica.set(replicaId, {
      replicaId, role: replica.role, revision, memoryBytes, cpuMillis,
      instances: new Set([instanceId]), currentInstanceId: instanceId,
      instanceExitedAtMs: new Map(),
    })
  })
  return byReplica
}

export function expectedReplicasFromManifest(manifest) {
  if (!isPlainObject(manifest)) fail('INVALID_MANIFEST')
  const replicas = []
  const groups = [
    ['gateways', 'gateway'], ['roomWorkers', 'room-worker'], ['preparationWorkers', 'preparation-worker'],
  ]
  for (const [key, role] of groups) {
    if (!Array.isArray(manifest[key])) fail('INVALID_MANIFEST', key)
    for (const [index, replica] of manifest[key].entries()) {
      const field = `${key}[${index}]`
      if (!isPlainObject(replica)) fail('INVALID_MANIFEST', field)
      if (replica.role !== role) fail('INVALID_ROLE', `${field}.role`)
      const resources = isPlainObject(replica.resources) ? replica.resources : null
      replicas.push({
        replicaId: replica.replicaId,
        instanceId: replica.instanceId,
        role,
        revision: replica.revision,
        ...(resources?.memoryBytes !== undefined ? { memoryBytes: resources.memoryBytes } : {}),
        ...(resources?.cpuMillis !== undefined ? { cpuMillis: resources.cpuMillis } : {}),
      })
    }
  }
  if (!replicas.length) fail('INVALID_MANIFEST', 'replicas')
  return replicas
}

export function parseTelemetryEnvelope(input, { runId, deploymentSha, schemaVersion = TELEMETRY_SCHEMA_VERSION } = {}) {
  checkObject(input, 'telemetryEnvelope',
    ['schemaVersion', 'runId', 'deploymentSha', 'samples'],
    ['generatedAt', 'phases', 'replacements', 'generatorRates'])
  if (input.schemaVersion !== schemaVersion) fail('UNSUPPORTED_VERSION', 'schemaVersion')
  if (input.runId !== runId) fail('RUN_MISMATCH', 'runId')
  if (input.deploymentSha !== deploymentSha) fail('DEPLOYMENT_SHA_MISMATCH', 'deploymentSha')
  if (input.generatedAt !== undefined) parseIsoUtc(input.generatedAt, 'generatedAt')
  if (!Array.isArray(input.samples)) fail('INVALID_TYPE', 'samples')
  if (input.replacements !== undefined && !Array.isArray(input.replacements)) fail('INVALID_TYPE', 'replacements')
  if (input.phases !== undefined) {
    if (!Array.isArray(input.phases)) fail('INVALID_TYPE', 'phases')
    input.phases.forEach((window, index) => {
      const field = `phases[${index}]`
      checkObject(window, field, ['phase', 'startedAt', 'endedAt'])
      if (!TELEMETRY_PHASES.includes(window.phase)) fail('INVALID_VALUE', `${field}.phase`)
      const start = parseIsoUtc(window.startedAt, `${field}.startedAt`)
      const end = parseIsoUtc(window.endedAt, `${field}.endedAt`)
      if (end.ms < start.ms) fail('INVALID_TIME', `${field}.endedAt`)
    })
  }
  if (input.generatorRates !== undefined) {
    if (!Array.isArray(input.generatorRates)) fail('INVALID_TYPE', 'generatorRates')
    input.generatorRates.forEach((rate, index) => {
      const field = `generatorRates[${index}]`
      checkObject(rate, field, ['phase', 'offeredPerSecond', 'achievedPerSecond'], ['at'])
      if (!TELEMETRY_PHASES.includes(rate.phase)) fail('INVALID_VALUE', `${field}.phase`)
      expectFinite(rate.offeredPerSecond, `${field}.offeredPerSecond`)
      expectFinite(rate.achievedPerSecond, `${field}.achievedPerSecond`)
      if (rate.at !== undefined) parseIsoUtc(rate.at, `${field}.at`)
    })
  }
  return input
}

export function createAuthorizedTelemetrySource({
  endpoint, token, fetchImpl = globalThis.fetch, timeoutMs = 5000, fetchOptions = {},
} = {}) {
  if (typeof endpoint !== 'string') fail('INVALID_VALUE', 'endpoint')
  let url
  try {
    url = new URL(endpoint)
  } catch {
    fail('INVALID_VALUE', 'endpoint')
  }
  if (url.protocol !== 'https:') fail('INSECURE_ENDPOINT', 'endpoint')
  if (url.username || url.password || url.search || url.hash) fail('INVALID_VALUE', 'endpoint')
  if (typeof token !== 'string' || !token.length) fail('TELEMETRY_TOKEN_REQUIRED', 'token')
  if (typeof fetchImpl !== 'function') fail('FETCH_REQUIRED', 'fetchImpl')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('INVALID_VALUE', 'timeoutMs')
  const telemetryUrl = url.href.replace(/\/+$/, '') + '/v1/telemetry'
  return {
    async load({ runId, deploymentSha, phases, signal } = {}) {
      if (typeof runId !== 'string' || !ID_PATTERN.test(runId)) fail('INVALID_VALUE', 'runId')
      if (typeof deploymentSha !== 'string' || !SHA_PATTERN.test(deploymentSha)) fail('INVALID_VALUE', 'deploymentSha')
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const scopedUrl = new URL(telemetryUrl)
      if (phases !== undefined) {
        scopedUrl.searchParams.set('runId', runId)
        scopedUrl.searchParams.set('deploymentSha', deploymentSha)
        scopedUrl.searchParams.set('phases', JSON.stringify(phases))
      }
      let response
      try {
        response = await fetchImpl(scopedUrl.href, {
          ...fetchOptions,
          method: 'GET',
          headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
          redirect: 'error',
          signal: requestSignal,
        })
      } catch {
        fail('TELEMETRY_SOURCE_UNAVAILABLE')
      }
      if (!response || typeof response.ok !== 'boolean') fail('TELEMETRY_SOURCE_UNAVAILABLE')
      if (!response.ok) fail('TELEMETRY_HTTP_ERROR', null, String(Number.isInteger(response.status) ? response.status : 'unknown'))
      let payload
      try {
        if (response.body?.[Symbol.asyncIterator]) {
          const chunks = []
          let bytes = 0
          for await (const chunk of response.body) {
            bytes += chunk.byteLength
            if (bytes > MAX_TELEMETRY_BYTES) fail('TELEMETRY_PAYLOAD_INVALID')
            chunks.push(chunk)
          }
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } else {
          const text = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json())
          if (Buffer.byteLength(text) > MAX_TELEMETRY_BYTES) fail('TELEMETRY_PAYLOAD_INVALID')
          payload = JSON.parse(text)
        }
      } catch {
        fail('TELEMETRY_PAYLOAD_INVALID')
      }
      return parseTelemetryEnvelope(payload, { runId, deploymentSha })
    },
  }
}

function safeErrorCode(error) {
  if (typeof error?.code === 'string' && ERROR_CODE_PATTERN.test(error.code)) return error.code
  if (typeof error?.name === 'string' && ERROR_CODE_PATTERN.test(error.name)) return error.name
  return 'OBJECT_STORAGE_PROBE_FAILED'
}

async function readObjectBytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (typeof body.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray())
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const chunk of body) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  return Buffer.from(body)
}

export async function probeObjectStorage({
  client, bucket, runId, probeId = 'probe', payload, now = () => performance.now(),
} = {}) {
  if (!client || typeof client.send !== 'function') fail('OBJECT_STORAGE_CLIENT_REQUIRED', 'client')
  expectString(bucket, 'bucket', BUCKET_PATTERN)
  expectString(runId, 'runId', ID_PATTERN)
  expectString(probeId, 'probeId', ID_PATTERN)
  if (typeof now !== 'function') fail('INVALID_VALUE', 'now')
  const body = Buffer.isBuffer(payload) ? Buffer.from(payload) : payload instanceof Uint8Array
    ? Buffer.from(payload) : randomBytes(32)
  const key = 'staging-probe/' + runId + '/' + probeId + '.bin'
  let putMs
  let headMs
  let getMs
  let deleteMs
  let failed = false
  let errorCode
  let readbackVerified = false
  let cleaned = false
  let headBytes = null
  try {
    let started = now()
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: body, ContentType: 'application/octet-stream',
    }))
    putMs = Math.max(0, now() - started)
    started = now()
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    headMs = Math.max(0, now() - started)
    if (head?.ContentLength !== undefined) headBytes = Number(head.ContentLength)
    started = now()
    const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    const bytes = await readObjectBytes(got?.Body)
    getMs = Math.max(0, now() - started)
    readbackVerified = headBytes === body.length && bytes.length === body.length && bytes.equals(body)
  } catch (error) {
    failed = true
    errorCode = safeErrorCode(error)
  } finally {
    const started = now()
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
      deleteMs = Math.max(0, now() - started)
      cleaned = true
    } catch (error) {
      deleteMs = Math.max(0, now() - started)
      cleaned = false
      if (!failed) {
        failed = true
        errorCode = safeErrorCode(error)
      }
    }
  }
  if (failed) {
    return {
      kind: 'probe', probeId, failed: true, errorCode, cleaned, bytes: body.length,
      ...(putMs !== undefined ? { putMs } : {}),
      ...(headMs !== undefined ? { headMs } : {}),
      ...(getMs !== undefined ? { getMs } : {}),
      ...(deleteMs !== undefined ? { deleteMs } : {}),
    }
  }
  return {
    kind: 'probe', probeId, putMs, headMs, getMs, deleteMs, bytes: body.length,
    readbackVerified, cleaned,
  }
}

function coverageFor(samples, window, maxSampleGapMs) {
  if (!window) return { complete: false, reason: 'phase_missing', sampleCount: 0, firstAt: null, lastAt: null, maxGapMs: null }
  const times = [...new Set(samples.map((sample) => Date.parse(sample.at)))].sort((a, b) => a - b)
  const base = { sampleCount: times.length, firstAt: times.length ? new Date(times[0]).toISOString() : null,
    lastAt: times.length ? new Date(times[times.length - 1]).toISOString() : null }
  if (window.endedAtMs === null) return { ...base, complete: false, reason: 'phase_open', maxGapMs: null }
  if (times.length < 2) {
    return { ...base, complete: false, reason: times.length ? 'insufficient_samples' : 'no_samples', maxGapMs: null }
  }
  const gaps = [times[0] - window.startedAtMs, window.endedAtMs - times[times.length - 1]]
  for (let index = 1; index < times.length; index++) gaps.push(times[index] - times[index - 1])
  const maxGapMs = Math.max(...gaps)
  const complete = maxGapMs <= maxSampleGapMs && times[0] >= window.startedAtMs && times[times.length - 1] <= window.endedAtMs
  return {
    ...base,
    complete,
    reason: complete ? null : maxGapMs > maxSampleGapMs ? 'gap_exceeded' : 'outside_window',
    maxGapMs,
    maxAllowedGapMs: maxSampleGapMs,
    windowDurationMs: window.endedAtMs - window.startedAtMs,
  }
}

function percentileStats(values) {
  const valid = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b)
  if (!valid.length) return { count: 0, p50: null, p95: null, p99: null, max: null }
  const at = (p) => +valid[Math.ceil(valid.length * p) - 1].toFixed(2)
  return { count: valid.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: +valid[valid.length - 1].toFixed(2) }
}

function maxFinite(values) {
  const valid = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  return valid.length ? Math.max(...valid) : null
}

function compareSampleOrder(left, right) {
  const leftAt = left.atMs ?? Date.parse(left.at)
  const rightAt = right.atMs ?? Date.parse(right.at)
  return (leftAt - rightAt) || ((left.sampleSeq ?? -1) - (right.sampleSeq ?? -1))
}

function sustainedGrowth(points, minSpanMs) {
  const valid = points.filter((point) => typeof point.value === 'number' && Number.isFinite(point.value))
    .sort(compareSampleOrder)
  if (valid.length < 3) return null
  if (valid[valid.length - 1].atMs - valid[0].atMs < minSpanMs) return null
  let grew = false
  for (let index = 1; index < valid.length; index++) {
    if (valid[index].value < valid[index - 1].value) return false
    if (valid[index].value > valid[index - 1].value) grew = true
  }
  return grew
}

function combineGrowth(values) {
  if (values.some((value) => value === true)) return true
  if (values.every((value) => value === null)) return null
  return false
}

function metricsMissing(sample, required) {
  return required.filter((key) => !Object.hasOwn(sample, key))
}

function ratioFor(replica, sample) {
  const limit = Number.isFinite(sample.memoryLimitBytes) ? sample.memoryLimitBytes : replica.memoryBytes
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(sample.rssBytes)) return null
  return sample.rssBytes / limit
}

function processSampleAggregate(replica, samples, minSustainedGrowthMs) {
  const sorted = [...samples].sort(compareSampleOrder)
  const required = [...PROCESS_REQUIRED_METRICS]
  const missingFields = new Set()
  for (const sample of sorted) {
    for (const field of metricsMissing(sample, required)) missingFields.add(field)
    if (replica.role === 'room-worker' && !(sample.keeper && Number.isFinite(sample.keeper.pending))) {
      missingFields.add('keeper.pending')
    }
  }
  const postWarmup = sorted.filter((sample) => sample.phase === 'paced' || sample.phase === 'recovery')
  const postWarmupMissing = new Set()
  for (const sample of postWarmup) {
    for (const field of metricsMissing(sample, required)) postWarmupMissing.add(field)
    if (ratioFor(replica, sample) === null) postWarmupMissing.add('memoryLimitBytes')
  }
  const memoryLimitMismatch = sorted.some((sample) =>
    Number.isFinite(sample.memoryLimitBytes) && Number.isFinite(replica.memoryBytes) &&
    sample.memoryLimitBytes !== replica.memoryBytes)
  const ratios = postWarmup.map((sample) => ratioFor(replica, sample)).filter((value) => value !== null)
  const memoryLimitMissing = postWarmup.length === 0 || postWarmup.some((sample) => ratioFor(replica, sample) === null) ||
    (replica.memoryBytes === null && !postWarmup.some((sample) => Number.isFinite(sample.memoryLimitBytes)))
  const oomKilled = sorted.some((sample) => sample.oomKilled === true)
  const maxRestartCount = maxFinite(sorted.map((sample) => sample.restartCount))
  let plannedExits = 0
  let unplannedExits = 0
  let unattributedExits = 0
  for (const sample of sorted) {
    if (!sample.exit) continue
    if (sample.exit.planned === false) unplannedExits++
    else if (sample.exit.planned === true && (sample.exit.attributed === true || sample.exit.actionId !== undefined)) plannedExits++
    else unattributedExits++
  }
  const keeperPoints = postWarmup.map((sample) => ({
    atMs: Date.parse(sample.at), sampleSeq: sample.sampleSeq, value: sample.keeper?.pending,
  }))
  const oldestPoints = postWarmup.map((sample) => ({
    atMs: Date.parse(sample.at), sampleSeq: sample.sampleSeq, value: sample.queueOldestMs,
  }))
  const queueGrowth = sustainedGrowth(keeperPoints, minSustainedGrowthMs)
  const oldestGrowth = sustainedGrowth(oldestPoints, minSustainedGrowthMs)
  const phasesWithSamples = Object.fromEntries(TELEMETRY_PHASES.map((phase) => {
    const phaseSamples = sorted.filter((sample) => sample.phase === phase)
    if (!phaseSamples.length) return [phase, null]
    return [phase, {
      sampleCount: phaseSamples.length,
      maxRssBytes: maxFinite(phaseSamples.map((sample) => sample.rssBytes)),
      maxRssRatio: maxFinite(phaseSamples.map((sample) => ratioFor(replica, sample))),
      maxEventLoopP99Ms: maxFinite(phaseSamples.map((sample) => sample.eventLoopP99Ms)),
      maxCpuUtilization: maxFinite(phaseSamples.map((sample) => sample.cpuUtilization)),
      maxQueueDepth: maxFinite(phaseSamples.map((sample) => sample.keeper?.pending)),
      maxQueueOldestMs: maxFinite(phaseSamples.map((sample) => sample.queueOldestMs)),
      eventLoopP99Ms: percentileStats(phaseSamples.map((sample) => sample.eventLoopP99Ms)),
    }]
  }))
  const keeperSamples = sorted.filter((sample) => sample.keeper)
  const postWarmupKeeper = postWarmup.filter((sample) => sample.keeper)
  return {
    replicaId: replica.replicaId,
    role: replica.role,
    revision: replica.revision,
    memoryLimitBytes: replica.memoryBytes ?? maxFinite(sorted.map((sample) => sample.memoryLimitBytes)),
    runtimes: [...new Set(sorted.map((sample) => sample.runtime).filter(Boolean))].sort(),
    containerIds: [...new Set(sorted.map((sample) => sample.containerId).filter(Boolean))].sort(),
    sampleCount: sorted.length,
    instances: [...replica.instances].map((instanceId) => {
      const instanceSamples = sorted.filter((sample) => sample.instanceId === instanceId)
      return {
        instanceId,
        sampleCount: instanceSamples.length,
        firstAt: instanceSamples.length ? instanceSamples[0].at : null,
        lastAt: instanceSamples.length ? instanceSamples[instanceSamples.length - 1].at : null,
        phases: Object.fromEntries(TELEMETRY_PHASES.map((phase) => [
          phase, instanceSamples.filter((sample) => sample.phase === phase).length,
        ])),
      }
    }),
    phases: phasesWithSamples,
    missingFields: [...missingFields],
    postWarmupMissingFields: [...postWarmupMissing],
    postWarmup: {
      sampleCount: postWarmup.length,
      firstAt: postWarmup.length ? postWarmup[0].at : null,
      lastAt: postWarmup.length ? postWarmup[postWarmup.length - 1].at : null,
      maxRssBytes: maxFinite(postWarmup.map((sample) => sample.rssBytes)),
      maxRssRatio: maxFinite(ratios),
      memoryLimitMissing,
      memoryLimitMismatch,
      maxEventLoopP99Ms: maxFinite(postWarmup.map((sample) => sample.eventLoopP99Ms)),
      maxCpuUtilization: maxFinite(postWarmup.map((sample) => sample.cpuUtilization)),
      maxQueueDepth: maxFinite(postWarmupKeeper.map((sample) => sample.keeper.pending)),
      maxQueueOldestMs: maxFinite(postWarmup.map((sample) => sample.queueOldestMs)),
      queueSampleCount: keeperPoints.filter((point) => typeof point.value === 'number').length,
      queueGrowth,
      oldestSampleCount: oldestPoints.filter((point) => typeof point.value === 'number').length,
      oldestGrowth,
      oomKilled,
      maxRestartCount,
      plannedExits,
      unplannedExits,
      unattributedExits,
    },
    keeper: keeperSamples.length ? {
      sampleCount: keeperSamples.length,
      maxActive: maxFinite(keeperSamples.map((sample) => sample.keeper.active)),
      maxPending: maxFinite(keeperSamples.map((sample) => sample.keeper.pending)),
      postWarmupMaxPending: maxFinite(postWarmupKeeper.map((sample) => sample.keeper.pending)),
      postWarmupMaxActive: maxFinite(postWarmupKeeper.map((sample) => sample.keeper.active)),
    } : null,
  }
}

function replacementSummary(replica, replacement, processSamples, phases, maxSampleGapMs) {
  const times = {
    requestedAtMs: Date.parse(replacement.requestedAt),
    exitedAtMs: replacement.exitedAt === undefined ? null : Date.parse(replacement.exitedAt),
    readyAtMs: replacement.readyAt === undefined ? null : Date.parse(replacement.readyAt),
  }
  const beforeBoundary = times.exitedAtMs ?? times.requestedAtMs
  const afterBoundary = times.readyAtMs ?? times.exitedAtMs ?? times.requestedAtMs
  const before = processSamples.filter((sample) =>
    sample.replicaId === replacement.replicaId && sample.instanceId === replacement.previousInstanceId &&
    Date.parse(sample.at) <= beforeBoundary).sort(compareSampleOrder)
  const after = processSamples.filter((sample) =>
    sample.replicaId === replacement.replicaId && sample.instanceId === replacement.nextInstanceId &&
    Date.parse(sample.at) >= afterBoundary).sort(compareSampleOrder)
  const afterPhaseCoverage = {}
  let afterCoverageComplete = true
  if (times.readyAtMs !== null) {
    for (const phase of REQUIRED_REFERENCE_PHASES) {
      const window = phases.get(phase)
      if (!window || (window.endedAtMs !== null && window.endedAtMs <= times.readyAtMs)) continue
      const startedAtMs = Math.max(window.startedAtMs, times.readyAtMs)
      const coverage = coverageFor(
        after.filter((sample) => sample.phase === phase),
        { startedAtMs, endedAtMs: window.endedAtMs },
        maxSampleGapMs,
      )
      afterPhaseCoverage[phase] = coverage
      if (!coverage.complete) afterCoverageComplete = false
    }
  }
  const aggregate = (samples) => ({
    sampleCount: samples.length,
    firstAt: samples.length ? samples[0].at : null,
    lastAt: samples.length ? samples.at(-1).at : null,
    maxRssBytes: maxFinite(samples.map((sample) => sample.rssBytes)),
    maxRssRatio: maxFinite(samples.map((sample) => ratioFor(replica, sample))),
    maxEventLoopP99Ms: maxFinite(samples.map((sample) => sample.eventLoopP99Ms)),
    maxCpuUtilization: maxFinite(samples.map((sample) => sample.cpuUtilization)),
  })
  const missing = []
  if (replacement.exitedAt === undefined) missing.push('exitedAt')
  if (replacement.readyAt === undefined) missing.push('readyAt')
  if (!before.length) missing.push('before_samples')
  if (!after.length) missing.push('after_samples')
  if (times.readyAtMs !== null && !afterCoverageComplete) missing.push('after_coverage')
  let outcomeClass = 'unknown'
  if (replacement.outcome !== undefined) {
    if (SUCCESS_OUTCOMES.has(replacement.outcome)) outcomeClass = 'succeeded'
    else if (FAILURE_OUTCOMES.has(replacement.outcome)) outcomeClass = 'failed'
    else missing.push('outcome')
  } else {
    missing.push('outcome')
  }
  if (outcomeClass === 'failed' && replacement.failureCode === undefined && !replacement.hasEvidence) {
    missing.push('failure_attribution')
  }
  return {
    actionId: replacement.actionId,
    runId: replacement.runId,
    deploymentSha: replacement.deploymentSha,
    operation: replacement.operation ?? null,
    role: replacement.role,
    replicaId: replacement.replicaId,
    previousInstanceId: replacement.previousInstanceId,
    nextInstanceId: replacement.nextInstanceId,
    previousRevision: replacement.previousRevision,
    nextRevision: replacement.nextRevision ?? null,
    requestedAt: replacement.requestedAt,
    exitedAt: replacement.exitedAt ?? null,
    readyAt: replacement.readyAt ?? null,
    outcome: replacement.outcome ?? null,
    outcomeClass,
    failureCode: replacement.failureCode ?? null,
    attributed: replacement.failureCode !== undefined || replacement.hasEvidence === true,
    before: aggregate(before),
    after: aggregate(after),
    afterPhaseCoverage,
    missing,
  }
}

export class TelemetryCollector {
  constructor({
    runId, deploymentSha, startedAt, expectedReplicas, sharedReplicaIds,
    maxSampleGapMs = 5000, minSustainedGrowthMs = 30000,
  } = {}) {
    expectString(runId, 'runId', ID_PATTERN)
    expectString(deploymentSha, 'deploymentSha', SHA_PATTERN)
    const start = parseIsoUtc(startedAt, 'startedAt')
    if (!Number.isFinite(maxSampleGapMs) || maxSampleGapMs <= 0) fail('INVALID_VALUE', 'maxSampleGapMs')
    if (!Number.isFinite(minSustainedGrowthMs) || minSustainedGrowthMs < 0) fail('INVALID_VALUE', 'minSustainedGrowthMs')
    this.runId = runId
    this.deploymentSha = deploymentSha
    this.startedAt = start.iso
    this.startedAtMs = start.ms
    this.maxSampleGapMs = maxSampleGapMs
    this.minSustainedGrowthMs = minSustainedGrowthMs
    this.replicas = expectedReplicaList(expectedReplicas, deploymentSha)
    this.sharedReplicaIds = {
      ...DEFAULT_SHARED_REPLICA_IDS,
      ...(sharedReplicaIds ?? {}),
    }
    for (const [source, replicaId] of Object.entries(this.sharedReplicaIds)) {
      expectString(replicaId, `sharedReplicaIds.${source}`, ID_PATTERN)
    }
    this.phases = new Map()
    this.openPhase = null
    this.lastPhaseBoundaryMs = start.ms
    this.samples = []
    this.sampleKeys = new Map()
    this.replacements = []
    this.replacementKeys = new Map()
    this.generatorRates = {}
    this.duplicates = 0
  }

  get currentPhase() {
    return this.openPhase
  }

  beginPhase(phase, at) {
    if (!TELEMETRY_PHASES.includes(phase)) fail('INVALID_VALUE', 'phase')
    const time = parseIsoUtc(at, 'at')
    if (time.ms < this.startedAtMs) fail('PHASE_BEFORE_RUN', 'at')
    if (time.ms < this.lastPhaseBoundaryMs) fail('PHASE_TIME_OUT_OF_ORDER', 'at')
    if (this.phases.has(phase)) fail('PHASE_ALREADY_RECORDED', 'phase')
    if (this.openPhase) {
      const previous = this.phases.get(this.openPhase)
      previous.endedAt = time.iso
      previous.endedAtMs = time.ms
    }
    const window = { phase, startedAt: time.iso, endedAt: null, startedAtMs: time.ms, endedAtMs: null }
    this.phases.set(phase, window)
    this.openPhase = phase
    this.lastPhaseBoundaryMs = time.ms
    return { ...window }
  }

  endPhase(at) {
    if (!this.openPhase) fail('NO_OPEN_PHASE')
    const time = parseIsoUtc(at, 'at')
    const window = this.phases.get(this.openPhase)
    if (time.ms < this.lastPhaseBoundaryMs) fail('PHASE_TIME_OUT_OF_ORDER', 'at')
    window.endedAt = time.iso
    window.endedAtMs = time.ms
    this.openPhase = null
    this.lastPhaseBoundaryMs = time.ms
    return { ...window }
  }

  phaseAt(at) {
    const time = parseIsoUtc(at, 'at')
    let found = null
    for (const phase of TELEMETRY_PHASES) {
      const window = this.phases.get(phase)
      if (!window || time.ms < window.startedAtMs) continue
      if (window.endedAtMs !== null && time.ms > window.endedAtMs) continue
      if (!found || window.startedAtMs >= found.startedAtMs) found = window
    }
    return found?.phase ?? null
  }

  validateSample(input) {
    if (!isPlainObject(input)) fail('INVALID_TYPE', 'sample')
    const source = input.source
    if (!TELEMETRY_SOURCES.includes(source)) fail('INVALID_VALUE', 'source')
    const sourceFields = source === 'process' ? PROCESS_FIELDS
      : source === 'postgres' ? POSTGRES_FIELDS
        : source === 'generator' ? GENERATOR_FIELDS : OBJECT_STORAGE_FIELDS
    checkObject(input, 'sample',
      source === 'process'
        ? ['runId', 'deploymentSha', 'at', 'phase', 'source', 'role', 'replicaId', 'instanceId', 'revision']
        : ['runId', 'deploymentSha', 'at', 'phase', 'source', 'role', 'replicaId'],
      [...SAMPLE_COMMON_FIELDS, ...sourceFields])
    if (input.schemaVersion !== undefined && input.schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
      fail('UNSUPPORTED_VERSION', 'schemaVersion')
    }
    if (input.runId !== this.runId) fail('RUN_MISMATCH', 'runId')
    if (input.deploymentSha !== this.deploymentSha) fail('DEPLOYMENT_SHA_MISMATCH', 'deploymentSha')
    if (!TELEMETRY_PHASES.includes(input.phase)) fail('INVALID_VALUE', 'phase')
    const time = parseIsoUtc(input.at, 'at')
    if (time.ms < this.startedAtMs) fail('SAMPLE_BEFORE_RUN', 'at')
    expectString(input.replicaId, 'replicaId', ID_PATTERN)
    let processReplica = null
    let processInstanceId = null
    if (source === 'process') {
      if (!PROCESS_ROLES.includes(input.role)) fail('INVALID_ROLE', 'role')
      const replica = this.replicas.get(input.replicaId)
      if (!replica) fail('UNKNOWN_REPLICA', 'replicaId')
      if (replica.role !== input.role) fail('ROLE_MISMATCH', 'role')
      processInstanceId = expectString(input.instanceId, 'instanceId', ID_PATTERN)
      if (!replica.instances.has(input.instanceId)) fail('UNKNOWN_INSTANCE', 'instanceId')
      expectString(input.revision, 'revision', SHA_PATTERN)
      if (input.revision !== this.deploymentSha || input.revision !== replica.revision) {
        fail('REVISION_MISMATCH', 'revision')
      }
      processReplica = replica
    } else {
      const expectedRole = SHARED_ROLES[source]
      if (input.role !== expectedRole) fail('ROLE_MISMATCH', 'role')
      if (input.replicaId !== this.sharedReplicaIds[source]) fail('UNKNOWN_REPLICA', 'replicaId')
      if (input.instanceId !== undefined) expectString(input.instanceId, 'instanceId', ID_PATTERN)
      const revision = optionalSha(input.revision, 'revision')
      if (revision !== undefined && revision !== this.deploymentSha) fail('REVISION_MISMATCH', 'revision')
    }
    const actionId = optionalId(input.actionId, 'actionId')
    const window = this.phases.get(input.phase)
    if (!window) fail('UNKNOWN_PHASE_WINDOW', 'phase')
    if (time.ms < window.startedAtMs) fail('SAMPLE_BEFORE_PHASE', 'at')
    if (window.endedAtMs !== null && time.ms > window.endedAtMs) fail('SAMPLE_AFTER_PHASE', 'at')
    if (processReplica) {
      const exitedAtMs = processReplica.instanceExitedAtMs.get(processInstanceId)
      if (exitedAtMs !== undefined && time.ms > exitedAtMs) fail('SAMPLE_AFTER_INSTANCE_EXIT', 'at')
    }
    const sinceStartMs = time.ms - this.startedAtMs
    if (input.sinceStartMs !== undefined) {
      const declared = expectFinite(input.sinceStartMs, 'sinceStartMs')
      if (Math.abs(declared - sinceStartMs) > 1) fail('SINCE_START_MISMATCH', 'sinceStartMs')
    }
    const metrics = normalizeMetrics(source, input)
    const normalized = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      runId: this.runId,
      deploymentSha: this.deploymentSha,
      at: time.iso,
      sinceStartMs,
      phase: input.phase,
      source,
      role: input.role,
      replicaId: input.replicaId,
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(actionId !== undefined ? { actionId } : {}),
      ...metrics,
    }
    return normalized
  }

  ingest(input) {
    const sample = this.validateSample(input)
    const key = [sample.source, sample.role, sample.replicaId, sample.instanceId ?? '',
      sample.phase, sample.at, sample.sampleSeq ?? '', sample.kind ?? '', sample.probeId ?? '', sample.operation ?? '',
      sample.operationId ?? ''].join('|')
    const existing = this.sampleKeys.get(key)
    if (existing) {
      if (canonicalString(existing) !== canonicalString(sample)) fail('DUPLICATE_SAMPLE_CONFLICT', 'sample')
      this.duplicates++
      return { duplicate: true, sample: existing }
    }
    this.sampleKeys.set(key, sample)
    this.samples.push(sample)
    return { duplicate: false, sample }
  }

  validateReplacement(input) {
    if (!isPlainObject(input)) fail('INVALID_TYPE', 'replacement')
    checkObject(input, 'replacement',
      ['actionId', 'runId', 'deploymentSha', 'role', 'replicaId', 'previousInstanceId', 'nextInstanceId', 'requestedAt'],
      REPLACEMENT_FIELDS)
    if (input.schemaVersion !== undefined && input.schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
      fail('UNSUPPORTED_VERSION', 'schemaVersion')
    }
    const actionId = expectString(input.actionId, 'actionId', ID_PATTERN)
    if (input.runId !== this.runId) fail('RUN_MISMATCH', 'runId')
    if (input.deploymentSha !== this.deploymentSha) fail('DEPLOYMENT_SHA_MISMATCH', 'deploymentSha')
    const replica = this.replicas.get(input.replicaId)
    if (!replica) fail('UNKNOWN_REPLICA', 'replicaId')
    if (input.role !== replica.role) fail('ROLE_MISMATCH', 'role')
    const previousInstanceId = expectString(input.previousInstanceId, 'previousInstanceId', ID_PATTERN)
    const nextInstanceId = expectString(input.nextInstanceId, 'nextInstanceId', ID_PATTERN)
    if (previousInstanceId === nextInstanceId) fail('INVALID_VALUE', 'nextInstanceId')
    for (const other of this.replicas.values()) {
      if (other.replicaId !== replica.replicaId && other.instances.has(nextInstanceId)) {
        fail('DUPLICATE_INSTANCE_ID', 'nextInstanceId')
      }
    }
    if (!replica.instances.has(previousInstanceId)) fail('UNKNOWN_INSTANCE', 'previousInstanceId')
    const existing = this.replacements.find((row) => row.actionId === actionId)
    if (!existing && previousInstanceId !== replica.currentInstanceId) fail('STALE_INSTANCE', 'previousInstanceId')
    if (!existing && replica.instances.has(nextInstanceId)) fail('DUPLICATE_INSTANCE_ID', 'nextInstanceId')
    const previousRevision = input.previousRevision ?? this.deploymentSha
    if (previousRevision !== this.deploymentSha) fail('REVISION_MISMATCH', 'previousRevision')
    const nextRevision = input.nextRevision ?? this.deploymentSha
    if (nextRevision !== this.deploymentSha) fail('REVISION_MISMATCH', 'nextRevision')
    const requested = parseIsoUtc(input.requestedAt, 'requestedAt')
    if (requested.ms < this.startedAtMs) fail('REPLACEMENT_BEFORE_RUN', 'requestedAt')
    let exited = null
    if (input.exitedAt !== undefined) {
      exited = parseIsoUtc(input.exitedAt, 'exitedAt')
      if (exited.ms < requested.ms) fail('INVALID_TIME', 'exitedAt')
    }
    let ready = null
    if (input.readyAt !== undefined) {
      ready = parseIsoUtc(input.readyAt, 'readyAt')
      if (ready.ms < (exited?.ms ?? requested.ms)) fail('INVALID_TIME', 'readyAt')
    }
    const operation = input.operation === undefined ? undefined : expectString(input.operation, 'operation', /^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
    let exitCode
    if (input.exitCode !== undefined) {
      exitCode = input.exitCode === null ? null : expectFinite(input.exitCode, 'exitCode', { integer: true })
    }
    let signal
    if (input.signal !== undefined) {
      signal = input.signal === null ? null : expectString(input.signal, 'signal', /^[A-Z0-9+]{1,32}$/)
    }
    const outcome = input.outcome === undefined ? undefined : expectString(input.outcome, 'outcome', OUTCOME_PATTERN)
    const failureCode = input.failureCode === undefined ? undefined : expectString(input.failureCode, 'failureCode', ERROR_CODE_PATTERN)
    const hasEvidence = input.evidence !== undefined
    if (hasEvidence && !isPlainObject(input.evidence) && !Array.isArray(input.evidence)) {
      fail('INVALID_TYPE', 'evidence')
    }
    return {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      actionId,
      runId: this.runId,
      deploymentSha: this.deploymentSha,
      ...(operation !== undefined ? { operation } : {}),
      role: input.role,
      replicaId: input.replicaId,
      previousInstanceId,
      nextInstanceId,
      previousRevision,
      nextRevision,
      requestedAt: requested.iso,
      ...(exited ? { exitedAt: exited.iso } : {}),
      ...(ready ? { readyAt: ready.iso } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
      ...(failureCode !== undefined ? { failureCode } : {}),
      hasEvidence,
    }
  }

  recordReplacement(input) {
    const replacement = this.validateReplacement(input)
    const existing = this.replacements.find((row) => row.actionId === replacement.actionId)
    if (existing) {
      if (canonicalString(existing) !== canonicalString(replacement)) {
        fail('DUPLICATE_REPLACEMENT_CONFLICT', 'actionId')
      }
      return { duplicate: true, replacement: existing }
    }
    const replica = this.replicas.get(replacement.replicaId)
    if (replacement.exitedAt !== undefined) {
      replica.instanceExitedAtMs.set(replacement.previousInstanceId, Date.parse(replacement.exitedAt))
    }
    replica.instances.add(replacement.nextInstanceId)
    replica.currentInstanceId = replacement.nextInstanceId
    this.replacements.push(replacement)
    this.replacementKeys.set(replacement.actionId, replacement)
    return { duplicate: false, replacement }
  }

  recordGeneratorRates({ phase, offeredPerSecond, achievedPerSecond, at } = {}) {
    if (!TELEMETRY_PHASES.includes(phase)) fail('INVALID_VALUE', 'phase')
    const window = this.phases.get(phase)
    if (!window) fail('UNKNOWN_PHASE_WINDOW', 'phase')
    const rates = {
      phase,
      offeredPerSecond: expectFinite(offeredPerSecond, 'offeredPerSecond'),
      achievedPerSecond: expectFinite(achievedPerSecond, 'achievedPerSecond'),
      ...(at !== undefined ? { at: parseIsoUtc(at, 'at').iso } : {}),
    }
    const existing = this.generatorRates[phase]
    if (existing && canonicalString(existing) !== canonicalString(rates)) {
      fail('DUPLICATE_GENERATOR_RATES_CONFLICT', 'phase')
    }
    this.generatorRates[phase] = rates
    return rates
  }

  ingestEnvelope(payload) {
    const envelope = parseTelemetryEnvelope(payload, {
      runId: this.runId, deploymentSha: this.deploymentSha,
    })
    const snapshot = {
      replicas: new Map([...this.replicas].map(([replicaId, replica]) => [
        replicaId, {
          instances: new Set(replica.instances), currentInstanceId: replica.currentInstanceId,
          instanceExitedAtMs: new Map(replica.instanceExitedAtMs),
        },
      ])),
      samplesLength: this.samples.length,
      sampleKeys: new Map(this.sampleKeys),
      replacementsLength: this.replacements.length,
      replacementKeys: new Map(this.replacementKeys),
      generatorRates: structuredClone(this.generatorRates),
      duplicates: this.duplicates,
    }
    try {
      const replacements = []
      const samples = []
      for (const replacement of envelope.replacements ?? []) {
        replacements.push(this.recordReplacement(replacement))
      }
      for (const sample of envelope.samples) samples.push(this.ingest(sample))
      for (const rates of envelope.generatorRates ?? []) {
        this.recordGeneratorRates(rates)
      }
      return {
        samples: samples.length,
        duplicates: samples.filter((row) => row.duplicate).length,
        replacements: replacements.length,
      }
    } catch (error) {
      for (const [replicaId, state] of snapshot.replicas) {
        const replica = this.replicas.get(replicaId)
        replica.instances = state.instances
        replica.currentInstanceId = state.currentInstanceId
        replica.instanceExitedAtMs = state.instanceExitedAtMs
      }
      this.samples.length = snapshot.samplesLength
      this.sampleKeys = snapshot.sampleKeys
      this.replacements.length = snapshot.replacementsLength
      this.replacementKeys = snapshot.replacementKeys
      this.generatorRates = snapshot.generatorRates
      this.duplicates = snapshot.duplicates
      throw error
    }
  }

  phaseWindows() {
    return [...this.phases.values()].map(({ phase, startedAt, endedAt }) => ({ phase, startedAt, endedAt }))
  }

  gatewayOccupancy() {
    const samples = this.samples.filter((sample) => sample.role === 'gateway' && sample.phase !== 'setup' &&
      sample.openSockets !== undefined && sample.roomSubscriptions !== undefined)
      .map(({ replicaId, instanceId, revision, at, phase, openSockets, roomSubscriptions }) =>
        ({ replicaId, instanceId, revision, at, phase, openSockets, roomSubscriptions }))
    return { schemaVersion: TELEMETRY_SCHEMA_VERSION, runId: this.runId, deploymentSha: this.deploymentSha, samples }
  }

  summarize() {
    const sortedSamples = [...this.samples].sort((left, right) =>
      compareSampleOrder(left, right) || left.source.localeCompare(right.source))
    const missing = []
    const phaseSummary = Object.fromEntries(TELEMETRY_PHASES.flatMap((phase) => {
      const window = this.phases.get(phase)
      if (!window) return []
      const ended = window.endedAtMs !== null
      return [[phase, {
        startedAt: window.startedAt,
        endedAt: window.endedAt,
        durationMs: ended ? window.endedAtMs - window.startedAtMs : null,
        complete: ended,
      }]]
    }))

    const processSamples = sortedSamples.filter((sample) => {
      if (sample.source !== 'process') return false
      const replica = this.replicas.get(sample.replicaId)
      const exitedAtMs = replica?.instanceExitedAtMs.get(sample.instanceId)
      return exitedAtMs === undefined || Date.parse(sample.at) <= exitedAtMs
    })
    const perReplica = []
    for (const replica of this.replicas.values()) {
      const samples = processSamples.filter((sample) => sample.replicaId === replica.replicaId)
      const phases = Object.fromEntries(TELEMETRY_PHASES.flatMap((phase) => {
        const window = this.phases.get(phase)
        return window ? [[phase, coverageFor(samples.filter((sample) => sample.phase === phase), window, this.maxSampleGapMs)]] : []
      }))
      const phaseCoverage = Object.fromEntries(REQUIRED_REFERENCE_PHASES.map((phase) => [
        phase, coverageFor(samples.filter((sample) => sample.phase === phase), this.phases.get(phase), this.maxSampleGapMs),
      ]))
      const aggregate = processSampleAggregate(replica, samples, this.minSustainedGrowthMs)
      aggregate.phaseCoverage = phaseCoverage
      aggregate.phaseCoverageAll = phases
      for (const phase of Object.keys(aggregate.phases)) {
        if (aggregate.phases[phase] && phases[phase]) {
          aggregate.phases[phase] = { ...aggregate.phases[phase], coverage: phases[phase] }
        }
      }
      perReplica.push(aggregate)
      if (!samples.length) {
        missing.push({ code: 'REPLICA_SAMPLES_MISSING', role: replica.role, replicaId: replica.replicaId })
      }
      for (const phase of REQUIRED_REFERENCE_PHASES) {
        const coverage = phaseCoverage[phase]
        if (!coverage.complete) {
          missing.push({
            code: 'REPLICA_PHASE_COVERAGE', role: replica.role, replicaId: replica.replicaId,
            phase, reason: coverage.reason,
          })
        }
      }
      if (aggregate.missingFields.length) {
        missing.push({
          code: 'PROCESS_METRICS_MISSING', role: replica.role, replicaId: replica.replicaId,
          fields: aggregate.missingFields,
        })
      }
    }

    const postgresSamples = sortedSamples.filter((sample) => sample.source === 'postgres')
    const postgresPhaseCoverage = Object.fromEntries(REQUIRED_REFERENCE_PHASES.map((phase) => [
      phase, coverageFor(postgresSamples.filter((sample) => sample.phase === phase),
        this.phases.get(phase), this.maxSampleGapMs),
    ]))
    const postgresMissingFields = new Set()
    for (const sample of postgresSamples) {
      for (const field of metricsMissing(sample, POSTGRES_REQUIRED_METRICS)) postgresMissingFields.add(field)
    }
    const postgresHostMissingFields = new Set()
    for (const sample of postgresSamples) {
      for (const field of metricsMissing(sample, POSTGRES_HOST_METRICS)) postgresHostMissingFields.add(field)
    }
    const postgresPostWarmup = postgresSamples.filter((sample) => sample.phase === 'paced' || sample.phase === 'recovery')
    const postgresSeries = (field, mapNull = false) => postgresPostWarmup.map((sample) => {
      const raw = sample[field]
      return { atMs: Date.parse(sample.at), value: mapNull && raw === null ? 0 : raw }
    })
    const postgresGrowth = combineGrowth([
      sustainedGrowth(postgresSeries('pendingCommands'), this.minSustainedGrowthMs),
      sustainedGrowth(postgresSeries('pendingRooms'), this.minSustainedGrowthMs),
      sustainedGrowth(postgresSeries('pendingImports'), this.minSustainedGrowthMs),
      sustainedGrowth(postgresSeries('oldestRegularCommandMs', true), this.minSustainedGrowthMs),
      sustainedGrowth(postgresSeries('oldestImportMs', true), this.minSustainedGrowthMs),
    ])
    const waitPeaks = new Map()
    for (const sample of postgresSamples) {
      for (const row of sample.waitBreakdown ?? []) {
        const key = [row.application, row.kind, row.event].join(':')
        if (row.count > (waitPeaks.get(key)?.count ?? 0)) waitPeaks.set(key, row)
      }
    }
    const postgresPhaseMetrics = Object.fromEntries(TELEMETRY_PHASES.flatMap((phase) => {
      const phaseSamples = postgresSamples.filter((sample) => sample.phase === phase)
      if (!phaseSamples.length) return []
      return [[phase, {
        sampleCount: phaseSamples.length,
        queryLatencyMs: percentileStats(phaseSamples.map((sample) => sample.queryLatencyMs)),
        connectionsMax: maxFinite(phaseSamples.map((sample) => sample.connections)),
        serverConnectionsMax: maxFinite(phaseSamples.map((sample) => sample.serverConnections)),
        lockWaitsMax: maxFinite(phaseSamples.map((sample) => sample.lockWaits)),
        ioWaitsMax: maxFinite(phaseSamples.map((sample) => sample.ioWaits)),
        pendingCommandsMax: maxFinite(phaseSamples.map((sample) => sample.pendingCommands)),
        pendingImportsMax: maxFinite(phaseSamples.map((sample) => sample.pendingImports)),
        oldestRegularCommandMsMax: maxFinite(phaseSamples.map((sample) => sample.oldestRegularCommandMs)),
        oldestImportMsMax: maxFinite(phaseSamples.map((sample) => sample.oldestImportMs)),
      }]]
    }))
    for (const phase of REQUIRED_REFERENCE_PHASES) {
      if (!postgresPhaseCoverage[phase].complete) {
        missing.push({ code: 'POSTGRES_PHASE_COVERAGE', phase, reason: postgresPhaseCoverage[phase].reason })
      }
    }
    if (!postgresSamples.length) missing.push({ code: 'POSTGRES_SAMPLES_MISSING' })
    if (postgresMissingFields.size) {
      missing.push({ code: 'POSTGRES_METRICS_MISSING', fields: [...postgresMissingFields] })
    }
    if (postgresHostMissingFields.size) {
      missing.push({ code: 'POSTGRES_HOST_METRICS_MISSING', fields: [...postgresHostMissingFields] })
    }
    const postgres = {
      sampleCount: postgresSamples.length,
      setupSampleCount: postgresSamples.filter((sample) => sample.phase === 'setup').length,
      phaseCoverage: postgresPhaseCoverage,
      missingFields: [...postgresMissingFields],
      hostMissingFields: [...postgresHostMissingFields],
      hostMetrics: !postgresHostMissingFields.size && postgresSamples.length > 0,
      phases: postgresPhaseMetrics,
      growth: postgresGrowth,
      pendingSeriesSampleCount: postgresPostWarmup.filter((sample) =>
        Number.isFinite(sample.pendingCommands)).length,
      maxima: {
        connections: maxFinite(postgresSamples.map((sample) => sample.connections)),
        serverConnections: maxFinite(postgresSamples.map((sample) => sample.serverConnections)),
        maxConnections: maxFinite(postgresSamples.map((sample) => sample.maxConnections)),
        lockWaits: maxFinite(postgresSamples.map((sample) => sample.lockWaits)),
        ioWaits: maxFinite(postgresSamples.map((sample) => sample.ioWaits)),
        pendingCommands: maxFinite(postgresSamples.map((sample) => sample.pendingCommands)),
        pendingRooms: maxFinite(postgresSamples.map((sample) => sample.pendingRooms)),
        pendingImports: maxFinite(postgresSamples.map((sample) => sample.pendingImports)),
        oldestRegularCommandMs: maxFinite(postgresSamples.map((sample) => sample.oldestRegularCommandMs)),
        oldestImportMs: maxFinite(postgresSamples.map((sample) => sample.oldestImportMs)),
        hostCpuPercent: maxFinite(postgresSamples.map((sample) => sample.hostCpuPercent)),
        hostIoWaitPercent: maxFinite(postgresSamples.map((sample) => sample.hostIoWaitPercent)),
        hostStorageLatencyMs: maxFinite(postgresSamples.map((sample) => sample.hostStorageLatencyMs)),
        queryLatencyAllSamples: percentileStats(postgresSamples.map((sample) => sample.queryLatencyMs)),
      },
      waitBreakdownPeaks: [...waitPeaks.values()].sort((left, right) => right.count - left.count),
    }

    const objectSamples = sortedSamples.filter((sample) => sample.source === 'object-storage')
    const probes = objectSamples.filter((sample) => sample.kind === 'probe')
    const operations = objectSamples.filter((sample) => sample.kind === 'operation')
    const objectProbeCoverage = Object.fromEntries(REQUIRED_REFERENCE_PHASES.map((phase) => [
      phase, coverageFor(probes.filter((sample) => sample.phase === phase),
        this.phases.get(phase), this.maxSampleGapMs),
    ]))
    const completedProbes = probes.filter((sample) => sample.failed !== true)
    const operationCounts = Object.fromEntries(['put', 'head', 'get', 'delete'].map((operation) => {
      const rows = operations.filter((sample) => sample.operation === operation)
      return [operation, {
        count: rows.length,
        failed: rows.filter((sample) => sample.failed === true).length,
        verified: rows.filter((sample) => sample.verified === true).length,
        unverified: rows.filter((sample) => sample.verified === false).length,
        latencyMs: percentileStats(rows.filter((sample) => sample.failed !== true).map((sample) => sample.latencyMs)),
      }]
    }))
    const objectPhaseMetrics = Object.fromEntries(TELEMETRY_PHASES.flatMap((phase) => {
      const phaseProbes = probes.filter((sample) => sample.phase === phase)
      if (!phaseProbes.length) return []
      const done = phaseProbes.filter((sample) => sample.failed !== true)
      return [[phase, {
        probeCount: phaseProbes.length,
        putMs: percentileStats(done.map((sample) => sample.putMs)),
        headMs: percentileStats(done.map((sample) => sample.headMs)),
        getMs: percentileStats(done.map((sample) => sample.getMs)),
        deleteMs: percentileStats(done.map((sample) => sample.deleteMs)),
      }]]
    }))
    for (const phase of REQUIRED_REFERENCE_PHASES) {
      if (!objectProbeCoverage[phase].complete) {
        missing.push({ code: 'OBJECT_STORAGE_PROBE_COVERAGE', phase, reason: objectProbeCoverage[phase].reason })
      }
    }
    if (!probes.length) missing.push({ code: 'OBJECT_STORAGE_PROBES_MISSING' })
    if (!operations.length) missing.push({ code: 'OBJECT_STORAGE_OPERATIONS_MISSING' })
    const objectStorage = {
      probeCount: probes.length,
      setupProbeCount: probes.filter((sample) => sample.phase === 'setup').length,
      failedProbes: probes.filter((sample) => sample.failed === true).length,
      unverifiedProbes: completedProbes.filter((sample) => sample.readbackVerified === false).length,
      uncleanedProbes: probes.filter((sample) => sample.cleaned === false).length,
      phaseCoverage: objectProbeCoverage,
      phases: objectPhaseMetrics,
      probeLatencyAllSamples: {
        putMs: percentileStats(completedProbes.map((sample) => sample.putMs)),
        headMs: percentileStats(completedProbes.map((sample) => sample.headMs)),
        getMs: percentileStats(completedProbes.map((sample) => sample.getMs)),
        deleteMs: percentileStats(completedProbes.map((sample) => sample.deleteMs)),
      },
      operationCount: operations.length,
      operations: operationCounts,
    }

    const generatorSamples = sortedSamples.filter((sample) => sample.source === 'generator')
    const generatorPhaseCoverage = Object.fromEntries(REQUIRED_REFERENCE_PHASES.map((phase) => [
      phase, coverageFor(generatorSamples.filter((sample) => sample.phase === phase),
        this.phases.get(phase), this.maxSampleGapMs),
    ]))
    const generatorMissingFields = new Set()
    for (const sample of generatorSamples) {
      for (const field of metricsMissing(sample, GENERATOR_REQUIRED_METRICS)) generatorMissingFields.add(field)
    }
    const generatorPhaseMetrics = Object.fromEntries(TELEMETRY_PHASES.flatMap((phase) => {
      const phaseSamples = generatorSamples.filter((sample) => sample.phase === phase)
      if (!phaseSamples.length) return []
      return [[phase, {
        sampleCount: phaseSamples.length,
        maxRssBytes: maxFinite(phaseSamples.map((sample) => sample.rssBytes)),
        maxCpuUtilization: maxFinite(phaseSamples.map((sample) => sample.cpuUtilization)),
        eventLoopP99Ms: percentileStats(phaseSamples.map((sample) => sample.eventLoopP99Ms)),
        offeredPerSecondMax: maxFinite(phaseSamples.map((sample) => sample.offeredPerSecond)),
        achievedPerSecondMax: maxFinite(phaseSamples.map((sample) => sample.achievedPerSecond)),
      }]]
    }))
    for (const phase of REQUIRED_REFERENCE_PHASES) {
      if (!generatorPhaseCoverage[phase].complete) {
        missing.push({ code: 'GENERATOR_PHASE_COVERAGE', phase, reason: generatorPhaseCoverage[phase].reason })
      }
    }
    if (!generatorSamples.length) missing.push({ code: 'GENERATOR_SAMPLES_MISSING' })
    if (generatorMissingFields.size) {
      missing.push({ code: 'GENERATOR_METRICS_MISSING', fields: [...generatorMissingFields] })
    }
    if (!this.generatorRates.paced) missing.push({ code: 'GENERATOR_PACED_RATES_MISSING' })
    const generator = {
      sampleCount: generatorSamples.length,
      setupSampleCount: generatorSamples.filter((sample) => sample.phase === 'setup').length,
      phaseCoverage: generatorPhaseCoverage,
      missingFields: [...generatorMissingFields],
      phases: generatorPhaseMetrics,
      rates: structuredClone(this.generatorRates),
      maxRssBytes: maxFinite(generatorSamples.map((sample) => sample.rssBytes)),
      maxCpuUtilization: maxFinite(generatorSamples.map((sample) => sample.cpuUtilization)),
      eventLoopP99AllSamples: percentileStats(generatorSamples.map((sample) => sample.eventLoopP99Ms)),
    }

    const replacements = this.replacements.map((replacement) => {
      const replica = this.replicas.get(replacement.replicaId)
      const summary = replacementSummary(replica, replacement, processSamples, this.phases, this.maxSampleGapMs)
      for (const field of summary.missing) {
        missing.push({ code: 'REPLACEMENT_EVIDENCE_MISSING', actionId: replacement.actionId, field })
      }
      return summary
    })
    if (!replacements.length) missing.push({ code: 'REPLACEMENT_RECORDS_MISSING' })

    return {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      runId: this.runId,
      deploymentSha: this.deploymentSha,
      startedAt: this.startedAt,
      sampling: {
        maxSampleGapMs: this.maxSampleGapMs,
        minSustainedGrowthMs: this.minSustainedGrowthMs,
      },
      phases: phaseSummary,
      sampleCounts: {
        total: sortedSamples.length,
        bySource: Object.fromEntries(TELEMETRY_SOURCES.map((source) => [
          source, sortedSamples.filter((sample) => sample.source === source).length,
        ])),
        byPhase: Object.fromEntries(TELEMETRY_PHASES.map((phase) => [
          phase, sortedSamples.filter((sample) => sample.phase === phase).length,
        ])),
        duplicatesIgnored: this.duplicates,
      },
      expectedReplicas: [...this.replicas.values()].map((replica) => ({
        replicaId: replica.replicaId, role: replica.role, revision: replica.revision,
        memoryBytes: replica.memoryBytes, cpuMillis: replica.cpuMillis,
        instances: [...replica.instances],
      })),
      processes: { perReplica },
      postgres,
      objectStorage,
      generator,
      replacements,
      missing,
    }
  }
}

export function createTelemetryCollector(options) {
  return new TelemetryCollector(options)
}
